/**
 * Tests for the global session concurrency cap (maxConcurrentSessions).
 *
 * Runners resolve start()/startStreaming() when the session finishes, so
 * holding a semaphore slot across that promise bounds concurrent sessions.
 */

import type { AgentSessionInfo, IAgentRunner } from "cyrus-core";
import { describe, expect, it, vi } from "vitest";
import {
	capRunnerStarts,
	parseRunnerConcurrency,
	releaseSlotsWhileIdle,
	SessionSemaphore,
} from "../src/RunnerConcurrency.js";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const sessionInfo = (id: string): AgentSessionInfo =>
	({ sessionId: id }) as AgentSessionInfo;

/** A runner whose start()/startStreaming() completion the test controls. */
function fakeRunner(streaming: boolean) {
	const startGate = deferred<AgentSessionInfo>();
	const streamingGate = deferred<AgentSessionInfo>();
	const started = vi.fn(() => startGate.promise);
	const startedStreaming = vi.fn(() => streamingGate.promise);
	const runner = {
		supportsStreamingInput: streaming,
		start: started,
		...(streaming ? { startStreaming: startedStreaming } : {}),
	} as unknown as IAgentRunner;
	return { runner, started, startedStreaming, startGate, streamingGate };
}

async function settled(): Promise<void> {
	// Let queued microtasks (semaphore admissions) run.
	await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("SessionSemaphore", () => {
	it("admits immediately below the limit and queues at it", async () => {
		const semaphore = new SessionSemaphore(2);
		await semaphore.acquire();
		await semaphore.acquire();
		expect(semaphore.active).toBe(2);

		let third = false;
		const pending = semaphore.acquire().then(() => {
			third = true;
		});
		await settled();
		expect(third).toBe(false);
		expect(semaphore.waiting).toBe(1);

		semaphore.release();
		await pending;
		expect(third).toBe(true);
		expect(semaphore.active).toBe(2);
		expect(semaphore.waiting).toBe(0);
	});

	it("wakes waiters in FIFO order", async () => {
		const semaphore = new SessionSemaphore(1);
		await semaphore.acquire();

		const order: number[] = [];
		const first = semaphore.acquire().then(() => order.push(1));
		const second = semaphore.acquire().then(() => order.push(2));

		semaphore.release();
		await first;
		semaphore.release();
		await second;
		expect(order).toEqual([1, 2]);
	});

	it("never blocks when the limit is Infinity", async () => {
		const semaphore = new SessionSemaphore(Number.POSITIVE_INFINITY);
		for (let i = 0; i < 100; i++) {
			await semaphore.acquire();
		}
		expect(semaphore.active).toBe(100);
		expect(semaphore.waiting).toBe(0);
	});

	it("admits queued waiters when the limit is raised", async () => {
		const semaphore = new SessionSemaphore(1);
		await semaphore.acquire();
		let admitted = false;
		const pending = semaphore.acquire().then(() => {
			admitted = true;
		});
		await settled();
		expect(admitted).toBe(false);

		semaphore.setLimit(2);
		await pending;
		expect(admitted).toBe(true);
	});

	it("applies a lowered limit as sessions finish", async () => {
		const semaphore = new SessionSemaphore(2);
		await semaphore.acquire();
		await semaphore.acquire();

		semaphore.setLimit(1);
		semaphore.release();
		// Still at the (new) limit: one active, so a new acquire queues.
		let admitted = false;
		semaphore.acquire().then(() => {
			admitted = true;
		});
		await settled();
		expect(admitted).toBe(false);
		expect(semaphore.active).toBe(1);
	});

	it("reports queueing through the onQueued callback", async () => {
		const onQueued = vi.fn();
		const semaphore = new SessionSemaphore(1, onQueued);
		await semaphore.acquire();
		expect(onQueued).not.toHaveBeenCalled();
		void semaphore.acquire();
		expect(onQueued).toHaveBeenCalledOnce();
	});

	it("rejects invalid limits", () => {
		expect(() => new SessionSemaphore(0)).toThrow();
		expect(() => new SessionSemaphore(Number.NaN)).toThrow();
		expect(() => new SessionSemaphore(1).setLimit(0)).toThrow();
	});
});

describe("capRunnerStarts", () => {
	it("holds a slot for the full duration of start()", async () => {
		const semaphore = new SessionSemaphore(1);
		const first = fakeRunner(false);
		const second = fakeRunner(false);
		const firstWrapped = capRunnerStarts(first.runner, semaphore);
		const secondWrapped = capRunnerStarts(second.runner, semaphore);

		const firstDone = firstWrapped.start("one");
		const secondDone = secondWrapped.start("two");
		await settled();

		expect(first.started).toHaveBeenCalledOnce();
		// Second session must not begin while the first is still running.
		expect(second.started).not.toHaveBeenCalled();

		first.startGate.resolve(sessionInfo("s1"));
		await firstDone;
		await settled();
		expect(second.started).toHaveBeenCalledOnce();

		second.startGate.resolve(sessionInfo("s2"));
		await expect(secondDone).resolves.toEqual(sessionInfo("s2"));
	});

	it("gates startStreaming() the same way", async () => {
		const semaphore = new SessionSemaphore(1);
		const first = fakeRunner(true);
		const second = fakeRunner(true);
		const firstWrapped = capRunnerStarts(first.runner, semaphore);
		const secondWrapped = capRunnerStarts(second.runner, semaphore);

		const firstDone = firstWrapped.startStreaming?.("one");
		void secondWrapped.startStreaming?.("two");
		await settled();

		expect(first.startedStreaming).toHaveBeenCalledOnce();
		expect(second.startedStreaming).not.toHaveBeenCalled();

		first.streamingGate.resolve(sessionInfo("s1"));
		await firstDone;
		await settled();
		expect(second.startedStreaming).toHaveBeenCalledOnce();
	});

	it("releases the slot when a session fails", async () => {
		const semaphore = new SessionSemaphore(1);
		const failing = fakeRunner(false);
		const next = fakeRunner(false);
		const failingWrapped = capRunnerStarts(failing.runner, semaphore);
		const nextWrapped = capRunnerStarts(next.runner, semaphore);

		const failingDone = failingWrapped.start("boom");
		const nextDone = nextWrapped.start("after");
		await settled();

		failing.startGate.reject(new Error("session crashed"));
		await expect(failingDone).rejects.toThrow("session crashed");
		await settled();

		expect(next.started).toHaveBeenCalledOnce();
		next.startGate.resolve(sessionInfo("s2"));
		await nextDone;
		expect(semaphore.active).toBe(0);
	});

	it("does not add startStreaming to runners without it", () => {
		const semaphore = new SessionSemaphore(1);
		const plain = fakeRunner(false);
		const wrapped = capRunnerStarts(plain.runner, semaphore);
		expect(wrapped.startStreaming).toBeUndefined();
	});

	it("passes prompts and results through unchanged", async () => {
		const semaphore = new SessionSemaphore(Number.POSITIVE_INFINITY);
		const { runner, started, startGate } = fakeRunner(false);
		const wrapped = capRunnerStarts(runner, semaphore);

		const done = wrapped.start("the prompt");
		startGate.resolve(sessionInfo("s1"));
		await expect(done).resolves.toEqual(sessionInfo("s1"));
		expect(started).toHaveBeenCalledWith("the prompt");
	});

	it("leaves the underlying runner untouched and its spies observable", async () => {
		// Regression guard: an earlier draft mutated runner.start in place,
		// which broke every test that asserts on a mock runner's methods.
		const semaphore = new SessionSemaphore(Number.POSITIVE_INFINITY);
		const { runner, started, startGate } = fakeRunner(false);
		const originalStart = runner.start;
		const wrapped = capRunnerStarts(runner, semaphore);

		const done = wrapped.start("p");
		startGate.resolve(sessionInfo("s"));
		await done;

		expect(runner.start).toBe(originalStart);
		expect(runner.start).toHaveBeenCalledOnce();
		expect(started).toHaveBeenCalledOnce();
	});

	it("forwards other members through to the underlying runner", () => {
		const semaphore = new SessionSemaphore(1);
		const addStreamMessage = vi.fn();
		const runner = {
			supportsStreamingInput: true,
			start: vi.fn(),
			startStreaming: vi.fn(),
			addStreamMessage,
		} as unknown as IAgentRunner;
		const wrapped = capRunnerStarts(runner, semaphore);

		expect(wrapped.supportsStreamingInput).toBe(true);
		wrapped.addStreamMessage?.("follow-up");
		expect(addStreamMessage).toHaveBeenCalledWith("follow-up");
	});
});

describe("parseRunnerConcurrency (R1)", () => {
	it("defaults to 5; 0 or unlimited means no cap; invalid values fall back to 5", () => {
		expect(parseRunnerConcurrency(undefined)).toBe(5);
		expect(parseRunnerConcurrency("")).toBe(5);
		expect(parseRunnerConcurrency("3")).toBe(3);
		expect(parseRunnerConcurrency("junk")).toBe(5);
		expect(parseRunnerConcurrency("-2")).toBe(5);
		expect(parseRunnerConcurrency("0")).toBe(Number.POSITIVE_INFINITY);
		expect(parseRunnerConcurrency("unlimited")).toBe(Number.POSITIVE_INFINITY);
		expect(parseRunnerConcurrency("UNLIMITED")).toBe(Number.POSITIVE_INFINITY);
	});
});

describe("a stop while queued for a slot (R2)", () => {
	const stoppable = () => {
		const f = fakeRunner(false);
		(f.runner as unknown as { stop: () => void }).stop = vi.fn();
		return f;
	};

	it("cancels the queued start: the runner never starts and the slot goes to the next in line", async () => {
		const semaphore = new SessionSemaphore(1);
		const first = stoppable();
		const second = stoppable();
		const third = stoppable();
		const firstRun = capRunnerStarts(first.runner, semaphore);
		const secondRun = capRunnerStarts(second.runner, semaphore);
		const thirdRun = capRunnerStarts(third.runner, semaphore);

		const p1 = firstRun.start("one");
		await settled();
		const p2 = secondRun.start("two"); // queued
		const p3 = thirdRun.start("three"); // queued behind it
		await settled();
		expect(semaphore.waiting).toBe(2);

		secondRun.stop(); // stop / unassign / closed issue
		await expect(p2).resolves.toBeUndefined();
		expect(semaphore.waiting).toBe(1);
		expect(second.started).not.toHaveBeenCalled();

		first.startGate.resolve(sessionInfo("1")); // the slot frees
		await p1;
		await settled();
		expect(second.started).not.toHaveBeenCalled(); // never
		expect(third.started).toHaveBeenCalledWith("three"); // next in line
		third.startGate.resolve(sessionInfo("3"));
		await p3;
		expect(semaphore.active).toBe(0);
	});

	it("a stop before start() is also honoured, and a stop of a running runner does not release its slot twice", async () => {
		const semaphore = new SessionSemaphore(1);
		const early = stoppable();
		const earlyRun = capRunnerStarts(early.runner, semaphore);
		earlyRun.stop();
		await earlyRun.start("never");
		expect(early.started).not.toHaveBeenCalled();
		expect(semaphore.active).toBe(0);

		const running = stoppable();
		const runningRun = capRunnerStarts(running.runner, semaphore);
		const p = runningRun.start("go");
		await settled();
		runningRun.stop(); // already running: the runner ends its own session
		expect(semaphore.active).toBe(1);
		running.startGate.resolve(sessionInfo("r"));
		await p;
		expect(semaphore.active).toBe(0);
	});

	it("N5: an interrupt of a runner that still waits for its slot cancels the queued start", async () => {
		const semaphore = new SessionSemaphore(1);
		const holder = stoppable();
		const warm = stoppable();
		(warm.runner as unknown as { interrupt: () => Promise<void> }).interrupt =
			vi.fn().mockResolvedValue(undefined);
		const holderRun = capRunnerStarts(holder.runner, semaphore);
		const warmRun = capRunnerStarts(warm.runner, semaphore);
		const p1 = holderRun.start("one");
		await settled();
		const p2 = warmRun.start("two"); // queued
		await settled();
		expect(semaphore.waiting).toBe(1);
		await warmRun.interrupt?.();
		await expect(p2).resolves.toBeUndefined();
		expect(semaphore.waiting).toBe(0);
		holder.startGate.resolve(sessionInfo("1"));
		await p1;
		await settled();
		expect(warm.started).not.toHaveBeenCalled(); // never starts
	});

	it("N5: an interrupt of a runner that already runs does not cancel it, and a runner without interrupt gets none", async () => {
		const semaphore = new SessionSemaphore(1);
		const warm = stoppable();
		const interrupt = vi.fn().mockResolvedValue(undefined);
		(warm.runner as unknown as { interrupt: () => Promise<void> }).interrupt =
			interrupt;
		const run = capRunnerStarts(warm.runner, semaphore);
		const p = run.start("go");
		await settled();
		await run.interrupt?.();
		expect(interrupt).toHaveBeenCalledTimes(1);
		expect(semaphore.active).toBe(1);
		warm.startGate.resolve(sessionInfo("w"));
		await p;
		const plain = capRunnerStarts(stoppable().runner, semaphore);
		expect(plain.interrupt).toBeUndefined();
	});

	it("N2: a session that idles gives its slot back once; the end of its start does not release it again", async () => {
		const semaphore = new SessionSemaphore(1);
		const idle = stoppable();
		const next = stoppable();
		const idleRun = capRunnerStarts(idle.runner, semaphore);
		const nextRun = capRunnerStarts(next.runner, semaphore);
		const p1 = idleRun.start("sleeping session");
		await settled();
		const p2 = nextRun.start("waiting session");
		await settled();
		expect(next.started).not.toHaveBeenCalled();
		releaseSlotsWhileIdle(idleRun);
		releaseSlotsWhileIdle(idleRun); // idempotent
		await settled();
		expect(next.started).toHaveBeenCalledWith("waiting session");
		expect(semaphore.active).toBe(1);
		idle.startGate.resolve(sessionInfo("i")); // the idle session ends later
		await p1;
		expect(semaphore.active).toBe(1); // still only the second one
		next.startGate.resolve(sessionInfo("n"));
		await p2;
		expect(semaphore.active).toBe(0);
	});

	it("N4: the start callback runs when the slot is granted, not while the start waits", async () => {
		const semaphore = new SessionSemaphore(1);
		const holder = stoppable();
		const waiter = stoppable();
		const onStarting = vi.fn();
		const holderRun = capRunnerStarts(holder.runner, semaphore);
		const waiterRun = capRunnerStarts(waiter.runner, semaphore, onStarting);
		const p1 = holderRun.start("one");
		await settled();
		const p2 = waiterRun.start("two");
		await settled();
		expect(onStarting).not.toHaveBeenCalled();
		holder.startGate.resolve(sessionInfo("1"));
		await p1;
		await settled();
		expect(onStarting).toHaveBeenCalledTimes(1);
		waiter.startGate.resolve(sessionInfo("2"));
		await p2;
	});
});
