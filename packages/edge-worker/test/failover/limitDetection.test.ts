import { describe, expect, it } from "vitest";
import {
	DEFAULT_LIMIT_DURATION_MS,
	detectClaudeUsageLimit,
	detectGeminiUsageLimit,
	geminiFailureText,
	parseResetTimeFromText,
	rejectedWindowHint,
} from "../../src/failover/limitDetection.js";

// Real messages from the production log of 7 Dec 2026, 14:22 UTC (EM-4376).
const RATE_LIMIT_EVENT_REJECTED = {
	type: "rate_limit_event",
	rate_limit_info: {
		status: "rejected",
		resetsAt: 1796655600,
		rateLimitType: "five_hour",
		overageStatus: "rejected",
		overageDisabledReason: "out_of_credits",
		isUsingOverage: false,
		unifiedWindows: {
			five_hour: {
				utilization: 1,
				resetsAt: 1796655600,
				status: "rejected",
				surpassedThreshold: 1,
			},
			seven_day: {
				utilization: 0.24,
				resetsAt: 1796983200,
				status: "allowed",
			},
		},
	},
	uuid: "9e67cc49-88ad-4050-a952-ec22b1a573bf",
	session_id: "17a898b4-3796-4b59-9f85-c841a996645c",
};

const ASSISTANT_LIMIT = {
	type: "assistant",
	message: {
		id: "fc2bf259-9218-4119-b822-2005a2664107",
		model: "<synthetic>",
		role: "assistant",
		stop_reason: "stop_sequence",
		stop_sequence: "",
		type: "message",
		content: [
			{ type: "text", text: "You've hit your 5-hour limit · resets 3pm (UTC)" },
		],
	},
	parent_tool_use_id: null,
	session_id: "17a898b4-3796-4b59-9f85-c841a996645c",
	error: "rate_limit",
	is_api_error_message: true,
	api_error_status: 429,
	api_error: "usage_limit_reached",
	api_error_params: {
		rate_limit_info: {
			status: "rejected",
			resetsAt: 1796655600,
			rateLimitType: "five_hour",
		},
	},
};

const RESULT_LIMIT = {
	type: "result",
	subtype: "success",
	is_error: true,
	terminal_reason: "api_error",
	api_error_status: 429,
	api_error: "usage_limit_reached",
	result: "You've hit your 5-hour limit · resets 3pm (UTC)",
	stop_reason: "stop_sequence",
	num_turns: 1,
	session_id: "17a898b4-3796-4b59-9f85-c841a996645c",
};

const NOW = new Date("2026-12-07T14:22:55.174Z");
const RESET = new Date(1796655600 * 1000); // 2026-12-07T15:00:00Z

describe("detectClaudeUsageLimit", () => {
	it("a rejected rate_limit_event is not a limit by itself, it only supplies the reset", () => {
		expect(detectClaudeUsageLimit(RATE_LIMIT_EVENT_REJECTED, NOW)).toBeNull();
		expect(rejectedWindowHint(RATE_LIMIT_EVENT_REJECTED)).toEqual({
			resetsAt: 1796655600,
			limitName: "5-hour limit",
		});
		// A result without any reset text takes the reset from the hint.
		const signal = detectClaudeUsageLimit(
			{ ...RESULT_LIMIT, result: "limit reached" },
			NOW,
			rejectedWindowHint(RATE_LIMIT_EVENT_REJECTED),
		);
		expect(signal?.resetSource).toBe("structured");
		expect(signal?.resetAt).toEqual(RESET);
	});

	it("detects the synthetic assistant message", () => {
		const signal = detectClaudeUsageLimit(ASSISTANT_LIMIT, NOW);
		expect(signal?.kind).toBe("assistant_message");
		expect(signal?.limitName).toBe("5-hour limit");
		expect(signal?.resetAt).toEqual(RESET);
	});

	it("detects the result even though subtype is success", () => {
		const signal = detectClaudeUsageLimit(RESULT_LIMIT, NOW);
		expect(signal?.kind).toBe("result");
		expect(signal?.resetSource).toBe("text");
		expect(signal?.resetAt).toEqual(RESET); // "3pm (UTC)" after 14:22 -> today
	});

	it.each(["allowed", "allowed_warning"])("ignores status %s", (status) => {
		expect(
			detectClaudeUsageLimit(
				{
					type: "rate_limit_event",
					rate_limit_info: {
						status,
						utilization: 0.99,
						rateLimitType: "five_hour",
					},
				},
				NOW,
			),
		).toBeNull();
	});

	it("ignores a 429 that is not usage_limit_reached", () => {
		const overloaded = {
			type: "result",
			subtype: "success",
			is_error: true,
			api_error_status: 429,
			api_error: "rate_limited",
			result: "Request rejected (429) · this is a temporary rate limit",
		};
		expect(detectClaudeUsageLimit(overloaded, NOW)).toBeNull();
		expect(
			detectClaudeUsageLimit(
				{ ...ASSISTANT_LIMIT, api_error: "overloaded" },
				NOW,
			),
		).toBeNull();
		expect(
			detectClaudeUsageLimit(
				{ ...ASSISTANT_LIMIT, error: "server_error" },
				NOW,
			),
		).toBeNull();
	});

	it("uses the latest of several rejected windows (via the hint)", () => {
		const weekly = 1796983200;
		const hint = rejectedWindowHint({
			type: "rate_limit_event",
			rate_limit_info: {
				status: "rejected",
				resetsAt: 1796655600,
				rateLimitType: "five_hour",
				unifiedWindows: {
					five_hour: { status: "rejected", resetsAt: 1796655600 },
					seven_day: { status: "rejected", resetsAt: weekly },
				},
			},
		});
		expect(hint?.resetsAt).toBe(weekly);
		const signal = detectClaudeUsageLimit(ASSISTANT_LIMIT, NOW, hint);
		expect(signal?.resetAt).toEqual(new Date(weekly * 1000));
	});

	it("rejectedWindowHint ignores allowed events", () => {
		expect(
			rejectedWindowHint({
				type: "rate_limit_event",
				rate_limit_info: { status: "allowed", resetsAt: 1 },
			}),
		).toBeNull();
	});

	it("falls back to 30 minutes when nothing can be parsed", () => {
		const signal = detectClaudeUsageLimit(
			{ ...RESULT_LIMIT, result: "usage limit reached, try later" },
			NOW,
		);
		expect(signal?.resetSource).toBe("default");
		expect(signal?.resetAt.getTime()).toBe(
			NOW.getTime() + DEFAULT_LIMIT_DURATION_MS,
		);
	});
});

describe("parseResetTimeFromText", () => {
	const at = (iso: string) => new Date(iso);

	it("time only, later today", () => {
		expect(
			parseResetTimeFromText(
				"You've hit your 5-hour limit · resets 3pm (UTC)",
				at("2026-12-07T10:00:00Z"),
			),
		).toEqual(at("2026-12-07T15:00:00Z"));
	});

	it("time only, already past today means the next such time", () => {
		expect(
			parseResetTimeFromText(
				"You've hit your 5-hour limit · resets 3pm (UTC)",
				at("2026-12-07T16:00:00Z"),
			),
		).toEqual(at("2026-12-08T15:00:00Z"));
	});

	it("time with minutes in an IANA zone", () => {
		// New York is UTC-5 in December.
		expect(
			parseResetTimeFromText(
				"You've hit your 5-hour limit · resets 3:30pm (America/New_York)",
				at("2026-12-07T10:00:00Z"),
			),
		).toEqual(at("2026-12-07T20:30:00Z"));
	});

	it("12am / 12pm", () => {
		const now = at("2026-12-07T10:00:00Z");
		expect(parseResetTimeFromText("resets 12am (UTC)", now)).toEqual(
			at("2026-12-08T00:00:00Z"),
		);
		expect(parseResetTimeFromText("resets 12pm (UTC)", now)).toEqual(
			at("2026-12-07T12:00:00Z"),
		);
	});

	it("date and time (weekly limit, more than 24h away)", () => {
		expect(
			parseResetTimeFromText(
				"You've hit your weekly limit · resets Dec 9, 3pm (UTC)",
				at("2026-12-07T10:00:00Z"),
			),
		).toEqual(at("2026-12-09T15:00:00Z"));
	});

	it("date and time with a year", () => {
		expect(
			parseResetTimeFromText(
				"You've hit your weekly limit · resets Jan 5, 2027, 9:15am (UTC)",
				at("2026-12-30T10:00:00Z"),
			),
		).toEqual(at("2027-01-05T09:15:00Z"));
	});

	it("date only rolls to next year when it already passed", () => {
		expect(
			parseResetTimeFromText(
				"spend limit reached · resets Aug 8",
				at("2026-12-07T10:00:00Z"),
			),
		).toEqual(at("2027-08-08T00:00:00Z"));
	});

	it("relative duration", () => {
		const now = at("2026-12-07T10:00:00Z");
		expect(parseResetTimeFromText("limit resets in 2h 5m", now)).toEqual(
			at("2026-12-07T12:05:00Z"),
		);
	});

	it("24-hour clock", () => {
		expect(
			parseResetTimeFromText("resets at 15:00 UTC", at("2026-12-07T10:00:00Z")),
		).toEqual(at("2026-12-07T15:00:00Z"));
	});

	it("a time only minutes in the past means now, not the next day", () => {
		expect(
			parseResetTimeFromText("resets 3pm (UTC)", at("2026-12-07T15:03:00Z")),
		).toEqual(at("2026-12-07T15:03:00Z"));
		expect(
			parseResetTimeFromText(
				"resets Dec 7, 3pm (UTC)",
				at("2026-12-07T15:03:00Z"),
			),
		).toEqual(at("2026-12-07T15:03:00Z"));
		// A longer-ago time still means the next such time.
		expect(
			parseResetTimeFromText("resets 3pm (UTC)", at("2026-12-07T15:30:00Z")),
		).toEqual(at("2026-12-08T15:00:00Z"));
	});

	it("date with 'at' before the time", () => {
		expect(
			parseResetTimeFromText(
				"You've hit your weekly limit · resets Dec 9 at 3pm (UTC)",
				at("2026-12-07T10:00:00Z"),
			),
		).toEqual(at("2026-12-09T15:00:00Z"));
	});

	it("returns null for unparseable text", () => {
		expect(parseResetTimeFromText("no reset info here", NOW)).toBeNull();
		expect(parseResetTimeFromText("", NOW)).toBeNull();
	});
});

describe("detectGeminiUsageLimit", () => {
	it.each([
		"Gemini CLI exited with code 1: 429 Too Many Requests",
		"RESOURCE_EXHAUSTED: Quota exceeded for metric",
		"You have exhausted your daily quota",
		"rate limit exceeded",
	])("detects %s", (text) => {
		expect(detectGeminiUsageLimit(text, NOW)?.runner).toBe("gemini");
	});

	it.each([
		"429",
		"Antigravity CLI exited with code 1: 429",
		"quota",
		"something about the quota",
	])("treats the bare error %s as a limit (the real wording is unknown)", (text) => {
		expect(detectGeminiUsageLimit(text, NOW)?.runner).toBe("gemini");
	});

	it("ignores unrelated failures", () => {
		expect(
			detectGeminiUsageLimit("Antigravity CLI exited with code 2: boom", NOW),
		).toBeNull();
	});

	it("parses a retry duration (also without a 'reset' keyword), and defaults to 30 minutes otherwise", () => {
		const withDuration = detectGeminiUsageLimit(
			"429 RESOURCE_EXHAUSTED. Your quota will reset after 2h30m5s",
			NOW,
		);
		expect(withDuration?.resetSource).not.toBe("default");
		expect(withDuration?.resetAt.getTime()).toBe(
			NOW.getTime() + (2 * 3600 + 30 * 60 + 5) * 1000,
		);
		const retry = detectGeminiUsageLimit(
			"429 RESOURCE_EXHAUSTED. Please retry in 37s",
			NOW,
		);
		expect(retry?.resetSource).toBe("duration");
		expect(retry?.resetAt.getTime()).toBe(NOW.getTime() + 37_000);
		const none = detectGeminiUsageLimit("429 Too Many Requests", NOW);
		expect(none?.resetSource).toBe("default");
		expect(none?.resetAt.getTime()).toBe(
			NOW.getTime() + DEFAULT_LIMIT_DURATION_MS,
		);
	});

	it("extracts failure text only from failed results", () => {
		expect(
			geminiFailureText({
				type: "result",
				is_error: true,
				errors: ["Gemini CLI exited with code 1: 429"],
			}),
		).toBe("Gemini CLI exited with code 1: 429");
		expect(
			geminiFailureText({ type: "result", is_error: false }),
		).toBeUndefined();
		expect(geminiFailureText({ type: "assistant" })).toBeUndefined();
		// Assistant text and tool output are never the runner's failure.
		expect(
			geminiFailureText({
				type: "assistant",
				message: { content: [{ type: "text", text: "429 quota" }] },
			}),
		).toBeUndefined();
		expect(
			geminiFailureText({
				type: "user",
				message: { content: [{ type: "tool_result", content: "429" }] },
			}),
		).toBeUndefined();
	});
});
