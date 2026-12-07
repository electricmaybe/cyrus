import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ILogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunnerAvailabilityStore } from "../../src/failover/RunnerAvailabilityStore.js";
import {
	type FailoverHost,
	markOriginOnStop,
	RunnerFailover,
	type RunnerOrigin,
} from "../../src/failover/RunnerFailover.js";

const T0 = Date.parse("2026-12-07T14:22:55Z");
const MARGIN = 120_000;
const startPayload = { agentSession: { id: "s1" }, repositoryIds: ["r1"] };

describe("runner failover: review round 3", () => {
	let home: string;
	let clock: number;
	let store: RunnerAvailabilityStore;
	let host: { [K in keyof FailoverHost]: ReturnType<typeof vi.fn> };
	let enabled: boolean;
	let restore: boolean;
	let handoffCapable: boolean;
	const warn = vi.fn();
	const error = vi.fn();
	const logger = {
		debug: vi.fn(),
		info: vi.fn(),
		warn,
		error,
	} as unknown as ILogger;

	const newStore = () =>
		new RunnerAvailabilityStore({
			cyrusHome: home,
			logger,
			now: () => clock,
			marginMs: MARGIN,
		});
	const build = (extra: { deferWake?: boolean } = {}) =>
		new RunnerFailover({
			store,
			host: host as unknown as FailoverHost,
			logger,
			cyrusHome: home,
			isEnabled: () => enabled,
			now: () => clock,
			restoreEnabled: () => restore,
			...extra,
		});
	const advance = async (ms: number) => {
		clock += ms;
		await vi.advanceTimersByTimeAsync(ms);
	};
	const limitBoth = () => {
		store.markUnavailable("claude", new Date(clock + 10 * 60_000), {
			reason: "t",
		});
		store.markUnavailable("gemini", new Date(clock + 10 * 60_000), {
			reason: "t",
		});
	};
	const waitWork = (over: Record<string, unknown> = {}) => ({
		kind: "resume" as const,
		sessionId: "s1",
		issueId: "issue-1",
		issueIdentifier: "EM-1",
		payload: { promptBody: "first" },
		...over,
	});

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		clock = T0;
		enabled = true;
		restore = true;
		handoffCapable = true;
		home = mkdtempSync(join(tmpdir(), "failover-r3-"));
		store = newStore();
		host = {
			getSessionInfo: vi.fn(() => ({
				issueId: "issue-1",
				issueIdentifier: "EM-1",
				handoffCapable,
			})),
			isStopRequested: vi.fn(() => false),
			endHandoff: vi.fn(),
			suspendSession: vi.fn(async () => {}),
			resumeAfterLimit: vi.fn(async () => {}),
			validateWork: vi.fn(async () => ({ ok: true as const })),
			startWaiting: vi.fn(async () => {}),
			onStartEnded: vi.fn(),
			postNote: vi.fn(async () => {}),
			postError: vi.fn(async () => {}),
		};
		warn.mockClear();
		error.mockClear();
	});
	afterEach(() => {
		vi.useRealTimers();
		rmSync(home, { recursive: true, force: true });
	});

	/** A coordinator that stands for a new process reading the same files. */
	const reboot = (prev: RunnerFailover) => {
		prev.dispose();
		store = newStore();
		return build({ deferWake: true });
	};

	const journal = (f: RunnerFailover, sessionId = "s1") =>
		f.journalQueuedStart({
			kind: "start",
			sessionId,
			issueId: "issue-1",
			payload: startPayload,
		});

	// ---- N1 -----------------------------------------------------------------
	it("N1: a shutdown leaves slot-queued, parked and in-flight entries in the file; a new instance starts each once", async () => {
		limitBoth();
		const first = build();
		journal(first, "queued"); // waiting for a slot
		journal(first, "starting"); // being started
		await first.waitFor(waitWork({ sessionId: "parked" }), {});
		first.beginShutdown();
		// Stopping the runners settles their starts.
		first.startSettled("queued");
		first.startSettled("starting");
		first.markStarted("nothing");
		expect(store.listWaiting().map((w) => w.sessionId)).toEqual([
			"queued",
			"starting",
			"parked",
		]);
		await advance(10 * 60_000 + MARGIN);
		expect(host.startWaiting).not.toHaveBeenCalled(); // no wake during shutdown

		store = newStore();
		const next = build({ deferWake: true });
		next.arm();
		await advance(10 * 60_000 + MARGIN);
		expect(host.startWaiting.mock.calls.map((c) => c[0].sessionId)).toEqual([
			"queued",
			"starting",
			"parked",
		]);
	});

	it("N1: a stop for one session still removes its entry during normal operation", () => {
		const f = build();
		journal(f, "a");
		journal(f, "b");
		f.removeForSession("a");
		expect(store.listWaiting().map((w) => w.sessionId)).toEqual(["b"]);
	});

	// ---- N3 -----------------------------------------------------------------
	it("N3: removing work that is being started tells the host it was cancelled (not merely removed)", async () => {
		const f = build();
		journal(f);
		const restarted = reboot(f);
		let release!: () => void;
		host.startWaiting.mockImplementationOnce(
			() => new Promise<void>((r) => (release = r)),
		);
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		restarted.removeForSession("s1");
		expect(host.onStartEnded).toHaveBeenCalledWith("s1", "cancelled");
		release();
	});

	it("N3: unassignment and a closed issue cancel it the same way", async () => {
		for (const remove of [
			(f: RunnerFailover) => f.removeForIssue("issue-1", "EM-1"),
			(f: RunnerFailover) => f.removeForSession("s1"),
		]) {
			host.onStartEnded.mockClear();
			const f = build();
			journal(f);
			remove(f);
			expect(host.onStartEnded).toHaveBeenCalledWith("s1", "cancelled");
			store.removeWaiting(() => true);
		}
	});

	// ---- N4 -----------------------------------------------------------------
	it("N4: waiting for a slot is not an attempt; only the real start of the runner is", async () => {
		let current = build();
		journal(current);
		host.startWaiting.mockImplementation(async () => {}); // stays queued for a slot
		// Four restarts while the runner never gets a slot.
		for (let boot = 1; boot <= 4; boot++) {
			current = reboot(current);
			current.arm();
			await vi.advanceTimersByTimeAsync(0);
		}
		expect(store.getWaiting("session:s1")?.attempts ?? 0).toBe(0);
		expect(host.postError).not.toHaveBeenCalled();
		expect(store.listWaiting()).toHaveLength(1);
		current.countAttempt("s1"); // the slot is granted and the process starts
		expect(store.getWaiting("session:s1")?.attempts).toBe(1);
	});

	it("N4: an entry past the age limit is dropped even while it is not ready (limited or pausing)", async () => {
		limitBoth();
		const f = build();
		await f.waitFor(waitWork(), {});
		clock += 9 * 24 * 3600_000; // far past 8 days, limits long gone
		store.markUnavailable("claude", new Date(clock + 3600_000), {
			reason: "t",
		});
		store.markUnavailable("gemini", new Date(clock + 3600_000), {
			reason: "t",
		});
		await advance(60_000);
		expect(store.listWaiting()).toEqual([]);
		expect(host.startWaiting).not.toHaveBeenCalled();
	});

	// ---- N5 -----------------------------------------------------------------
	it("N5: the stopped mark of an interrupt ends with that turn, so a later real limit is detected", async () => {
		const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
		const runner = markOriginOnStop(
			{ interrupt: vi.fn(), stop: vi.fn() },
			origin,
		);
		runner.interrupt();
		expect(origin.stopped).toBe(true);
		const f = build({});
		// The interrupted turn's result: not a limit, and it ends the mark.
		await f.inspectMessage({
			sessionId: "s1",
			runner: "claude",
			message: { type: "result", subtype: "success" },
			origin,
		});
		expect(origin.stopped).toBe(false);
		// A real limit later in the same warm run is seen.
		await f.inspectMessage({
			sessionId: "s1",
			runner: "claude",
			message: {
				type: "result",
				subtype: "success",
				is_error: true,
				api_error: "usage_limit_reached",
				result: "You've hit your 5-hour limit · resets 3pm (UTC)",
			},
			origin,
		});
		expect(store.isAvailable("claude")).toBe(false);
	});

	it("N5: a stop (not an interrupt) keeps the mark for the whole run", async () => {
		const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
		markOriginOnStop({ stop: vi.fn() }, origin).stop();
		const f = build();
		await f.inspectMessage({
			sessionId: "s1",
			runner: "claude",
			message: { type: "result", subtype: "success" },
			origin,
		});
		expect(origin.stopped).toBe(true);
	});

	// ---- N6 -----------------------------------------------------------------
	it("N6: a wake requested during a wake runs afterwards, never at the same time", async () => {
		limitBoth();
		const f = build();
		for (const id of ["a", "b", "c"]) {
			await f.waitFor(waitWork({ sessionId: id }), {});
		}
		let active = 0;
		let maxActive = 0;
		const order: string[] = [];
		const releases: Array<() => void> = [];
		host.startWaiting.mockImplementation(
			(w: { sessionId: string }) =>
				new Promise<void>((resolve) => {
					active++;
					maxActive = Math.max(maxActive, active);
					order.push(w.sessionId);
					releases.push(() => {
						active--;
						resolve();
					});
				}),
		);
		clock += 10 * 60_000 + MARGIN; // the clock jumps; the timers run briefly
		await vi.advanceTimersByTimeAsync(61_000); // wake starts "a" and waits for it
		// State changes during the wake arm a zero-delay timer: stop "z".
		store.addWaiting({
			id: "session:z",
			kind: "resume",
			sessionId: "z",
			noted: true,
			createdAt: new Date(clock).toISOString(),
			payload: {},
		});
		f.removeForSession("z");
		await vi.advanceTimersByTimeAsync(5);
		expect(order).toEqual(["a"]); // b and c wait for a
		releases.shift()?.();
		await vi.advanceTimersByTimeAsync(0);
		releases.shift()?.();
		await vi.advanceTimersByTimeAsync(0);
		releases.shift()?.();
		await vi.advanceTimersByTimeAsync(0);
		expect(order).toEqual(["a", "b", "c"]);
		expect(maxActive).toBe(1);
	});

	// ---- N9 -----------------------------------------------------------------
	it("N9: a Linear outage never drops stored work: it is checked again every 15 minutes until it is too old", async () => {
		const f = build();
		journal(f);
		host.validateWork.mockRejectedValue(new Error("fetch failed: 503"));
		const restarted = reboot(f);
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		// Two hours of outage: far more than the old 1 + 5 + 15 minute retries.
		for (let i = 0; i < 8; i++) await advance(15 * 60_000);
		expect(host.validateWork.mock.calls.length).toBeGreaterThanOrEqual(8);
		expect(host.postError).not.toHaveBeenCalled();
		expect(store.listWaiting()).toHaveLength(1);
		// Linear is back and the issue is open: it starts.
		host.validateWork.mockResolvedValue({ ok: true });
		await advance(15 * 60_000);
		expect(host.startWaiting).toHaveBeenCalledTimes(1);
	});

	it("N9: an answer that says the issue is gone drops it at once, without an error note", async () => {
		const f = build();
		journal(f);
		host.validateWork.mockResolvedValue({
			ok: false,
			reason: "the issue no longer exists",
		});
		const restarted = reboot(f);
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(store.listWaiting()).toEqual([]);
		expect(host.postError).not.toHaveBeenCalled();
	});

	// ---- N10 ----------------------------------------------------------------
	it("N10: with the failover off, stale limits in the file do not delay a stored entry", async () => {
		store.markUnavailable("claude", new Date(clock + 3 * 3600_000), {
			reason: "t",
		});
		store.markUnavailable("gemini", new Date(clock + 3 * 3600_000), {
			reason: "t",
		});
		const f = build();
		journal(f);
		const restarted = reboot(f);
		enabled = false;
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).toHaveBeenCalledTimes(1);
	});

	// ---- Round 4 -------------------------------------------------------------
	it("F1: a runner error result during shutdown does not remove the entry of a silent start", async () => {
		const f = build();
		journal(f);
		const restarted = reboot(f);
		host.startWaiting.mockImplementationOnce(() => new Promise(() => {}));
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(restarted.isStarting("s1")).toBe(true);
		restarted.beginShutdown();
		restarted.markStarted("s1"); // the error result of the killed process
		expect(store.listWaiting().map((w) => w.sessionId)).toEqual(["s1"]);
	});

	it("F2: work removed while it is being validated ends the start record", async () => {
		const f = build();
		journal(f);
		const restarted = reboot(f);
		let verdict!: () => void;
		host.validateWork.mockImplementationOnce(
			() => new Promise((r) => (verdict = () => r({ ok: true }))),
		);
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		restarted.removeForSession("s1");
		verdict();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).not.toHaveBeenCalled();
		expect(host.onStartEnded).toHaveBeenLastCalledWith("s1", "removed");
	});

	it("F3: nothing is started when the shutdown began during the issue check", async () => {
		const f = build();
		journal(f);
		const restarted = reboot(f);
		let verdict!: () => void;
		host.validateWork.mockImplementationOnce(
			() => new Promise((r) => (verdict = () => r({ ok: true }))),
		);
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		restarted.beginShutdown();
		verdict();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).not.toHaveBeenCalled();
	});

	it("F4: a start that never returns does not block the next entry", async () => {
		const f = build();
		journal(f, "hang");
		journal(f, "next");
		const restarted = reboot(f);
		host.startWaiting.mockImplementationOnce(() => new Promise(() => {}));
		restarted.arm();
		await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
		expect(host.startWaiting.mock.calls.map((c) => c[0].sessionId)).toEqual([
			"hang",
			"next",
		]);
		expect(store.listWaiting().map((w) => w.sessionId)).toContain("hang");
	});
});
