/**
 * Usage-limit detection and reset-time parsing for the Claude -> Gemini
 * failover. Pure functions only (no I/O) so everything here is unit-testable
 * with fixtures.
 */

export type LimitRunner = "claude" | "gemini";

export type ResetSource = "structured" | "text" | "duration" | "default";

export interface UsageLimitSignal {
	runner: LimitRunner;
	/** Which kind of message produced the signal. */
	kind: "assistant_message" | "result" | "gemini_error";
	/** Human readable limit name, e.g. "5-hour limit". */
	limitName: string;
	/** Instant until which the runner is unavailable. */
	resetAt: Date;
	resetSource: ResetSource;
	/** Raw text (limit message / error) for logs. */
	rawText?: string;
}

/**
 * A detected limit makes the runner unavailable for at least this long, so a
 * reset time that is already past (or about to be) cannot make a session bounce
 * between stop, resume and limit again without pause.
 */
export const MIN_UNAVAILABLE_MS = 5 * 60 * 1000;

/** Assumed unavailability when no reset time can be determined. */
export const DEFAULT_LIMIT_DURATION_MS = 30 * 60 * 1000;

const CLAUDE_LIMIT_NAMES: Record<string, string> = {
	five_hour: "5-hour limit",
	seven_day: "weekly limit",
	seven_day_opus: "Opus limit",
	seven_day_sonnet: "Sonnet limit",
	seven_day_overage_included: "Fable limit",
	overage: "usage credit limit",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: undefined;
}

function limitNameFromType(type: unknown): string | undefined {
	return typeof type === "string" ? CLAUDE_LIMIT_NAMES[type] : undefined;
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

const MONTHS = [
	"jan",
	"feb",
	"mar",
	"apr",
	"may",
	"jun",
	"jul",
	"aug",
	"sep",
	"oct",
	"nov",
	"dec",
];

function isValidTimeZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

function partsInZone(ms: number, tz: string) {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		hourCycle: "h23",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
	}).formatToParts(new Date(ms));
	const get = (type: string) =>
		Number(parts.find((p) => p.type === type)?.value ?? 0);
	return {
		year: get("year"),
		month: get("month") - 1,
		day: get("day"),
		hour: get("hour") % 24,
		minute: get("minute"),
		second: get("second"),
	};
}

function zoneOffsetMs(ms: number, tz: string): number {
	const p = partsInZone(ms, tz);
	return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - ms;
}

/** Convert a wall-clock time in `tz` to epoch ms. */
function zonedToEpoch(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	tz: string,
): number {
	const guess = Date.UTC(year, month, day, hour, minute);
	const first = guess - zoneOffsetMs(guess, tz);
	return guess - zoneOffsetMs(first, tz);
}

/**
 * Parse the reset time out of limit text. Forms printed by the Claude CLI
 * (see `DP()` in the bundled CLI):
 *   "resets 3pm (UTC)"               time only, within 24h
 *   "resets 3:30pm (America/New_York)"
 *   "resets Dec 9, 3pm (UTC)"        date + time, beyond 24h
 *   "resets Dec 9, 2027, 3pm (UTC)"  with a year when it differs
 *   "resets Aug 8"                   date only (spend-limit style)
 *   "resets in 2h 5m"                relative duration
 *   "resets at 15:00 UTC"            24h clock (tolerated)
 * A time without a date means the next such time.
 */
/**
 * A parsed time this far in the past (or less) means "now", not "the next
 * such time": the reset just happened or the clock is slightly off.
 */
export const PAST_RESET_GRACE_MS = 5 * 60 * 1000;

export function parseResetTimeFromText(text: string, now: Date): Date | null {
	if (!text) return null;

	const relative = parseDurationFromText(text, /resets?\s+(?:in|after)\b/i);
	if (relative !== null) return new Date(now.getTime() + relative);

	const re =
		/resets?\s+(?:at\s+)?(?:(?<mon>[A-Za-z]{3,9})\.?\s+(?<day>\d{1,2})(?:,?\s*(?<year>\d{4}))?(?:,?\s+(?:at\s+)?(?<h1>\d{1,2})(?::(?<m1>\d{2}))?\s*(?<ap1>[ap]m))?|(?<h2>\d{1,2})(?::(?<m2>\d{2}))?\s*(?<ap2>[ap]m)|(?<h3>\d{1,2}):(?<m3>\d{2}))(?:\s*\((?<tz1>[^)]+)\)|\s+(?<tz2>UTC|GMT))?/i;
	const m = re.exec(text);
	if (!m?.groups) return null;
	const g = m.groups;

	const tzRaw = (g.tz1 ?? g.tz2 ?? "UTC").trim();
	// A zone name that cannot be resolved must not silently become UTC: the
	// time is unreadable and the caller falls back to its default.
	if (!isValidTimeZone(tzRaw)) return null;
	const tz = tzRaw;

	const to24 = (h: string, ap?: string): number => {
		let hour = Number(h) % 12;
		if (ap?.toLowerCase() === "pm") hour += 12;
		return hour;
	};

	const nowParts = partsInZone(now.getTime(), tz);

	if (g.mon) {
		const month = MONTHS.indexOf(g.mon.slice(0, 3).toLowerCase());
		if (month < 0) return null;
		const day = Number(g.day);
		const hour = g.h1 ? to24(g.h1, g.ap1) : 0;
		const minute = g.m1 ? Number(g.m1) : 0;
		if (g.year) {
			return new Date(
				zonedToEpoch(Number(g.year), month, day, hour, minute, tz),
			);
		}
		let t = zonedToEpoch(nowParts.year, month, day, hour, minute, tz);
		if (t <= now.getTime()) {
			t =
				now.getTime() - t <= PAST_RESET_GRACE_MS
					? now.getTime()
					: zonedToEpoch(nowParts.year + 1, month, day, hour, minute, tz);
		}
		return new Date(t);
	}

	const hour = g.h2 ? to24(g.h2, g.ap2) : Number(g.h3);
	const minute = Number(g.m2 ?? g.m3 ?? 0);
	if (hour > 23 || minute > 59) return null;
	let t = zonedToEpoch(
		nowParts.year,
		nowParts.month,
		nowParts.day,
		hour,
		minute,
		tz,
	);
	if (t <= now.getTime()) {
		t =
			now.getTime() - t <= PAST_RESET_GRACE_MS
				? now.getTime()
				: zonedToEpoch(
						nowParts.year,
						nowParts.month,
						nowParts.day + 1,
						hour,
						minute,
						tz,
					);
	}
	return new Date(t);
}

/**
 * Parse a duration such as "2h 5m", "37s", "1 hour 30 minutes", "3600s".
 * When `anchor` is given the duration must follow a match of it.
 */
export function parseDurationFromText(
	text: string,
	anchor?: RegExp,
): number | null {
	let scope = text;
	if (anchor) {
		const a = anchor.exec(text);
		if (!a) return null;
		scope = text.slice(a.index + a[0].length);
	}
	const unit =
		/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m(?!s)|seconds?|secs?|s)(?![a-z])/gi;
	let total = 0;
	let found = false;
	let lastEnd = -1;
	for (const m of scope.matchAll(unit)) {
		// Stop at the first gap so unrelated numbers later in the text are ignored.
		if (found && m.index - lastEnd > 6) break;
		const value = Number(m[1]);
		const u = (m[2] ?? "").toLowerCase();
		if (u.startsWith("h")) total += value * 3600_000;
		else if (u.startsWith("m")) total += value * 60_000;
		else total += value * 1000;
		found = true;
		lastEnd = (m.index ?? 0) + m[0].length;
	}
	return found && total > 0 ? Math.round(total) : null;
}

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

function textOfAssistant(message: Record<string, unknown>): string {
	const content = asRecord(message.message)?.content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const b = asRecord(block);
			return b && b.type === "text" && typeof b.text === "string" ? b.text : "";
		})
		.join("\n")
		.trim();
}

function limitNameFromText(text: string): string | undefined {
	const m = /hit your (.+?)(?:\s+·|\s*$)/i.exec(text);
	return m?.[1]?.trim();
}

function resolveReset(
	structuredEpochSeconds: number | undefined,
	text: string,
	now: Date,
): { resetAt: Date; resetSource: ResetSource } {
	// A structured reset that already passed is stale (an old window): a time
	// that can be read from the text wins over it.
	const structuredUsable =
		typeof structuredEpochSeconds === "number" &&
		Number.isFinite(structuredEpochSeconds) &&
		structuredEpochSeconds > 0 &&
		structuredEpochSeconds * 1000 > now.getTime();
	if (structuredUsable) {
		return {
			resetAt: new Date((structuredEpochSeconds as number) * 1000),
			resetSource: "structured",
		};
	}
	const parsed = parseResetTimeFromText(text, now);
	if (parsed) return { resetAt: parsed, resetSource: "text" };
	return {
		resetAt: new Date(now.getTime() + DEFAULT_LIMIT_DURATION_MS),
		resetSource: "default",
	};
}

/** Reset information carried by a rejected `rate_limit_event`. */
export interface RejectedWindowHint {
	/** Latest reset (epoch seconds) of the rejected windows. */
	resetsAt?: number;
	limitName?: string;
}

/**
 * Read the reset time out of a `rate_limit_event` with `status: "rejected"`.
 *
 * Such an event is NOT a usage limit by itself: `rate_limit_info` also carries
 * `isUsingOverage` / `overageStatus`, and a rejected window may still be served
 * by extra usage. It only supplies the reset time for the limit message that
 * follows when the request really fails.
 */
export function rejectedWindowHint(
	message: unknown,
): RejectedWindowHint | null {
	const msg = asRecord(message);
	if (!msg || msg.type !== "rate_limit_event") return null;
	const info = asRecord(msg.rate_limit_info);
	if (!info || info.status !== "rejected") return null;
	let latest = 0;
	const rejectedTypes: string[] = [];
	const windows = asRecord(info.unifiedWindows);
	if (windows) {
		for (const [name, w] of Object.entries(windows)) {
			const win = asRecord(w);
			if (win?.status === "rejected") {
				rejectedTypes.push(name);
				if (typeof win.resetsAt === "number") {
					latest = Math.max(latest, win.resetsAt);
				}
			}
		}
	}
	if (typeof info.resetsAt === "number") {
		latest = Math.max(latest, info.resetsAt);
	}
	const type =
		(typeof info.rateLimitType === "string" && info.rateLimitType) ||
		rejectedTypes[0];
	return {
		resetsAt: latest > 0 ? latest : undefined,
		limitName: limitNameFromType(type),
	};
}

/**
 * Detect a Claude usage limit in one SDK message.
 *
 * Triggers (and only these):
 *  - assistant message with `error === "rate_limit"` and
 *    `api_error === "usage_limit_reached"`
 *  - result with `api_error === "usage_limit_reached"`
 * A rejected `rate_limit_event` is not a trigger (see
 * {@link rejectedWindowHint}); `allowed` / `allowed_warning` events and
 * short-lived 429/overload errors (any other `api_error`) are not usage limits
 * either. `subtype` is never consulted: a limit result has `subtype:
 * "success"` together with `is_error: true`.
 *
 * `hint` is the reset information of an earlier rejected event of the same
 * run; the latest reset known wins.
 */
export function detectClaudeUsageLimit(
	message: unknown,
	now: Date,
	hint?: RejectedWindowHint | null,
): UsageLimitSignal | null {
	const msg = asRecord(message);
	if (!msg) return null;

	if (
		msg.type === "assistant" &&
		msg.error === "rate_limit" &&
		msg.api_error === "usage_limit_reached"
	) {
		const text = textOfAssistant(msg);
		const info = asRecord(asRecord(msg.api_error_params)?.rate_limit_info);
		const structured = laterOf(
			typeof info?.resetsAt === "number" ? info.resetsAt : undefined,
			hint?.resetsAt,
		);
		const { resetAt, resetSource } = resolveReset(structured, text, now);
		return {
			runner: "claude",
			kind: "assistant_message",
			limitName:
				limitNameFromText(text) ??
				limitNameFromType(info?.rateLimitType) ??
				hint?.limitName ??
				"usage limit",
			resetAt,
			resetSource,
			rawText: text,
		};
	}

	if (msg.type === "result" && msg.api_error === "usage_limit_reached") {
		const text =
			typeof msg.result === "string"
				? msg.result
				: Array.isArray(msg.errors)
					? msg.errors.join("\n")
					: "";
		const { resetAt, resetSource } = resolveReset(hint?.resetsAt, text, now);
		return {
			runner: "claude",
			kind: "result",
			limitName: limitNameFromText(text) ?? hint?.limitName ?? "usage limit",
			resetAt,
			resetSource,
			rawText: text,
		};
	}

	return null;
}

function laterOf(a?: number, b?: number): number | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	return Math.max(a, b);
}

// ---------------------------------------------------------------------------
// Gemini / agy
// ---------------------------------------------------------------------------

/**
 * Patterns that mark a Gemini / agy error as a usage or quota limit. The real
 * wording of an agy limit has not been seen, so the patterns are deliberately
 * broad: any 429 or quota error of the runner counts. They are only ever
 * matched against the runner's own failure (the error result and its error
 * text, see {@link geminiFailureText}), never against assistant text or tool
 * output. Add the real wording here once it shows up in the warn log.
 */
export const GEMINI_LIMIT_PATTERNS: RegExp[] = [
	/\b429\b/,
	/RESOURCE_EXHAUSTED/i,
	/\bquota\b/i,
	/rate[ _-]?limit/i,
];

export function detectGeminiUsageLimit(
	errorText: string,
	now: Date,
): UsageLimitSignal | null {
	if (!errorText || !GEMINI_LIMIT_PATTERNS.some((p) => p.test(errorText))) {
		return null;
	}
	const duration = parseDurationFromText(
		errorText,
		/(?:retry(?:\s*delay)?|try again|reset(?:s)?|available)\W*(?:in|after|at)?\W*(?=\d)/i,
	);
	const absolute = parseResetTimeFromText(errorText, now);
	let resetAt: Date;
	let resetSource: ResetSource;
	if (absolute) {
		resetAt = absolute;
		resetSource = "text";
	} else if (duration !== null) {
		resetAt = new Date(now.getTime() + duration);
		resetSource = "duration";
	} else {
		resetAt = new Date(now.getTime() + DEFAULT_LIMIT_DURATION_MS);
		resetSource = "default";
	}
	return {
		runner: "gemini",
		kind: "gemini_error",
		limitName: "usage limit",
		resetAt,
		resetSource,
		rawText: errorText,
	};
}

/**
 * Extract the failure text of a Gemini/agy error result, or undefined when
 * the message is not a failed result.
 */
export function geminiFailureText(message: unknown): string | undefined {
	const msg = asRecord(message);
	if (!msg || msg.type !== "result" || msg.is_error !== true) return undefined;
	const parts: string[] = [];
	if (Array.isArray(msg.errors)) parts.push(...msg.errors.map(String));
	if (typeof msg.result === "string") parts.push(msg.result);
	const text = parts.join("\n").trim();
	return text || undefined;
}
