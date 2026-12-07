/**
 * Global concurrency cap for agent runner sessions.
 *
 * Every runner created by the EdgeWorker resolves `start()` /
 * `startStreaming()` only when its session finishes, so holding a semaphore
 * slot for the duration of that promise bounds how many sessions execute at
 * once. Hosts running many webhook-driven sessions use this to keep total
 * runner memory/CPU inside what the machine can serve, instead of letting an
 * unbounded burst of sessions take the whole process down (e.g. via the
 * kernel OOM killer).
 */

import type { AgentSessionInfo, IAgentRunner } from "cyrus-core";

/**
 * Counting semaphore with FIFO waiters and a live-adjustable limit.
 *
 * `Number.POSITIVE_INFINITY` means uncapped — `acquire()` resolves
 * immediately. Lowering the limit never interrupts running sessions; it
 * simply stops admitting new ones until enough slots free up.
 */
export class SessionSemaphore {
	private activeCount = 0;
	private waiters: Array<() => void> = [];

	constructor(
		private limit: number,
		private readonly onQueued?: (message: string) => void,
	) {
		if (Number.isNaN(limit) || limit < 1) {
			throw new Error(
				`SessionSemaphore limit must be >= 1 or Infinity, got ${limit}`,
			);
		}
	}

	get active(): number {
		return this.activeCount;
	}

	get waiting(): number {
		return this.waiters.length;
	}

	get currentLimit(): number {
		return this.limit;
	}

	acquire(): Promise<void> {
		return this.acquireCancellable().promise.then(() => undefined);
	}

	/**
	 * Like {@link acquire}, but the wait can be cancelled: a cancelled waiter
	 * leaves the queue (the slot goes to the next in line) and `promise`
	 * resolves to false. Resolves to true once a slot is held.
	 */
	acquireCancellable(): { promise: Promise<boolean>; cancel: () => void } {
		if (this.activeCount < this.limit) {
			this.activeCount++;
			return { promise: Promise.resolve(true), cancel: () => {} };
		}
		let resolveWait: (granted: boolean) => void = () => {};
		const promise = new Promise<boolean>((resolve) => {
			resolveWait = resolve;
		});
		const waiter = () => resolveWait(true);
		this.waiters.push(waiter);
		this.onQueued?.(
			`Session start queued: ${this.activeCount} running at the ` +
				`maxConcurrentSessions limit of ${this.limit}, ` +
				`${this.waiters.length} waiting`,
		);
		return {
			promise,
			cancel: () => {
				const index = this.waiters.indexOf(waiter);
				if (index === -1) return; // already admitted
				this.waiters.splice(index, 1);
				resolveWait(false);
			},
		};
	}

	release(): void {
		if (this.activeCount === 0) {
			// A release with nothing active is a bookkeeping bug in the caller;
			// clamp rather than let the count go negative and over-admit later.
			return;
		}
		this.activeCount--;
		this.admitWaiters();
	}

	/**
	 * Adjust the limit at runtime (config hot-reload). Raising it admits
	 * queued sessions immediately; lowering it applies as sessions finish.
	 */
	setLimit(limit: number): void {
		if (Number.isNaN(limit) || limit < 1) {
			throw new Error(
				`SessionSemaphore limit must be >= 1 or Infinity, got ${limit}`,
			);
		}
		this.limit = limit;
		this.admitWaiters();
	}

	private admitWaiters(): void {
		while (this.waiters.length > 0 && this.activeCount < this.limit) {
			this.activeCount++;
			const next = this.waiters.shift();
			next?.();
		}
	}
}

/**
 * Wrap a runner so `start()` and `startStreaming()` hold a semaphore slot for
 * their full duration. Both resolve when the session completes, so the slot
 * is held for the session's lifetime and released on success and failure
 * alike. Follow-up messages streamed into an already-started session
 * (`addStreamMessage`) are untouched — the session already holds its slot.
 *
 * The wrapper is a Proxy rather than an instance mutation: the underlying
 * runner is never modified, every other property forwards through unchanged,
 * and the original methods stay observable (e.g. as test spies).
 */
export function capRunnerStarts(
	runner: IAgentRunner,
	semaphore: SessionSemaphore,
	/** Called when the slot is granted, right before the runner is started. */
	onStarting?: () => void,
): IAgentRunner {
	// A stop (or an interrupt) of a runner that still waits for its slot
	// cancels the start: the runner never starts and the slot goes to the next
	// in line. A cancelled start resolves `undefined` (the start result is `undefined`, see `IAgentRunner.start`).
	let stopped = false;
	let cancelWait: (() => void) | undefined;
	let held = false;
	const releaseSlot = () => {
		if (!held) return;
		held = false;
		semaphore.release();
	};
	const gate = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
		if (stopped) return undefined;
		const wait = semaphore.acquireCancellable();
		cancelWait = wait.cancel;
		const granted = await wait.promise;
		cancelWait = undefined;
		if (!granted) return undefined;
		held = true;
		try {
			if (stopped) return undefined;
			onStarting?.();
			return await run();
		} finally {
			releaseSlot();
		}
	};

	return new Proxy(runner, {
		get(target, property, receiver) {
			if (property === "stop") {
				return (...args: unknown[]) => {
					stopped = true;
					cancelWait?.();
					return (target.stop as (...a: unknown[]) => unknown)(...args);
				};
			}
			if (property === "interrupt" && typeof target.interrupt === "function") {
				const interrupt = Reflect.get(target, property, receiver);
				return (...args: unknown[]) => {
					// Still queued: there is no turn to interrupt, the stop is for
					// the start itself.
					if (cancelWait) {
						stopped = true;
						cancelWait();
					}
					return typeof interrupt === "function"
						? (interrupt as (...a: unknown[]) => unknown).apply(target, args)
						: undefined;
				};
			}
			if (property === "releaseSlotWhileIdle") {
				const inner = Reflect.get(target, property, receiver);
				return () => {
					releaseSlot();
					if (typeof inner === "function") (inner as () => void).call(target);
				};
			}
			if (property === "start") {
				return (prompt: string) =>
					gate(() => target.start(prompt)) as Promise<AgentSessionInfo>;
			}
			if (
				property === "startStreaming" &&
				typeof target.startStreaming === "function"
			) {
				const startStreaming = target.startStreaming.bind(target);
				return (initialPrompt?: string) =>
					gate(() =>
						startStreaming(initialPrompt),
					) as Promise<AgentSessionInfo>;
			}
			return Reflect.get(target, property, receiver);
		},
	});
}

/**
 * Give back the slots a session holds while it only waits for a wakeup it
 * scheduled itself (nothing runs; the CLI starts the next turn on its own, so
 * that turn cannot be gated and runs without a slot). Safe to call on any
 * runner; a wrapped runner releases each of its slots once.
 */
export function releaseSlotsWhileIdle(runner: unknown): void {
	const fn = (runner as { releaseSlotWhileIdle?: () => void } | undefined)
		?.releaseSlotWhileIdle;
	if (typeof fn === "function") fn.call(runner);
}

/** Default cap on parallel sessions of one runner type (Claude and Gemini). */
export const DEFAULT_RUNNER_CONCURRENCY = 5;

/**
 * Parse a per-runner concurrency variable: unset or invalid = 5, `0` or
 * `unlimited` = no cap, a number >= 1 = that cap.
 */
export function parseRunnerConcurrency(raw: string | undefined): number {
	if (!raw) return DEFAULT_RUNNER_CONCURRENCY;
	const value = raw.trim().toLowerCase();
	if (value === "0" || value === "unlimited") return Number.POSITIVE_INFINITY;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed >= 1
		? parsed
		: DEFAULT_RUNNER_CONCURRENCY;
}
