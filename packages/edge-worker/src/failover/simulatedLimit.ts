import {
	existsSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { ILogger } from "cyrus-core";
import type { LimitRunner } from "./limitDetection.js";

export const SIMULATE_LIMIT_FILE_NAME = "debug-simulate-limit.json";

/** A hook file older than this is ignored (a forgotten file must not fire). */
export const SIMULATE_MAX_AGE_MS = 60 * 60 * 1000;
/** Largest simulated reset delay. */
export const SIMULATE_MAX_RESET_SECONDS = 3600;
const staleWarned = new Set<string>();

export interface SimulatedLimitSpec {
	issue: string;
	runner: LimitRunner;
	type: string;
	resetInSeconds: number;
}

/**
 * One-shot operator test hook. Read ONLY from `<cyrusHome>/debug-simulate-limit.json`
 * (never from issue text). Returns the spec when it matches the issue and
 * runner and deletes the file so the hook fires once.
 */
export function consumeSimulatedLimit(
	cyrusHome: string,
	issueIdentifier: string | undefined,
	runner: LimitRunner,
	logger: ILogger,
	now: number = Date.now(),
): SimulatedLimitSpec | null {
	const path = join(cyrusHome, SIMULATE_LIMIT_FILE_NAME);
	if (!issueIdentifier || !existsSync(path)) return null;
	try {
		const ageMs = now - statSync(path).mtimeMs;
		if (ageMs > SIMULATE_MAX_AGE_MS) {
			const key = `${path}:${statSync(path).mtimeMs}`;
			if (!staleWarned.has(key)) {
				staleWarned.add(key);
				logger.warn(
					`${path} is older than one hour; ignoring it (write it again to simulate a limit)`,
				);
			}
			return null;
		}
	} catch {
		return null;
	}
	const rejectFile = (why: string): null => {
		const target = `${path}.rejected-${new Date(now).toISOString().replace(/[:.]/g, "-")}`;
		try {
			renameSync(path, target);
			logger.warn(`${path} ${why}; moved it to ${target}`);
		} catch {
			logger.warn(`${path} ${why}; could not move it aside`);
		}
		return null;
	};
	let spec: SimulatedLimitSpec;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<
			string,
			unknown
		>;
		if (
			typeof raw.issue !== "string" ||
			(raw.runner !== "claude" && raw.runner !== "gemini") ||
			typeof raw.resetInSeconds !== "number" ||
			!(raw.resetInSeconds > 0)
		) {
			return rejectFile("is not a valid simulate-limit spec");
		}
		spec = {
			issue: raw.issue,
			runner: raw.runner,
			type: typeof raw.type === "string" ? raw.type : "five_hour",
			resetInSeconds: Math.min(raw.resetInSeconds, SIMULATE_MAX_RESET_SECONDS),
		};
	} catch (error) {
		return rejectFile(
			`could not be read (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (
		spec.issue.toLowerCase() !== issueIdentifier.toLowerCase() ||
		spec.runner !== runner
	) {
		return null;
	}
	try {
		unlinkSync(path);
	} catch (error) {
		// If it cannot be consumed it would fire again; refuse to run it.
		logger.warn(
			`Could not consume ${path}; not simulating: ${error instanceof Error ? error.message : String(error)}`,
		);
		return null;
	}
	logger.warn(
		`Simulating ${spec.runner} ${spec.type} usage limit for ${spec.issue} (resets in ${spec.resetInSeconds}s) via ${SIMULATE_LIMIT_FILE_NAME}`,
	);
	return spec;
}

const WINDOW_NAMES: Record<string, string> = {
	five_hour: "5-hour limit",
	seven_day: "weekly limit",
};

function formatResetClock(resetAt: Date): string {
	const h = resetAt.getUTCHours();
	const m = resetAt.getUTCMinutes();
	const suffix = h >= 12 ? "pm" : "am";
	const hour12 = h % 12 === 0 ? 12 : h % 12;
	return `${hour12}${m ? `:${String(m).padStart(2, "0")}` : ""}${suffix} (UTC)`;
}

/**
 * Build the messages a real limit produces, in the order they really arrive
 * (see the production capture in EM-4376), so the hook exercises the same
 * detection entry point as a real limit.
 */
export function buildSimulatedLimitMessages(
	spec: SimulatedLimitSpec,
	now: Date,
	sessionId: string,
): unknown[] {
	const resetAt = new Date(now.getTime() + spec.resetInSeconds * 1000);
	if (spec.runner === "gemini") {
		const text = `429 RESOURCE_EXHAUSTED: quota exceeded (simulated). Your quota will reset after ${spec.resetInSeconds}s`;
		return [
			{
				type: "result",
				subtype: "error_during_execution",
				is_error: true,
				errors: [text],
				session_id: sessionId,
			},
		];
	}
	const resetsAt = Math.floor(resetAt.getTime() / 1000);
	const name = WINDOW_NAMES[spec.type] ?? "usage limit";
	const text = `You've hit your ${name} · resets ${formatResetClock(resetAt)}`;
	return [
		{
			type: "rate_limit_event",
			rate_limit_info: {
				status: "rejected",
				resetsAt,
				rateLimitType: spec.type,
				unifiedWindows: { [spec.type]: { status: "rejected", resetsAt } },
			},
			session_id: sessionId,
		},
		{
			type: "assistant",
			message: {
				model: "<synthetic>",
				role: "assistant",
				type: "message",
				content: [{ type: "text", text }],
			},
			parent_tool_use_id: null,
			session_id: sessionId,
			error: "rate_limit",
			api_error: "usage_limit_reached",
			api_error_params: {
				rate_limit_info: {
					status: "rejected",
					resetsAt,
					rateLimitType: spec.type,
				},
			},
		},
		{
			type: "result",
			subtype: "success",
			is_error: true,
			api_error: "usage_limit_reached",
			result: text,
			session_id: sessionId,
		},
	];
}
