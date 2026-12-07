import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ILogger } from "cyrus-core";
import { type LimitRunner, MIN_UNAVAILABLE_MS } from "./limitDetection.js";

export const AVAILABILITY_FILE_NAME = "runner-availability.json";

export interface RunnerUnavailability {
	/** ISO instant at which the runner's limit resets (margin not included). */
	until: string;
	reason: string;
	limitName?: string;
	recordedAt: string;
}

/**
 * Work that was accepted but could not start because no suitable runner is
 * available. `payload` carries enough (JSON-serializable) data to start it
 * again after a restart.
 */
export interface WaitingWork {
	id: string;
	kind: "start" | "resume";
	sessionId: string;
	issueId?: string;
	issueIdentifier?: string;
	/** Set when the work is pinned to one runner (explicit selector). */
	requiredRunner?: LimitRunner;
	/** True once the "both limited / waiting" note was posted. */
	noted: boolean;
	/** True for a session queued for a runner slot (not stopped by a limit). */
	slotQueued?: boolean;
	createdAt: string;
	payload: Record<string, unknown>;
}

export interface AvailabilityState {
	version: 1;
	unavailable: Partial<Record<LimitRunner, RunnerUnavailability>>;
	waiting: WaitingWork[];
	/** Consecutive limits of a runner whose reset time could not be read. */
	backoff?: Partial<Record<LimitRunner, { failures: number }>>;
	/** Sessions that already got the note for their current wait. */
	notedSessions?: string[];
}

/** Retry delays when a limit carries no reset time (minutes), then the last repeats. */
export const BACKOFF_MINUTES = [5, 10, 20, 40, 60];

const EMPTY = (): AvailabilityState => ({
	version: 1,
	unavailable: {},
	waiting: [],
});

export interface RunnerAvailabilityStoreOptions {
	cyrusHome: string;
	logger: ILogger;
	/** Injectable clock (epoch ms) so tests can fake time. */
	now?: () => number;
	/** Margin added to the reset time before a runner counts as available. */
	marginMs?: number;
}

/**
 * Persistent "runner X unavailable until T" state plus the waiting list.
 *
 * The file is re-read whenever its mtime/size changes, so an operator editing
 * or deleting it by hand takes effect without a restart. Writes go through a
 * temp file + rename so a crash never leaves a half-written file. A missing or
 * unparseable file means "available" (with a warning for the broken case).
 */
export class RunnerAvailabilityStore {
	readonly filePath: string;
	private readonly logger: ILogger;
	private readonly now: () => number;
	private marginMs: number;
	private cache: { stamp: string; state: AvailabilityState } | null = null;
	private lastBrokenStamp: string | null = null;
	/**
	 * The waiting list. Memory is the source of truth: the file's `waiting`
	 * array is only read once (to re-arm after a restart) and is written back
	 * on every change. Deleting or breaking the file by hand therefore cannot
	 * drop parked work, and the next write restores it.
	 */
	private waiting: WaitingWork[] = [];
	private backoff: Partial<Record<LimitRunner, { failures: number }>> = {};
	private notedSessions = new Set<string>();
	private waitingLoaded = false;
	/**
	 * Limits recorded while the file could not be written. They keep applying
	 * from memory so a failing disk cannot send a session back to a runner that
	 * just reported its limit.
	 */
	private unflushed: Partial<Record<LimitRunner, RunnerUnavailability>> = {};

	constructor(options: RunnerAvailabilityStoreOptions) {
		this.filePath = join(options.cyrusHome, AVAILABILITY_FILE_NAME);
		this.logger = options.logger;
		this.now = options.now ?? Date.now;
		this.marginMs = options.marginMs ?? 120_000;
	}

	setMarginMs(ms: number): void {
		this.marginMs = ms;
	}

	getMarginMs(): number {
		return this.marginMs;
	}

	private stamp(): string | null {
		try {
			const s = statSync(this.filePath);
			return `${s.mtimeMs}:${s.size}`;
		} catch {
			return null;
		}
	}

	/** Current state, re-read from disk when the file changed. */
	read(): AvailabilityState {
		const file = this.readFile();
		const unavailable = { ...file.unavailable };
		for (const runner of ["claude", "gemini"] as const) {
			const pending = this.unflushed[runner];
			if (!pending) continue;
			const onDisk = unavailable[runner];
			if (!onDisk || Date.parse(pending.until) > Date.parse(onDisk.until)) {
				unavailable[runner] = pending;
			}
		}
		return {
			version: 1,
			unavailable,
			waiting: [...this.waiting],
			backoff: this.backoff,
			notedSessions: [...this.notedSessions],
		};
	}

	private hasMemoryState(): boolean {
		return (
			this.waiting.length > 0 ||
			this.notedSessions.size > 0 ||
			Object.values(this.backoff).some((b) => (b?.failures ?? 0) > 0)
		);
	}

	private readFile(): AvailabilityState {
		const stamp = this.stamp();
		if (stamp === null) {
			this.cache = null;
			this.waitingLoaded = true;
			if (this.hasMemoryState()) {
				// The file was deleted while work is parked: put the work back.
				this.flush({ ...this.unflushed });
			}
			return EMPTY();
		}
		if (this.cache && this.cache.stamp === stamp) return this.cache.state;
		try {
			const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
			const state = this.normalize(raw);
			if (!this.waitingLoaded) {
				this.waiting = state.waiting;
				this.backoff = state.backoff ?? {};
				this.notedSessions = new Set(state.notedSessions ?? []);
				this.waitingLoaded = true;
			}
			this.cache = { stamp, state };
			this.lastBrokenStamp = null;
			return state;
		} catch (error) {
			if (this.lastBrokenStamp !== stamp) {
				this.lastBrokenStamp = stamp;
				this.logger.warn(
					`Runner availability file ${this.filePath} is unreadable; treating all runners as available (parked work is kept in memory and restored on the next write): ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			this.cache = null;
			return EMPTY();
		}
	}

	private normalize(raw: unknown): AvailabilityState {
		if (!raw || typeof raw !== "object") throw new Error("not an object");
		const obj = raw as Record<string, unknown>;
		const state = EMPTY();
		const unavailable = obj.unavailable;
		if (unavailable && typeof unavailable === "object") {
			for (const runner of ["claude", "gemini"] as const) {
				const entry = (unavailable as Record<string, unknown>)[runner];
				if (
					entry &&
					typeof entry === "object" &&
					typeof (entry as RunnerUnavailability).until === "string" &&
					Number.isFinite(Date.parse((entry as RunnerUnavailability).until))
				) {
					state.unavailable[runner] = entry as RunnerUnavailability;
				}
			}
		}
		if (obj.backoff && typeof obj.backoff === "object") {
			state.backoff = {};
			for (const runner of ["claude", "gemini"] as const) {
				const b = (obj.backoff as Record<string, { failures?: unknown }>)[
					runner
				];
				if (b && typeof b.failures === "number" && b.failures > 0) {
					state.backoff[runner] = { failures: Math.floor(b.failures) };
				}
			}
		}
		if (Array.isArray(obj.notedSessions)) {
			state.notedSessions = obj.notedSessions.filter(
				(x): x is string => typeof x === "string",
			);
		}
		if (Array.isArray(obj.waiting)) {
			for (const w of obj.waiting) {
				if (
					w &&
					typeof w === "object" &&
					typeof (w as WaitingWork).id === "string" &&
					typeof (w as WaitingWork).sessionId === "string" &&
					((w as WaitingWork).kind === "start" ||
						(w as WaitingWork).kind === "resume")
				) {
					state.waiting.push(w as WaitingWork);
				}
			}
		}
		return state;
	}

	/**
	 * Write the state atomically. Never throws: a failure is logged and the
	 * caller carries on from memory (returns false).
	 */
	private persist(state: AvailabilityState): boolean {
		const tmp = `${this.filePath}.${process.pid}.tmp`;
		try {
			mkdirSync(dirname(this.filePath), { recursive: true });
			writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
			renameSync(tmp, this.filePath);
		} catch (error) {
			try {
				if (existsSync(tmp)) unlinkSync(tmp);
			} catch {
				// best effort
			}
			this.logger.error(
				`Could not write runner availability file ${this.filePath}; continuing from memory:`,
				error,
			);
			return false;
		}
		const stamp = this.stamp();
		this.cache = stamp ? { stamp, state } : null;
		this.lastBrokenStamp = null;
		return true;
	}

	/** Write the current memory state (file `unavailable` + waiting list). */
	private flush(unavailable: AvailabilityState["unavailable"]): boolean {
		const ok = this.persist({
			version: 1,
			unavailable,
			waiting: [...this.waiting],
			backoff: this.backoff,
			notedSessions: [...this.notedSessions],
		});
		if (ok) this.unflushed = {};
		return ok;
	}

	/** Epoch ms from which `runner` counts as available again, if limited. */
	availableAgainAt(runner: LimitRunner): number | undefined {
		const entry = this.read().unavailable[runner];
		if (!entry) return undefined;
		const at = Date.parse(entry.until) + this.marginMs;
		return at > this.now() ? at : undefined;
	}

	isAvailable(runner: LimitRunner): boolean {
		return this.availableAgainAt(runner) === undefined;
	}

	/**
	 * Record that `runner` is unavailable until `until` (but at least
	 * {@link MIN_UNAVAILABLE_MS} from now, so a reset time already in the past
	 * cannot cause an immediate retry loop). When the runner is already
	 * recorded as limited, the later time wins. Never throws: when the file
	 * cannot be written the limit still applies from memory.
	 */
	markUnavailable(
		runner: LimitRunner,
		until: Date,
		info: { reason: string; limitName?: string },
	): RunnerUnavailability {
		const state = this.read();
		const existing = state.unavailable[runner];
		let untilMs = Math.max(until.getTime(), this.now() + MIN_UNAVAILABLE_MS);
		if (existing) {
			const existingMs = Date.parse(existing.until);
			if (existingMs + this.marginMs > this.now() && existingMs > untilMs) {
				untilMs = existingMs;
			}
		}
		const entry: RunnerUnavailability = {
			until: new Date(untilMs).toISOString(),
			reason: info.reason,
			limitName: info.limitName,
			recordedAt: new Date(this.now()).toISOString(),
		};
		const unavailable = { ...state.unavailable, [runner]: entry };
		if (!this.flush(unavailable)) this.unflushed[runner] = entry;
		return entry;
	}

	listWaiting(): WaitingWork[] {
		this.readFile(); // loads the list after a restart
		return [...this.waiting];
	}

	addWaiting(work: WaitingWork): void {
		this.readFile();
		// Replace in place so the stored order (the order work was queued in) holds.
		this.waiting = this.waiting.some((w) => w.id === work.id)
			? this.waiting.map((w) => (w.id === work.id ? work : w))
			: [...this.waiting, work];
		this.flush(this.read().unavailable);
	}

	/** Remove waiting work matching the predicate; returns what was removed. */
	removeWaiting(predicate: (work: WaitingWork) => boolean): WaitingWork[] {
		this.readFile();
		const removed = this.waiting.filter(predicate);
		if (removed.length === 0) return [];
		this.waiting = this.waiting.filter((w) => !predicate(w));
		this.flush(this.read().unavailable);
		return removed;
	}

	/**
	 * Delay for the next retry of a runner whose limit carried no reset time:
	 * 5, 10, 20, 40, then 60 minutes at most. Counts one more failure.
	 */
	nextBackoffMs(runner: LimitRunner): number {
		this.readFile();
		const failures = this.backoff[runner]?.failures ?? 0;
		const minutes =
			BACKOFF_MINUTES[Math.min(failures, BACKOFF_MINUTES.length - 1)] ?? 60;
		this.backoff = { ...this.backoff, [runner]: { failures: failures + 1 } };
		this.flush(this.read().unavailable);
		return minutes * 60_000;
	}

	/** A run of `runner` ended without a limit: the next one starts at 5 minutes. */
	resetBackoff(runner: LimitRunner): void {
		this.readFile();
		if ((this.backoff[runner]?.failures ?? 0) === 0) return;
		const { [runner]: _gone, ...rest } = this.backoff;
		this.backoff = rest;
		this.flush(this.read().unavailable);
	}

	backoffFailures(runner: LimitRunner): number {
		this.readFile();
		return this.backoff[runner]?.failures ?? 0;
	}

	/** Whether the session already got the note for its current wait. */
	hasNoted(sessionId: string): boolean {
		this.readFile();
		return this.notedSessions.has(sessionId);
	}

	setNoted(sessionId: string, noted: boolean): void {
		this.readFile();
		if (this.notedSessions.has(sessionId) === noted) return;
		if (noted) this.notedSessions.add(sessionId);
		else this.notedSessions.delete(sessionId);
		this.flush(this.read().unavailable);
	}
}
