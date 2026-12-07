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
	/** Times this entry was started without reaching its first message. */
	attempts?: number;
	payload: Record<string, unknown>;
}

/** Entries older than this are dropped on load / before they start. */
export const MAX_WAITING_AGE_MS = 8 * 24 * 60 * 60 * 1000;
/** An entry started this many times without a first message is dropped. */
export const MAX_START_ATTEMPTS = 3;

export interface AvailabilityState {
	version: 1;
	unavailable: Partial<Record<LimitRunner, RunnerUnavailability>>;
	waiting: WaitingWork[];
	/** Consecutive limits of a runner whose reset time could not be read. */
	backoff?: Partial<Record<LimitRunner, BackoffState>>;
	/** Sessions that already got the note for their current wait. */
	notedSessions?: string[];
}

/** Gemini backoff of one limit episode. */
export interface BackoffState {
	failures: number;
	/** Epoch ms the current mark was set (a run that started earlier belongs to the same episode). */
	markedAt?: number;
	/** Epoch ms the current mark expires. */
	until?: number;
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
	private backoff: Partial<Record<LimitRunner, BackoffState>> = {};
	/** True while the last write failed (the failure is logged once per state). */
	private writeFailing = false;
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
			if (!this.waitingLoaded) {
				// Unreadable at boot: nothing was loaded, so nothing is in memory
				// either. Keep the file for the operator and start clean.
				this.waitingLoaded = true;
				this.moveAside(error);
				this.cache = null;
				return EMPTY();
			}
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

	/** Rename an unreadable state file so the next write cannot overwrite it. */
	private moveAside(error: unknown): void {
		const target = `${this.filePath}.broken-${new Date(this.now())
			.toISOString()
			.replace(/[:.]/g, "-")}`;
		const reason = error instanceof Error ? error.message : String(error);
		try {
			renameSync(this.filePath, target);
			this.logger.error(
				`Runner availability file ${this.filePath} is unreadable (${reason}); moved it to ${target} and starting with empty state. Parked or queued work stored in it is NOT restored.`,
			);
		} catch (renameError) {
			this.logger.error(
				`Runner availability file ${this.filePath} is unreadable (${reason}) and could not be moved aside (${renameError instanceof Error ? renameError.message : String(renameError)}); starting with empty state.`,
			);
		}
	}

	/** Why an entry does not validate, or null when it does. */
	private invalidReason(w: unknown): string | null {
		if (!w || typeof w !== "object") return "not an object";
		const e = w as Partial<WaitingWork>;
		if (typeof e.sessionId !== "string" || !e.sessionId) {
			return "missing sessionId";
		}
		if (e.id !== `session:${e.sessionId}`) return "unknown id form";
		if (e.kind !== "start" && e.kind !== "resume") return "unknown kind";
		if (
			typeof e.createdAt !== "string" ||
			!Number.isFinite(Date.parse(e.createdAt))
		) {
			return "missing createdAt";
		}
		if (
			!e.payload ||
			typeof e.payload !== "object" ||
			Array.isArray(e.payload)
		) {
			return "missing payload";
		}
		const payload = e.payload as Record<string, unknown>;
		if (e.kind === "start") {
			if (!payload.agentSession || typeof payload.agentSession !== "object") {
				return "start without agentSession";
			}
			if (
				!Array.isArray(payload.repositoryIds) ||
				payload.repositoryIds.length === 0
			) {
				return "start without repositoryIds";
			}
		}
		if (
			e.requiredRunner !== undefined &&
			e.requiredRunner !== "claude" &&
			e.requiredRunner !== "gemini"
		) {
			return "unknown requiredRunner";
		}
		if (
			e.attempts !== undefined &&
			(typeof e.attempts !== "number" || !(e.attempts >= 0))
		) {
			return "invalid attempts";
		}
		return null;
	}

	private normalize(raw: unknown): AvailabilityState {
		if (!raw || typeof raw !== "object") throw new Error("not an object");
		const obj = raw as Record<string, unknown>;
		if (obj.version !== 1) {
			throw new Error(`unsupported version ${String(obj.version)}`);
		}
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
				const b = (obj.backoff as Record<string, Partial<BackoffState>>)[
					runner
				];
				if (b && typeof b.failures === "number" && b.failures > 0) {
					state.backoff[runner] = {
						failures: Math.floor(b.failures),
						markedAt: typeof b.markedAt === "number" ? b.markedAt : undefined,
						until: typeof b.until === "number" ? b.until : undefined,
					};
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
				const reason = this.invalidReason(w);
				if (reason) {
					this.logger.warn(
						`Dropping stored waiting entry (${reason}): ${JSON.stringify(w)?.slice(0, 200)}`,
					);
					continue;
				}
				const entry = w as WaitingWork;
				const age = this.now() - Date.parse(entry.createdAt);
				if (age > MAX_WAITING_AGE_MS) {
					this.logger.warn(
						`Dropping stored waiting entry ${entry.id}: older than 8 days (created ${entry.createdAt})`,
					);
					continue;
				}
				state.waiting.push(entry);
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
			// Once per failure state: reads retry the write and must not spam.
			if (!this.writeFailing) {
				this.writeFailing = true;
				this.logger.error(
					`Could not write runner availability file ${this.filePath}; continuing from memory:`,
					error,
				);
			}
			return false;
		}
		if (this.writeFailing) {
			this.writeFailing = false;
			this.logger.info(
				`Runner availability file ${this.filePath} is writable again`,
			);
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

	/** The stored entry with this id, read fresh. */
	getWaiting(id: string): WaitingWork | undefined {
		this.readFile();
		return this.waiting.find((w) => w.id === id);
	}

	/** Count a start attempt of an entry (persisted before the start). Returns the new count. */
	beginAttempt(id: string): number {
		this.readFile();
		const entry = this.waiting.find((w) => w.id === id);
		if (!entry) return 0;
		const attempts = (entry.attempts ?? 0) + 1;
		this.waiting = this.waiting.map((w) =>
			w.id === id ? { ...w, attempts } : w,
		);
		this.flush(this.read().unavailable);
		return attempts;
	}

	/** Take a start attempt back (the start failed with an error and is retried). */
	undoAttempt(id: string): void {
		this.readFile();
		const entry = this.waiting.find((w) => w.id === id);
		if (!entry?.attempts) return;
		const attempts = entry.attempts - 1;
		this.waiting = this.waiting.map((w) =>
			w.id === id ? { ...w, attempts } : w,
		);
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
	 * 5, 10, 20, 40, then 60 minutes at most.
	 *
	 * The backoff steps by episode, not by session: several sessions failing at
	 * the same moment are one quota event. A limit reported by a run that
	 * started before the current mark (`runStartedAt`) belongs to that episode
	 * and does not step; it gets the time left on the mark. Only a run that
	 * started after the last mark was set steps it.
	 */
	nextBackoffMs(runner: LimitRunner, runStartedAt?: number): number {
		this.readFile();
		const now = this.now();
		const current = this.backoff[runner];
		const failures = current?.failures ?? 0;
		if (
			current?.markedAt !== undefined &&
			current.until !== undefined &&
			runStartedAt !== undefined &&
			runStartedAt < current.markedAt
		) {
			return Math.max(current.until - now, MIN_UNAVAILABLE_MS);
		}
		const minutes =
			BACKOFF_MINUTES[Math.min(failures, BACKOFF_MINUTES.length - 1)] ?? 60;
		const ms = minutes * 60_000;
		this.backoff = {
			...this.backoff,
			[runner]: { failures: failures + 1, markedAt: now, until: now + ms },
		};
		this.flush(this.read().unavailable);
		return ms;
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
