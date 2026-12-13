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
import {
	MAX_START_ATTEMPTS,
	MAX_WAITING_AGE_MS,
	type RunnerAvailabilityStore,
	type WaitingWork,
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
	/** Epoch ms this run was created (steers the Gemini backoff by episode). */
	startedAt?: number;
	/**
	 * Set when Cyrus itself stopped this run (user stop, prompt interrupt,
	 * handoff, shutdown). Its error result is never a usage limit.
	 */
	stopped?: boolean;
	/** The `stopped` mark came from an interrupt: it ends with that turn's result. */
	interruptStop?: boolean;
	/** Session this run belongs to (counts start attempts of stored work). */
	sessionId?: string;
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
	/**
	 * Check stored work before it starts (issue still open and still delegated).
	 * Throws on a transient failure (the start is retried later).
	 */
	validateWork?(
		work: WaitingWork,
	): Promise<{ ok: true } | { ok: false; reason: string }>;
	/**
	 * Start / resume waiting work now that a runner is available. Returns
	 * "dropped" when the work cannot start any more (the entry is removed).
	 */
	startWaiting(work: WaitingWork): Promise<unknown>;
	/**
	 * The start of a session's runner ended: the first message arrived
	 * ("started"), it ended or failed ("settled" / "failed"), work was parked
	 * again ("parked") or removed ("removed"). Prompts held while it was
	 * starting are delivered (or dropped on "removed"). "cancelled" is a stop,
	 * an unassignment or a closed issue: the start in progress must not
	 * attach a runner.
	 */
	onStartEnded?(
		sessionId: string,
		reason:
			| "started"
			| "settled"
			| "failed"
			| "parked"
			| "removed"
			| "cancelled",
	): void;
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
	/** Do not start stored work before `arm()` (the service is not ready yet). */
	deferWake?: boolean;
	/** False (CYRUS_RUNNER_QUEUE_RESTORE=off): stored entries are dropped at boot. */
	restoreEnabled?: () => boolean;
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
	private deferred: boolean;
	private booted = false;
	private readonly restoreEnabled: () => boolean;
	private shuttingDown = false;
	private waking = false;
	private wakeAgain = false;
	/** Failed start attempts per entry, and when the next try may happen. */
	private readonly retries = new Map<string, number>();
	private readonly retryAt = new Map<string, number>();

	constructor(options: RunnerFailoverOptions) {
		this.deferred = options.deferWake ?? false;
		this.restoreEnabled = options.restoreEnabled ?? (() => true);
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
		// A run Cyrus stopped itself (user stop, prompt interrupt, handoff,
		// shutdown) reports its last stderr lines as an error: never a limit.
		const stopRequested =
			this.host.isStopRequested(sessionId) || origin.stopped === true;
		// An interrupt only ends the turn it interrupted: the mark goes with
		// that turn's result, so a real limit of a later turn is still seen.
		if (
			origin.interruptStop &&
			(message as { type?: string })?.type === "result"
		) {
			origin.stopped = false;
			origin.interruptStop = false;
		}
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
			const ms = this.guardValue(() =>
				this.store.nextBackoffMs("gemini", origin.startedAt),
			);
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
		// Only Linear issue sessions can be handed over; never fire for others.
		if (!this.host.getSessionInfo(args.sessionId)?.handoffCapable) return;
		const spec = consumeSimulatedLimit(
			this.cyrusHome,
			args.issueIdentifier,
			args.runner,
			this.logger,
			this.now(),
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
		// With the failover switched off, limits left in the file are ignored:
		// stored slot-queue entries must not wait for them.
		if (!this.enabled()) return undefined;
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

	/** Whether the session already got the note for its current wait. */
	hasNoted(sessionId: string): boolean {
		return this.store.hasNoted(sessionId);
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
		if (existing?.slotQueued && options.fromWake) {
			// A restored slot-queue entry only waited for a slot and got no note;
			// it now waits for a limit, which is a wait of its own.
			entry = {
				...existing,
				requiredRunner: work.requiredRunner,
				noted: alreadyNoted,
				slotQueued: false,
			};
			this.reparked.add(id);
		} else if (existing && options.fromWake) {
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
		let noteText: string | undefined;
		if (!entry.noted && options.note) {
			noteText = options.note(wakeAt);
			if (noteText) {
				entry.noted = true;
				this.guard(() => this.store.setNoted(work.sessionId, true));
			}
		}
		// Store first, then post: a stop, an unassignment or another prompt that
		// arrives while the note is being posted finds the entry.
		this.store.addWaiting(entry);
		this.logger.warn(
			`Work for session ${work.sessionId} (${work.issueIdentifier ?? "?"}) is waiting until about ${new Date(wakeAt).toISOString()}`,
		);
		this.safeArm();
		if (noteText) {
			try {
				await this.host.postNote(work.sessionId, noteText);
			} catch (error) {
				this.logger.warn(
					`Could not post waiting note for session ${work.sessionId}:`,
					error,
				);
			}
		}
		this.host.onStartEnded?.(work.sessionId, "parked");
	}

	/**
	 * The runner of parked-then-started work produced its first message: the
	 * work has really started, so it no longer needs to be stored.
	 */
	markStarted(sessionId: string): void {
		// A shutdown kills the runners, whose error results arrive here: the
		// entry is what the next boot starts, so it stays.
		if (this.shuttingDown) return;
		const id = RunnerFailover.waitingId(sessionId);
		if (!this.starting.has(id)) return;
		this.starting.delete(id);
		this.retries.delete(id);
		this.store.removeWaiting((w) => w.id === id);
		this.host.onStartEnded?.(sessionId, "started");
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
			noted: false,
			slotQueued: true,
			createdAt: new Date(this.now()).toISOString(),
		});
		this.starting.add(id);
	}

	/** True while anything is on the waiting list, being handed over or started. */
	hasPendingWork(): boolean {
		return (
			this.handoffsInFlight.size > 0 ||
			this.starting.size > 0 ||
			this.store.listWaiting().length > 0
		);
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
			this.retries.delete(w.id);
			this.retryAt.delete(w.id);
			this.guard(() => this.store.setNoted(w.sessionId, false));
			this.host.onStartEnded?.(w.sessionId, "cancelled");
		}
		if (removed.length > 0) {
			this.logger.info(
				`Removed ${removed.length} waiting work item(s): ${removed.map((w) => w.sessionId).join(", ")}`,
			);
			this.safeArm();
		}
	}

	/**
	 * Load the waiting list from the state file and (re)arm the timer. The
	 * first call is the boot: with the restore switched off the stored entries
	 * are logged and dropped, and nothing starts.
	 */
	arm(): void {
		this.deferred = false;
		if (!this.booted) {
			this.booted = true;
			if (!this.restoreEnabled()) {
				const dropped = this.guardValue(() =>
					this.store.removeWaiting(() => true),
				);
				if (dropped && dropped.length > 0) {
					this.logger.warn(
						`CYRUS_RUNNER_QUEUE_RESTORE=off: dropping ${dropped.length} stored entr${dropped.length === 1 ? "y" : "ies"} without starting them: ${dropped
							.map(
								(w) =>
									`${w.sessionId} (${w.issueIdentifier ?? "?"}, ${w.kind}${w.slotQueued ? ", slot queue" : ""})`,
							)
							.join(", ")}`,
					);
					for (const w of dropped) {
						this.guard(() => this.store.setNoted(w.sessionId, false));
					}
				}
			}
		}
		this.safeArm();
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/**
	 * The process is shutting down: runners are being stopped, which settles
	 * queued and in-flight starts. None of that may touch the stored entries;
	 * they are what the next boot starts. Only a stop for one session removes
	 * its entry (`removeForSession` / `removeForIssue`).
	 */
	beginShutdown(): void {
		this.shuttingDown = true;
		this.dispose();
	}

	/**
	 * The runner process of this session is really being started now (its
	 * slot was granted). Counts one start attempt of its stored entry; waiting
	 * for a slot or failing before the start is not an attempt.
	 */
	countAttempt(sessionId: string): void {
		const id = RunnerFailover.waitingId(sessionId);
		if (!this.starting.has(id)) return;
		this.guard(() => this.store.beginAttempt(id));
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
		if (this.deferred) return;
		const waiting = this.store
			.listWaiting()
			.filter((w) => !this.starting.has(w.id));
		if (waiting.length === 0) return;
		let earliest = Number.POSITIVE_INFINITY;
		for (const w of waiting) {
			earliest = Math.min(earliest, this.readyAt(w));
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

	/**
	 * Earliest instant an entry may start: runner availability and retry pause.
	 * A slot-queue entry did not wait for a limit, so limits do not hold it
	 * back: its start path hands it over or parks it with the usual note.
	 */
	private readyAt(w: WaitingWork): number {
		return Math.max(
			(w.slotQueued ? undefined : this.wakeTimeFor(w)) ?? this.now(),
			this.retryAt.get(w.id) ?? 0,
		);
	}

	private async wake(): Promise<void> {
		this.timer = null;
		if (this.deferred || this.shuttingDown) return;
		// One pass at a time: a request that comes in during a pass (a timer
		// armed by a state change) runs one more pass afterwards. Two passes at
		// once would start later entries before earlier ones.
		if (this.waking) {
			this.wakeAgain = true;
			return;
		}
		this.waking = true;
		try {
			do {
				this.wakeAgain = false;
				await this.wakePass();
			} while (this.wakeAgain && !this.shuttingDown);
		} catch (error) {
			this.logger.error("Waking parked work failed:", error);
		} finally {
			this.waking = false;
			this.safeArm();
		}
	}

	private async wakePass(): Promise<void> {
		// In stored order: the order work was queued in. The list is only the
		// order; every entry is read again just before it starts, because
		// starting an earlier one takes a while (workspace, setup script) and
		// work may have been stopped, closed or extended meanwhile.
		for (const id of this.store.listWaiting().map((w) => w.id)) {
			if (this.shuttingDown) return;
			const work = this.store.getWaiting(id);
			if (!work || this.starting.has(id)) continue;
			// Too old: dropped whether or not it could start now.
			if (this.now() - Date.parse(work.createdAt) > MAX_WAITING_AGE_MS) {
				this.logger.warn(
					`Dropping waiting work ${id}: older than 8 days (created ${work.createdAt})`,
				);
				this.dropEntry(work);
				continue;
			}
			if (this.readyAt(work) > this.now()) continue; // limited or pausing
			if ((work.attempts ?? 0) >= MAX_START_ATTEMPTS) {
				await this.giveUp(
					work,
					`This work was started ${MAX_START_ATTEMPTS} times without producing any output (the process may be crashing while it starts). It was removed from the queue and will not be retried automatically.`,
				);
				continue;
			}
			// The entry stays stored until the runner has really started (first
			// message), so a restart in between does not lose it. If the start
			// path finds the runner limited again it calls waitFor(fromWake).
			this.starting.add(work.id);
			// One after the other, so the runners reach their slot queue in the
			// stored order. The host returns once the start is issued.
			await this.startWork(work);
		}
	}

	private dropEntry(work: WaitingWork): void {
		// A shutdown never removes stored work (see beginShutdown).
		if (this.shuttingDown) return;
		this.starting.delete(work.id);
		this.retries.delete(work.id);
		this.retryAt.delete(work.id);
		this.guard(() => {
			this.store.removeWaiting((w) => w.id === work.id);
			this.store.setNoted(work.sessionId, false);
		});
		this.host.onStartEnded?.(work.sessionId, "removed");
	}

	/** Remove an entry for good and say so once on the issue. */
	private async giveUp(work: WaitingWork, text: string): Promise<void> {
		if (this.shuttingDown) return;
		this.logger.error(`Giving up on waiting work ${work.id}: ${text}`);
		this.dropEntry(work);
		await this.reportFailure(work.sessionId, text);
	}

	private async startWork(work: WaitingWork): Promise<void> {
		const id = work.id;
		try {
			if (this.host.validateWork) {
				let verdict: { ok: true } | { ok: false; reason: string };
				try {
					verdict = await this.host.validateWork(work);
				} catch (error) {
					// The issue could not be read (network error, timeout, 5xx): that
					// says nothing about the work. It stays stored and is checked again
					// every 15 minutes until it is too old.
					this.starting.delete(id);
					this.retryAt.set(id, this.now() + VALIDATION_RETRY_MS);
					this.logger.warn(
						`Could not check the issue of waiting work for session ${work.sessionId} (${work.issueIdentifier ?? "?"}); the entry stays stored and is checked again in ${Math.round(VALIDATION_RETRY_MS / 60_000)} min: ${error instanceof Error ? error.message : String(error)}`,
					);
					this.host.onStartEnded?.(work.sessionId, "failed");
					return;
				}
				if (this.shuttingDown) return;
				if (!verdict.ok) {
					// The issue is closed or taken away from Cyrus: nothing changes on it.
					this.logger.warn(
						`Dropping waiting work for session ${work.sessionId} (${work.issueIdentifier ?? "?"}): ${verdict.reason}`,
					);
					this.dropEntry(work);
					return;
				}
			}
			// A stop, unassignment or follow-up may have arrived meanwhile.
			if (this.shuttingDown) return;
			const fresh = this.store.getWaiting(id);
			if (!fresh) {
				this.starting.delete(id);
				// Nobody else ends the start record a prompt or stop may have made.
				this.host.onStartEnded?.(work.sessionId, "removed");
				return;
			}
			const result = await this.startWithTimeout(fresh);
			if (this.shuttingDown) return;
			if (result === START_TIMED_OUT) return;
			if (result === "dropped") {
				this.logger.warn(
					`Dropping waiting work for session ${work.sessionId}: it can no longer start`,
				);
				this.dropEntry(work);
				return;
			}
			this.retries.delete(id);
			this.retryAt.delete(id);
			// Back to waiting (a runner was limited again): not in flight any more.
			if (this.reparked.delete(id)) {
				this.starting.delete(id);
			}
		} catch (error) {
			this.logger.error(
				`Failed to start waiting work for session ${work.sessionId}:`,
				error,
			);
			this.starting.delete(id);
			this.reparked.delete(id);
			this.host.onStartEnded?.(work.sessionId, "failed");
			if (this.shuttingDown) return;
			const failures = this.retries.get(id) ?? 0;
			if (failures < START_RETRY_DELAYS_MS.length) {
				this.retries.set(id, failures + 1);
				const pause = START_RETRY_DELAYS_MS[failures] as number;
				this.retryAt.set(id, this.now() + pause);
				this.logger.warn(
					`Will retry starting work for session ${work.sessionId} in ${Math.round(pause / 60_000)} min (the entry stays stored)`,
				);
				return;
			}
			await this.giveUp(
				work,
				`Could not start this work after the usage limit reset: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Start stored work, but do not let one hanging start (workspace creation,
	 * a setup script) block the other entries. On timeout the entry stays stored
	 * and in flight; the next entry goes on. A late result is handled like one
	 * that arrived in time; a late failure like a failed start.
	 */
	private async startWithTimeout(
		work: WaitingWork,
	): Promise<unknown | typeof START_TIMED_OUT> {
		const start = this.host.startWaiting(work);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<typeof START_TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(START_TIMED_OUT), START_TIMEOUT_MS);
		});
		try {
			const result = await Promise.race([start, timeout]);
			if (result === START_TIMED_OUT) {
				this.logger.error(
					`Starting waiting work ${work.id} has not issued its runner after ${Math.round(START_TIMEOUT_MS / 60_000)} min; the entry stays stored and the next entry goes on`,
				);
				start.then(
					(late) => {
						// A late result is handled like one that arrived in time.
						if (this.shuttingDown) return;
						if (late === "dropped") {
							this.logger.warn(
								`Dropping waiting work for session ${work.sessionId}: it can no longer start (late result)`,
							);
							this.dropEntry(work);
							return;
						}
						this.retries.delete(work.id);
						this.retryAt.delete(work.id);
						if (this.reparked.delete(work.id)) {
							this.starting.delete(work.id);
						}
					},
					(error) => {
						this.logger.error(`Late failure starting ${work.id}:`, error);
						this.starting.delete(work.id);
						this.retryAt.set(work.id, this.now() + VALIDATION_RETRY_MS);
						this.host.onStartEnded?.(work.sessionId, "failed");
					},
				);
			}
			return result;
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/** The start of the session's runner ended or failed: nothing left to restore. */
	startSettled(sessionId: string): void {
		const id = RunnerFailover.waitingId(sessionId);
		// Only an entry of this start; work parked again in the meantime stays.
		// A shutdown stops the runners, which settles their starts: the entry
		// is what the next boot starts, so it stays.
		if (this.shuttingDown) return;
		if (!this.starting.delete(id)) return;
		this.retries.delete(id);
		this.store.removeWaiting((w) => w.id === id);
		this.host.onStartEnded?.(sessionId, "settled");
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
/** Pauses before the retries of a start that failed with an error (1, 5, 15 min). */
const START_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];
/** The part of a stored start before its runner is issued may take this long. */
const START_TIMEOUT_MS = 10 * 60_000;
const START_TIMED_OUT = Symbol("start-timed-out");
/** Pause before the issue of stored work is read again after a read failed. */
const VALIDATION_RETRY_MS = 15 * 60_000;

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

/**
 * Wrap a runner so a `stop()` / `interrupt()` marks its run as stopped by
 * Cyrus. The error result of such a run (a stopped agy process reports its
 * last stderr lines) is never a usage limit.
 */
export function markOriginOnStop<T extends object>(
	runner: T,
	origin: RunnerOrigin,
): T {
	return new Proxy(runner, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (
				(property === "stop" || property === "interrupt") &&
				typeof value === "function"
			) {
				return (...args: unknown[]) => {
					origin.stopped = true;
					// An interrupt ends one turn; a stop ends the run.
					if (property === "interrupt") origin.interruptStop = true;
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return value;
		},
	});
}
