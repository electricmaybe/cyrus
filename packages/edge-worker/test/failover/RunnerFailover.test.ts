import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ILogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AVAILABILITY_FILE_NAME,
	RunnerAvailabilityStore,
	type WaitingWork,
} from "../../src/failover/RunnerAvailabilityStore.js";
import {
	type FailoverHost,
	RunnerFailover,
	type RunnerOrigin,
} from "../../src/failover/RunnerFailover.js";
import { SIMULATE_LIMIT_FILE_NAME } from "../../src/failover/simulatedLimit.js";

const T0 = Date.parse("2026-12-07T14:22:55Z");
const RESET_SEC = Math.floor(Date.parse("2026-12-07T15:00:00Z") / 1000);
const MARGIN = 120_000;

function makeLogger() {
	const warn = vi.fn();
	const error = vi.fn();
	const logger = {
		debug: vi.fn(),
		info: vi.fn(),
		warn,
		error,
	} as unknown as ILogger;
	return { logger, warn, error };
}

/** What a stored "start" entry must carry to validate on load. */
const startPayload = {
	agentSession: { id: "s1" },
	repositoryIds: ["repo-1"],
};

const claudeLimitMessages = (resetsAt = RESET_SEC) => [
	{
		type: "rate_limit_event",
		rate_limit_info: {
			status: "rejected",
			resetsAt,
			rateLimitType: "five_hour",
		},
	},
	{
		type: "assistant",
		message: {
			content: [
				{
					type: "text",
					text: "You've hit your 5-hour limit · resets 3pm (UTC)",
				},
			],
		},
		error: "rate_limit",
		api_error: "usage_limit_reached",
	},
	{
		type: "result",
		subtype: "success",
		is_error: true,
		api_error: "usage_limit_reached",
		result: "You've hit your 5-hour limit · resets 3pm (UTC)",
	},
];

describe("RunnerAvailabilityStore", () => {
	let home: string;
	let clock: number;
	const { logger, warn, error } = makeLogger();
	const make = () =>
		new RunnerAvailabilityStore({
			cyrusHome: home,
			logger,
			now: () => clock,
			marginMs: MARGIN,
		});

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "failover-store-"));
		clock = T0;
		warn.mockClear();
		error.mockClear();
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	it("is available with no file and does not warn", () => {
		expect(make().isAvailable("claude")).toBe(true);
		expect(warn).not.toHaveBeenCalled();
	});

	it("writes atomically (no temp file left) and survives a restart", () => {
		const until = new Date("2026-12-07T15:00:00Z");
		make().markUnavailable("claude", until, {
			reason: "test",
			limitName: "5-hour limit",
		});
		expect(readdirSync(home)).toEqual([AVAILABILITY_FILE_NAME]);
		const onDisk = JSON.parse(
			readFileSync(join(home, AVAILABILITY_FILE_NAME), "utf8"),
		);
		expect(onDisk.unavailable.claude.until).toBe(until.toISOString());

		const restarted = make(); // fresh instance = new process
		expect(restarted.isAvailable("claude")).toBe(false);
		expect(restarted.isAvailable("gemini")).toBe(true);
	});

	it("keeps the later time when a runner is limited again", () => {
		const store = make();
		store.markUnavailable("claude", new Date("2026-12-09T15:00:00Z"), {
			reason: "weekly",
		});
		store.markUnavailable("claude", new Date("2026-12-07T15:00:00Z"), {
			reason: "5h",
		});
		expect(store.read().unavailable.claude?.until).toBe(
			"2026-12-09T15:00:00.000Z",
		);
	});

	it("treats a file edited into a broken state as available and warns once; parked work stays in memory", () => {
		const store = make();
		store.addWaiting({
			id: "session:s1",
			kind: "resume",
			sessionId: "s1",
			noted: false,
			createdAt: new Date(T0).toISOString(),
			payload: {},
		});
		writeFileSync(join(home, AVAILABILITY_FILE_NAME), "{not json");
		expect(store.isAvailable("claude")).toBe(true);
		expect(warn).toHaveBeenCalledTimes(1);
		store.isAvailable("claude"); // no repeated warning for the same file
		expect(warn).toHaveBeenCalledTimes(1);
		expect(store.listWaiting()).toHaveLength(1);
	});

	// R9
	it("an unreadable file at boot is moved aside, named in an error, and the store starts clean", () => {
		writeFileSync(join(home, AVAILABILITY_FILE_NAME), "{not json");
		const store = make();
		expect(store.isAvailable("claude")).toBe(true);
		expect(store.listWaiting()).toEqual([]);
		const files = readdirSync(home);
		const aside = files.find((f) =>
			f.startsWith(`${AVAILABILITY_FILE_NAME}.broken-`),
		);
		expect(aside).toBeDefined();
		expect(readFileSync(join(home, aside as string), "utf8")).toBe("{not json");
		expect(error).toHaveBeenCalledTimes(1);
		expect(String(error.mock.calls[0]?.[0])).toContain(aside as string);
		// The next write does not overwrite the moved file.
		store.markUnavailable("claude", new Date(T0 + 10 * 60_000), {
			reason: "x",
		});
		expect(readFileSync(join(home, aside as string), "utf8")).toBe("{not json");
	});

	it("a file of another version is moved aside at boot", () => {
		writeFileSync(
			join(home, AVAILABILITY_FILE_NAME),
			JSON.stringify({ version: 2, unavailable: {}, waiting: [] }),
		);
		make().listWaiting();
		expect(readdirSync(home).some((f) => f.includes(".broken-"))).toBe(true);
		expect(error).toHaveBeenCalledTimes(1);
	});

	// R9: a write failure is logged once per failure state
	it("logs a write failure once, not on every read, and says when writing works again", () => {
		const blocker = join(home, "blocker");
		writeFileSync(blocker, "x"); // a file where the directory should be
		const failing = new RunnerAvailabilityStore({
			cyrusHome: join(blocker, "sub"),
			logger,
			now: () => clock,
			marginMs: MARGIN,
		});
		failing.markUnavailable("claude", new Date(T0 + 10 * 60_000), {
			reason: "x",
		});
		failing.addWaiting({
			id: "session:s1",
			kind: "resume",
			sessionId: "s1",
			noted: false,
			createdAt: new Date(T0).toISOString(),
			payload: {},
		});
		for (let i = 0; i < 5; i++) failing.isAvailable("claude"); // reads retry the heal
		expect(error).toHaveBeenCalledTimes(1);
	});

	// R6: validation on load
	it("drops stored entries that do not validate, and entries older than 8 days, with a warning", () => {
		const good = {
			id: "session:ok",
			kind: "resume",
			sessionId: "ok",
			noted: false,
			createdAt: new Date(T0 - 3600_000).toISOString(),
			payload: {},
		};
		writeFileSync(
			join(home, AVAILABILITY_FILE_NAME),
			JSON.stringify({
				version: 1,
				unavailable: {},
				waiting: [
					good,
					{ ...good, id: "weird-id", sessionId: "w1" }, // unknown id form
					{ ...good, id: "session:w2", sessionId: "w2", kind: "other" },
					{ ...good, id: "session:w3", sessionId: "w3", payload: undefined },
					{ id: "session:w4", kind: "start" }, // fields missing
					{
						...good,
						id: "session:w5",
						sessionId: "w5",
						kind: "start",
						payload: {}, // start without agentSession
					},
					{
						...good,
						id: "session:old",
						sessionId: "old",
						createdAt: new Date(T0 - 9 * 24 * 3600_000).toISOString(),
					},
				],
			}),
		);
		expect(
			make()
				.listWaiting()
				.map((w) => w.id),
		).toEqual(["session:ok"]);
		expect(warn.mock.calls.length).toBeGreaterThanOrEqual(6);
		expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain(
			"older than 8 days",
		);
	});

	// R16
	it("a reset time already in the past is raised to a 5-minute minimum", () => {
		const store = make();
		store.markUnavailable("claude", new Date(T0 - 3600_000), { reason: "x" });
		expect(Date.parse(store.read().unavailable.claude?.until ?? "")).toBe(
			T0 + 5 * 60_000,
		);
	});

	it("picks up hand edits and deletion without a restart", () => {
		const store = make();
		store.markUnavailable("claude", new Date("2026-12-07T15:00:00Z"), {
			reason: "x",
		});
		expect(store.isAvailable("claude")).toBe(false);

		// Operator clears the limit by editing the file...
		writeFileSync(
			join(home, AVAILABILITY_FILE_NAME),
			JSON.stringify({ version: 1, unavailable: {}, waiting: [] }, null, 4),
		);
		expect(store.isAvailable("claude")).toBe(true);

		// ...sets one by hand...
		writeFileSync(
			join(home, AVAILABILITY_FILE_NAME),
			`${JSON.stringify({
				version: 1,
				unavailable: {
					claude: {
						until: "2026-12-08T00:00:00Z",
						reason: "manual",
						recordedAt: "x",
					},
				},
				waiting: [],
			})} `,
		);
		expect(store.isAvailable("claude")).toBe(false);

		// ...and deletes it.
		rmSync(join(home, AVAILABILITY_FILE_NAME));
		expect(store.isAvailable("claude")).toBe(true);
	});

	it("is available again only after the reset plus the margin", () => {
		const store = make();
		store.markUnavailable("claude", new Date(T0 + 10 * 60_000), {
			reason: "x",
		});
		clock = T0 + 10 * 60_000 + MARGIN - 1;
		expect(store.isAvailable("claude")).toBe(false);
		clock = T0 + 10 * 60_000 + MARGIN;
		expect(store.isAvailable("claude")).toBe(true);
	});
});

describe("RunnerFailover", () => {
	let home: string;
	let clock: number;
	let store: RunnerAvailabilityStore;
	let host: { [K in keyof FailoverHost]: ReturnType<typeof vi.fn> };
	let enabled: boolean;
	let sessionInfo: ReturnType<FailoverHost["getSessionInfo"]>;
	const { logger, warn } = makeLogger();

	const build = () =>
		new RunnerFailover({
			store,
			host: host as unknown as FailoverHost,
			logger,
			cyrusHome: home,
			isEnabled: () => enabled,
			now: () => clock,
		});

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		clock = T0;
		enabled = true;
		home = mkdtempSync(join(tmpdir(), "failover-coord-"));
		store = new RunnerAvailabilityStore({
			cyrusHome: home,
			logger,
			now: () => clock,
			marginMs: MARGIN,
		});
		sessionInfo = {
			issueId: "issue-1",
			issueIdentifier: "EM-1",
			handoffCapable: true,
		};
		host = {
			getSessionInfo: vi.fn(() => sessionInfo),
			isStopRequested: vi.fn(() => false),
			endHandoff: vi.fn(),
			suspendSession: vi.fn(async () => {}),
			resumeAfterLimit: vi.fn(async () => {}),
			startWaiting: vi.fn(async () => {}),
			postNote: vi.fn(async () => {}),
			postError: vi.fn(async () => {}),
		};
		warn.mockClear();
	});
	afterEach(() => {
		vi.useRealTimers();
		rmSync(home, { recursive: true, force: true });
	});

	// Move now() and the fake timers together, in steps no longer than the
	// coordinator's 60 s wake check: if now() ran ahead of the timers by a whole
	// long advance, a timer armed for "1 ms from now()" would fire again for
	// every fake millisecond of the rest of that advance.
	const advance = async (ms: number) => {
		let left = ms;
		do {
			const step = Math.min(left, 60_000);
			clock += step;
			await vi.advanceTimersByTimeAsync(step);
			left -= step;
		} while (left > 0);
	};

	describe("handoff", () => {
		it("records the limit, supersedes the run, hands over once and swallows every limit message", async () => {
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			const verdicts: string[] = [];
			for (const message of claudeLimitMessages()) {
				verdicts.push(
					await failover.inspectMessage({
						sessionId: "s1",
						runner: "claude",
						message,
						origin,
					}),
				);
			}
			// The rejected event only carries the reset; the assistant message
			// triggers the handoff; the guard drops what the replaced run still emits.
			expect(verdicts).toEqual(["forward", "swallow", "swallow"]);
			expect(origin.superseded).toBe(true);
			expect(host.suspendSession).toHaveBeenCalledTimes(1);
			expect(host.resumeAfterLimit).toHaveBeenCalledTimes(1);
			expect(host.resumeAfterLimit).toHaveBeenCalledWith("s1");
			expect(host.postNote).not.toHaveBeenCalled(); // the note is posted by the resume path
			expect(store.isAvailable("claude")).toBe(false);
			expect(store.read().unavailable.claude?.until).toBe(
				new Date(RESET_SEC * 1000).toISOString(),
			);
			expect(host.endHandoff).toHaveBeenCalledWith("s1");
		});

		it("also hands over when only the result carries the limit", async () => {
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			const verdict = await failover.inspectMessage({
				sessionId: "s1",
				runner: "claude",
				message: claudeLimitMessages()[2],
				origin,
			});
			expect(verdict).toBe("swallow");
			expect(host.resumeAfterLimit).toHaveBeenCalledTimes(1);
		});

		it("forwards normal messages and warnings untouched", async () => {
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			for (const message of [
				{
					type: "rate_limit_event",
					rate_limit_info: { status: "allowed_warning", utilization: 0.99 },
				},
				{ type: "assistant", message: { content: [] } },
				{ type: "result", subtype: "success", is_error: false, result: "done" },
			]) {
				expect(
					await failover.inspectMessage({
						sessionId: "s1",
						runner: "claude",
						message,
						origin,
					}),
				).toBe("forward");
			}
			expect(origin.superseded).toBe(false);
			expect(store.isAvailable("claude")).toBe(true);
			expect(host.resumeAfterLimit).not.toHaveBeenCalled();
		});

		it("records the limit but leaves non-Linear sessions running as before", async () => {
			sessionInfo = { issueIdentifier: "PR-1", handoffCapable: false };
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			const verdict = await failover.inspectMessage({
				sessionId: "gh1",
				runner: "claude",
				message: claudeLimitMessages()[1],
				origin,
			});
			expect(verdict).toBe("forward");
			expect(origin.superseded).toBe(false);
			expect(host.resumeAfterLimit).not.toHaveBeenCalled();
			expect(store.isAvailable("claude")).toBe(false); // new sessions respect it
		});

		it("does nothing when the feature is off", async () => {
			enabled = false;
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			expect(
				await failover.inspectMessage({
					sessionId: "s1",
					runner: "claude",
					message: claudeLimitMessages()[1],
					origin,
				}),
			).toBe("forward");
			expect(store.isAvailable("claude")).toBe(true);
		});

		it("detects a Gemini limit, logs the raw error text, and ignores other Gemini failures", async () => {
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "gemini", superseded: false };
			const other = {
				type: "result",
				is_error: true,
				errors: ["Antigravity CLI exited with code 2: segfault"],
			};
			expect(
				await failover.inspectMessage({
					sessionId: "s1",
					runner: "gemini",
					message: other,
					origin,
				}),
			).toBe("forward");
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("Antigravity CLI exited with code 2: segfault"),
			);
			expect(store.isAvailable("gemini")).toBe(true);

			const limited = {
				type: "result",
				is_error: true,
				errors: [
					"Gemini CLI exited with code 1: 429 RESOURCE_EXHAUSTED retry in 10m",
				],
			};
			expect(
				await failover.inspectMessage({
					sessionId: "s1",
					runner: "gemini",
					message: limited,
					origin,
				}),
			).toBe("swallow");
			expect(store.isAvailable("gemini")).toBe(false);
			expect(store.read().unavailable.gemini?.until).toBe(
				new Date(T0 + 10 * 60_000).toISOString(),
			);
		});
	});

	describe("switch back", () => {
		it("makes Claude available at reset + margin, leaving Gemini state alone", async () => {
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			await failover.inspectMessage({
				sessionId: "s1",
				runner: "claude",
				message: claudeLimitMessages()[1],
				origin,
			});
			expect(failover.isUnavailable("claude")).toBe(true);
			clock = RESET_SEC * 1000 + MARGIN - 1;
			expect(failover.isUnavailable("claude")).toBe(true);
			clock = RESET_SEC * 1000 + MARGIN;
			expect(failover.isUnavailable("claude")).toBe(false);
			expect(host.startWaiting).not.toHaveBeenCalled(); // nothing in flight is touched
		});
	});

	describe("waiting list (both runners limited)", () => {
		const work = (over: Partial<WaitingWork> = {}) => ({
			kind: "start" as const,
			sessionId: "s1",
			issueId: "issue-1",
			issueIdentifier: "EM-1",
			payload: { ...startPayload },
			...over,
		});
		const limitBoth = () => {
			store.markUnavailable("claude", new Date(T0 + 30 * 60_000), {
				reason: "t",
			});
			store.markUnavailable("gemini", new Date(T0 + 10 * 60_000), {
				reason: "t",
			});
		};

		it("stores the work, posts one note, and starts it at the earlier reset + margin", async () => {
			limitBoth();
			const failover = build();
			const note = (wakeAt: number) =>
				`waiting until ${new Date(wakeAt).toISOString()}`;
			await failover.waitFor(work(), { note });
			expect(host.postNote).toHaveBeenCalledTimes(1);
			expect(host.postNote).toHaveBeenCalledWith(
				"s1",
				`waiting until ${new Date(T0 + 10 * 60_000 + MARGIN).toISOString()}`,
			);
			expect(store.listWaiting()).toHaveLength(1);

			await advance(10 * 60_000 + MARGIN - 1);
			expect(host.startWaiting).not.toHaveBeenCalled();
			await advance(1);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			expect(host.startWaiting.mock.calls[0]?.[0]).toMatchObject({
				sessionId: "s1",
			});
			expect(store.listWaiting()).toHaveLength(1); // until the runner has started
			failover.markStarted("s1");
			expect(store.listWaiting()).toHaveLength(0);
		});

		it("waits again without another note when the runner is limited again at wake-up", async () => {
			limitBoth();
			const failover = build();
			const note = vi.fn(() => "waiting");
			await failover.waitFor(work(), { note });
			host.startWaiting.mockImplementationOnce(async (w: WaitingWork) => {
				// The start path finds the runner limited again and parks the work again.
				store.markUnavailable("gemini", new Date(clock + 20 * 60_000), {
					reason: "again",
				});
				await failover.waitFor(
					{ kind: w.kind, sessionId: w.sessionId, payload: w.payload },
					{ note, fromWake: true },
				);
			});
			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			expect(store.listWaiting()).toHaveLength(1); // still waiting
			expect(host.postNote).toHaveBeenCalledTimes(1); // no second note
			await advance(20 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(2);
			failover.markStarted("s1");
			expect(store.listWaiting()).toHaveLength(0);
		});

		it("re-arms from the state file after a restart", async () => {
			limitBoth();
			const first = build();
			await first.waitFor(work(), {});
			first.dispose(); // the old process is gone
			// New process: same files, new coordinator.
			const restartedStore = new RunnerAvailabilityStore({
				cyrusHome: home,
				logger,
				now: () => clock,
				marginMs: MARGIN,
			});
			store = restartedStore;
			const restarted = build();
			restarted.arm();
			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
		});

		it("starts work whose time has already passed at once on startup", async () => {
			limitBoth();
			await build().waitFor(work(), {});
			clock = T0 + 3 * 3600_000; // process was down for hours
			vi.setSystemTime(clock);
			const restarted = build();
			restarted.arm();
			await vi.advanceTimersByTimeAsync(0);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
		});

		it("work pinned to a runner waits for that runner even if the other is free", async () => {
			store.markUnavailable("claude", new Date(T0 + 30 * 60_000), {
				reason: "t",
			});
			const failover = build();
			await failover.waitFor(work({ requiredRunner: "claude" }), {});
			await advance(10 * 60_000);
			expect(host.startWaiting).not.toHaveBeenCalled();
			await advance(20 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
		});

		it("a stop signal removes the work", async () => {
			limitBoth();
			const failover = build();
			await failover.waitFor(work(), {});
			failover.removeForSession("s1");
			expect(store.listWaiting()).toHaveLength(0);
			await advance(60 * 60_000);
			expect(host.startWaiting).not.toHaveBeenCalled();
		});

		it("unassignment or a closed issue removes the work", async () => {
			limitBoth();
			const failover = build();
			await failover.waitFor(work(), {});
			await failover.waitFor(
				work({ sessionId: "s2", issueId: "issue-2", issueIdentifier: "EM-2" }),
				{},
			);
			failover.removeForIssue("issue-1");
			failover.removeForIssue("nope", "EM-2");
			expect(store.listWaiting()).toHaveLength(0);
			await advance(60 * 60_000);
			expect(host.startWaiting).not.toHaveBeenCalled();
		});

		it("a failed hand-over is reported on the issue, not swallowed", async () => {
			host.resumeAfterLimit.mockRejectedValueOnce(new Error("boom"));
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			await failover.inspectMessage({
				sessionId: "s1",
				runner: "claude",
				message: claudeLimitMessages()[1],
				origin,
			});
			expect(host.postError).toHaveBeenCalledWith(
				"s1",
				expect.stringContaining("boom"),
			);
		});

		it("a failed start is retried after 1, 5 and 15 minutes with the entry stored meanwhile, then reported once", async () => {
			limitBoth();
			host.startWaiting.mockRejectedValue(new Error("no worktree"));
			await build().waitFor(work(), { note: () => "waiting" });
			expect(store.hasNoted("s1")).toBe(true);
			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			expect(store.listWaiting()).toHaveLength(1); // not dropped by one failure
			expect(host.postError).not.toHaveBeenCalled();
			await advance(60_000);
			expect(host.startWaiting).toHaveBeenCalledTimes(2);
			await advance(5 * 60_000 - 1);
			expect(host.startWaiting).toHaveBeenCalledTimes(2);
			await advance(1);
			expect(host.startWaiting).toHaveBeenCalledTimes(3);
			expect(store.listWaiting()).toHaveLength(1);
			await advance(15 * 60_000);
			expect(host.startWaiting).toHaveBeenCalledTimes(4);
			expect(host.postError).toHaveBeenCalledTimes(1);
			expect(host.postError).toHaveBeenCalledWith(
				"s1",
				expect.stringContaining("no worktree"),
			);
			expect(store.listWaiting()).toHaveLength(0);
			expect(store.hasNoted("s1")).toBe(false); // R16
		});

		it("one failed start does not drop the work: a later try succeeds", async () => {
			limitBoth();
			host.startWaiting.mockRejectedValueOnce(new Error("linear down"));
			await build().waitFor(work(), {});
			await advance(10 * 60_000 + MARGIN);
			expect(store.listWaiting()).toHaveLength(1);
			await advance(60_000);
			expect(host.startWaiting).toHaveBeenCalledTimes(2);
			expect(host.postError).not.toHaveBeenCalled();
		});

		it("a start that outlives the time limit and then returns dropped removes the entry", async () => {
			limitBoth();
			let finish: (r: unknown) => void = () => {};
			host.startWaiting.mockImplementationOnce(
				() => new Promise((resolve) => (finish = resolve)),
			);
			const failover = build();
			await failover.waitFor(work(), { note: () => "waiting" });
			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			await advance(10 * 60_000); // the start timed out
			expect(failover.isStarting("s1")).toBe(true);
			expect(store.listWaiting()).toHaveLength(1);
			finish("dropped");
			await vi.advanceTimersByTimeAsync(0);
			expect(failover.isStarting("s1")).toBe(false);
			expect(store.listWaiting()).toHaveLength(0);
			expect(store.hasNoted("s1")).toBe(false);
		});

		it("a start that outlives the time limit and then parks the work again is started again at the next reset", async () => {
			limitBoth();
			let finish: (r: unknown) => void = () => {};
			host.startWaiting.mockImplementationOnce(
				() => new Promise((resolve) => (finish = resolve)),
			);
			const failover = build();
			await failover.waitFor(work(), { note: () => "waiting" });
			await advance(10 * 60_000 + MARGIN);
			await advance(10 * 60_000); // the start timed out
			// Late: the start finds the runners limited again and parks the work.
			store.markUnavailable("claude", new Date(clock + 20 * 60_000), {
				reason: "again",
			});
			store.markUnavailable("gemini", new Date(clock + 20 * 60_000), {
				reason: "again",
			});
			await failover.waitFor(
				{ kind: "start", sessionId: "s1", payload: { ...startPayload } },
				{ note: () => "waiting", fromWake: true },
			);
			finish(undefined);
			await vi.advanceTimersByTimeAsync(0);
			expect(failover.isStarting("s1")).toBe(false);
			expect(store.listWaiting()).toHaveLength(1);
			expect(host.postNote).toHaveBeenCalledTimes(1); // no second note
			await advance(20 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(2);
			// The next start is a normal one: its first message removes the entry.
			failover.markStarted("s1");
			expect(store.listWaiting()).toHaveLength(0);
		});
	});

	describe("review fixes", () => {
		const origin = (): RunnerOrigin => ({
			runnerType: "claude",
			superseded: false,
		});
		const inspect = (
			failover: RunnerFailover,
			message: unknown,
			o: RunnerOrigin,
			runner: "claude" | "gemini" = "claude",
		) =>
			failover.inspectMessage({ sessionId: "s1", runner, message, origin: o });
		const waitWork = (over: Record<string, unknown> = {}) => ({
			kind: "resume" as const,
			sessionId: "s1",
			issueId: "issue-1",
			issueIdentifier: "EM-1",
			payload: { promptBody: "first" },
			...over,
		});
		const limitBoth = () => {
			store.markUnavailable("claude", new Date(T0 + 30 * 60_000), {
				reason: "t",
			});
			store.markUnavailable("gemini", new Date(T0 + 10 * 60_000), {
				reason: "t",
			});
		};

		// 1
		it("a rejected rate_limit_event alone (extra usage still serving) starts no handoff and marks nothing", async () => {
			const failover = build();
			const o = origin();
			const verdict = await inspect(
				failover,
				{
					type: "rate_limit_event",
					rate_limit_info: {
						status: "rejected",
						resetsAt: RESET_SEC,
						rateLimitType: "five_hour",
						isUsingOverage: true,
						overageStatus: "allowed",
					},
				},
				o,
			);
			expect(verdict).toBe("forward");
			expect(o.superseded).toBe(false);
			expect(store.isAvailable("claude")).toBe(true);
			expect(host.suspendSession).not.toHaveBeenCalled();
			expect(host.resumeAfterLimit).not.toHaveBeenCalled();
		});

		it("the rejected event only supplies the reset (latest rejected window) for the limit message that follows", async () => {
			const failover = build();
			const o = origin();
			const weekly = RESET_SEC + 2 * 86400;
			await inspect(
				failover,
				{
					type: "rate_limit_event",
					rate_limit_info: {
						status: "rejected",
						resetsAt: RESET_SEC,
						unifiedWindows: {
							five_hour: { status: "rejected", resetsAt: RESET_SEC },
							seven_day: { status: "rejected", resetsAt: weekly },
						},
					},
				},
				o,
			);
			// The limit message itself names only the 5-hour reset.
			await inspect(failover, claudeLimitMessages()[1], o);
			expect(store.read().unavailable.claude?.until).toBe(
				new Date(weekly * 1000).toISOString(),
			);
			expect(host.resumeAfterLimit).toHaveBeenCalledTimes(1);
		});

		// 2 (the stop flag is read from the host)
		it("a stop request means no limit detection (Claude or Gemini)", async () => {
			host.isStopRequested.mockReturnValue(true);
			const failover = build();
			expect(await inspect(failover, claudeLimitMessages()[1], origin())).toBe(
				"forward",
			);
			expect(
				await inspect(
					failover,
					{
						type: "result",
						is_error: true,
						errors: ["Gemini CLI exited with code 1: 429 Too Many Requests"],
					},
					{ runnerType: "gemini", superseded: false },
					"gemini",
				),
			).toBe("forward");
			expect(store.isAvailable("claude")).toBe(true);
			expect(store.isAvailable("gemini")).toBe(true);
			expect(host.resumeAfterLimit).not.toHaveBeenCalled();
		});

		// 4
		it("keeps one entry per session: prompts that arrive while it waits are kept, one runner starts", async () => {
			limitBoth();
			const failover = build();
			await failover.waitFor(
				waitWork({ kind: "start", payload: { agentSession: { id: "s1" } } }),
				{ note: () => "waiting" },
			);
			await failover.waitFor(waitWork({ payload: { promptBody: "second" } }), {
				note: () => "waiting",
			});
			expect(failover.appendFollowUp("s1", { promptBody: "third" })).toBe(true);
			const waiting = store.listWaiting();
			expect(waiting).toHaveLength(1);
			expect(waiting[0]?.kind).toBe("start");
			expect(waiting[0]?.payload.followUps).toEqual([
				{
					promptBody: "second",
					attachmentManifest: undefined,
					commentAuthor: undefined,
					commentTimestamp: undefined,
				},
				{ promptBody: "third" },
			]);
			expect(host.postNote).toHaveBeenCalledTimes(1);

			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
		});

		// 5a
		it("keeps the work stored until the runner has really started (restart while it starts)", async () => {
			limitBoth();
			host.startWaiting.mockImplementation(() => new Promise(() => {})); // slot wait
			const failover = build();
			await failover.waitFor(waitWork(), {});
			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			expect(store.listWaiting()).toHaveLength(1); // still stored
			expect(failover.hasWaiting("s1")).toBe(false); // but not "parked" now

			// A restart now finds it again.
			const reopen = () =>
				new RunnerAvailabilityStore({
					cyrusHome: home,
					logger,
					now: () => clock,
					marginMs: MARGIN,
				});
			expect(reopen().listWaiting()).toHaveLength(1);

			// First message of the new run: really started, no longer stored.
			failover.markStarted("s1");
			expect(reopen().listWaiting()).toHaveLength(0);
		});

		// 5b
		it("parked work survives deleting or breaking the state file", async () => {
			limitBoth();
			const failover = build();
			await failover.waitFor(waitWork(), {});
			const file = join(home, AVAILABILITY_FILE_NAME);

			rmSync(file); // operator deletes the file to clear the limits
			expect(store.isAvailable("claude")).toBe(true); // limits are gone
			expect(store.listWaiting()).toHaveLength(1); // work is not
			expect(existsSync(file)).toBe(true); // and written back
			expect(JSON.parse(readFileSync(file, "utf8")).waiting).toHaveLength(1);

			writeFileSync(file, "{broken edit");
			expect(store.listWaiting()).toHaveLength(1);
			await failover.waitFor(waitWork({ sessionId: "s2" }), {}); // next write
			expect(JSON.parse(readFileSync(file, "utf8")).waiting).toHaveLength(2);
		});

		// 5c
		it("notices a limit removed by hand and starts the parked work within a minute", async () => {
			limitBoth();
			const failover = build();
			await failover.waitFor(waitWork(), {});
			await advance(2 * 60_000);
			expect(host.startWaiting).not.toHaveBeenCalled();
			const file = join(home, AVAILABILITY_FILE_NAME);
			const state = JSON.parse(readFileSync(file, "utf8"));
			state.unavailable = {}; // the operator clears the limits
			writeFileSync(file, JSON.stringify(state));
			await advance(60_000);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
		});

		// 6 + R16: a stale structured reset does not override a readable text time
		it("a reset time that already passed (stale structured hint) does not override the time in the text", async () => {
			const failover = build();
			const o = origin();
			await inspect(failover, claudeLimitMessages(RESET_SEC - 3600)[0], o);
			await inspect(
				failover,
				{
					...claudeLimitMessages()[1],
					api_error_params: {
						rate_limit_info: { resetsAt: RESET_SEC - 3600 },
					},
				},
				o,
			);
			expect(failover.isUnavailable("claude")).toBe(true);
			expect(Date.parse(store.read().unavailable.claude?.until ?? "")).toBe(
				RESET_SEC * 1000, // "resets 3pm (UTC)"
			);
		});

		// 8
		it("a state file that cannot be written does not stop the handoff; the limit holds from memory", async () => {
			const blocker = join(home, "blocker");
			writeFileSync(blocker, "x"); // a file where the directory should be
			store = new RunnerAvailabilityStore({
				cyrusHome: join(blocker, "sub"),
				logger,
				now: () => clock,
				marginMs: MARGIN,
			});
			const failover = build();
			const o = origin();
			await inspect(failover, claudeLimitMessages()[1], o);
			expect(host.resumeAfterLimit).toHaveBeenCalledTimes(1);
			expect(o.superseded).toBe(true);
			expect(failover.isUnavailable("claude")).toBe(true); // from memory
			expect(logger.error).toHaveBeenCalled();
		});

		it("a throw while waking does not stop the timer", async () => {
			limitBoth();
			const failover = build();
			await failover.waitFor(waitWork(), {});
			const spy = vi.spyOn(store, "listWaiting").mockImplementationOnce(() => {
				throw new Error("disk");
			});
			await advance(60_000);
			spy.mockRestore();
			await advance(12 * 60_000);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
		});

		// 10
		it("the note is scoped to one wait: a run that ends without a limit ends the wait, a later wait notes again", async () => {
			limitBoth();
			const failover = build();
			await failover.waitFor(waitWork(), { note: () => "wait one" });
			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			failover.markStarted("s1");
			expect(store.listWaiting()).toHaveLength(0);

			// The run hit the limit again and the work is parked again: same wait.
			limitBoth();
			await failover.waitFor(waitWork(), { note: () => "wait one again" });
			expect(host.postNote).toHaveBeenCalledTimes(1);

			// The work runs to the end without a limit: the wait is over.
			failover.removeForSession("s1");
			await inspect(
				failover,
				{ type: "result", subtype: "success", is_error: false },
				origin(),
			);
			limitBoth();
			await failover.waitFor(waitWork(), { note: () => "wait two" });
			expect(host.postNote.mock.calls.map((c) => c[1])).toEqual([
				"wait one",
				"wait two",
			]);
		});

		// A: the slot queue
		it("stores a session queued for a slot in queue order, and a restart starts the slot queue and the limit-parked work once, in the stored order", async () => {
			limitBoth();
			const first = build();
			first.journalQueuedStart({
				kind: "start",
				sessionId: "q1",
				payload: { ...startPayload, n: 1 },
			});
			await first.waitFor(waitWork({ sessionId: "p1" }), {});
			first.journalQueuedStart({
				kind: "resume",
				sessionId: "q2",
				payload: { n: 2 },
			});
			// One entry per session.
			first.journalQueuedStart({
				kind: "start",
				sessionId: "q1",
				payload: { ...startPayload, n: 99 },
			});
			expect(store.listWaiting().map((w) => w.sessionId)).toEqual([
				"q1",
				"p1",
				"q2",
			]);
			first.dispose(); // the old process is gone

			// New process, later, with no limit left.
			clock = T0 + 3 * 3600_000;
			vi.setSystemTime(clock);
			store = new RunnerAvailabilityStore({
				cyrusHome: home,
				logger,
				now: () => clock,
				marginMs: MARGIN,
			});
			const restarted = build();
			restarted.arm();
			await vi.advanceTimersByTimeAsync(0);
			expect(host.startWaiting.mock.calls.map((c) => c[0].sessionId)).toEqual([
				"q1",
				"p1",
				"q2",
			]);
			expect(host.startWaiting.mock.calls[0]?.[0].payload).toEqual({
				...startPayload,
				n: 1,
			});
			// Started once: nothing starts them a second time.
			await advance(5 * 60_000);
			expect(host.startWaiting).toHaveBeenCalledTimes(3);
			// Still stored until each runner has really started.
			expect(store.listWaiting()).toHaveLength(3);
			for (const id of ["q1", "p1", "q2"]) restarted.markStarted(id);
			expect(store.listWaiting()).toHaveLength(0);
		});

		it("a stop removes a slot-queued entry", async () => {
			const failover = build();
			failover.journalQueuedStart({
				kind: "start",
				sessionId: "q1",
				payload: {},
			});
			failover.removeForSession("q1");
			expect(store.listWaiting()).toHaveLength(0);
		});

		it("a restored slot-queue entry (including an older file with noted: true) parks with one waiting note when both runners are limited", async () => {
			// Simulate an entry written by an earlier version (slotQueued: true, noted: true).
			store.addWaiting({
				id: "session:q1",
				kind: "resume",
				sessionId: "q1",
				noted: true,
				slotQueued: true,
				createdAt: new Date(clock).toISOString(),
				payload: { promptBody: "continue" },
			});
			limitBoth();
			const failover = build();
			host.startWaiting.mockImplementationOnce(async () => {
				await failover.waitFor(
					{
						kind: "resume",
						sessionId: "q1",
						payload: { promptBody: "continue" },
					},
					{ fromWake: true, note: () => "both limited" },
				);
			});
			failover.arm();
			await vi.advanceTimersByTimeAsync(0);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			expect(host.postNote).toHaveBeenCalledTimes(1);
			expect(host.postNote).toHaveBeenCalledWith("q1", "both limited");
			expect(store.hasNoted("q1")).toBe(true);
			expect(store.listWaiting()[0]).toMatchObject({
				id: "session:q1",
				slotQueued: false,
				noted: true,
			});

			// Now parked by the limit: does not spin before the reset, wakes once after.
			await advance(5 * 60_000);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			await advance(5 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(2);
			expect(host.postNote).toHaveBeenCalledTimes(1);
		});

		// D: Gemini detection
		const geminiFailure = (text: string) => ({
			type: "result",
			is_error: true,
			errors: [text],
		});
		const gemini = (): RunnerOrigin => ({
			runnerType: "gemini",
			superseded: false,
		});

		it("any 429 or quota error of the runner is a limit; the same words in assistant text or tool output are not", async () => {
			const failover = build();
			for (const text of ["Antigravity CLI exited with code 1: 429", "quota"]) {
				store.resetBackoff("gemini");
				rmSync(join(home, AVAILABILITY_FILE_NAME), { force: true });
				expect(
					await inspect(failover, geminiFailure(text), gemini(), "gemini"),
				).toBe("swallow");
				expect(store.isAvailable("gemini")).toBe(false);
			}
			rmSync(join(home, AVAILABILITY_FILE_NAME), { force: true });
			for (const message of [
				{
					type: "assistant",
					message: {
						content: [
							{
								type: "text",
								text: "I fixed the 429 handling and the quota check",
							},
						],
					},
				},
				{
					type: "user",
					message: {
						content: [
							{
								type: "tool_result",
								tool_use_id: "t",
								content: "HTTP 429 quota exceeded",
							},
						],
					},
				},
			]) {
				expect(await inspect(failover, message, gemini(), "gemini")).toBe(
					"forward",
				);
			}
			expect(store.isAvailable("gemini")).toBe(true);
		});

		it("logs the raw failure text at warn level", async () => {
			await inspect(
				build(),
				geminiFailure("agy: something odd 429"),
				gemini(),
				"gemini",
			);
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("agy: something odd 429"),
			);
		});

		it("uses a reset time that can be read, with no backoff step", async () => {
			const failover = build();
			await inspect(
				failover,
				geminiFailure("429 RESOURCE_EXHAUSTED. Please retry in 37m"),
				gemini(),
				"gemini",
			);
			expect(Date.parse(store.read().unavailable.gemini?.until ?? "")).toBe(
				T0 + 37 * 60_000,
			);
			expect(store.backoffFailures("gemini")).toBe(0);
		});

		it("without a readable reset the retry backs off 5, 10, 20, 40, 60, 60 minutes", async () => {
			const failover = build();
			const waits: number[] = [];
			for (let i = 0; i < 6; i++) {
				await inspect(
					failover,
					geminiFailure("429 Too Many Requests"),
					gemini(),
					"gemini",
				);
				waits.push(
					(Date.parse(store.read().unavailable.gemini?.until ?? "") - clock) /
						60_000,
				);
				clock += 24 * 3600_000; // long enough for the limit to be over
			}
			expect(waits).toEqual([5, 10, 20, 40, 60, 60]);
		});

		it("a Gemini run that ends without a limit resets the backoff, and the backoff survives a restart", async () => {
			const failover = build();
			await inspect(failover, geminiFailure("429"), gemini(), "gemini");
			clock += 3600_000;
			await inspect(failover, geminiFailure("429"), gemini(), "gemini");
			expect(store.backoffFailures("gemini")).toBe(2);

			// Restart: same files, new objects.
			store = new RunnerAvailabilityStore({
				cyrusHome: home,
				logger,
				now: () => clock,
				marginMs: MARGIN,
			});
			expect(store.backoffFailures("gemini")).toBe(2);
			const restarted = build();
			clock += 3600_000;
			await inspect(restarted, geminiFailure("429"), gemini(), "gemini");
			expect(
				(Date.parse(store.read().unavailable.gemini?.until ?? "") - clock) /
					60_000,
			).toBe(20);

			// A clean run resets it.
			await inspect(
				restarted,
				{ type: "result", subtype: "success", is_error: false },
				gemini(),
				"gemini",
			);
			expect(store.backoffFailures("gemini")).toBe(0);
			clock += 3600_000;
			await inspect(restarted, geminiFailure("429"), gemini(), "gemini");
			expect(
				(Date.parse(store.read().unavailable.gemini?.until ?? "") - clock) /
					60_000,
			).toBe(5);
		});
	});

	describe("operator test hook", () => {
		const toolResult = {
			type: "user",
			message: {
				content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
			},
		};
		const hookFile = () => join(home, SIMULATE_LIMIT_FILE_NAME);
		const run = async (runner: "claude" | "gemini" = "claude") => {
			const failover = build();
			const delivered: unknown[] = [];
			await failover.maybeSimulate({
				sessionId: "s1",
				runner,
				issueIdentifier: "EM-1234",
				message: toolResult,
				deliver: async (m) => {
					delivered.push(m);
				},
			});
			return delivered;
		};

		it("after the first tool result delivers the real message sequence and is consumed", async () => {
			writeFileSync(
				hookFile(),
				JSON.stringify({
					issue: "EM-1234",
					runner: "claude",
					type: "five_hour",
					resetInSeconds: 300,
				}),
			);
			const delivered = await run();
			expect(delivered.map((m) => (m as { type: string }).type)).toEqual([
				"rate_limit_event",
				"assistant",
				"result",
			]);
			expect(existsSync(hookFile())).toBe(false);
			expect(await run()).toEqual([]); // one-shot
		});

		it("goes through the same detection entry point, with reset = now + resetInSeconds", async () => {
			writeFileSync(
				hookFile(),
				JSON.stringify({
					issue: "EM-1234",
					runner: "claude",
					type: "five_hour",
					resetInSeconds: 300,
				}),
			);
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			await failover.maybeSimulate({
				sessionId: "s1",
				runner: "claude",
				issueIdentifier: "EM-1234",
				message: toolResult,
				deliver: async (m) => {
					await failover.inspectMessage({
						sessionId: "s1",
						runner: "claude",
						message: m,
						origin,
					});
				},
			});
			expect(host.resumeAfterLimit).toHaveBeenCalledTimes(1);
			const until = Date.parse(store.read().unavailable.claude?.until ?? "");
			expect(until).toBe(Math.floor((T0 + 300_000) / 1000) * 1000);
		});

		it("supports the gemini runner so the both-limited path can be exercised", async () => {
			writeFileSync(
				hookFile(),
				JSON.stringify({
					issue: "EM-1234",
					runner: "gemini",
					type: "five_hour",
					resetInSeconds: 600,
				}),
			);
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "gemini", superseded: false };
			await failover.maybeSimulate({
				sessionId: "s1",
				runner: "gemini",
				issueIdentifier: "EM-1234",
				message: toolResult,
				deliver: async (m) => {
					await failover.inspectMessage({
						sessionId: "s1",
						runner: "gemini",
						message: m,
						origin,
					});
				},
			});
			expect(store.isAvailable("gemini")).toBe(false);
			expect(host.resumeAfterLimit).toHaveBeenCalledTimes(1);
		});

		it("ignores other issues, other runners and non-tool-result messages (file kept)", async () => {
			writeFileSync(
				hookFile(),
				JSON.stringify({
					issue: "EM-9999",
					runner: "claude",
					type: "five_hour",
					resetInSeconds: 300,
				}),
			);
			expect(await run()).toEqual([]);
			writeFileSync(
				hookFile(),
				JSON.stringify({
					issue: "EM-1234",
					runner: "gemini",
					type: "five_hour",
					resetInSeconds: 300,
				}),
			);
			expect(await run("claude")).toEqual([]);
			expect(existsSync(hookFile())).toBe(true);
			const failover = build();
			const delivered: unknown[] = [];
			await failover.maybeSimulate({
				sessionId: "s1",
				runner: "gemini",
				issueIdentifier: "EM-1234",
				message: { type: "assistant", message: { content: [] } },
				deliver: async (m) => {
					delivered.push(m);
				},
			});
			expect(delivered).toEqual([]);
			expect(existsSync(hookFile())).toBe(true);
		});

		it("ignores a malformed hook file", async () => {
			mkdirSync(home, { recursive: true });
			writeFileSync(hookFile(), "{oops");
			expect(await run()).toEqual([]);
		});
	});
});
