import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";
import type { EdgeWorkerConfig } from "../src/types.js";

// Mock fs/promises
vi.mock("fs/promises", () => ({
	readFile: vi.fn(),
	writeFile: vi.fn(),
	mkdir: vi.fn(),
	rename: vi.fn(),
	readdir: vi.fn().mockResolvedValue([]),
}));

// Mock dependencies
vi.mock("cyrus-claude-runner");
vi.mock("cyrus-codex-runner");
vi.mock("cyrus-gemini-runner");
vi.mock("cyrus-linear-event-transport");
vi.mock("@linear/sdk");
vi.mock("../src/SharedApplicationServer.js", () => ({
	SharedApplicationServer: vi.fn().mockImplementation(function () {
		return {
			initializeFastify: vi.fn(),
			getFastifyInstance: vi.fn().mockReturnValue({
				get: vi.fn(),
				post: vi.fn(),
			}),
			start: vi.fn().mockResolvedValue(undefined),
			stop: vi.fn().mockResolvedValue(undefined),
			getWebhookUrl: vi.fn().mockReturnValue("http://localhost:3456/webhook"),
		};
	}),
}));
vi.mock("../src/AgentSessionManager.js", () => ({
	AgentSessionManager: vi.fn().mockImplementation(function () {
		return {
			getAllAgentRunners: vi.fn().mockReturnValue([]),
			getAllSessions: vi.fn().mockReturnValue([]),
			createCyrusAgentSession: vi.fn(),
			getSession: vi.fn(),
			getActiveSessionsByIssueId: vi.fn().mockReturnValue([]),
			setActivitySink: vi.fn(),
			on: vi.fn(), // EventEmitter method
			emit: vi.fn(), // EventEmitter method
		};
	}),
}));
vi.mock("cyrus-core", async (importOriginal) => {
	const actual = (await importOriginal()) as any;
	return {
		...actual,
		isAgentSessionCreatedWebhook: vi.fn().mockReturnValue(false),
		isAgentSessionPromptedWebhook: vi.fn().mockReturnValue(false),
		isIssueAssignedWebhook: vi.fn().mockReturnValue(false),
		isIssueCommentMentionWebhook: vi.fn().mockReturnValue(false),
		isIssueNewCommentWebhook: vi.fn().mockReturnValue(false),
		isIssueUnassignedWebhook: vi.fn().mockReturnValue(false),
		PersistenceManager: vi.fn().mockImplementation(function () {
			return {
				loadEdgeWorkerState: vi.fn().mockResolvedValue(null),
				saveEdgeWorkerState: vi.fn().mockResolvedValue(undefined),
			};
		}),
	};
});
vi.mock("file-type");
vi.mock("chokidar", () => ({
	watch: vi.fn().mockReturnValue({
		on: vi.fn().mockReturnThis(),
		close: vi.fn().mockResolvedValue(undefined),
	}),
}));

describe("EdgeWorker - CTO review webhook wiring", () => {
	let edgeWorker: EdgeWorker | undefined;
	const tracker = { fetchIssue: vi.fn(), fetchCurrentUser: vi.fn() };

	const config = (): EdgeWorkerConfig => ({
		platform: "linear",
		cyrusHome: "/test/.cyrus",
		repositories: [
			{
				id: "test-repo",
				name: "Test Repo",
				repositoryPath: "/test/repo",
				workspaceBaseDir: "/test/workspaces",
				baseBranch: "main",
				linearWorkspaceId: "test-workspace",
				isActive: true,
			},
		],
		linearWorkspaces: { "test-workspace": { linearToken: "test-token" } },
	});

	const statusChanged = {
		type: "AppUserNotification",
		action: "issueStatusChanged",
		organizationId: "test-workspace",
		appUserId: "app-user",
		createdAt: "2026-12-10T06:00:00.000Z",
		notification: {
			type: "issueStatusChanged",
			issueId: "issue-1",
			issue: { id: "issue-1", identifier: "EM-1" },
		},
	};

	function create(): { worker: any; checkIssue: ReturnType<typeof vi.fn> } {
		edgeWorker = new EdgeWorker(config());
		const worker = edgeWorker as any;
		worker.issueTrackers.set("test-workspace", tracker);
		const checkIssue = vi.fn().mockResolvedValue(undefined);
		worker.ctoReviewWebhook.checkIssue = checkIssue;
		return { worker, checkIssue };
	}

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		try {
			await edgeWorker?.stop();
		} catch {
			// Ignore cleanup errors
		}
		edgeWorker = undefined;
	});

	it("checks the issue on issueStatusChanged and after a session result", async () => {
		vi.stubEnv("CTO_WEBHOOK_URL", "https://openbot.test/hook");
		vi.stubEnv("CTO_WEBHOOK_SECRET", "secret");
		const { worker, checkIssue } = create();

		await worker.handleWebhook(statusChanged, []);
		expect(checkIssue).toHaveBeenCalledWith(
			"issue-1",
			tracker,
			"issueStatusChanged",
		);

		worker.agentSessionManager.getSession.mockReturnValue({
			id: "session-1",
			issueContext: {
				trackerId: "linear",
				issueId: "issue-2",
				issueIdentifier: "EM-2",
			},
		});
		worker.sessionRepositories.set("session-1", "test-repo");
		worker.agentSessionManager.handleClaudeMessage = vi.fn();
		await worker.handleClaudeMessage(
			"session-1",
			{ type: "result", subtype: "success" },
			"test-repo",
		);
		expect(checkIssue).toHaveBeenCalledWith(
			"issue-2",
			tracker,
			"session result",
		);
	});

	it("does nothing when the env vars are not set", async () => {
		vi.stubEnv("CTO_WEBHOOK_URL", "");
		vi.stubEnv("CTO_WEBHOOK_SECRET", "secret");
		const { worker, checkIssue } = create();

		expect(worker.ctoReviewWebhook.isEnabled()).toBe(false);
		await worker.handleWebhook(statusChanged, []);
		expect(checkIssue).not.toHaveBeenCalled();
	});
});
