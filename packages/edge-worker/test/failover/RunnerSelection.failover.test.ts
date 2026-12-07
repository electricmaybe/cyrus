import type { CyrusAgentSession, EdgeWorkerConfig, ILogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type IChatToolResolver,
	type IMcpConfigProvider,
	RunnerConfigBuilder,
} from "../../src/RunnerConfigBuilder.js";
import { RunnerSelectionService } from "../../src/RunnerSelectionService.js";

const ENV = [
	"CLAUDE_CODE_OAUTH_TOKEN",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"OPENAI_API_KEY",
	"CURSOR_API_KEY",
	"CYRUS_GEMINI_PATH",
	"CYRUS_GEMINI_USE_AGY",
	"CYRUS_RUNNER_FAILOVER",
] as const;

describe("runner selection while Claude is unavailable", () => {
	const saved: Record<string, string | undefined> = {};
	let claudeLimited: boolean;

	beforeEach(() => {
		for (const k of ENV) {
			saved[k] = process.env[k];
			delete process.env[k];
		}
		// Claude is the default runner and agy is configured.
		process.env.CYRUS_GEMINI_PATH = "agy";
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "x";
		claudeLimited = true;
	});
	afterEach(() => {
		for (const k of ENV) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	});

	const service = (config: Partial<EdgeWorkerConfig> = {}) => {
		const s = new RunnerSelectionService(config as EdgeWorkerConfig);
		s.setAvailabilityProvider({ isClaudeUnavailable: () => claudeLimited });
		return s;
	};

	it("sends a new session with no explicit runner to Gemini with the default Gemini model", () => {
		const sel = service().determineRunnerSelection([], "plain description");
		expect(sel.runnerType).toBe("gemini");
		expect(sel.explicit).toBe(false);
		expect(sel.modelOverride).toBe("gemini-4-neon");
	});

	it("treats a repository default runner as a default, not an explicit choice", () => {
		const sel = service().determineRunnerSelection([], "x", "claude");
		expect(sel.runnerType).toBe("gemini");
	});

	it.each([
		["[agent=claude] tag", [], "[agent=claude] do it"],
		["[model=opus] tag", [], "[model=opus]"],
		["claude agent label", ["claude"], ""],
		["model label", ["sonnet"], ""],
		["provider/model label", ["claude/opus"], ""],
	])("an explicit selector wins: %s", (_name, labels, description) => {
		const sel = service().determineRunnerSelection(labels, description);
		expect(sel.runnerType).toBe("claude");
		expect(sel.explicit).toBe(true);
	});

	it("explicit Gemini stays Gemini and explicit codex is untouched", () => {
		expect(service().determineRunnerSelection(["gemini"], "").runnerType).toBe(
			"gemini",
		);
		expect(
			service().determineRunnerSelection([], "[agent=codex]").runnerType,
		).toBe("codex");
	});

	it("goes back to Claude when Claude is available again", () => {
		claudeLimited = false;
		const sel = service().determineRunnerSelection([], "");
		expect(sel.runnerType).toBe("claude");
		expect(sel.modelOverride).toBe("opus");
	});

	it("is off when CYRUS_RUNNER_FAILOVER=off", () => {
		process.env.CYRUS_RUNNER_FAILOVER = "off";
		expect(service().isFailoverEnabled()).toBe(false);
		expect(service().determineRunnerSelection([], "").runnerType).toBe(
			"claude",
		);
	});

	it("is off when Gemini is not configured", () => {
		delete process.env.CYRUS_GEMINI_PATH;
		expect(service().isFailoverEnabled()).toBe(false);
		expect(service().determineRunnerSelection([], "").runnerType).toBe(
			"claude",
		);
	});

	it("is off when the default runner is not Claude", () => {
		expect(service({ defaultRunner: "codex" }).isFailoverEnabled()).toBe(false);
	});
});

describe("RunnerConfigBuilder pin after a handoff", () => {
	const logger = {
		debug() {},
		info() {},
		warn() {},
		error() {},
	} as unknown as ILogger;

	const builder = (selector: RunnerSelectionService) =>
		new RunnerConfigBuilder(
			{ buildChatAllowedTools: () => [] } as IChatToolResolver,
			{
				buildMcpConfig: () => ({}),
				buildMergedMcpConfigPath: () => undefined,
			} as IMcpConfigProvider,
			selector,
		);

	const input = (session: Partial<CyrusAgentSession>) =>
		({
			session: { id: "s1", workspace: { path: "/tmp/ws" }, ...session },
			repository: {
				id: "r1",
				repositoryPath: "/tmp/repo",
				linearWorkspaceId: "w",
			},
			sessionId: "s1",
			allowedTools: [],
			allowedDirectories: ["/tmp/ws"],
			disallowedTools: [],
			labels: [],
			issueDescription: "",
			cyrusHome: "/tmp/home",
			logger,
			linearWorkspaceId: "w",
			requireLinearWorkspaceId: () => "w",
		}) as never;

	beforeEach(() => {
		for (const k of ENV) delete process.env[k];
		process.env.CYRUS_GEMINI_PATH = "agy";
		process.env.CLAUDE_CODE_OAUTH_TOKEN = "x";
	});

	it("without a handoff a session with a Claude id is pinned to Claude even if Claude is limited", () => {
		const s = new RunnerSelectionService({} as EdgeWorkerConfig);
		s.setAvailabilityProvider({ isClaudeUnavailable: () => true });
		const { runnerType } = builder(s).buildIssueConfig(
			input({ claudeSessionId: "c1" }),
		);
		expect(runnerType).toBe("claude"); // the existing pin; the hand-over is applied by EdgeWorker
	});

	it("after a handoff the session stays on Gemini, even when Claude is available again and a Claude id is still stored", () => {
		const s = new RunnerSelectionService({} as EdgeWorkerConfig);
		s.setAvailabilityProvider({ isClaudeUnavailable: () => false });
		const { runnerType, config } = builder(s).buildIssueConfig(
			input({
				claudeSessionId: "c1",
				metadata: { runnerHandoff: { from: "claude", to: "gemini", at: 1 } },
			}),
		);
		expect(runnerType).toBe("gemini");
		expect(config.model).toBe("gemini-4-neon");
	});

	const chatInput = (runnerType?: "claude" | "gemini") =>
		({
			workspacePath: "/tmp/chat-ws",
			systemPrompt: "x",
			sessionId: "c1",
			cyrusHome: "/tmp/home",
			platformName: "slack",
			logger,
			runnerType,
			onMessage: () => {},
			onError: () => {},
		}) as never;

	it("a new chat session goes to Gemini while Claude is limited and to Claude otherwise; a resumed one keeps its runner", () => {
		const s = new RunnerSelectionService({} as EdgeWorkerConfig);
		let limited = true;
		s.setAvailabilityProvider({ isClaudeUnavailable: () => limited });
		expect(builder(s).buildChatConfig(chatInput()).runnerType).toBe("gemini");
		expect(builder(s).buildChatConfig(chatInput("claude")).runnerType).toBe(
			"claude",
		);
		limited = false;
		expect(builder(s).buildChatConfig(chatInput()).runnerType).toBe("claude");
	});
});
