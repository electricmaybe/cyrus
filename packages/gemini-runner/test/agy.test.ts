import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
	spawn: vi.fn(),
}));

vi.mock("node:readline", () => ({
	createInterface: vi.fn(),
}));

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { GeminiRunner } from "../src/GeminiRunner.js";
import { safeParseAgyStreamEvent } from "../src/schemas.js";
import {
	convertToAgyMcpConfig,
	setupAgyMcpConfig,
} from "../src/settingsGenerator.js";

const mockSpawn = vi.mocked(spawn);
const mockCreateInterface = vi.mocked(createInterface);

class AgyProcessEmulator extends EventEmitter {
	stdout = new EventEmitter() as NodeJS.ReadableStream & EventEmitter;
	stderr = new EventEmitter() as NodeJS.ReadableStream & EventEmitter;
	stdin = { write: vi.fn(), end: vi.fn(), destroyed: false };
	private handlers: Array<(line: string) => void> = [];

	constructor() {
		super();
		mockCreateInterface.mockImplementation(() => {
			const rl = new EventEmitter() as any;
			rl.on = (ev: string, fn: (line: string) => void) => {
				if (ev === "line") this.handlers.push(fn);
				return rl;
			};
			rl.close = vi.fn();
			return rl;
		});
	}

	emitLine(obj: unknown) {
		const line = typeof obj === "string" ? obj : JSON.stringify(obj);
		for (const h of this.handlers) h(line);
	}
}

describe("Antigravity (agy) integration", () => {
	let tempDir: string;

	beforeEach(() => {
		vi.clearAllMocks();
		tempDir = mkdtempSync(join(tmpdir(), "cyrus-agy-test-"));
	});

	afterEach(async () => {
		await new Promise((r) => setTimeout(r, 50));
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("parses agy init, step_update, and result stream-json lines", () => {
		const init = safeParseAgyStreamEvent(
			JSON.stringify({
				event: "init",
				conversation_id: "conv-123",
				init: {
					cwd: "/work",
					tools: ["run_command"],
					permission_mode: "always-proceed",
				},
			}),
		);
		expect(init?.event).toBe("init");

		const tool = safeParseAgyStreamEvent(
			JSON.stringify({
				event: "step_update",
				step_update: {
					conversation_id: "conv-123",
					step_index: 1,
					state: "DONE",
					step_type: "tool",
					tool_name: "run_command",
					tool_info: {
						name: "run_command",
						parameters: { CommandLine: "echo hi" },
						output: "hi\n",
					},
				},
			}),
		);
		expect(tool?.event).toBe("step_update");

		const result = safeParseAgyStreamEvent(
			JSON.stringify({
				event: "result",
				result: {
					conversation_id: "conv-123",
					status: "SUCCESS",
					response: "Done",
					duration_seconds: 1.5,
					num_turns: 1,
					usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
				},
			}),
		);
		expect(result?.event).toBe("result");
	});

	it("converts HTTP and stdio MCP servers into agy mcp_config.json format", () => {
		const httpCfg = convertToAgyMcpConfig("linear", {
			type: "http",
			url: "https://mcp.linear.app/mcp",
			headers: { Authorization: "Bearer tok" },
		});
		expect(httpCfg).toEqual({
			serverUrl: "https://mcp.linear.app/mcp",
			headers: { Authorization: "Bearer tok" },
			disabled: false,
		});

		const cleanup = setupAgyMcpConfig(
			{
				"cyrus-tools": {
					type: "http",
					url: "http://127.0.0.1:3456/mcp/cyrus-tools",
					headers: { "x-cyrus-mcp-context-id": "ctx-1" },
				},
			},
			tempDir,
		);
		const written = JSON.parse(
			readFileSync(
				join(tempDir, ".gemini", "config", "mcp_config.json"),
				"utf8",
			),
		);
		expect(written.mcpServers["cyrus-tools"].serverUrl).toBe(
			"http://127.0.0.1:3456/mcp/cyrus-tools",
		);
		cleanup();
	});

	it("spawns agy with --dangerously-skip-permissions and adapts step_update stream", async () => {
		const proc = new AgyProcessEmulator();
		mockSpawn.mockReturnValue(proc as any);

		const messages: SDKMessage[] = [];
		const runner = new GeminiRunner({
			cyrusHome: join(tempDir, ".cyrus"),
			workingDirectory: tempDir,
			geminiPath: "agy",
			model: "gemini-4-neon",
			effort: "high",
			allowedDirectories: ["/extra/dir"],
			onMessage: (m) => messages.push(m),
		});

		const startPromise = runner.start("Fix bug");
		await new Promise((r) => setTimeout(r, 15));

		expect(mockSpawn).toHaveBeenCalledTimes(1);
		const [cmd, args] = mockSpawn.mock.calls[0]!;
		expect(cmd).toBe("agy");
		expect(args).toContain("--dangerously-skip-permissions");
		expect(args).not.toContain("--yolo");
		expect(args).toContain("--model");
		expect(args).toContain("gemini-4-neon");
		expect(args).toContain("--effort");
		expect(args).toContain("high");
		expect(args).toContain("--add-dir");
		expect(args).toContain("/extra/dir");
		expect(args).toContain("-p");

		proc.emitLine({
			event: "init",
			conversation_id: "agy-conv-1",
			init: {
				cwd: tempDir,
				tools: ["run_command"],
				permission_mode: "always-proceed",
			},
		});
		proc.emitLine({
			event: "step_update",
			step_update: {
				conversation_id: "agy-conv-1",
				step_index: 1,
				state: "ACTIVE",
				step_type: "tool",
				tool_name: "run_command",
				tool_info: {
					name: "run_command",
					parameters: { CommandLine: "pnpm test" },
				},
			},
		});
		proc.emitLine({
			event: "step_update",
			step_update: {
				conversation_id: "agy-conv-1",
				step_index: 1,
				state: "DONE",
				step_type: "tool",
				tool_name: "run_command",
				tool_info: {
					name: "run_command",
					parameters: { CommandLine: "pnpm test" },
					output: "All tests passed",
				},
			},
		});
		proc.emitLine({
			event: "step_update",
			step_update: {
				conversation_id: "agy-conv-1",
				step_index: 2,
				state: "ACTIVE",
				step_type: "agent_response",
				text_delta: "Fixed ",
			},
		});
		proc.emitLine({
			event: "step_update",
			step_update: {
				conversation_id: "agy-conv-1",
				step_index: 2,
				state: "DONE",
				step_type: "agent_response",
				text_delta: "the bug.",
			},
		});
		proc.emitLine({
			event: "result",
			result: {
				conversation_id: "agy-conv-1",
				status: "SUCCESS",
				response: "Fixed the bug.",
				duration_seconds: 2.1,
				num_turns: 1,
				usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
			},
		});
		proc.emit("close", 0);

		const info = await startPromise;
		expect(info.sessionId).toBe("agy-conv-1");
		expect(messages.map((m) => m.type)).toEqual([
			"system",
			"assistant", // tool_use
			"user", // tool_result
			"assistant", // agent_response
			"result",
		]);
		const resultMsg = messages[4] as Extract<SDKMessage, { type: "result" }>;
		expect(resultMsg.subtype).toBe("success");
		if (resultMsg.subtype === "success") {
			expect(resultMsg.result).toBe("Fixed the bug.");
		}
	});
});
