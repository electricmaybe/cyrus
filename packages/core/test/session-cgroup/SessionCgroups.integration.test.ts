/**
 * Real cgroup v2 test. Runs only with CYRUS_CGROUP_INTEGRATION=1, inside a
 * container that may divide its own cgroup, e.g.:
 *
 *   docker run --rm --privileged --cgroupns=private -v "$PWD:/repo" -w /repo \
 *     -e CYRUS_CGROUP_INTEGRATION=1 node:22 \
 *     sh -c 'corepack enable && pnpm install --frozen-lockfile --filter cyrus-core && \
 *            cd packages/core && pnpm exec vitest run test/session-cgroup/SessionCgroups.integration.test.ts'
 *
 * The CI job "session-memory-limit" does exactly this. Two fake sessions
 * get their own group (limit 300 MB). In the first, an agent-like parent
 * starts a child that eats memory without end. Expected: the kernel kills
 * that child, its parent in the same group lives and reads the exit, the
 * second session and this test process live, and the OOM callback (the
 * Linear note in Cyrus) is called once.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logging/index.js";
import {
	buildCgroupSpawnCommand,
	SessionCgroupManager,
	type SessionCgroupOomEvent,
} from "../../src/session-cgroup/SessionCgroups.js";

const enabled = process.env.CYRUS_CGROUP_INTEGRATION === "1";

// Parent ("agent"): starts a child that eats memory, reports how the child
// ended, and then keeps running like an agent would.
const PARENT_SCRIPT = `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", process.env.EATER], { stdio: "ignore" });
console.log(JSON.stringify({ event: "child-started", pid: child.pid }));
child.on("exit", (code, signal) => {
	console.log(JSON.stringify({ event: "child-exit", code, signal }));
});
setInterval(() => {}, 1000);
`;

// Allocates and touches 32 MB at a time, without end.
const EATER_SCRIPT = `
const keep = [];
setInterval(() => { keep.push(Buffer.alloc(32 * 1024 * 1024, 1)); }, 20);
`;

function isAlive(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function cgroupOf(pid: number): string {
	const line = readFileSync(`/proc/${pid}/cgroup`, "utf8")
		.split("\n")
		.find((l) => l.startsWith("0::"));
	return line?.slice(3) ?? "";
}

async function waitFor<T>(
	check: () => T | undefined,
	timeoutMs: number,
	what: string,
): Promise<T> {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		const value = check();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`timed out waiting for ${what}`);
}

describe.runIf(enabled)("session memory limit (real cgroup v2)", () => {
	const started: ChildProcess[] = [];

	afterAll(() => {
		for (const child of started) child.kill("SIGKILL");
	});

	it("kills only the runaway child of one session", async () => {
		const manager = new SessionCgroupManager({
			logger: createLogger({ component: "SessionMemoryLimitTest" }),
			env: { CYRUS_SESSION_MEMORY_MAX: "300M" },
			pollIntervalMs: 200,
		});
		expect(manager.initialize()).toBe(true);
		expect(cgroupOf(process.pid)).toBe("/main");

		const groupA = manager.prepareSession("session-A");
		const groupB = manager.prepareSession("session-B");
		expect(groupA).not.toBeNull();
		expect(groupB).not.toBeNull();
		expect(readFileSync(`${groupA!.path}/memory.max`, "utf8").trim()).toBe(
			String(300 * 1024 * 1024),
		);
		expect(
			readFileSync(`${groupA!.path}/memory.oom.group`, "utf8").trim(),
		).toBe("0");

		const noteA = vi.fn<(event: SessionCgroupOomEvent) => void>();
		const noteB = vi.fn<(event: SessionCgroupOomEvent) => void>();
		manager.watch("session-A", noteA);
		manager.watch("session-B", noteB);

		// Session A: agent-like parent with a memory-eating child.
		const a = buildCgroupSpawnCommand(groupA!.procsFile, process.execPath, [
			"-e",
			PARENT_SCRIPT,
		]);
		const parent = spawn(a.command, a.args, {
			stdio: ["ignore", "pipe", "inherit"],
			env: { ...process.env, EATER: EATER_SCRIPT },
		});
		started.push(parent);
		const events: Array<Record<string, unknown>> = [];
		createInterface({ input: parent.stdout! }).on("line", (line) => {
			events.push(JSON.parse(line));
		});

		// Session B: a quiet agent.
		const b = buildCgroupSpawnCommand(groupB!.procsFile, process.execPath, [
			"-e",
			"setInterval(() => {}, 1000)",
		]);
		const quiet = spawn(b.command, b.args, { stdio: "ignore" });
		started.push(quiet);

		await waitFor(
			() => events.find((e) => e.event === "child-started"),
			10_000,
			"the child to start",
		);
		// The shell step exec'd into node: same pid, already in the group.
		expect(cgroupOf(parent.pid!)).toBe(`/${groupA!.name}`);
		expect(cgroupOf(quiet.pid!)).toBe(`/${groupB!.name}`);

		const childExit = await waitFor(
			() => events.find((e) => e.event === "child-exit"),
			120_000,
			"the kernel to stop the memory-eating child",
		);
		expect(childExit.signal).toBe("SIGKILL");

		await waitFor(
			() => (noteA.mock.calls.length > 0 ? true : undefined),
			10_000,
			"the OOM note",
		);
		// Give the watcher a few more polls: still one note.
		await new Promise((resolve) => setTimeout(resolve, 1000));
		expect(noteA).toHaveBeenCalledTimes(1);
		expect(noteA.mock.calls[0]![0]).toMatchObject({
			key: "session-A",
			limitText: "300 MB",
		});
		expect(noteB).not.toHaveBeenCalled();

		// The parent in the same group, the other session and we all live.
		expect(isAlive(parent.pid)).toBe(true);
		expect(isAlive(quiet.pid)).toBe(true);
		expect(isAlive(process.pid)).toBe(true);

		// End of a turn with processes left: the group stays.
		manager.releaseIfEmpty("session-A");
		expect(existsSync(groupA!.path)).toBe(true);

		// Final state: everything in the group is ended and the group removed.
		await manager.destroy("session-A");
		await manager.destroy("session-B");
		expect(existsSync(groupA!.path)).toBe(false);
		expect(existsSync(groupB!.path)).toBe(false);
		await waitFor(
			() => (!isAlive(parent.pid) && !isAlive(quiet.pid) ? true : undefined),
			5_000,
			"the session processes to end",
		);
	}, 180_000);
});
