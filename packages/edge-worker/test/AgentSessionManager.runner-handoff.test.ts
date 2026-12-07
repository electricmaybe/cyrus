import { describe, expect, it } from "vitest";
import { AgentSessionManager } from "../src/AgentSessionManager.js";

function managerWithEntries(
	entries: Array<{ type: string; content: string; toolUseId?: string }>,
) {
	const manager = new AgentSessionManager();
	(manager as any).entries.set(
		"s1",
		entries.map((e) => ({
			type: e.type,
			content: e.content,
			metadata: e.toolUseId ? { toolUseId: e.toolUseId } : {},
		})),
	);
	return manager;
}

describe("AgentSessionManager.getRecentAssistantText", () => {
	it("returns the latest assistant prose in order, skipping tool calls and other entry types", () => {
		const manager = managerWithEntries([
			{ type: "assistant", content: "first" },
			{ type: "user", content: "tool output" },
			{ type: "assistant", content: '{"command":"ls"}', toolUseId: "t1" },
			{ type: "assistant", content: "second" },
		]);
		expect(manager.getRecentAssistantText("s1")).toEqual(["first", "second"]);
	});

	it("is bounded in size, keeping the newest text", () => {
		const manager = managerWithEntries([
			{ type: "assistant", content: "a".repeat(3000) },
			{ type: "assistant", content: "b".repeat(3000) },
		]);
		const tail = manager.getRecentAssistantText("s1", 4000);
		expect(tail.join("").length).toBeLessThanOrEqual(4000);
		expect(tail[tail.length - 1]).toBe("b".repeat(3000));
	});

	it("returns nothing for an unknown session", () => {
		expect(new AgentSessionManager().getRecentAssistantText("nope")).toEqual(
			[],
		);
	});
});
