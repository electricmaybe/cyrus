import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ILogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseResetTimeFromText } from "../../src/failover/limitDetection.js";
import {
	AVAILABILITY_FILE_NAME,
	RunnerAvailabilityStore,
} from "../../src/failover/RunnerAvailabilityStore.js";
import {
	type FailoverHost,
	RunnerFailover,
	type RunnerOrigin,
} from "../../src/failover/RunnerFailover.js";
import {
	consumeSimulatedLimit,
	SIMULATE_LIMIT_FILE_NAME,
} from "../../src/failover/simulatedLimit.js";

const T0 = Date.parse("2026-12-07T14:22:55Z");
const MARGIN = 120_000;
const startPayload = { agentSession: { id: "s1" }, repositoryIds: ["r1"] };

describe("runner failover: review round 2", () => {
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
		home = mkdtempSync(join(tmpdir(), "failover-r2-"));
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

	// ---- R3 -----------------------------------------------------------------
	it("R3: stored work is checked before it starts; closed or taken-away work is dropped without being started", async () => {
		const first = build();
		first.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			issueId: "issue-1",
			payload: startPayload,
		});
		const restarted = reboot(first);
		host.validateWork.mockResolvedValueOnce({
			ok: false,
			reason: "the issue is canceled",
		});
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.validateWork).toHaveBeenCalledTimes(1);
		expect(host.startWaiting).not.toHaveBeenCalled();
		expect(store.listWaiting()).toEqual([]);
		expect(host.postNote).not.toHaveBeenCalled();
		expect(host.postError).not.toHaveBeenCalled(); // nothing is changed on the issue
		expect(
			warn.mock.calls.some((c) => String(c[0]).includes("is canceled")),
		).toBe(true);
	});

	it("R3: a transient failure of the check keeps the entry and retries", async () => {
		const first = build();
		first.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			payload: startPayload,
		});
		const restarted = reboot(first);
		host.validateWork.mockRejectedValueOnce(new Error("linear 502"));
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).not.toHaveBeenCalled();
		expect(store.listWaiting()).toHaveLength(1);
		await advance(60_000);
		expect(host.startWaiting).not.toHaveBeenCalled(); // not before 15 minutes
		await advance(14 * 60_000);
		expect(host.startWaiting).toHaveBeenCalledTimes(1);
	});

	// ---- R4 -----------------------------------------------------------------
	it("R4: work stopped while an earlier entry starts is not started, and a follow-up added meanwhile is delivered", async () => {
		limitBoth();
		const failover = build();
		await failover.waitFor(waitWork({ sessionId: "a" }), {});
		await failover.waitFor(waitWork({ sessionId: "b" }), {});
		await failover.waitFor(waitWork({ sessionId: "c" }), {});
		let release!: () => void;
		host.startWaiting.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		clock += 10 * 60_000 + MARGIN; // the clock jumps; the timers run briefly
		await vi.advanceTimersByTimeAsync(61_000);
		expect(host.startWaiting).toHaveBeenCalledTimes(1); // a, still starting
		failover.removeForSession("b"); // stopped meanwhile
		expect(failover.appendFollowUp("c", { promptBody: "and also this" })).toBe(
			true,
		);
		release();
		await vi.advanceTimersByTimeAsync(0);
		const started = host.startWaiting.mock.calls.map((c) => c[0].sessionId);
		expect(started).toEqual(["a", "c"]);
		expect(host.startWaiting.mock.calls[1]?.[0].payload.followUps).toEqual([
			{ promptBody: "and also this" },
		]);
	});

	// ---- R6 -----------------------------------------------------------------
	it('R6: start work that can no longer start ("dropped") is removed and not tried again at the next boot', async () => {
		const first = build();
		first.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			payload: startPayload,
		});
		const restarted = reboot(first);
		host.startWaiting.mockResolvedValueOnce("dropped");
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).toHaveBeenCalledTimes(1);
		expect(store.listWaiting()).toEqual([]);
		const again = reboot(restarted);
		again.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).toHaveBeenCalledTimes(1);
	});

	it("R6: an entry started three times without a first message is dropped at the next boot with one error note", async () => {
		let current = build();
		current.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			payload: startPayload,
		});
		// The runner process is really started (slot granted): one attempt.
		host.startWaiting.mockImplementation(async (w: { sessionId: string }) => {
			current.countAttempt(w.sessionId);
		});
		// Three boots: each starts it (and "crashes" before the first message).
		for (let boot = 1; boot <= 3; boot++) {
			current = reboot(current);
			current.arm();
			await vi.advanceTimersByTimeAsync(0);
			expect(host.startWaiting).toHaveBeenCalledTimes(boot);
			expect(store.getWaiting("session:s1")?.attempts).toBe(boot);
		}
		current = reboot(current);
		current.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).toHaveBeenCalledTimes(3); // not a fourth time
		expect(store.listWaiting()).toEqual([]);
		expect(host.postError).toHaveBeenCalledTimes(1);
		expect(String(host.postError.mock.calls[0]?.[1])).toContain("3 times");
	});

	it("R6: an attempt that reached its first message is not counted against the entry", async () => {
		const first = build();
		first.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			payload: startPayload,
		});
		const restarted = reboot(first);
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		restarted.markStarted("s1");
		expect(store.listWaiting()).toEqual([]);
	});

	// ---- R7 -----------------------------------------------------------------
	it("R7: stored work does not start until the service says it is ready (arm)", async () => {
		const first = build();
		first.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			payload: startPayload,
		});
		const restarted = reboot(first);
		await advance(10 * 60_000);
		expect(host.startWaiting).not.toHaveBeenCalled();
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).toHaveBeenCalledTimes(1);
	});

	// ---- R8 -----------------------------------------------------------------
	it("R8: with the restore switched off, stored entries are logged and dropped and nothing starts", async () => {
		const first = build();
		first.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			payload: startPayload,
		});
		first.journalQueuedStart({
			kind: "resume",
			sessionId: "s2",
			payload: {},
		});
		restore = false;
		const restarted = reboot(first);
		restarted.arm();
		await advance(10 * 60_000);
		expect(host.startWaiting).not.toHaveBeenCalled();
		expect(store.listWaiting()).toEqual([]);
		const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
		expect(logged).toContain("CYRUS_RUNNER_QUEUE_RESTORE=off");
		expect(logged).toContain("s1");
		expect(logged).toContain("s2");
		// Work stored after the boot is not affected.
		restarted.journalQueuedStart({
			kind: "resume",
			sessionId: "s3",
			payload: {},
		});
		expect(store.listWaiting()).toHaveLength(1);
	});

	it("R8: with failover switched off the slot journal still stores and restores the queue", async () => {
		enabled = false;
		const first = build();
		first.journalQueuedStart({
			kind: "start",
			sessionId: "s1",
			payload: startPayload,
		});
		expect(store.listWaiting()).toHaveLength(1);
		const restarted = reboot(first);
		restarted.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(host.startWaiting).toHaveBeenCalledTimes(1);
		restarted.markStarted("s1");
		expect(store.listWaiting()).toEqual([]);
	});

	// ---- R10 ----------------------------------------------------------------
	it("R10: the entry is stored before the note is posted: a stop during the post removes it, a second prompt is kept", async () => {
		limitBoth();
		let finishNote!: () => void;
		host.postNote.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finishNote = resolve;
				}),
		);
		const failover = build();
		const waiting = failover.waitFor(waitWork(), {
			note: () => "waiting",
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(store.listWaiting()).toHaveLength(1); // stored while the note is in flight
		expect(failover.appendFollowUp("s1", { promptBody: "second" })).toBe(true);
		finishNote();
		await waiting;
		const stored = store.getWaiting("session:s1");
		expect((stored?.payload.followUps as unknown[]) ?? []).toEqual([
			{ promptBody: "second" },
		]);

		// A stop during the post removes the work for good.
		failover.removeForSession("s1");
		host.postNote.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finishNote = resolve;
				}),
		);
		const second = failover.waitFor(waitWork({ sessionId: "s2" }), {
			note: () => "waiting",
		});
		await vi.advanceTimersByTimeAsync(0);
		failover.removeForSession("s2");
		finishNote();
		await second;
		expect(store.listWaiting()).toEqual([]);
	});

	// ---- R14 ----------------------------------------------------------------
	it("R14: the result of a run Cyrus stopped itself is never a usage limit (agy and Claude)", async () => {
		const failover = build();
		const gemini: RunnerOrigin = {
			runnerType: "gemini",
			superseded: false,
			stopped: true,
		};
		const verdict = await failover.inspectMessage({
			sessionId: "s1",
			runner: "gemini",
			message: {
				type: "result",
				subtype: "error_during_execution",
				is_error: true,
				errors: ["agy exited: 429 RESOURCE_EXHAUSTED quota (last stderr line)"],
			},
			origin: gemini,
		});
		expect(verdict).toBe("forward");
		expect(store.isAvailable("gemini")).toBe(true);
		expect(host.suspendSession).not.toHaveBeenCalled();

		const claude: RunnerOrigin = {
			runnerType: "claude",
			superseded: false,
			stopped: true,
		};
		await failover.inspectMessage({
			sessionId: "s1",
			runner: "claude",
			message: {
				type: "result",
				subtype: "success",
				is_error: true,
				api_error: "usage_limit_reached",
				result: "You've hit your 5-hour limit · resets 3pm (UTC)",
			},
			origin: claude,
		});
		expect(store.isAvailable("claude")).toBe(true);
	});

	// ---- R15 ----------------------------------------------------------------
	it("R15: sessions failing at the same moment are one episode and step the backoff once; a run started after the mark expired steps it", async () => {
		const failover = build();
		const geminiError = {
			type: "result",
			subtype: "error_during_execution",
			is_error: true,
			errors: ["429 RESOURCE_EXHAUSTED"],
		};
		handoffCapable = false; // only the bookkeeping matters here
		const startedBefore = T0 - 60_000;
		for (let i = 0; i < 5; i++) {
			await failover.inspectMessage({
				sessionId: `g${i}`,
				runner: "gemini",
				message: geminiError,
				origin: {
					runnerType: "gemini",
					superseded: false,
					startedAt: startedBefore,
				},
			});
		}
		expect(store.backoffFailures("gemini")).toBe(1);
		expect(Date.parse(store.read().unavailable.gemini?.until ?? "")).toBe(
			T0 + 5 * 60_000,
		);

		// After the mark expired, a run that started afterwards hits it again.
		await advance(5 * 60_000 + MARGIN + 1_000);
		await failover.inspectMessage({
			sessionId: "g9",
			runner: "gemini",
			message: geminiError,
			origin: { runnerType: "gemini", superseded: false, startedAt: clock },
		});
		expect(store.backoffFailures("gemini")).toBe(2);
		expect(Date.parse(store.read().unavailable.gemini?.until ?? "")).toBe(
			clock + 10 * 60_000,
		);
	});

	// ---- R16 ----------------------------------------------------------------
	it("R16: a time with an unknown zone name is not read as UTC", () => {
		expect(
			parseResetTimeFromText(
				"You've hit your limit · resets 3pm (Mars/Olympus)",
				new Date(T0),
			),
		).toBeNull();
		expect(
			parseResetTimeFromText(
				"You've hit your limit · resets 3pm (UTC)",
				new Date(T0),
			)?.toISOString(),
		).toBe("2026-12-07T15:00:00.000Z");
	});

	describe("R16: operator test hook", () => {
		const hook = () => join(home, SIMULATE_LIMIT_FILE_NAME);
		const spec = { issue: "EM-1", runner: "claude", resetInSeconds: 300 };
		const consume = () =>
			consumeSimulatedLimit(home, "EM-1", "claude", logger, clock);

		it("ignores a file older than one hour", () => {
			writeFileSync(hook(), JSON.stringify(spec));
			const old = new Date(clock - 2 * 3600_000);
			utimesSync(hook(), old, old);
			expect(consume()).toBeNull();
			expect(existsSync(hook())).toBe(true); // left alone
			expect(consume()).toBeNull();
			expect(
				warn.mock.calls.filter((c) =>
					String(c[0]).includes("older than one hour"),
				),
			).toHaveLength(1); // warned once
		});

		it("caps resetInSeconds at 3600", () => {
			writeFileSync(
				hook(),
				JSON.stringify({ ...spec, resetInSeconds: 99_999_999 }),
			);
			const now = new Date(clock);
			utimesSync(hook(), now, now);
			expect(consume()?.resetInSeconds).toBe(3600);
		});

		it("moves a malformed file aside and warns once instead of on every tool result", () => {
			writeFileSync(hook(), "{oops");
			const now = new Date(clock);
			utimesSync(hook(), now, now);
			expect(consume()).toBeNull();
			expect(existsSync(hook())).toBe(false);
			expect(
				readdirSync(home).some((f) =>
					f.startsWith(`${SIMULATE_LIMIT_FILE_NAME}.rejected-`),
				),
			).toBe(true);
			expect(consume()).toBeNull();
			expect(
				warn.mock.calls.filter((c) =>
					String(c[0]).includes("could not be read"),
				),
			).toHaveLength(1);
		});

		it("never fires for a session that is not a Linear issue session", async () => {
			mkdirSync(home, { recursive: true });
			writeFileSync(hook(), JSON.stringify(spec));
			const now = new Date(clock);
			utimesSync(hook(), now, now);
			handoffCapable = false; // GitHub / chat / unknown
			const deliver = vi.fn(async () => {});
			await build().maybeSimulate({
				sessionId: "s1",
				runner: "claude",
				issueIdentifier: "EM-1",
				message: {
					type: "user",
					message: { content: [{ type: "tool_result" }] },
				},
				deliver,
			});
			expect(deliver).not.toHaveBeenCalled();
			expect(existsSync(hook())).toBe(true); // not consumed either
		});
	});

	it("keeps the state file readable after all of this (sanity)", () => {
		limitBoth();
		const raw = JSON.parse(
			readFileSync(join(home, AVAILABILITY_FILE_NAME), "utf8"),
		);
		expect(raw.version).toBe(1);
	});
});
