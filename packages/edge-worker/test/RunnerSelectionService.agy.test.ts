import type { EdgeWorkerConfig } from "cyrus-core";
import { describe, expect, it } from "vitest";
import { RunnerSelectionService } from "../src/RunnerSelectionService.js";

const baseConfig: EdgeWorkerConfig = {
	repositories: [],
	ngrokAuthToken: "",
};

describe("RunnerSelectionService (Antigravity / Gemini 4 Neon)", () => {
	it("routes [agent=gemini] [model=gemini-4-neon] description tags", () => {
		const svc = new RunnerSelectionService(baseConfig);
		const res = svc.determineRunnerSelection(
			[],
			"Fix checkout\n[agent=gemini] [model=gemini-4-neon]",
		);
		expect(res.runnerType).toBe("gemini");
		expect(res.modelOverride).toBe("gemini-4-neon");
		expect(res.fallbackModelOverride).toBe("gemini-4-hydrogen");
	});

	it("routes gemini-4-neon Linear label without explicit agent tag", () => {
		const svc = new RunnerSelectionService(baseConfig);
		const res = svc.determineRunnerSelection(["gemini-4-neon"]);
		expect(res.runnerType).toBe("gemini");
		expect(res.modelOverride).toBe("gemini-4-neon");
		expect(res.fallbackModelOverride).toBe("gemini-4-hydrogen");
	});

	it("supports antigravity label and repositoryDefaultRunner", () => {
		const svc = new RunnerSelectionService({
			...baseConfig,
			geminiDefaultModel: "gemini-4-neon",
		});
		expect(svc.determineRunnerSelection(["antigravity"])).toEqual({
			runnerType: "gemini",
			modelOverride: "gemini-4-neon",
			fallbackModelOverride: "gemini-4-hydrogen",
			explicit: true,
		});
		// A repository default is a default, not an explicit choice.
		expect(svc.determineRunnerSelection([], "", "gemini")).toEqual({
			runnerType: "gemini",
			modelOverride: "gemini-4-neon",
			fallbackModelOverride: "gemini-4-hydrogen",
			explicit: false,
		});
	});
});
