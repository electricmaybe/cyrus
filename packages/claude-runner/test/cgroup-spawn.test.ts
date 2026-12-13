import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCgroupSpawn } from "../src/cgroupSpawn.js";

function waitForExit(child: {
	once(
		event: "exit",
		listener: (code: number | null, signal: NodeJS.Signals | null) => void,
	): void;
}): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	return new Promise((resolve) =>
		child.once("exit", (code, signal) => resolve({ code, signal })),
	);
}

function readAll(stream: NodeJS.ReadableStream): Promise<string> {
	return new Promise((resolve) => {
		let text = "";
		stream.on("data", (chunk) => {
			text += chunk.toString();
		});
		stream.on("end", () => resolve(text));
	});
}

describe.skipIf(process.platform === "win32")("createCgroupSpawn", () => {
	let dir: string;
	const logger = createLogger({ component: "test" });

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "cyrus-cgroup-spawn-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes the pid that then runs the command, and keeps cwd, env, stdio and exit code", async () => {
		const procsFile = join(dir, "cgroup.procs");
		const spawnFn = createCgroupSpawn(procsFile, logger);
		const child = spawnFn({
			command: process.execPath,
			args: [
				"-e",
				"process.stdin.once('data', d => { console.log(JSON.stringify({ pid: process.pid, cwd: process.cwd(), v: process.env.CG_TEST, input: d.toString().trim() })); process.exit(7); })",
			],
			cwd: dir,
			env: { ...process.env, CG_TEST: "kept" },
			signal: new AbortController().signal,
		});
		const output = readAll(child.stdout);
		child.stdin.write("hello\n");
		const exit = await waitForExit(child);
		const result = JSON.parse((await output).trim());

		expect(exit.code).toBe(7);
		expect(result.input).toBe("hello");
		expect(result.v).toBe("kept");
		expect(result.cwd).toBe(dir);
		// `exec` keeps the pid: the pid written to the group is the command's.
		expect(readFileSync(procsFile, "utf8").trim()).toBe(String(result.pid));
	});

	it("starts the command anyway when the group cannot be joined", async () => {
		const spawnFn = createCgroupSpawn(
			join(dir, "missing", "cgroup.procs"),
			logger,
		);
		const child = spawnFn({
			command: process.execPath,
			args: ["-e", "process.exit(3)"],
			env: { ...process.env },
			signal: new AbortController().signal,
		});
		const exit = await waitForExit(child);
		expect(exit.code).toBe(3);
	});

	it("passes signals to the command", async () => {
		const spawnFn = createCgroupSpawn(join(dir, "cgroup.procs"), logger);
		const child = spawnFn({
			command: process.execPath,
			args: ["-e", "console.log('up'); setInterval(() => {}, 1000)"],
			env: { ...process.env },
			signal: new AbortController().signal,
		});
		await new Promise<void>((resolve) =>
			child.stdout.once("data", () => resolve()),
		);
		child.kill("SIGTERM");
		const exit = await waitForExit(child);
		expect(exit.signal).toBe("SIGTERM");
	});
});
