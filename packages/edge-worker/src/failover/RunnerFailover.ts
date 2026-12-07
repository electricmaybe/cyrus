import type { ILogger } from "cyrus-core";
import {
	detectClaudeUsageLimit,
	detectGeminiUsageLimit,
	geminiFailureText,
	type LimitRunner,
	type RejectedWindowHint,
	rejectedWindowHint,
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
	/** Reset information of a rejected rate_limit_event seen in this run. */
	rejectedHint?: RejectedWindowHint;
}

/** A user prompt kept with parked work (several can arrive while it waits). */
export interface WaitingPrompt {
	promptBody: string;
	attachmentManifest?: string;
	commentAuthor?: string;
	commentTimestamp?: string;
}

export interface FailoverHost {
	/** Identity of a session; undefined when unknown. */
	getSessionInfo(
		sessionId: string,
	):
		| { issueId?: string; issueIdentifier?: string; handoffCapable: boolean }
		| undefined;
	/** True when the user asked to stop this session. */
	isStopRequested(sessionId: string): boolean;
	/**
	 * Begin a handoff: from here until `endHandoff`, prompts for the session are
	 * held back and a stop signal cancels the handoff. Then stop the old runner.
	 */
	suspendSession(sessionId: string): Promise<void>;
	/** The handoff is over (started, parked, cancelled or failed). */
	endHandoff(sessionId: string): void;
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
		// Everything a replaced run still emits belongs to the limit.
		if (origin.superseded) return "swallow";
		const now = new Date(this.now());

		if (runner === "claude") {
			// A rejected rate_limit_event is not a limit by itself (extra usage may
			// still serve the request); it only tells us when the window resets.
			const hint = rejectedWindowHint(message);
			if (hint) {
				origin.rejectedHint = {
					resetsAt: Math.max(
						hint.resetsAt ?? 0,
						origin.rejectedHint?.resetsAt ?? 0,
					),
					limitName: hint.limitName ?? origin.rejectedHint?.limitName,
				};
				if (!origin.rejectedHint.resetsAt)
					origin.rejectedHint.resetsAt = undefined;
				return "forward";
			}
		}

		let signal: UsageLimitSignal | null;
		const stopRequested = this.host.isStopRequested(sessionId);
		if (runner === "claude") {
			signal = stopRequested
				? null
				: detectClaudeUsageLimit(message, now, origin.rejectedHint);
		} else {
			const failure = geminiFailureText(message);
			if (failure) {
				// Log the raw text whenever Gemini fails so the real limit wording
				// can be added to GEMINI_LIMIT_PATTERNS later.
				this.logger.warn(`Gemini session ${sessionId} failed: ${failure}`);
			}
			// A stopped Gemini process reports its last stderr lines as an error;
			// that is never a usage limit.
			signal =
				failure && !stopRequested ? detectGeminiUsageLimit(failure, now) : null;
		}
		if (!signal) {
			// A run that ended without a limit: the next limit starts the backoff
			// at the first step again, and a later wait for this session is a new
			// wait (new note).
			if ((message as { type?: string })?.type === "result") {
				this.guard(() => {
					if (runner === "gemini") this.store.resetBackoff("gemini");
					this.store.setNoted(sessionId, false);
				});
			}
			return "forward";
		}

		let resetAt = signal.resetAt;
		let reasonSuffix = "";
		if (signal.resetSource === "default" && runner === "gemini") {
			// No reset time could be read: retry with a growing delay instead of
			// assuming a fixed one.
			const ms = this.guardValue(() => this.store.nextBackoffMs("gemini"));
			if (ms !== undefined) {
				resetAt = new Date(now.getTime() + ms);
				reasonSuffix = ` (reset time unknown, backoff ${Math.round(ms / 60_000)} min)`;
			}
		} else if (signal.resetSource === "default") {
			reasonSuffix = " (reset time unknown, assumed)";
		}
		let until = resetAt.toISOString();
		try {
			const entry = this.store.markUnavailable(runner, resetAt, {
				reason: `${signal.kind}${reasonSuffix}`,
				limitName: signal.limitName,
			});
			until = entry.until;
		} catch (error) {
			// The handoff must still happen; the limit is not recorded on disk.
			this.logger.error(`Could not record the ${runner} usage limit:`, error);
		}
		this.logger.warn(
			`${runner} usage limit (${signal.limitName}) detected for session ${sessionId} via ${signal.kind}; unavailable until ${until} (reset time ${signal.resetSource})`,
		);
		this.safeArm();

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
			this.host.endHandoff(sessionId);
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

	/** Id of the one waiting entry a session can have. */
	static waitingId(sessionId: string): string {
		return `session:${sessionId}`;
	}

	/** True when work for this session is parked and not being started. */
	hasWaiting(sessionId: string): boolean {
		const id = RunnerFailover.waitingId(sessionId);
		return (
			!this.starting.has(id) &&
			this.store.listWaiting().some((w) => w.id === id)
		);
	}

	/**
	 * Keep a prompt that arrived while the session's work is parked. The prompt
	 * is delivered together with the work when it starts. Returns false when
	 * nothing is parked for the session.
	 */
	appendFollowUp(sessionId: string, prompt: WaitingPrompt): boolean {
		const id = RunnerFailover.waitingId(sessionId);
		const existing = this.store.listWaiting().find((w) => w.id === id);
		if (!existing || this.starting.has(id)) return false;
		this.store.addWaiting(withFollowUp(existing, prompt));
		return true;
	}

	/**
	 * Park accepted work until a runner is available. One entry per session:
	 * a later prompt for a parked session is added to the entry instead of
	 * creating a second one, and at most one note is posted per wait.
	 * `fromWake` marks a start attempt that found the runner limited again; the
	 * entry stays as it is.
	 */
	async waitFor(
		work: Omit<WaitingWork, "id" | "noted" | "createdAt">,
		options: {
			note?: (wakeAt: number) => string | undefined;
			fromWake?: boolean;
		} = {},
	): Promise<void> {
		const id = RunnerFailover.waitingId(work.sessionId);
		const existing = this.store.listWaiting().find((w) => w.id === id);
		let entry: WaitingWork;
		// The note belongs to one wait: retries of the same wait (also after the
		// entry was removed because a run started and hit the limit again) do
		// not post it again. A run that ends without a limit ends the wait.
		const alreadyNoted = this.store.hasNoted(work.sessionId);
		// Parking the work again ends any start of it that was in flight.
		this.starting.delete(id);
		if (existing && options.fromWake) {
			entry = { ...existing, requiredRunner: work.requiredRunner };
			this.reparked.add(id);
		} else if (existing) {
			// Keep the first piece of work; later prompts are follow-ups to it.
			entry = {
				...(work.kind === "resume"
					? withFollowUp(existing, promptOf(work.payload))
					: existing),
				requiredRunner: work.requiredRunner,
			};
		} else {
			entry = {
				...work,
				id,
				noted: alreadyNoted,
				createdAt: new Date(this.now()).toISOString(),
			};
		}
		const wakeAt = this.wakeTimeFor(entry) ?? this.now();
		if (!entry.noted && options.note) {
			const text = options.note(wakeAt);
			if (text) {
				entry.noted = true;
				this.guard(() => this.store.setNoted(work.sessionId, true));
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
		this.safeArm();
	}

	/**
	 * The runner of parked-then-started work produced its first message: the
	 * work has really started, so it no longer needs to be stored.
	 */
	markStarted(sessionId: string): void {
		const id = RunnerFailover.waitingId(sessionId);
		if (!this.starting.has(id)) return;
		this.starting.delete(id);
		this.store.removeWaiting((w) => w.id === id);
	}

	/**
	 * Store a session whose runner start is queued for a slot, in queue order.
	 * It is removed when the runner has really started (first message), or when
	 * the session is stopped / unassigned. After a restart it starts again.
	 * Does nothing when the session already has an entry (one entry per session).
	 */
	journalQueuedStart(
		work: Omit<WaitingWork, "id" | "noted" | "createdAt" | "slotQueued">,
	): void {
		const id = RunnerFailover.waitingId(work.sessionId);
		if (this.store.listWaiting().some((w) => w.id === id)) return;
		this.store.addWaiting({
			...work,
			id,
			noted: true,
			slotQueued: true,
			createdAt: new Date(this.now()).toISOString(),
		});
		this.starting.add(id);
	}

	isStarting(sessionId: string): boolean {
		return this.starting.has(RunnerFailover.waitingId(sessionId));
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
		for (const w of removed) {
			this.starting.delete(w.id);
			this.guard(() => this.store.setNoted(w.sessionId, false));
		}
		if (removed.length > 0) {
			this.logger.info(
				`Removed ${removed.length} waiting work item(s): ${removed.map((w) => w.sessionId).join(", ")}`,
			);
			this.safeArm();
		}
	}

	/** Load the waiting list from the state file and (re)arm the timer. */
	arm(): void {
		this.safeArm();
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	private safeArm(): void {
		try {
			this.armTimer();
		} catch (error) {
			this.logger.error("Could not arm the runner availability timer:", error);
		}
	}

	private armTimer(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const waiting = this.store
			.listWaiting()
			.filter((w) => !this.starting.has(w.id));
		if (waiting.length === 0) return;
		let earliest = Number.POSITIVE_INFINITY;
		for (const w of waiting) {
			earliest = Math.min(earliest, this.wakeTimeFor(w) ?? this.now());
		}
		// Look again at least once a minute: the state file may have been edited
		// by hand (a limit removed) and the wake time is then earlier.
		const delay = Math.min(
			Math.max(0, earliest - this.now()),
			WAKE_CHECK_INTERVAL_MS,
		);
		this.timer = setTimeout(() => {
			void this.wake();
		}, delay);
		this.timer.unref?.();
	}

	private async wake(): Promise<void> {
		this.timer = null;
		try {
			// In stored order: the order work was queued in.
			for (const work of this.store.listWaiting()) {
				if (this.starting.has(work.id)) continue;
				const wakeAt = this.wakeTimeFor(work);
				if (wakeAt !== undefined && wakeAt > this.now()) continue; // still limited
				// The entry stays stored until the runner has really started (first
				// message), so a restart in between does not lose it. If the start
				// path finds the runner limited again it calls waitFor(fromWake).
				this.starting.add(work.id);
				// One after the other, so the runners reach their slot queue in the
				// stored order. The host returns once the start is issued.
				await this.startWork(work);
			}
		} catch (error) {
			this.logger.error("Waking parked work failed:", error);
		} finally {
			this.safeArm();
		}
	}

	private async startWork(work: WaitingWork): Promise<void> {
		try {
			await this.host.startWaiting(work);
			// Back to waiting (a runner was limited again): not in flight any more.
			if (this.reparked.delete(work.id)) this.starting.delete(work.id);
		} catch (error) {
			this.logger.error(
				`Failed to start waiting work for session ${work.sessionId}:`,
				error,
			);
			this.starting.delete(work.id);
			this.reparked.delete(work.id);
			this.store.removeWaiting((w) => w.id === work.id);
			await this.reportFailure(
				work.sessionId,
				`Could not start this work after the usage limit reset: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/** The start of the session's runner ended or failed: nothing left to restore. */
	startSettled(sessionId: string): void {
		const id = RunnerFailover.waitingId(sessionId);
		// Only an entry of this start; work parked again in the meantime stays.
		if (!this.starting.delete(id)) return;
		this.store.removeWaiting((w) => w.id === id);
	}

	private guard(fn: () => void): void {
		try {
			fn();
		} catch (error) {
			this.logger.error("Runner availability state update failed:", error);
		}
	}

	private guardValue<T>(fn: () => T): T | undefined {
		try {
			return fn();
		} catch (error) {
			this.logger.error("Runner availability state update failed:", error);
			return undefined;
		}
	}

	private async reportFailure(sessionId: string, text: string): Promise<void> {
		try {
			await this.host.postError(sessionId, text);
		} catch (error) {
			this.logger.error(`Could not report failure for ${sessionId}:`, error);
		}
	}

	/** Entries being started right now (kept stored until the first message). */
	private readonly starting = new Set<string>();
	/** Entries a start attempt put back to waiting. */
	private readonly reparked = new Set<string>();
}

const WAKE_CHECK_INTERVAL_MS = 60_000;

export function promptOf(payload: Record<string, unknown>): WaitingPrompt {
	return {
		promptBody:
			typeof payload.promptBody === "string" ? payload.promptBody : "",
		attachmentManifest:
			typeof payload.attachmentManifest === "string"
				? payload.attachmentManifest
				: undefined,
		commentAuthor:
			typeof payload.commentAuthor === "string"
				? payload.commentAuthor
				: undefined,
		commentTimestamp:
			typeof payload.commentTimestamp === "string"
				? payload.commentTimestamp
				: undefined,
	};
}

/** Add a prompt to a parked entry (empty prompts are not worth keeping). */
function withFollowUp(work: WaitingWork, prompt: WaitingPrompt): WaitingWork {
	if (!prompt.promptBody && !prompt.attachmentManifest) return work;
	const followUps = Array.isArray(work.payload.followUps)
		? (work.payload.followUps as WaitingPrompt[])
		: [];
	return {
		...work,
		payload: { ...work.payload, followUps: [...followUps, prompt] },
	};
}
