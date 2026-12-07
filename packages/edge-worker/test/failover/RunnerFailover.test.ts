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
	const logger = {
		debug: vi.fn(),
		info: vi.fn(),
		warn,
		error: vi.fn(),
	} as unknown as ILogger;
	return { logger, warn };
}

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
	const { logger, warn } = makeLogger();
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

	it("treats a broken file as available and warns", () => {
		writeFileSync(join(home, AVAILABILITY_FILE_NAME), "{not json");
		const store = make();
		expect(store.isAvailable("claude")).toBe(true);
		expect(warn).toHaveBeenCalledTimes(1);
		store.isAvailable("claude"); // no repeated warning for the same file
		expect(warn).toHaveBeenCalledTimes(1);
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

	const advance = async (ms: number) => {
		clock += ms;
		await vi.advanceTimersByTimeAsync(ms);
	};

	describe("handoff", () => {
		it("records the limit, supersedes the run, hands over once and swallows every limit message", async () => {
			const failover = build();
			const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
			const verdicts: string[] = [];
			for (const message of claudeLimitMessages()) {
				if (origin.superseded) {
					verdicts.push("dropped-by-caller");
					continue;
				}
				verdicts.push(
					await failover.inspectMessage({
						sessionId: "s1",
						runner: "claude",
						message,
						origin,
					}),
				);
			}
			// First message triggers the handoff; the caller drops the rest.
			expect(verdicts).toEqual([
				"swallow",
				"dropped-by-caller",
				"dropped-by-caller",
			]);
			expect(origin.superseded).toBe(true);
			expect(host.suspendSession).toHaveBeenCalledTimes(1);
			expect(host.resumeAfterLimit).toHaveBeenCalledTimes(1);
			expect(host.resumeAfterLimit).toHaveBeenCalledWith("s1");
			expect(host.postNote).not.toHaveBeenCalled(); // the note is posted by the resume path
			expect(store.isAvailable("claude")).toBe(false);
			expect(store.read().unavailable.claude?.until).toBe(
				new Date(RESET_SEC * 1000).toISOString(),
			);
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
				message: claudeLimitMessages()[0],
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
					message: claudeLimitMessages()[0],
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
				message: claudeLimitMessages()[0],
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
			payload: { hello: "world" },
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
					{ note },
				);
			});
			await advance(10 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(1);
			expect(store.listWaiting()).toHaveLength(1); // still waiting
			expect(host.postNote).toHaveBeenCalledTimes(1); // no second note
			await advance(20 * 60_000 + MARGIN);
			expect(host.startWaiting).toHaveBeenCalledTimes(2);
			expect(store.listWaiting()).toHaveLength(0);
		});

		it("re-arms from the state file after a restart", async () => {
			limitBoth();
			await build().waitFor(work(), {});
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
				message: claudeLimitMessages()[0],
				origin,
			});
			expect(host.postError).toHaveBeenCalledWith(
				"s1",
				expect.stringContaining("boom"),
			);
		});

		it("a failed start after the reset is reported on the issue", async () => {
			limitBoth();
			host.startWaiting.mockRejectedValueOnce(new Error("no worktree"));
			await build().waitFor(work(), {});
			await advance(10 * 60_000 + MARGIN);
			expect(host.postError).toHaveBeenCalledWith(
				"s1",
				expect.stringContaining("no worktree"),
			);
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
					if (!origin.superseded) {
						await failover.inspectMessage({
							sessionId: "s1",
							runner: "claude",
							message: m,
							origin,
						});
					}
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
