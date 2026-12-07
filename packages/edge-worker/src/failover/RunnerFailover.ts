import type { ILogger } from "cyrus-core";
import {
	detectClaudeUsageLimit,
	detectGeminiUsageLimit,
	geminiFailureText,
	type LimitRunner,
	type UsageLimitSignal,
} from "./limitDetection.js";
import type {
	RunnerAvailabilityStore,
	WaitingWork,
} from "./RunnerAvailabilityStore.js";
import {
	buildSimulatedLimitMessages,
	consumeSimulatedLimit,
} from "./simulatedLimit.js";

/** Per-runner-run state shared with the message callback of that run. */
export interface RunnerOrigin {
	runnerType?: LimitRunner | string;
	/** Set once this run was replaced; all later messages from it are dropped. */
	superseded: boolean;
}

export interface FailoverHost {
	/** Identity of a session; undefined when unknown. */
	getSessionInfo(
		sessionId: string,
	):
		| { issueId?: string; issueIdentifier?: string; handoffCapable: boolean }
		| undefined;
	/** Stop the runner of a session whose run was just superseded or parked. */
	suspendSession(sessionId: string): Promise<void>;
	/**
	 * Re-run a session through the normal resume path; that path decides
	 * between handing it to the other runner and waiting.
	 */
	resumeAfterLimit(sessionId: string): Promise<void>;
	/** Start / resume waiting work now that a runner is available. */
	startWaiting(work: WaitingWork): Promise<void>;
	postNote(sessionId: string, text: string): Promise<void>;
	/** Surface a failure on the issue; never fail silently. */
	postError(sessionId: string, text: string): Promise<void>;
}

export interface RunnerFailoverOptions {
	store: RunnerAvailabilityStore;
	host: FailoverHost;
	logger: ILogger;
	cyrusHome: string;
	/** Whether the feature is on (default runner Claude, Gemini configured, not switched off). */
	isEnabled: () => boolean;
	now?: () => number;
}

export function formatUtcClock(ms: number): string {
	const d = new Date(ms);
	const hh = String(d.getUTCHours()).padStart(2, "0");
	const mm = String(d.getUTCMinutes()).padStart(2, "0");
	return `${hh}:${mm} UTC`;
}

/**
 * Coordinates usage-limit detection, availability state, the waiting list and
 * its wake-up timer. The EdgeWorker supplies a {@link FailoverHost} for the
 * parts that need runners and Linear.
 */
export class RunnerFailover {
	private readonly store: RunnerAvailabilityStore;
	private readonly host: FailoverHost;
	private readonly logger: ILogger;
	private readonly cyrusHome: string;
	private readonly enabled: () => boolean;
	private readonly now: () => number;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly handoffsInFlight = new Set<string>();

	constructor(options: RunnerFailoverOptions) {
		this.store = options.store;
		this.host = options.host;
		this.logger = options.logger;
		this.cyrusHome = options.cyrusHome;
		this.enabled = options.isEnabled;
		this.now = options.now ?? Date.now;
	}

	isEnabled(): boolean {
		return this.enabled();
	}

	/** True when the feature is on and `runner` is under a usage limit. */
	isUnavailable(runner: LimitRunner): boolean {
		return this.enabled() && !this.store.isAvailable(runner);
	}

	// -------------------------------------------------------------------------
	// Detection entry point
	// -------------------------------------------------------------------------

	/**
	 * Inspect one runner message. Records a detected limit and, for sessions
	 * that can be handed over, supersedes the run and re-routes the session.
	 * Returns "swallow" when the message must not reach the activity stream
	 * (it carried the limit text).
	 */
	async inspectMessage(args: {
		sessionId: string;
		runner: LimitRunner;
		message: unknown;
		origin: RunnerOrigin;
	}): Promise<"forward" | "swallow"> {
		if (!this.enabled()) return "forward";
		const { sessionId, runner, message, origin } = args;
		const now = new Date(this.now());

		let signal: UsageLimitSignal | null;
		if (runner === "claude") {
			signal = detectClaudeUsageLimit(message, now);
		} else {
			const failure = geminiFailureText(message);
			if (failure) {
				// Log the raw text whenever Gemini fails so the real limit wording
				// can be added to GEMINI_LIMIT_PATTERNS later.
				this.logger.warn(`Gemini session ${sessionId} failed: ${failure}`);
			}
			signal = failure ? detectGeminiUsageLimit(failure, now) : null;
		}
		if (!signal) return "forward";

		const entry = this.store.markUnavailable(runner, signal.resetAt, {
			reason: `${signal.kind}${signal.resetSource === "default" ? " (reset time unknown, assumed)" : ""}`,
			limitName: signal.limitName,
		});
		this.logger.warn(
			`${runner} usage limit (${signal.limitName}) detected for session ${sessionId} via ${signal.kind}; unavailable until ${entry.until} (reset time ${signal.resetSource})`,
		);
		this.armTimer();

		const info = this.host.getSessionInfo(sessionId);
		if (!info?.handoffCapable) {
			// GitHub / chat / unknown sessions: availability is recorded so new
			// sessions respect it; the running one ends as it did before.
			return "forward";
		}

		// Everything this run still emits is part of the limit and is dropped.
		origin.superseded = true;
		if (this.handoffsInFlight.has(sessionId)) return "swallow";
		this.handoffsInFlight.add(sessionId);
		try {
			await this.host.suspendSession(sessionId);
			await this.host.resumeAfterLimit(sessionId);
		} catch (error) {
			this.logger.error(
				`Failed to hand session ${sessionId} over after the ${runner} limit:`,
				error,
			);
			await this.reportFailure(
				sessionId,
				`Could not continue after the ${runner} usage limit: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			this.handoffsInFlight.delete(sessionId);
		}
		return "swallow";
	}

	/**
	 * Operator test hook: after the first tool result of a matching session,
	 * feed the messages a real limit produces through `deliver` (the same
	 * detection entry point).
	 */
	async maybeSimulate(args: {
		sessionId: string;
		runner: LimitRunner;
		issueIdentifier?: string;
		message: unknown;
		deliver: (message: unknown) => Promise<void>;
	}): Promise<void> {
		const msg = args.message as {
			type?: string;
			message?: { content?: unknown };
		};
		if (msg?.type !== "user" || !Array.isArray(msg.message?.content)) return;
		const hasToolResult = (
			msg.message?.content as Array<{ type?: string }>
		).some((b) => b?.type === "tool_result");
		if (!hasToolResult) return;
		const spec = consumeSimulatedLimit(
			this.cyrusHome,
			args.issueIdentifier,
			args.runner,
			this.logger,
		);
		if (!spec) return;
		const messages = buildSimulatedLimitMessages(
			spec,
			new Date(this.now()),
			args.sessionId,
		);
		for (const m of messages) await args.deliver(m);
	}

	// -------------------------------------------------------------------------
	// Waiting list
	// -------------------------------------------------------------------------

	/** Earliest instant (epoch ms) the work could start on a usable runner. */
	wakeTimeFor(work: Pick<WaitingWork, "requiredRunner">): number | undefined {
		const times = (
			work.requiredRunner
				? [work.requiredRunner]
				: (["claude", "gemini"] as const)
		).map((r) => this.store.availableAgainAt(r));
		if (times.some((t) => t === undefined)) return undefined; // a runner is free
		return Math.min(...(times as number[]));
	}

	/**
	 * Park accepted work until a runner is available. Posts at most one note
	 * per piece of work (also across wake-ups that find the runner limited
	 * again).
	 */
	async waitFor(
		work: Omit<WaitingWork, "id" | "noted" | "createdAt">,
		options: { note?: (wakeAt: number) => string | undefined } = {},
	): Promise<void> {
		const id = `${work.kind}:${work.sessionId}`;
		const existing = this.store.listWaiting().find((w) => w.id === id);
		const entry: WaitingWork = {
			...work,
			id,
			noted: existing?.noted ?? this.notedIds.get(id) ?? false,
			createdAt: existing?.createdAt ?? new Date(this.now()).toISOString(),
		};
		const wakeAt = this.wakeTimeFor(entry) ?? this.now();
		if (!entry.noted && options.note) {
			const text = options.note(wakeAt);
			if (text) {
				entry.noted = true;
				try {
					await this.host.postNote(work.sessionId, text);
				} catch (error) {
					this.logger.warn(
						`Could not post waiting note for session ${work.sessionId}:`,
						error,
					);
				}
			}
		}
		this.store.addWaiting(entry);
		this.logger.warn(
			`Work for session ${work.sessionId} (${work.issueIdentifier ?? "?"}) is waiting until about ${new Date(wakeAt).toISOString()}`,
		);
		this.armTimer();
	}

	/** Remove waiting work for a session (stop signal). */
	removeForSession(sessionId: string): void {
		this.removeWhere((w) => w.sessionId === sessionId);
	}

	/** Remove waiting work for an issue (unassigned / closed). */
	removeForIssue(issueId: string, issueIdentifier?: string): void {
		this.removeWhere(
			(w) =>
				w.issueId === issueId ||
				(issueIdentifier !== undefined &&
					w.issueIdentifier === issueIdentifier),
		);
	}

	private removeWhere(predicate: (w: WaitingWork) => boolean): void {
		const removed = this.store.removeWaiting(predicate);
		for (const w of removed) this.notedIds.delete(w.id);
		if (removed.length > 0) {
			this.logger.info(
				`Removed ${removed.length} waiting work item(s): ${removed.map((w) => w.sessionId).join(", ")}`,
			);
			this.armTimer();
		}
	}

	/** Load the waiting list from the state file and (re)arm the timer. */
	arm(): void {
		this.armTimer();
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	private armTimer(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const waiting = this.store.listWaiting();
		if (waiting.length === 0) return;
		let earliest = Number.POSITIVE_INFINITY;
		for (const w of waiting) {
			earliest = Math.min(earliest, this.wakeTimeFor(w) ?? this.now());
		}
		// setTimeout cannot exceed ~24.8 days; re-arm in shorter steps.
		const delay = Math.min(
			Math.max(0, earliest - this.now()),
			24 * 3600 * 1000,
		);
		this.timer = setTimeout(() => {
			void this.wake();
		}, delay);
		this.timer.unref?.();
	}

	private async wake(): Promise<void> {
		this.timer = null;
		for (const work of this.store.listWaiting()) {
			const wakeAt = this.wakeTimeFor(work);
			if (wakeAt !== undefined && wakeAt > this.now()) continue; // still limited
			// Off the list while it starts. If the start path finds the runner
			// limited again it calls waitFor() with the same id, which keeps the
			// `noted` flag so no second note is posted.
			this.store.removeWaiting((w) => w.id === work.id);
			this.notedIds.set(work.id, work.noted);
			// Sessions run for a long time; do not hold up other waiting work.
			void this.startWork(work);
		}
		this.armTimer();
	}

	private async startWork(work: WaitingWork): Promise<void> {
		try {
			await this.host.startWaiting(work);
		} catch (error) {
			this.logger.error(
				`Failed to start waiting work for session ${work.sessionId}:`,
				error,
			);
			await this.reportFailure(
				work.sessionId,
				`Could not start this work after the usage limit reset: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private async reportFailure(sessionId: string, text: string): Promise<void> {
		try {
			await this.host.postError(sessionId, text);
		} catch (error) {
			this.logger.error(`Could not report failure for ${sessionId}:`, error);
		}
	}

	private readonly notedIds = new Map<string, boolean>();
}
