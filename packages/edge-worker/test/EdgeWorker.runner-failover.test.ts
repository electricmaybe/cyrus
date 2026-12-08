import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { LinearClient } from "@linear/sdk";
import { ClaudeRunner } from "cyrus-claude-runner";
import { CodexRunner } from "cyrus-codex-runner";
import { CursorRunner } from "cyrus-cursor-runner";
import { GeminiRunner } from "cyrus-gemini-runner";
import { LinearEventTransport } from "cyrus-linear-event-transport";
import { OpenCodeRunner } from "cyrus-opencode-runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager.js";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { AVAILABILITY_FILE_NAME } from "../src/failover/RunnerAvailabilityStore.js";
import type { RunnerOrigin } from "../src/failover/RunnerFailover.js";
import { SessionSemaphore } from "../src/RunnerConcurrency.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";
import { TEST_CYRUS_HOME } from "./test-dirs.js";

vi.mock("fs/promises", () => ({
	readFile: vi.fn().mockResolvedValue(""),
	writeFile: vi.fn(),
	mkdir: vi.fn(),
	rename: vi.fn(),
}));
vi.mock("cyrus-claude-runner");
vi.mock("cyrus-codex-runner");
vi.mock("cyrus-cursor-runner");
vi.mock("cyrus-gemini-runner");
vi.mock("cyrus-opencode-runner");
vi.mock("cyrus-linear-event-transport");
vi.mock("@linear/sdk");
vi.mock("../src/SharedApplicationServer.js");
vi.mock("../src/AgentSessionManager.js");
vi.mock("cyrus-core", async (importOriginal) => {
	const actual = (await importOriginal()) as any;
	return {
		...actual,
		PersistenceManager: vi.fn().mockImplementation(function () {
			return {
				loadEdgeWorkerState: vi.fn().mockResolvedValue(null),
				saveEdgeWorkerState: vi.fn().mockResolvedValue(undefined),
			};
		}),
	};
});
vi.mock("file-type");

const RESET_SEC = Math.floor(Date.parse("2026-12-07T15:00:00Z") / 1000);
const LIMIT_TEXT = "You've hit your 5-hour limit · resets 3pm (UTC)";
const limitMessages = [
	{
		type: "rate_limit_event",
		rate_limit_info: {
			status: "rejected",
			resetsAt: RESET_SEC,
			rateLimitType: "five_hour",
			unifiedWindows: {
				five_hour: { status: "rejected", resetsAt: RESET_SEC },
				seven_day: { status: "allowed", resetsAt: RESET_SEC + 100000 },
			},
		},
	},
	{
		type: "assistant",
		message: { content: [{ type: "text", text: LIMIT_TEXT }] },
		error: "rate_limit",
		api_error: "usage_limit_reached",
		api_error_params: { rate_limit_info: { resetsAt: RESET_SEC } },
	},
	{
		type: "result",
		subtype: "success",
		is_error: true,
		api_error: "usage_limit_reached",
		result: LIMIT_TEXT,
	},
];

describe("EdgeWorker - Claude usage-limit failover", () => {
	const repo: RepositoryConfig = {
		id: "test-repo",
		name: "Test Repo",
		repositoryPath: "/test/repo",
		workspaceBaseDir: "/test/workspaces",
		baseBranch: "main",
		linearWorkspaceId: "test-workspace",
		isActive: true,
		allowedTools: ["Read"],
	};
	const savedEnv: Record<string, string | undefined> = {};
	let worker: any;
	let issueState: { type: string } | undefined;
	let issueDelegate: string | undefined;
	let manager: any;
	let session: any;
	let claudeRunner: any;
	let geminiRunner: any;
	let geminiConfigs: any[];
	let claudeConfigs: any[];

	let wireWorker: (w: any) => any;
	let restartWorker: () => any;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-07T14:22:55Z"));
		for (const k of [
			"CYRUS_GEMINI_PATH",
			"CLAUDE_CODE_OAUTH_TOKEN",
			"CYRUS_RUNNER_FAILOVER",
			"GEMINI_API_KEY",
			"OPENAI_API_KEY",
			"CURSOR_API_KEY",
			"ANTHROPIC_API_KEY",
		]) {
			savedEnv[k] = process.env[k];
			delete process.env[k];
		}
		process.env.CYRUS_GEMINI_PATH = "agy";
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "x";
		rmSync(join(TEST_CYRUS_HOME, AVAILABILITY_FILE_NAME), { force: true });
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		geminiConfigs = [];
		claudeConfigs = [];
		claudeRunner = {
			supportsStreamingInput: true,
			start: vi.fn().mockResolvedValue({ sessionId: "c" }),
			startStreaming: vi.fn().mockResolvedValue({ sessionId: "c" }),
			stop: vi.fn(),
			addStreamMessage: vi.fn(),
			isRunning: vi.fn().mockReturnValue(false),
		};
		geminiRunner = {
			supportsStreamingInput: false,
			start: vi.fn().mockResolvedValue({ sessionId: "g" }),
			stop: vi.fn(),
			isRunning: vi.fn().mockReturnValue(false),
		};
		vi.mocked(ClaudeRunner).mockImplementation(function (c: any) {
			claudeConfigs.push(c);
			return claudeRunner;
		});
		vi.mocked(GeminiRunner).mockImplementation(function (c: any) {
			geminiConfigs.push(c);
			return geminiRunner;
		});
		for (const R of [CodexRunner, CursorRunner, OpenCodeRunner]) {
			vi.mocked(R).mockImplementation(function () {
				return {} as any;
			});
		}
		vi.mocked(LinearClient).mockImplementation(function () {
			return {} as any;
		});
		vi.mocked(SharedApplicationServer).mockImplementation(function () {
			return {
				start: vi.fn(),
				stop: vi.fn(),
				getFastifyInstance: vi.fn().mockReturnValue({ post: vi.fn() }),
				getWebhookUrl: vi.fn(),
				registerOAuthCallbackHandler: vi.fn(),
			};
		} as any);
		vi.mocked(LinearEventTransport).mockImplementation(function () {
			return { register: vi.fn(), on: vi.fn(), removeAllListeners: vi.fn() };
		} as any);

		session = {
			id: "s1",
			issueId: "issue-123",
			issueContext: {
				trackerId: "linear",
				issueId: "issue-123",
				issueIdentifier: "TEST-123",
			},
			workspace: { path: "/test/workspaces/TEST-123" },
			claudeSessionId: "claude-conv-1",
			agentRunner: claudeRunner,
			metadata: {},
		};
		manager = {
			getSession: vi.fn(() => session),
			getSessionsByIssueId: vi.fn(() => [session]),
			addAgentRunner: vi.fn((_id: string, r: any) => {
				session.agentRunner = r;
			}),
			getAllAgentRunners: vi.fn().mockReturnValue([]),
			serializeState: vi.fn().mockReturnValue({ sessions: {}, entries: {} }),
			restoreState: vi.fn(),
			createThoughtActivity: vi.fn().mockResolvedValue(undefined),
			createErrorActivity: vi.fn().mockResolvedValue(undefined),
			createResponseActivity: vi.fn().mockResolvedValue(undefined),
			handleClaudeMessage: vi.fn().mockResolvedValue(undefined),
			isSessionStopRequested: vi.fn(() => false),
			requestSessionStop: vi.fn(),
			prepareForRunnerHandoff: vi.fn().mockResolvedValue(undefined),
			getRecentAssistantText: vi.fn(() => ["I added the parser; tests next."]),
			setActivitySink: vi.fn(),
			on: vi.fn(),
		};
		vi.mocked(AgentSessionManager).mockImplementation(function () {
			return manager;
		});

		const config: EdgeWorkerConfig = {
			proxyUrl: "http://localhost:3000",
			cyrusHome: TEST_CYRUS_HOME,
			repositories: [repo],
			linearWorkspaces: { "test-workspace": { linearToken: "t" } },
			handlers: {},
		} as EdgeWorkerConfig;
		// The issue the stored work belongs to is open and delegated (checked
		// before stored work starts).
		issueState = { type: "started" };
		issueDelegate = undefined;
		wireWorker = (w: any) => {
			w.sessionRepositories.set("s1", repo.id);
			w.issueTrackers.set("test-workspace", {
				fetchIssue: vi.fn(async () => ({
					state: Promise.resolve(issueState),
					delegateId: issueDelegate,
				})),
			});
			w.fetchFullIssueDetails = vi.fn().mockResolvedValue({
				id: "issue-123",
				identifier: "TEST-123",
				description: "Do the thing",
			});
			w.fetchIssueLabels = vi.fn().mockResolvedValue([]);
			w.determineSystemPromptFromLabels = vi.fn().mockResolvedValue(undefined);
			w.buildSessionPrompt = vi.fn().mockResolvedValue("THE TASK PROMPT");
			w.savePersistedState = vi.fn().mockResolvedValue(undefined);
			w.gitService.getGitMetadataDirectoriesForWorkspace = vi.fn(() => []);
			w.buildAgentRunnerConfig = vi.fn(
				async (
					sess: any,
					_r: any,
					_id: any,
					_sp: any,
					_at: any,
					_ad: any,
					_dt: any,
					resumeSessionId?: string,
				) => {
					// Use the real runner selection + pin logic.
					const result = w.runnerConfigBuilder.buildIssueConfig({
						session: sess,
						repository: repo,
						sessionId: "s1",
						allowedTools: [],
						allowedDirectories: [],
						disallowedTools: [],
						resumeSessionId,
						labels: [],
						issueDescription: "Do the thing",
						cyrusHome: TEST_CYRUS_HOME,
						logger: w.logger,
						linearWorkspaceId: "test-workspace",
						requireLinearWorkspaceId: () => "test-workspace",
						onMessage: () => {},
						onError: () => {},
						createAskUserQuestionCallback: () => undefined,
					});
					return result;
				},
			);
			return w;
		};
		restartWorker = () => {
			worker.runnerFailover.dispose();
			worker = wireWorker(new EdgeWorker(config));
			return worker;
		};
		worker = wireWorker(new EdgeWorker(config));
		// start() arms the wake timer once the service is ready; tests that do
		// not call start() arm it here.
		worker.runnerFailover.arm();
	});

	afterEach(() => {
		worker.runnerFailover.dispose();
		vi.useRealTimers();
		vi.restoreAllMocks();
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(join(TEST_CYRUS_HOME, AVAILABILITY_FILE_NAME), { force: true });
	});

	const deliverLimit = async (origin: RunnerOrigin) => {
		// Like the real onMessage callback: fire and forget, in order.
		const all = limitMessages.map((m) =>
			worker.handleClaudeMessage("s1", m, repo.id, origin),
		);
		await Promise.all(all);
		await vi.advanceTimersByTimeAsync(0);
	};

	it("continues the limited session on Gemini in the same session and worktree, with one note and no limit text posted", async () => {
		const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
		await deliverLimit(origin);

		// No limit message reached the activity stream (no final response/error either).
		// Only the harmless rate_limit_event (the reset hint) is forwarded.
		expect(
			manager.handleClaudeMessage.mock.calls.map(([, m]: any[]) => m.type),
		).toEqual(["rate_limit_event"]);
		expect(manager.createResponseActivity).not.toHaveBeenCalled();
		expect(manager.createErrorActivity).not.toHaveBeenCalled();

		// Exactly one note, without mentions.
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		const [noteSession, note] = manager.createThoughtActivity.mock.calls[0];
		expect(noteSession).toBe("s1");
		expect(note).toBe(
			"Claude usage limit reached (5-hour limit, resets 15:00 UTC). Continuing on Gemini (gemini-4-neon).",
		);
		expect(note).not.toContain("@");

		// Old run stopped and silenced; new Gemini runner attached to the same session.
		expect(claudeRunner.stop).toHaveBeenCalled();
		expect(origin.superseded).toBe(true);
		expect(geminiConfigs).toHaveLength(1);
		expect(claudeConfigs).toHaveLength(0);
		expect(manager.addAgentRunner).toHaveBeenCalledWith(
			"s1",
			expect.anything(),
		);
		expect(session.metadata.runnerHandoff).toMatchObject({
			from: "claude",
			to: "gemini",
		});
		// New session, not a resume of the Claude conversation.
		expect(geminiConfigs[0].resumeSessionId).toBeUndefined();

		// Same task prompt plus the handoff section with the earlier tail.
		expect(geminiRunner.start).toHaveBeenCalledTimes(1);
		const prompt = geminiRunner.start.mock.calls[0][0] as string;
		expect(prompt).toContain("THE TASK PROMPT");
		expect(prompt).toContain("<handoff>");
		expect(prompt).toContain("git status");
		expect(prompt).toContain("git log");
		expect(prompt).toContain("open pull request");
		expect(prompt).toContain("do not start over");
		expect(prompt).toContain("I added the parser; tests next.");
		expect(prompt).not.toContain(LIMIT_TEXT);
		expect(worker.buildSessionPrompt.mock.calls[0][0]).toBe(true); // new-session prompt
	});

	it("does not send the session back to Claude on later prompts, even after the reset", async () => {
		await deliverLimit({ runnerType: "claude", superseded: false });
		// Gemini initialised: its conversation id is now on the session.
		session.geminiSessionId = "gemini-conv-1";
		geminiConfigs.length = 0;

		// Claude is available again (well past the reset + margin).
		vi.setSystemTime(new Date("2026-12-07T16:00:00Z"));
		expect(worker.runnerAvailabilityStore.isAvailable("claude")).toBe(true);

		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"please also add docs",
			"",
			false,
		);
		expect(claudeConfigs).toHaveLength(0);
		expect(geminiConfigs).toHaveLength(1);
		expect(geminiConfigs[0].resumeSessionId).toBe("gemini-conv-1");
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1); // no second note
	});

	it("does not resume the parent with the limit text (the result never reaches completion)", async () => {
		await deliverLimit({ runnerType: "claude", superseded: false });
		const resultCalls = manager.handleClaudeMessage.mock.calls.filter(
			([, m]: any[]) => m.type === "result",
		);
		expect(resultCalls).toHaveLength(0);
	});

	it("respects the Gemini concurrency cap", async () => {
		worker.geminiRunnerSlots = new SessionSemaphore(1);
		await worker.geminiRunnerSlots.acquire(); // another Gemini session holds the slot
		await deliverLimit({ runnerType: "claude", superseded: false });
		expect(geminiRunner.start).not.toHaveBeenCalled();
		worker.geminiRunnerSlots.release();
		await vi.advanceTimersByTimeAsync(0);
		expect(geminiRunner.start).toHaveBeenCalledTimes(1);
	});

	it("an existing Claude session prompted again while Claude is unavailable is handed over", async () => {
		worker.runnerAvailabilityStore.markUnavailable(
			"claude",
			new Date("2026-12-07T15:00:00Z"),
			{ reason: "test", limitName: "5-hour limit" },
		);
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"status?",
			"",
			false,
		);
		expect(claudeConfigs).toHaveLength(0);
		expect(geminiConfigs).toHaveLength(1);
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(geminiRunner.start.mock.calls[0][0]).toContain("<handoff>");
	});

	it("an existing session with an explicit Claude selector waits instead", async () => {
		worker.fetchIssueLabels = vi.fn().mockResolvedValue(["claude"]);
		worker.runnerAvailabilityStore.markUnavailable(
			"claude",
			new Date("2026-12-07T15:00:00Z"),
			{ reason: "test" },
		);
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"status?",
			"",
			false,
		);
		expect(geminiConfigs).toHaveLength(0);
		expect(claudeConfigs).toHaveLength(0);
		expect(worker.runnerAvailabilityStore.listWaiting()).toHaveLength(1);
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(manager.createThoughtActivity.mock.calls[0][1]).toBe(
			"Claude is at its usage limit and this work asks for it. This work continues automatically at about 15:02 UTC.",
		);

		// After the reset + margin the work starts on Claude.
		await vi.advanceTimersByTimeAsync(37 * 60_000 + 5_000 + 120_000);
		expect(claudeConfigs).toHaveLength(1);
		expect(worker.runnerAvailabilityStore.listWaiting()).toHaveLength(0);
	});

	it("both limited: stores the work, posts one note, and continues on whichever runner is free first", async () => {
		const store = worker.runnerAvailabilityStore;
		store.markUnavailable("claude", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		store.markUnavailable("gemini", new Date("2026-12-07T14:40:00Z"), {
			reason: "t",
		});
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"go",
			"",
			false,
		);
		expect(geminiConfigs).toHaveLength(0);
		expect(store.listWaiting()).toHaveLength(1);
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(manager.createThoughtActivity.mock.calls[0][1]).toBe(
			"Claude and Gemini are both at their usage limit. This work continues automatically at about 14:42 UTC.",
		);
		// Still waiting just before; running on Gemini just after.
		await vi.advanceTimersByTimeAsync(19 * 60_000);
		expect(geminiConfigs).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(geminiConfigs).toHaveLength(1);
		// The waiting note already said the work continues: no handoff note.
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(geminiRunner.start.mock.calls[0][0]).toContain("<handoff>");
	});

	it("both limited: parked work that starts while its runner is still limited and the other is free posts no second note", async () => {
		// The session was handed to Gemini earlier; then both runners are limited.
		session.metadata.runnerHandoff = {
			from: "claude",
			to: "gemini",
			at: Date.now(),
		};
		session.geminiSessionId = "gemini-conv-1";
		const store = worker.runnerAvailabilityStore;
		store.markUnavailable("claude", new Date("2026-12-07T14:40:00Z"), {
			reason: "t",
			limitName: "5-hour limit",
		});
		store.markUnavailable("gemini", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"go",
			"",
			false,
		);
		expect(store.listWaiting()).toHaveLength(1);
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(manager.createThoughtActivity.mock.calls[0][1]).toBe(
			"Claude and Gemini are both at their usage limit. This work continues automatically at about 14:42 UTC.",
		);
		// Wake: Claude is free again, Gemini (the session's runner) is not.
		await vi.advanceTimersByTimeAsync(21 * 60_000);
		expect(geminiConfigs).toHaveLength(0);
		expect(claudeConfigs).toHaveLength(1);
		expect(session.metadata.runnerHandoff).toMatchObject({
			from: "gemini",
			to: "claude",
		});
		const prompt = claudeRunner.startStreaming.mock.calls[0][0] as string;
		expect(prompt).toContain("<handoff>");
		expect(prompt).toContain("stopped by a Gemini usage limit");
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1); // no second note
	});

	it("work restored from the slot queue that is handed to the other runner posts the handoff note", async () => {
		// Before restart: resume of a Claude session waits for a full Claude slot.
		worker.claudeRunnerSlots = new SessionSemaphore(1);
		await worker.claudeRunnerSlots.acquire();
		session.agentRunner = undefined;
		manager.getAllAgentRunners = vi.fn(() =>
			session.agentRunner ? [session.agentRunner] : [],
		);
		const resume = worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"please continue",
			"",
			false,
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(worker.runnerAvailabilityStore.listWaiting()).toHaveLength(1);
		expect(worker.runnerAvailabilityStore.listWaiting()[0]).toMatchObject({
			id: "session:s1",
			slotQueued: true,
		});
		expect(manager.createThoughtActivity).not.toHaveBeenCalled();

		// Service restarts; Claude is now limited while Gemini is free.
		await worker.stop();
		await resume;
		claudeConfigs.length = 0;
		geminiConfigs.length = 0;
		session.agentRunner = undefined;

		const restarted = restartWorker();
		restarted.runnerAvailabilityStore.markUnavailable(
			"claude",
			new Date("2026-12-07T15:00:00Z"),
			{ reason: "t", limitName: "5-hour limit" },
		);
		restarted.runnerFailover.arm();
		await vi.advanceTimersByTimeAsync(0);

		expect(claudeConfigs).toHaveLength(0);
		expect(geminiConfigs).toHaveLength(1);
		expect(session.metadata.runnerHandoff).toMatchObject({
			from: "claude",
			to: "gemini",
		});
		expect(geminiRunner.start.mock.calls[0][0]).toContain("<handoff>");
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(manager.createThoughtActivity.mock.calls[0][1]).toBe(
			"Claude usage limit reached (5-hour limit, resets 15:00 UTC). Continuing on Gemini (gemini-4-neon).",
		);
	});

	it("work restored from the slot queue that has to wait for a limit posts the waiting note once", async () => {
		// Before restart: resume of a Claude session waits for a full Claude slot.
		worker.claudeRunnerSlots = new SessionSemaphore(1);
		await worker.claudeRunnerSlots.acquire();
		session.agentRunner = undefined;
		manager.getAllAgentRunners = vi.fn(() =>
			session.agentRunner ? [session.agentRunner] : [],
		);
		const resume = worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"please continue",
			"",
			false,
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(worker.runnerAvailabilityStore.listWaiting()).toHaveLength(1);
		expect(manager.createThoughtActivity).not.toHaveBeenCalled();

		// Service restarts; both runners are limited.
		await worker.stop();
		await resume;
		claudeConfigs.length = 0;
		geminiConfigs.length = 0;
		session.agentRunner = undefined;

		const restarted = restartWorker();
		restarted.runnerAvailabilityStore.markUnavailable(
			"claude",
			new Date("2026-12-07T15:00:00Z"),
			{ reason: "t", limitName: "5-hour limit" },
		);
		restarted.runnerAvailabilityStore.markUnavailable(
			"gemini",
			new Date("2026-12-07T14:40:00Z"),
			{ reason: "t" },
		);
		restarted.runnerFailover.arm();
		await vi.advanceTimersByTimeAsync(0);

		// Parked with one waiting note; no runner started yet.
		expect(claudeConfigs).toHaveLength(0);
		expect(geminiConfigs).toHaveLength(0);
		expect(restarted.runnerAvailabilityStore.listWaiting()).toHaveLength(1);
		expect(restarted.runnerAvailabilityStore.listWaiting()[0]).toMatchObject({
			id: "session:s1",
			slotQueued: false,
			noted: true,
		});
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(manager.createThoughtActivity.mock.calls[0][1]).toBe(
			"Claude and Gemini are both at their usage limit. This work continues automatically at about 14:42 UTC.",
		);

		// When Gemini resets first, work starts on Gemini with no second note.
		await vi.advanceTimersByTimeAsync(21 * 60_000);
		expect(claudeConfigs).toHaveLength(0);
		expect(geminiConfigs).toHaveLength(1);
		expect(geminiRunner.start.mock.calls[0][0]).toContain("<handoff>");
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
	});

	it("a stop signal for the session removes waiting work", async () => {
		const store = worker.runnerAvailabilityStore;
		store.markUnavailable("claude", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		store.markUnavailable("gemini", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"go",
			"",
			false,
		);
		expect(store.listWaiting()).toHaveLength(1);
		worker.runnerFailover.removeForSession("s1");
		await vi.advanceTimersByTimeAsync(2 * 3600_000);
		expect(store.listWaiting()).toHaveLength(0);
		expect(geminiConfigs).toHaveLength(0);
	});

	it("a new session with no explicit runner is planned onto Gemini while Claude is unavailable", async () => {
		worker.runnerAvailabilityStore.markUnavailable(
			"claude",
			new Date("2026-12-07T15:00:00Z"),
			{ reason: "t" },
		);
		const plan = await worker.planRunnerAvailability({
			session: { ...session, claudeSessionId: undefined },
			repository: repo,
			sessionId: "s1",
			labels: [],
			description: "",
			isNewSession: true,
			waitKind: "start",
			waitPayload: {},
		});
		expect(plan).toEqual({ action: "proceed" });
		const { runnerType } = await worker.buildAgentRunnerConfig({
			...session,
			claudeSessionId: undefined,
		});
		expect(runnerType).toBe("gemini");
	});

	it("an explicit Claude selector on a new session waits for the reset", async () => {
		worker.runnerAvailabilityStore.markUnavailable(
			"claude",
			new Date("2026-12-07T15:00:00Z"),
			{ reason: "t" },
		);
		const plan = await worker.planRunnerAvailability({
			session: { ...session, claudeSessionId: undefined },
			repository: repo,
			sessionId: "s1",
			labels: ["claude"],
			description: "",
			isNewSession: true,
			waitKind: "start",
			waitPayload: { x: 1 },
		});
		expect(plan).toEqual({ action: "wait" });
		expect(worker.runnerAvailabilityStore.listWaiting()[0]).toMatchObject({
			kind: "start",
			requiredRunner: "claude",
			payload: { x: 1 },
		});
	});

	it("the operator test hook triggers the handoff after the first tool call", async () => {
		const hook = join(TEST_CYRUS_HOME, "debug-simulate-limit.json");
		const { writeFileSync, mkdirSync } = await import("node:fs");
		mkdirSync(TEST_CYRUS_HOME, { recursive: true });
		writeFileSync(
			hook,
			JSON.stringify({
				issue: "TEST-123",
				runner: "claude",
				type: "five_hour",
				resetInSeconds: 300,
			}),
		);
		const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
		// A message before any tool call does nothing.
		await worker.handleClaudeMessage(
			"s1",
			{
				type: "assistant",
				message: { content: [{ type: "text", text: "hi" }] },
			},
			repo.id,
			origin,
		);
		expect(existsSync(hook)).toBe(true);
		// First tool result: the hook fires through the normal detection path.
		await worker.handleClaudeMessage(
			"s1",
			{
				type: "user",
				message: {
					content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }],
				},
			},
			repo.id,
			origin,
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(existsSync(hook)).toBe(false);
		expect(origin.superseded).toBe(true);
		expect(geminiConfigs).toHaveLength(1);
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(manager.createThoughtActivity.mock.calls[0][1]).toContain(
			"Claude usage limit reached (5-hour limit, resets 14:27 UTC)",
		);
		// The tool result itself was forwarded normally.
		// "hi", the tool result, and the harmless rate_limit_event of the hook.
		expect(manager.handleClaudeMessage).toHaveBeenCalledTimes(3);
	});

	// -- review round 1 ------------------------------------------------------

	const holdFetch = () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		worker.fetchFullIssueDetails = vi.fn(async () => {
			await gate;
			return {
				id: "issue-123",
				identifier: "TEST-123",
				description: "Do the thing",
			};
		});
		return release;
	};
	const stopWebhook = {
		agentSession: {
			id: "s1",
			issue: { title: "The issue" },
			creator: { name: "Someone" },
		},
	};

	it("a stop during the handoff cancels it: no new runner starts and no stale stop flag is left", async () => {
		const release = holdFetch();
		const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
		const delivery = deliverLimit(origin);
		await vi.advanceTimersByTimeAsync(0);
		expect(worker.handoffs.has("s1")).toBe(true);

		await worker.handleStopSignal(stopWebhook);
		expect(manager.requestSessionStop).not.toHaveBeenCalled();
		expect(manager.createResponseActivity).toHaveBeenCalledTimes(1);

		release();
		await delivery;
		await vi.advanceTimersByTimeAsync(0);
		expect(geminiConfigs).toHaveLength(0);
		expect(geminiRunner.start).not.toHaveBeenCalled();
		expect(manager.addAgentRunner).not.toHaveBeenCalled();
		expect(worker.handoffs.has("s1")).toBe(false);
	});

	it("a stop after the new runner is attached stops that runner normally", async () => {
		await deliverLimit({ runnerType: "claude", superseded: false });
		expect(geminiConfigs).toHaveLength(1);
		session.agentRunner = geminiRunner;
		geminiRunner.isRunning.mockReturnValue(true); // the new run is going
		await worker.handleStopSignal(stopWebhook);
		expect(manager.requestSessionStop).toHaveBeenCalledWith("s1");
		expect(geminiRunner.stop).toHaveBeenCalled();
	});

	it("a prompt during the handoff goes to the new runner, once, not to the old one", async () => {
		const release = holdFetch();
		// The old runner is still running while the handoff prepares to stop it.
		claudeRunner.isRunning.mockReturnValue(true);
		claudeRunner.stop.mockImplementation(() =>
			claudeRunner.isRunning.mockReturnValue(false),
		);
		let releasePrepare!: () => void;
		manager.prepareForRunnerHandoff.mockReturnValue(
			new Promise<void>((r) => {
				releasePrepare = r;
			}),
		);
		const delivery = deliverLimit({ runnerType: "claude", superseded: false });
		await vi.advanceTimersByTimeAsync(0);

		// Just before stop(): must not be streamed into the doomed runner.
		await worker.handlePromptWithStreamingCheck(
			session,
			repo,
			"s1",
			manager,
			"also add docs",
			"",
			false,
			[],
			"test",
			"test-workspace",
			"Sam",
			"2026-12-07T14:30:00Z",
		);
		expect(claudeRunner.addStreamMessage).not.toHaveBeenCalled();
		releasePrepare();
		await vi.advanceTimersByTimeAsync(0);
		// After stop(), before the new runner is attached.
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"and a changelog entry",
			"",
			false,
		);
		expect(claudeRunner.addStreamMessage).not.toHaveBeenCalled();

		release();
		await delivery;
		await vi.advanceTimersByTimeAsync(0);
		expect(claudeRunner.addStreamMessage).not.toHaveBeenCalled();
		expect(geminiConfigs).toHaveLength(1); // one runner, not two
		expect(geminiRunner.start).toHaveBeenCalledTimes(1);
		const prompt = geminiRunner.start.mock.calls[0][0] as string;
		expect(prompt).toContain("also add docs");
		expect(prompt).toContain("and a changelog entry");
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1); // one note
		expect(worker.handoffs.size).toBe(0);
	});

	it("prompts held when the handoff ends without a runner (it was parked) go to the parked work", async () => {
		const store = worker.runnerAvailabilityStore;
		store.markUnavailable("gemini", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		const release = holdFetch();
		const delivery = deliverLimit({ runnerType: "claude", superseded: false });
		await vi.advanceTimersByTimeAsync(0);
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"held prompt",
			"",
			false,
		);
		release();
		await delivery;
		await vi.advanceTimersByTimeAsync(0);
		const waiting = store.listWaiting();
		expect(waiting).toHaveLength(1);
		expect(JSON.stringify(waiting[0])).toContain("held prompt");
		expect(geminiConfigs).toHaveLength(0);
	});

	it("keeps one waiting entry for a session; prompts that arrive while it waits start one runner", async () => {
		const store = worker.runnerAvailabilityStore;
		store.markUnavailable("claude", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		store.markUnavailable("gemini", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		const prompt = (body: string) =>
			worker.resumeAgentSession(session, repo, "s1", manager, body, "", false);
		await prompt("first");
		await prompt("second");
		await prompt("third");
		expect(store.listWaiting()).toHaveLength(1);
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(37 * 60_000 + 5_000 + 120_000);
		expect(geminiConfigs.length + claudeConfigs.length).toBe(1);
		const lastCall = worker.buildSessionPrompt.mock.calls.at(-1);
		expect(lastCall?.[4]).toBe("first\n\nsecond\n\nthird");
	});

	it("keeps the stored work until the new run has produced its first message", async () => {
		const store = worker.runnerAvailabilityStore;
		store.markUnavailable("claude", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		store.markUnavailable("gemini", new Date("2026-12-07T15:00:00Z"), {
			reason: "t",
		});
		claudeRunner.startStreaming.mockReturnValue(new Promise(() => {})); // never ends
		await worker.resumeAgentSession(
			session,
			repo,
			"s1",
			manager,
			"go",
			"",
			false,
		);
		await vi.advanceTimersByTimeAsync(37 * 60_000 + 5_000 + 120_000);
		expect(claudeRunner.startStreaming).toHaveBeenCalledTimes(1);
		expect(store.listWaiting()).toHaveLength(1); // not started for real yet
		await worker.handleClaudeMessage(
			"s1",
			{ type: "assistant", message: { content: [] } },
			repo.id,
			{ runnerType: "claude", superseded: false },
		);
		expect(store.listWaiting()).toHaveLength(0);
	});

	it("restates the interrupted turn's prompt in the handoff section", async () => {
		session.metadata.lastTurnPrompt = "Please rename the module to foo";
		await deliverLimit({ runnerType: "claude", superseded: false });
		const prompt = geminiRunner.start.mock.calls[0][0] as string;
		expect(prompt).toContain("<interrupted_request>");
		expect(prompt).toContain("Please rename the module to foo");
	});

	describe("work that waits before it starts (initializeAgentRunner)", () => {
		const agentSession = {
			id: "s1",
			issue: { id: "issue-123", identifier: "TEST-123" },
		};
		const stubStart = () => {
			worker.createCyrusAgentSession = vi.fn(async () => ({
				session,
				fullIssue: {
					id: "issue-123",
					identifier: "TEST-123",
					description: "Do the thing",
				},
				workspace: { resolvedBaseBranches: {} },
				attachmentResult: { manifest: "" },
				attachmentsDir: "/tmp/a",
				allowedDirectories: [],
			}));
			worker.postInstantAcknowledgment = vi.fn().mockResolvedValue(undefined);
			worker.assemblePrompt = vi.fn().mockResolvedValue({
				systemPrompt: undefined,
				userPrompt: "START PROMPT",
				metadata: { components: [], promptType: "x" },
			});
			session.claudeSessionId = undefined;
		};

		it("parks a new session when both runners are limited, posts the note once, and starts it after the reset without repeating the acknowledgment or routing", async () => {
			stubStart();
			const store = worker.runnerAvailabilityStore;
			store.markUnavailable("claude", new Date("2026-12-07T15:00:00Z"), {
				reason: "t",
			});
			store.markUnavailable("gemini", new Date("2026-12-07T15:00:00Z"), {
				reason: "t",
			});
			await worker.initializeAgentRunner(
				agentSession,
				[repo],
				"test-workspace",
				undefined,
				null,
				new Map(),
				"label",
			);
			expect(geminiConfigs.length + claudeConfigs.length).toBe(0);
			expect(worker.postInstantAcknowledgment).toHaveBeenCalledTimes(1);
			expect(store.listWaiting()).toHaveLength(1);
			expect(store.listWaiting()[0]).toMatchObject({
				kind: "start",
				sessionId: "s1",
			});
			expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);

			// A comment while it waits is kept with it.
			await worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"one more thing",
				"",
				false,
			);
			expect(store.listWaiting()).toHaveLength(1);

			await vi.advanceTimersByTimeAsync(37 * 60_000 + 5_000 + 120_000);
			expect(worker.postInstantAcknowledgment).toHaveBeenCalledTimes(1);
			expect(worker.createCyrusAgentSession).toHaveBeenCalledTimes(2);
			// skipRoutingActivity on the restart.
			expect(worker.createCyrusAgentSession.mock.calls[1][7]).toBe(true);
			expect(geminiConfigs.length + claudeConfigs.length).toBe(1);
			const runner = geminiConfigs.length ? geminiRunner : claudeRunner;
			const started = (runner.startStreaming ?? runner.start).mock.calls[0][0];
			expect(started).toContain("START PROMPT");
			expect(started).toContain("one more thing");
			expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
			expect(store.listWaiting()).toHaveLength(0);
		});

		it("startWaitingWork with kind start drops the work when its repository is gone", async () => {
			stubStart();
			await worker.startWaitingWork({
				id: "session:s1",
				kind: "start",
				sessionId: "s1",
				noted: true,
				createdAt: "x",
				payload: { repositoryIds: ["missing"], agentSession },
			});
			expect(worker.createCyrusAgentSession).not.toHaveBeenCalled();
		});

		it("startWaitingWork with kind start starts the session from the stored payload", async () => {
			stubStart();
			await worker.startWaitingWork({
				id: "session:s1",
				kind: "start",
				sessionId: "s1",
				noted: true,
				createdAt: "x",
				payload: {
					repositoryIds: [repo.id],
					agentSession,
					linearWorkspaceId: "test-workspace",
					guidance: null,
					commentBody: null,
					baseBranchOverrides: [],
					routingMethod: null,
				},
			});
			expect(worker.postInstantAcknowledgment).not.toHaveBeenCalled();
			expect(geminiConfigs.length + claudeConfigs.length).toBe(1);
		});
	});

	// -- addendum: B, C, A ------------------------------------------------------

	it("B: an idle session that already has a Claude session id continues on Gemini with the summary and the user's prompt when Claude is unavailable", async () => {
		// Finished earlier, idle now: no runner, a Claude conversation id on file.
		session.agentRunner = undefined;
		expect(session.claudeSessionId).toBe("claude-conv-1");
		worker.runnerAvailabilityStore.markUnavailable(
			"claude",
			new Date("2026-12-07T15:00:00Z"),
			{ reason: "test", limitName: "5-hour limit" },
		);

		await worker.handlePromptWithStreamingCheck(
			session,
			repo,
			"s1",
			manager,
			"please also add docs",
			"",
			false,
			[],
			"prompted webhook",
			"test-workspace",
			"Sam",
			"2026-12-07T14:30:00Z",
		);

		// No resume of the Claude conversation: a Gemini runner in the same worktree.
		expect(claudeConfigs).toHaveLength(0);
		expect(geminiConfigs).toHaveLength(1);
		expect(geminiConfigs[0].workingDirectory).toBe("/test/workspaces/TEST-123");
		expect(geminiConfigs[0].resumeSessionId).toBeUndefined();
		const prompt = geminiRunner.start.mock.calls[0][0] as string;
		expect(prompt).toContain("<handoff>");
		expect(prompt).toContain("I added the parser; tests next."); // summary so far
		expect(prompt).toContain("git log"); // inspect the worktree
		// The user's prompt is the prompt of the new run (new-session prompt + comment).
		const [isNew, , , , body, , author] =
			worker.buildSessionPrompt.mock.calls[0];
		expect(isNew).toBe(true);
		expect(body).toBe("please also add docs");
		expect(author).toBe("Sam");
		expect(manager.createThoughtActivity).toHaveBeenCalledTimes(1);
		expect(session.metadata.runnerHandoff).toMatchObject({ to: "gemini" });
	});

	describe("C: CYRUS_CLAUDE_MAX_CONCURRENCY", () => {
		const newWorker = (value?: string) => {
			if (value === undefined) delete process.env.CYRUS_CLAUDE_MAX_CONCURRENCY;
			else process.env.CYRUS_CLAUDE_MAX_CONCURRENCY = value;
			const w: any = new EdgeWorker({
				proxyUrl: "http://localhost:3000",
				cyrusHome: TEST_CYRUS_HOME,
				repositories: [repo],
				linearWorkspaces: { "test-workspace": { linearToken: "t" } },
				handlers: {},
			} as EdgeWorkerConfig);
			w.runnerFailover.dispose();
			delete process.env.CYRUS_CLAUDE_MAX_CONCURRENCY;
			return w;
		};

		it("defaults to a cap of 5 like the Gemini variable; 0 or unlimited means no cap", () => {
			const unset = newWorker();
			expect(unset.claudeRunnerSlots.currentLimit).toBe(5);
			expect(unset.createRunnerForType("claude", {})).not.toBe(claudeRunner); // capped
			expect(newWorker("3").claudeRunnerSlots.currentLimit).toBe(3);
			expect(newWorker("junk").claudeRunnerSlots.currentLimit).toBe(5);
			for (const off of ["0", "unlimited"]) {
				const w = newWorker(off);
				expect(w.claudeRunnerSlots.currentLimit).toBe(Number.POSITIVE_INFINITY);
			}
		});

		it("with a value of 1 the second Claude session waits, is stored while it waits, and starts after the first ends", async () => {
			worker.claudeRunnerSlots = new SessionSemaphore(1);
			let endFirst!: (v: unknown) => void;
			const first = {
				supportsStreamingInput: true,
				start: vi.fn(),
				startStreaming: vi.fn(
					() =>
						new Promise((r) => {
							endFirst = r;
						}),
				),
				stop: vi.fn(),
				isRunning: vi.fn().mockReturnValue(true),
			};
			vi.mocked(ClaudeRunner).mockImplementationOnce(function (c: any) {
				claudeConfigs.push(c);
				return first as any;
			});
			const firstSession = worker.createRunnerForType("claude", {} as any);
			const firstDone = firstSession.startStreaming("first session");
			await vi.advanceTimersByTimeAsync(0);
			expect(first.startStreaming).toHaveBeenCalledTimes(1);

			// The second Claude session (s1, an existing conversation) must wait.
			session.agentRunner = undefined;
			const second = worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"second session",
				"",
				false,
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(claudeRunner.startStreaming).not.toHaveBeenCalled();
			// Its queue entry is in the stored file.
			const file = JSON.parse(
				readFileSync(join(TEST_CYRUS_HOME, AVAILABILITY_FILE_NAME), "utf8"),
			);
			expect(file.waiting).toHaveLength(1);
			expect(file.waiting[0]).toMatchObject({
				id: "session:s1",
				kind: "resume",
				slotQueued: true,
			});

			// The first session ends: the second starts.
			endFirst({ sessionId: "x" });
			await firstDone;
			await vi.advanceTimersByTimeAsync(0);
			expect(claudeRunner.startStreaming).toHaveBeenCalledTimes(1);
			await second;

			// Really started (first message): no longer stored.
			await worker.handleClaudeMessage(
				"s1",
				{ type: "assistant", message: { content: [] } },
				repo.id,
				{ runnerType: "claude", superseded: false },
			);
			expect(worker.runnerAvailabilityStore.listWaiting()).toHaveLength(0);
		});
	});

	it("A: a restart starts the stored slot-queue entry and the limit-parked entry once, in the stored order", async () => {
		const store = worker.runnerAvailabilityStore;
		const entry = (
			id: string,
			kind: "start" | "resume",
			slotQueued: boolean,
		) => ({
			id: `session:${id}`,
			kind,
			sessionId: id,
			noted: true,
			slotQueued,
			createdAt: "2026-12-07T14:00:00Z",
			payload: {},
		});
		store.addWaiting(entry("q1", "resume", true));
		store.addWaiting(entry("p1", "start", false));
		store.addWaiting(entry("q2", "resume", true));
		const order: string[] = [];
		worker.initializeAgentRunner = vi.fn(async () => {
			order.push("start");
		});
		worker.startWaitingWork = vi.fn(async (w: any) => {
			order.push(w.sessionId);
		});
		worker.runnerFailover.arm();
		await vi.advanceTimersByTimeAsync(0);
		expect(order).toEqual(["q1", "p1", "q2"]);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(order).toEqual(["q1", "p1", "q2"]); // once
	});

	it("does nothing when CYRUS_RUNNER_FAILOVER=off", async () => {
		process.env.CYRUS_RUNNER_FAILOVER = "off";
		const origin: RunnerOrigin = { runnerType: "claude", superseded: false };
		for (const m of limitMessages) {
			await worker.handleClaudeMessage("s1", m, repo.id, origin);
		}
		expect(manager.handleClaudeMessage).toHaveBeenCalledTimes(3);
		expect(geminiConfigs).toHaveLength(0);
	});

	// =======================================================================
	// Review round 2
	// =======================================================================
	describe("review round 2", () => {
		const startEntry = (over: Record<string, unknown> = {}) => ({
			id: "session:s1",
			kind: "start",
			sessionId: "s1",
			issueId: "issue-123",
			issueIdentifier: "TEST-123",
			noted: true,
			slotQueued: true,
			createdAt: new Date().toISOString(),
			payload: {
				agentSession: {
					id: "s1",
					issue: { id: "issue-123", identifier: "TEST-123" },
				},
				repositoryIds: ["test-repo"],
				linearWorkspaceId: "test-workspace",
				guidance: null,
				commentBody: null,
				baseBranchOverrides: [],
				routingMethod: "label",
				delegateId: "cyrus-app",
			},
			...over,
		});
		const writeState = (waiting: unknown[]) => {
			mkdirSync(TEST_CYRUS_HOME, { recursive: true });
			writeFileSync(
				join(TEST_CYRUS_HOME, AVAILABILITY_FILE_NAME),
				JSON.stringify({ version: 1, unavailable: {}, waiting }),
			);
		};
		/** A new process: new EdgeWorker, same files. Not armed (start() has not finished). */
		const bootWorker = () => {
			worker.runnerFailover.dispose();
			const w: any = new EdgeWorker({
				proxyUrl: "http://localhost:3000",
				cyrusHome: TEST_CYRUS_HOME,
				repositories: [repo],
				linearWorkspaces: { "test-workspace": { linearToken: "t" } },
				handlers: {},
			} as EdgeWorkerConfig);
			w.sessionRepositories.set("s1", repo.id);
			w.issueTrackers.set(
				"test-workspace",
				worker.issueTrackers.get("test-workspace"),
			);
			w.initializeAgentRunner = worker.initializeAgentRunner.bind(w);
			worker = w;
			return w;
		};

		it("R3: a restart does not start stored work for an issue that was closed or taken away during the downtime, and changes nothing on the issue", async () => {
			writeState([
				startEntry({ id: "session:s1", sessionId: "s1" }),
				startEntry({
					id: "session:s2",
					sessionId: "s2",
					issueId: "issue-2",
					payload: {
						...(startEntry().payload as object),
						delegateId: "cyrus-app",
					},
				}),
			]);
			const w = bootWorker();
			w.initializeAgentRunner = vi.fn();
			w.moveIssueToStartedState = vi.fn();
			// s1: closed during the downtime. s2: delegated to somebody else now.
			w.issueTrackers.set("test-workspace", {
				fetchIssue: vi.fn(async (id: string) =>
					id === "issue-123"
						? {
								state: Promise.resolve({ type: "canceled" }),
								delegateId: "cyrus-app",
							}
						: {
								state: Promise.resolve({ type: "started" }),
								delegateId: "someone-else",
							},
				),
			});
			w.runnerFailover.arm();
			await vi.advanceTimersByTimeAsync(0);
			expect(w.initializeAgentRunner).not.toHaveBeenCalled();
			expect(w.moveIssueToStartedState).not.toHaveBeenCalled();
			expect(w.runnerAvailabilityStore.listWaiting()).toEqual([]);
			expect(manager.createThoughtActivity).not.toHaveBeenCalled();
			expect(manager.createErrorActivity).not.toHaveBeenCalled();
			expect(manager.createResponseActivity).not.toHaveBeenCalled();
		});

		it("R3: a restored start does not replace a session that already exists", async () => {
			worker.fetchFullIssueDetails = vi.fn().mockResolvedValue({
				id: "issue-123",
				identifier: "TEST-123",
			});
			worker.moveIssueToStartedState = vi.fn();
			worker.gitService.createGitWorktree = vi.fn().mockResolvedValue({
				path: "/test/workspaces/TEST-123",
				resolvedBaseBranches: {},
			});
			worker.convertLinearIssueToCore = vi.fn(() => ({
				id: "issue-123",
				identifier: "TEST-123",
				branchName: "b",
			}));
			worker.downloadIssueAttachments = vi
				.fn()
				.mockResolvedValue({ manifest: "" });
			worker.postRoutingActivity = vi.fn();
			manager.createCyrusAgentSession = vi.fn();
			const create = (restored: boolean) =>
				worker.createCyrusAgentSession(
					"s1",
					{ id: "issue-123", identifier: "TEST-123" },
					[repo],
					manager,
					"test-workspace",
					new Map(),
					"label",
					restored,
				);
			await create(true); // restored start, session exists
			expect(manager.createCyrusAgentSession).not.toHaveBeenCalled();
			await create(false); // a fresh start creates it
			expect(manager.createCyrusAgentSession).toHaveBeenCalledTimes(1);
		});

		it("R7: a restarted worker does not start stored work before start() has finished its setup", async () => {
			writeState([startEntry()]);
			issueDelegate = "cyrus-app";
			const w = bootWorker();
			w.initializeAgentRunner = vi.fn().mockResolvedValue(undefined);
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(w.initializeAgentRunner).not.toHaveBeenCalled();
			w.runnerFailover.arm(); // what start() does as its last step
			await vi.advanceTimersByTimeAsync(0);
			expect(w.initializeAgentRunner).toHaveBeenCalledTimes(1);
			expect(w.initializeAgentRunner.mock.calls[0][7]).toBe(true); // restored start
		});

		it("R7: start() arms the stored work only after the shared server is up", async () => {
			const order: string[] = [];
			const server: any = (worker as any).sharedApplicationServer;
			server.start = vi.fn(async () => {
				order.push("server");
			});
			const arm = vi
				.spyOn(worker.runnerFailover, "arm")
				.mockImplementation(() => {
					order.push("arm");
				});
			worker.loadPersistedState = vi.fn().mockResolvedValue(undefined);
			worker.initializeComponents = vi.fn(async () => {
				order.push("components");
			});
			worker.startConfigWatcher = vi.fn();
			worker.defaultSkillsDeployer = { ensureDeployed: vi.fn() };
			worker.skillsPluginResolver = { ensureUserPluginScaffolded: vi.fn() };
			worker.deviceHeartbeat = { start: vi.fn() };
			worker.isWarmSessionsEnabled = () => false;
			await worker.start();
			expect(arm).toHaveBeenCalledTimes(1);
			expect(order).toEqual(["components", "server", "arm"]);
		});

		it("R8: CYRUS_RUNNER_QUEUE_RESTORE=off logs and drops stored entries on boot and starts nothing", async () => {
			writeState([startEntry()]);
			issueDelegate = "cyrus-app";
			process.env.CYRUS_RUNNER_QUEUE_RESTORE = "off";
			try {
				const w = bootWorker();
				w.initializeAgentRunner = vi.fn();
				w.runnerFailover.arm();
				await vi.advanceTimersByTimeAsync(10 * 60_000);
				expect(w.initializeAgentRunner).not.toHaveBeenCalled();
				expect(w.runnerAvailabilityStore.listWaiting()).toEqual([]);
			} finally {
				delete process.env.CYRUS_RUNNER_QUEUE_RESTORE;
			}
		});

		it("R6: a slot-queued start that fails before its first message does not leave its entry behind", async () => {
			worker.startWillQueue = () => true; // the start would wait for a slot
			claudeRunner.startStreaming.mockRejectedValue(new Error("spawn failed"));
			await expect(
				worker.resumeAgentSession(
					session,
					repo,
					"s1",
					manager,
					"go",
					"",
					false,
				),
			).rejects.toThrow("spawn failed");
			expect(worker.runnerAvailabilityStore.listWaiting()).toEqual([]);
		});

		it("R2: a stop for a session whose runner waits for a slot cancels the queued start and hands the slot to the next", async () => {
			worker.claudeRunnerSlots = new SessionSemaphore(1);
			const occupant = worker.claudeRunnerSlots;
			await occupant.acquire(); // another session holds the only slot
			const queued = worker.createRunnerForType("claude", {} as any);
			session.agentRunner = queued;
			const startPromise = queued.startStreaming("queued session");
			await vi.advanceTimersByTimeAsync(0);
			const next = worker.createRunnerForType("claude", {} as any);
			const nextStart = next.startStreaming("next in line");
			await vi.advanceTimersByTimeAsync(0);
			expect(occupant.waiting).toBe(2);

			await worker.handleStopSignal(stopWebhook);
			await startPromise;
			expect(occupant.waiting).toBe(1);
			expect(claudeRunner.startStreaming).not.toHaveBeenCalledWith(
				"queued session",
			);
			expect(manager.requestSessionStop).not.toHaveBeenCalled(); // nothing would consume it

			occupant.release(); // the slot frees
			await vi.advanceTimersByTimeAsync(0);
			expect(claudeRunner.startStreaming).toHaveBeenCalledWith("next in line");
			expect(claudeRunner.startStreaming).not.toHaveBeenCalledWith(
				"queued session",
			);
			void nextStart;
		});

		it("R11: a session handed to Gemini that has no Gemini session id starts a new run with the full prompt and the handoff section", async () => {
			// The handoff was written but the Gemini start never happened (a stop in
			// the middle, a failed start, a restore after a restart).
			session.metadata.runnerHandoff = {
				from: "claude",
				to: "gemini",
				at: Date.now(),
			};
			session.geminiSessionId = undefined;
			await worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"a comment",
				"",
				false,
			);
			expect(geminiConfigs).toHaveLength(1);
			expect(geminiConfigs[0].resumeSessionId).toBeUndefined();
			expect(worker.buildSessionPrompt.mock.calls[0][0]).toBe(true); // new-session prompt
			const prompt = geminiRunner.start.mock.calls[0][0] as string;
			expect(prompt).toContain("THE TASK PROMPT");
			expect(prompt).toContain("<handoff>");
			expect(prompt).toContain("git status");
			// No second note for a handoff that was announced already.
			expect(manager.createThoughtActivity).not.toHaveBeenCalled();
		});

		it("R11: a handoff cancelled by a stop leaves no runnerHandoff behind and posts no note", async () => {
			const release = holdFetch();
			const delivery = deliverLimit({
				runnerType: "claude",
				superseded: false,
			});
			await vi.advanceTimersByTimeAsync(0);
			await worker.handleStopSignal(stopWebhook);
			release();
			await delivery;
			await vi.advanceTimersByTimeAsync(0);
			expect(geminiConfigs).toHaveLength(0);
			expect(session.metadata.runnerHandoff).toBeUndefined();
			expect(manager.createThoughtActivity).not.toHaveBeenCalled();
		});

		it("R12: a stop on parked work removes it and sets no stop flag", async () => {
			const store = worker.runnerAvailabilityStore;
			for (const r of ["claude", "gemini"] as const) {
				store.markUnavailable(r, new Date("2026-12-07T15:00:00Z"), {
					reason: "t",
				});
			}
			await worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"go",
				"",
				false,
			);
			expect(store.listWaiting()).toHaveLength(1);
			await worker.handleStopSignal(stopWebhook);
			expect(store.listWaiting()).toEqual([]);
			expect(manager.requestSessionStop).not.toHaveBeenCalled();
		});

		it("R13: a prompt while stored work is starting is held and delivered to the run that is starting, not to a second runner", async () => {
			const store = worker.runnerAvailabilityStore;
			for (const r of ["claude", "gemini"] as const) {
				store.markUnavailable(r, new Date("2026-12-07T15:00:00Z"), {
					reason: "t",
				});
			}
			await worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"go",
				"",
				false,
			);
			// The check before the start takes a while.
			let releaseCheck!: () => void;
			worker.validateWaitingWork = vi.fn(
				() =>
					new Promise((resolve) => {
						releaseCheck = () => resolve({ ok: true });
					}),
			);
			await vi.advanceTimersByTimeAsync(37 * 60_000 + 5_000 + 120_000);
			expect(worker.runnerFailover.isStarting("s1")).toBe(true);

			await worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"and also this",
				"",
				false,
			);
			expect(claudeConfigs.length + geminiConfigs.length).toBe(0); // no second runner
			releaseCheck();
			await vi.advanceTimersByTimeAsync(0);
			expect(claudeConfigs.length + geminiConfigs.length).toBe(1);
			const runner = geminiConfigs.length ? geminiRunner : claudeRunner;
			const prompt = (runner.startStreaming ?? runner.start).mock
				.calls[0][0] as string;
			expect(prompt).toContain("THE TASK PROMPT");
			expect(prompt).toContain("and also this");
		});

		it("R13: a prompt that arrives while a runner waits for a slot goes to it once it has started", async () => {
			worker.startWillQueue = () => true;
			claudeRunner.startStreaming.mockReturnValue(new Promise(() => {}));
			void worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"go",
				"",
				false,
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(worker.runnerFailover.isStarting("s1")).toBe(true);

			await worker.handlePromptWithStreamingCheck(
				session,
				repo,
				"s1",
				manager,
				"hold on, one more thing",
				"",
				false,
				[],
				"test",
				"test-workspace",
			);
			expect(claudeConfigs).toHaveLength(1); // no second runner
			expect(claudeRunner.addStreamMessage).not.toHaveBeenCalled();

			claudeRunner.isRunning.mockReturnValue(true); // the slot freed, it runs
			await worker.handleClaudeMessage(
				"s1",
				{ type: "assistant", message: { content: [] } },
				repo.id,
				{ runnerType: "claude", superseded: false },
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(claudeRunner.addStreamMessage).toHaveBeenCalledWith(
				expect.stringContaining("hold on, one more thing"),
			);
			expect(claudeConfigs).toHaveLength(1);
		});

		it("R14: a runner that Cyrus stops marks its own run, so its error result is never read as a limit", async () => {
			const origin: RunnerOrigin = { runnerType: "gemini", superseded: false };
			const cfg: any = {};
			worker.runnerOrigins.set(cfg, origin);
			const runner = worker.createRunnerForType("gemini", cfg);
			runner.stop();
			expect(origin.stopped).toBe(true);
			await worker.handleClaudeMessage(
				"s1",
				{
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
					errors: ["429 RESOURCE_EXHAUSTED quota (stderr of the stopped agy)"],
				},
				repo.id,
				origin,
			);
			expect(worker.runnerAvailabilityStore.isAvailable("gemini")).toBe(true);
			expect(manager.prepareForRunnerHandoff).not.toHaveBeenCalled();
			expect(manager.handleClaudeMessage).toHaveBeenCalledTimes(1); // forwarded normally
		});

		// ---- review round 3 ---------------------------------------------------
		const unassignWebhook = {
			notification: { issue: { id: "issue-123", identifier: "TEST-123" } },
		};

		it("N1: a graceful shutdown keeps queued and parked entries in the file; the next process starts each once", async () => {
			worker.claudeRunnerSlots = new SessionSemaphore(1);
			await worker.claudeRunnerSlots.acquire(); // another session holds the only slot
			manager.getAllAgentRunners = vi.fn(() => [session.agentRunner]);
			const resume = worker.resumeAgentSession(
				session,
				repo,
				"s1",
				manager,
				"please continue",
				"",
				false,
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(
				worker.runnerAvailabilityStore.listWaiting().map((w: any) => w.id),
			).toEqual(["session:s1"]);
			await worker.runnerFailover.waitFor(
				{
					kind: "resume",
					sessionId: "parked",
					issueId: "issue-p",
					issueIdentifier: "TEST-9",
					payload: { promptBody: "parked prompt", repositoryId: "test-repo" },
				},
				{},
			);

			await worker.stop(); // SIGTERM: stops every runner, cancelling the queued start
			await resume;
			expect(
				worker.runnerAvailabilityStore.listWaiting().map((w: any) => w.id),
			).toEqual(["session:s1", "session:parked"]);

			const w = bootWorker();
			w.resumeAgentSession = vi.fn().mockResolvedValue(undefined);
			w.runnerFailover.arm();
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(w.resumeAgentSession).toHaveBeenCalledTimes(2);
			const prompts = w.resumeAgentSession.mock.calls.map((c: any[]) => c[4]);
			expect(prompts).toEqual(["please continue", "parked prompt"]);
		});

		it.each([
			["a stop signal", (w: any) => w.handleStopSignal(stopWebhook)],
			[
				"an unassignment",
				(w: any) =>
					w.handleIssueUnassignedWebhook(unassignWebhook).catch(() => {}),
			],
			[
				"a closed issue",
				(w: any) =>
					w
						.handleIssueStateChangeMessage({
							workItemId: "issue-123",
							workItemIdentifier: "TEST-123",
						})
						.catch(() => {}),
			],
		])("N3: %s while stored work is being started cancels that start", async (_name, trigger) => {
			writeState([startEntry()]);
			issueDelegate = "cyrus-app";
			const w = bootWorker();
			let continueStart!: () => void;
			let cancelledSeen: boolean | undefined;
			w.initializeAgentRunner = vi.fn(async () => {
				await new Promise<void>((r) => {
					continueStart = r;
				});
				// The checkpoint every start passes before it attaches a runner.
				cancelledSeen = w.isHandoffCancelled("s1");
			});
			w.runnerFailover.arm();
			await vi.advanceTimersByTimeAsync(0);
			expect(w.initializeAgentRunner).toHaveBeenCalledTimes(1);
			await trigger(w);
			continueStart();
			await vi.advanceTimersByTimeAsync(0);
			expect(cancelledSeen).toBe(true);
			expect(w.runnerAvailabilityStore.listWaiting()).toEqual([]);
			expect(w.handoffs.has("s1")).toBe(false); // nothing left behind
		});

		it("F2: a cancelled start record with no start under way never holds a prompt", () => {
			const w = bootWorker();
			w.beginHandoff("s1", true);
			w.cancelHandoff("s1");
			const held = w.holdPromptDuringHandoff("s1", {
				promptBody: "hello",
			} as any);
			expect(held).toBe(false);
			expect(w.handoffs.has("s1")).toBe(false);
		});

		it("F5: a stop during a wake start does not park the work again", async () => {
			const w = bootWorker();
			w.beginHandoff("s1", true);
			w.postInstantAcknowledgment = vi.fn(async () => {});
			w.createCyrusAgentSession = vi.fn(async () => ({
				session: { id: "s1", metadata: {} },
				fullIssue: { id: "issue-1", identifier: "EM-1" },
				workspace: {},
				attachmentResult: { manifest: "" },
				attachmentsDir: "",
				allowedDirectories: [],
			}));
			// The stop arrives while the labels are read.
			w.fetchIssueLabels = vi.fn(async () => {
				w.cancelHandoff("s1");
				return [];
			});
			w.planRunnerAvailability = vi.fn(async () => ({ action: "wait" }));
			await w
				.initializeAgentRunner(
					{ id: "s1", issue: { id: "issue-1", identifier: "EM-1" } },
					[{ id: "test-repo" }],
					"ws",
					undefined,
					undefined,
					undefined,
					undefined,
					true,
				)
				.catch(() => {});
			expect(w.planRunnerAvailability).not.toHaveBeenCalled();
		});

		it("N7: a Claude start that waits for a full Claude cap does not hold a global slot", async () => {
			worker.runnerSlots = new SessionSemaphore(2);
			worker.claudeRunnerSlots = new SessionSemaphore(1);
			await worker.claudeRunnerSlots.acquire(); // Claude is full
			const claude = worker.createRunnerForType("claude", {} as any);
			void claude.startStreaming("waits for a Claude slot");
			await vi.advanceTimersByTimeAsync(0);
			expect(worker.runnerSlots.active).toBe(0); // the global slot is still free
			// Gemini has a free slot of its own and starts at once.
			const gemini = worker.createRunnerForType("gemini", {} as any);
			void gemini.start("gemini work");
			await vi.advanceTimersByTimeAsync(0);
			expect(geminiRunner.start).toHaveBeenCalledWith("gemini work");
		});

		it("N2: warm sessions are exempt from the Claude cap (a warm runner would hold its slot for ever)", async () => {
			process.env.CYRUS_ENABLE_WARM_SESSIONS = "1";
			try {
				worker.claudeRunnerSlots = new SessionSemaphore(1);
				await worker.claudeRunnerSlots.acquire();
				expect(worker.startWillQueue("claude")).toBe(false);
				const warm = worker.createRunnerForType("claude", {} as any);
				void warm.startStreaming("sixth warm session");
				await vi.advanceTimersByTimeAsync(0);
				expect(claudeRunner.startStreaming).toHaveBeenCalledWith(
					"sixth warm session",
				);
			} finally {
				delete process.env.CYRUS_ENABLE_WARM_SESSIONS;
			}
		});

		it("N2: a session that only waits for a wakeup it scheduled gives its slots back at the result", async () => {
			worker.runnerSlots = new SessionSemaphore(5);
			worker.claudeRunnerSlots = new SessionSemaphore(1);
			claudeRunner.getPendingWork = vi.fn(() => ({
				sessionCrons: [{ id: "c1" }],
				backgroundTasks: [],
			}));
			claudeRunner.startStreaming = vi.fn(() => new Promise(() => {}));
			const runner = worker.createRunnerForType("claude", {} as any);
			session.agentRunner = runner;
			void runner.startStreaming("work");
			await vi.advanceTimersByTimeAsync(0);
			expect(worker.claudeRunnerSlots.active).toBe(1);
			await worker.handleClaudeMessage(
				"s1",
				{ type: "result", subtype: "success" },
				repo.id,
				{ runnerType: "claude", superseded: false },
			);
			expect(worker.claudeRunnerSlots.active).toBe(0);
			expect(worker.runnerSlots.active).toBe(0);
		});

		it("N2: a finished turn with no pending wakeup keeps its slot", async () => {
			worker.claudeRunnerSlots = new SessionSemaphore(1);
			claudeRunner.getPendingWork = vi.fn(() => ({
				sessionCrons: [],
				backgroundTasks: [],
			}));
			claudeRunner.startStreaming = vi.fn(() => new Promise(() => {}));
			const runner = worker.createRunnerForType("claude", {} as any);
			session.agentRunner = runner;
			void runner.startStreaming("work");
			await vi.advanceTimersByTimeAsync(0);
			await worker.handleClaudeMessage(
				"s1",
				{ type: "result", subtype: "success" },
				repo.id,
				{ runnerType: "claude", superseded: false },
			);
			expect(worker.claudeRunnerSlots.active).toBe(1);
		});

		it("N10: a stop while a resume is under way (no runner running yet) cancels it, with the failover off too", async () => {
			process.env.CYRUS_RUNNER_FAILOVER = "off";
			try {
				const w = bootWorker();
				w.sessionRepositories.set("s1", repo.id);
				let releaseFetch!: () => void;
				w.fetchFullIssueDetails = vi.fn(
					() =>
						new Promise((resolve) => {
							releaseFetch = () =>
								resolve({
									id: "issue-123",
									identifier: "TEST-123",
									description: "Do the thing",
								});
						}),
				);
				w.fetchIssueLabels = vi.fn().mockResolvedValue([]);
				w.savePersistedState = vi.fn().mockResolvedValue(undefined);
				w.buildAgentRunnerConfig = vi.fn(async () => ({
					config: {},
					runnerType: "claude",
				}));
				w.determineSystemPromptFromLabels = vi
					.fn()
					.mockResolvedValue(undefined);
				w.gitService.getGitMetadataDirectoriesForWorkspace = vi.fn(() => []);
				const resume = w.resumeAgentSession(
					session,
					repo,
					"s1",
					manager,
					"go on",
					"",
					false,
				);
				await vi.advanceTimersByTimeAsync(0);
				await w.handleStopSignal(stopWebhook);
				expect(manager.requestSessionStop).not.toHaveBeenCalled(); // no runner, no flag
				releaseFetch();
				await resume;
				await vi.advanceTimersByTimeAsync(0);
				expect(manager.addAgentRunner).not.toHaveBeenCalled();
				expect(claudeRunner.startStreaming).not.toHaveBeenCalled();
				expect(w.handoffs.has("s1")).toBe(false);
			} finally {
				delete process.env.CYRUS_RUNNER_FAILOVER;
			}
		});

		it("N10: with the failover off a prompt for a restored entry that has not started yet is added to it, not started as a second run", async () => {
			process.env.CYRUS_RUNNER_FAILOVER = "off";
			try {
				writeState([
					startEntry({ kind: "resume", payload: { promptBody: "first" } }),
				]);
				const w = bootWorker(); // not armed: the entry is stored, not started
				w.resumeAgentSession = worker.resumeAgentSession.bind(w);
				const sess = { ...session, agentRunner: undefined };
				await w.resumeAgentSession(
					sess,
					repo,
					"s1",
					manager,
					"second",
					"",
					false,
				);
				const entry = w.runnerAvailabilityStore.getWaiting("session:s1");
				expect(entry.payload.followUps).toEqual([
					expect.objectContaining({ promptBody: "second" }),
				]);
				expect(claudeConfigs).toHaveLength(0);
			} finally {
				delete process.env.CYRUS_RUNNER_FAILOVER;
			}
		});

		it("N8: a start cancelled before it got a slot resolves without a result and callers do not dereference it", async () => {
			worker.claudeRunnerSlots = new SessionSemaphore(1);
			await worker.claudeRunnerSlots.acquire();
			const runner = worker.createRunnerForType("claude", {} as any);
			const started = runner.startStreaming("queued");
			await vi.advanceTimersByTimeAsync(0);
			runner.stop();
			await expect(started).resolves.toBeUndefined();
		});
	});
});
