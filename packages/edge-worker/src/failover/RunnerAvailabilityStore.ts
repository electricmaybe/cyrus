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
import type { LimitRunner } from "./limitDetection.js";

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
	createdAt: string;
	payload: Record<string, unknown>;
}

export interface AvailabilityState {
	version: 1;
	unavailable: Partial<Record<LimitRunner, RunnerUnavailability>>;
	waiting: WaitingWork[];
}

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
		const stamp = this.stamp();
		if (stamp === null) {
			this.cache = null;
			return EMPTY();
		}
		if (this.cache && this.cache.stamp === stamp) return this.cache.state;
		try {
			const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
			const state = this.normalize(raw);
			this.cache = { stamp, state };
			this.lastBrokenStamp = null;
			return state;
		} catch (error) {
			if (this.lastBrokenStamp !== stamp) {
				this.lastBrokenStamp = stamp;
				this.logger.warn(
					`Runner availability file ${this.filePath} is unreadable; treating all runners as available: ${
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

	private write(state: AvailabilityState): void {
		mkdirSync(dirname(this.filePath), { recursive: true });
		const tmp = `${this.filePath}.${process.pid}.tmp`;
		try {
			writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
			renameSync(tmp, this.filePath);
		} catch (error) {
			try {
				if (existsSync(tmp)) unlinkSync(tmp);
			} catch {
				// best effort
			}
			throw error;
		}
		this.cache = this.stamp() ? { stamp: this.stamp() as string, state } : null;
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
	 * Record that `runner` is unavailable until `until`. When the runner is
	 * already recorded as limited, the later time wins (it is unavailable until
	 * the latest of its windows).
	 */
	markUnavailable(
		runner: LimitRunner,
		until: Date,
		info: { reason: string; limitName?: string },
	): RunnerUnavailability {
		const state = this.read();
		const existing = state.unavailable[runner];
		let untilMs = until.getTime();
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
		this.write({
			...state,
			unavailable: { ...state.unavailable, [runner]: entry },
		});
		return entry;
	}

	listWaiting(): WaitingWork[] {
		return [...this.read().waiting];
	}

	addWaiting(work: WaitingWork): void {
		const state = this.read();
		const waiting = state.waiting.filter((w) => w.id !== work.id);
		waiting.push(work);
		this.write({ ...state, waiting });
	}

	updateWaiting(id: string, patch: Partial<WaitingWork>): void {
		const state = this.read();
		this.write({
			...state,
			waiting: state.waiting.map((w) => (w.id === id ? { ...w, ...patch } : w)),
		});
	}

	/** Remove waiting work matching the predicate; returns what was removed. */
	removeWaiting(predicate: (work: WaitingWork) => boolean): WaitingWork[] {
		const state = this.read();
		const removed = state.waiting.filter(predicate);
		if (removed.length === 0) return [];
		this.write({
			...state,
			waiting: state.waiting.filter((w) => !predicate(w)),
		});
		return removed;
	}
}
