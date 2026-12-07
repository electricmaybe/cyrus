import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { LinearClient } from "@linear/sdk";
import { ClaudeRunner } from "cyrus-claude-runner";
import { CodexRunner } from "cyrus-codex-runner";
import { CursorRunner } from "cyrus-cursor-runner";
import { GeminiRunner } from "cyrus-gemini-runner";
import { LinearEventTransport } from "cyrus-linear-event-transport";
import { OpenCodeRunner } from "cyrus-opencode-runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { AVAILABILITY_FILE_NAME } from "../src/failover/RunnerAvailabilityStore.js";
import { SharedApplicationServer } from "../src/SharedApplicationServer.js";
import type { EdgeWorkerConfig, RepositoryConfig } from "../src/types.js";
import { TEST_CYRUS_HOME } from "./test-dirs.js";

/**
 * Wiring test with the real AgentSessionManager and the real
 * buildAgentRunnerConfig / onMessage path. Only the runner classes are fake,
 * and their start() stays pending like the real ones (it resolves when the
 * session ends).
 */
vi.mock("cyrus-claude-runner");
vi.mock("cyrus-codex-runner");
vi.mock("cyrus-cursor-runner");
vi.mock("cyrus-gemini-runner");
vi.mock("cyrus-opencode-runner");
vi.mock("cyrus-linear-event-transport");
vi.mock("@linear/sdk");
vi.mock("../src/SharedApplicationServer.js");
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
// The three messages of a real limit (shapes from the production log).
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
		session_id: "claude-conv-1",
	},
	{
		type: "assistant",
		message: {
			role: "assistant",
			model: "<synthetic>",
			content: [{ type: "text", text: LIMIT_TEXT }],
		},
		session_id: "claude-conv-1",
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
		session_id: "claude-conv-1",
	},
];

describe("EdgeWorker - usage-limit failover wiring (real session manager)", () => {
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
	const workspacePath = join(TEST_CYRUS_HOME, "wiring-ws", "TEST-123");
	const savedEnv: Record<string, string | undefined> = {};
	let worker: any;
	let issueState: { type: string } | undefined;
	let issueDelegate: string | undefined;
	let activities: Array<{ content: any; sessionId: string }>;
	let claudeConfigs: any[];
	let geminiConfigs: any[];
	let claudeRunner: any;
	let geminiRunner: any;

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
		mkdirSync(workspacePath, { recursive: true });
		for (const m of ["log", "error", "warn", "info", "debug"] as const) {
			vi.spyOn(console, m).mockImplementation(() => {});
		}

		claudeConfigs = [];
		geminiConfigs = [];
		const pending = () => new Promise(() => {});
		claudeRunner = {
			supportsStreamingInput: true,
			start: vi.fn(pending),
			startStreaming: vi.fn(pending),
			addStreamMessage: vi.fn(),
			stop: vi.fn(),
			isRunning: vi.fn().mockReturnValue(true),
		};
		geminiRunner = {
			supportsStreamingInput: false,
			start: vi.fn(pending),
			stop: vi.fn(),
			isRunning: vi.fn().mockReturnValue(true),
		};
		claudeRunner.stop.mockImplementation(() =>
			claudeRunner.isRunning.mockReturnValue(false),
		);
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

		worker = new EdgeWorker({
			proxyUrl: "http://localhost:3000",
			cyrusHome: TEST_CYRUS_HOME,
			repositories: [repo],
			linearWorkspaces: { "test-workspace": { linearToken: "t" } },
			handlers: {},
		} as EdgeWorkerConfig);
		worker.runnerFailover.arm(); // start() does this once the service is ready
		// The issue the stored work belongs to is open and delegated (checked
		// before stored work starts).
		issueState = { type: "started" };
		issueDelegate = undefined;
		worker.issueTrackers.set("test-workspace", {
			fetchIssue: vi.fn(async () => ({
				state: Promise.resolve(issueState),
				delegateId: issueDelegate,
			})),
		});
		worker.fetchFullIssueDetails = vi.fn().mockResolvedValue({
			id: "issue-123",
			identifier: "TEST-123",
			description: "Do the thing",
		});
		worker.fetchIssueLabels = vi.fn().mockResolvedValue([]);
		worker.determineSystemPromptFromLabels = vi
			.fn()
			.mockResolvedValue(undefined);
		worker.buildSessionPrompt = vi.fn().mockResolvedValue("THE TASK PROMPT");
		worker.savePersistedState = vi.fn().mockResolvedValue(undefined);
		worker.gitService.getGitMetadataDirectoriesForWorkspace = vi.fn(() => []);
		worker.sessionRepositories.set("s1", repo.id);
		// A parent session exists: it must not be resumed with the limit text.
		vi.spyOn(
			worker.globalSessionRegistry,
			"getParentSessionId",
		).mockReturnValue("parent-1");
		worker.handleResumeParentSession = vi.fn().mockResolvedValue(undefined);

		activities = [];
		worker.agentSessionManager.setActivitySink("s1", {
			id: "test-sink",
			postActivity: vi.fn(async (sessionId: string, content: any) => {
				activities.push({ sessionId, content });
				return { activityId: `a${activities.length}` };
			}),
		} as any);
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
		if (existsSync(workspacePath)) rmSync(workspacePath, { recursive: true });
	});

	it("moves a running Claude session to Gemini through the runner's own onMessage", async () => {
		const manager = worker.agentSessionManager;
		const session = manager.createCyrusAgentSession(
			"s1",
			"issue-123",
			{ id: "issue-123", identifier: "TEST-123", title: "T", branchName: "b" },
			{ path: workspacePath, isGitWorktree: true },
			"linear",
			[],
		);
		session.claudeSessionId = "claude-conv-1";

		// The real config builder produces the real onMessage wiring.
		const { config, runnerType } = await worker.buildAgentRunnerConfig(
			session,
			repo,
			"s1",
			undefined,
			["Read"],
			[workspacePath],
			[],
			undefined,
			[],
			"Do the thing",
			undefined,
			"test-workspace",
			undefined,
			"linear",
			false,
		);
		expect(runnerType).toBe("claude");
		const oldRunner = worker.createRunnerForType(runnerType, config);
		manager.addAgentRunner("s1", oldRunner);
		const oldStart = oldRunner.startStreaming("first prompt"); // stays pending
		void oldStart;

		// The runner emits the limit messages through its onMessage callback,
		// fire and forget, like the real runner.
		for (const m of limitMessages) config.onMessage(m);
		// Real file system calls are involved, so wait for the outcome.
		await vi.waitFor(() => expect(geminiRunner.start).toHaveBeenCalled());

		// Activities: one short note, nothing carrying the limit text, no
		// response or error.
		const posted = activities.map((a) => a.content);
		expect(posted.filter((c) => c.type === "thought")).toEqual([
			{
				type: "thought",
				body: "Claude usage limit reached (5-hour limit, resets 15:00 UTC). Continuing on Gemini (gemini-4-neon).",
			},
		]);
		expect(posted.filter((c) => c.type === "response")).toEqual([]);
		expect(posted.filter((c) => c.type === "error")).toEqual([]);
		expect(JSON.stringify(posted)).not.toContain("hit your");
		expect(JSON.stringify(posted)).not.toContain("@");

		// The new runner is Gemini, attached to the same session, in the same worktree.
		expect(geminiConfigs).toHaveLength(1);
		expect(geminiConfigs[0].workingDirectory).toBe(workspacePath);
		expect(geminiConfigs[0].resumeSessionId).toBeUndefined();
		// (the Gemini runner is wrapped by the concurrency cap, so compare by effect)
		const attached = manager.getSession("s1")?.agentRunner;
		expect(attached).not.toBe(oldRunner);
		expect(attached?.supportsStreamingInput).toBe(false);
		expect(geminiRunner.start).toHaveBeenCalledTimes(1);
		const prompt = geminiRunner.start.mock.calls[0][0] as string;
		expect(prompt).toContain("THE TASK PROMPT");
		expect(prompt).toContain("<handoff>");
		expect(prompt).not.toContain(LIMIT_TEXT);
		expect(claudeRunner.stop).toHaveBeenCalled();

		// The limit result never reached the parent.
		expect(worker.handleResumeParentSession).not.toHaveBeenCalled();

		// Anything the old run still emits is dropped.
		activities.length = 0;
		config.onMessage({
			type: "assistant",
			message: { role: "assistant", content: [{ type: "text", text: "late" }] },
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(activities).toEqual([]);

		// The state file records the limit.
		expect(worker.runnerAvailabilityStore.isAvailable("claude")).toBe(false);
	});
});
