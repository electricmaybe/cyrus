import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ILogger } from "../../src/logging/ILogger.js";
import {
	buildCgroupSpawnCommand,
	CGROUP_JOIN_SCRIPT,
	formatBytes,
	parseMemorySize,
	readSessionCgroupSettings,
	SessionCgroupManager,
	type SessionCgroupManagerOptions,
	sessionCgroupName,
} from "../../src/session-cgroup/SessionCgroups.js";

function fakeLogger() {
	return {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		event: vi.fn(),
		withContext: vi.fn(),
		getLevel: vi.fn(),
		setLevel: vi.fn(),
	} satisfies ILogger;
}

const GiB = 1024 ** 3;

/**
 * A temp folder that behaves like the parts of cgroupfs we use: writing a
 * pid into a group's cgroup.procs moves it out of the root group, and every
 * write is recorded in order.
 */
function fakeCgroupRoot(dir: string) {
	const root = join(dir, "cgroup");
	mkdirSync(root);
	writeFileSync(
		join(root, "cgroup.controllers"),
		"cpuset cpu io memory pids\n",
	);
	writeFileSync(join(root, "cgroup.subtree_control"), "");
	writeFileSync(join(root, "cgroup.procs"), "1\n7\n42\n");
	const selfCgroupFile = join(dir, "self-cgroup");
	writeFileSync(selfCgroupFile, "0::/\n");
	const writes: Array<{ path: string; data: string }> = [];
	const removed: string[] = [];
	const writeFile = (path: string, data: string) => {
		writes.push({ path: path.slice(root.length), data });
		if (path.endsWith("/cgroup.procs") && path !== join(root, "cgroup.procs")) {
			const rootProcs = join(root, "cgroup.procs");
			const left = readFileSync(rootProcs, "utf8")
				.split(/\s+/)
				.filter((pid) => pid && pid !== data);
			writeFileSync(rootProcs, left.join("\n"));
		}
		writeFileSync(path, data);
	};
	const removeDir = (path: string) => {
		removed.push(path.slice(root.length));
		rmSync(path, { recursive: true });
	};
	return { root, selfCgroupFile, writes, removed, writeFile, removeDir };
}

describe("parseMemorySize / settings", () => {
	it("reads sizes, off and wrong values", () => {
		expect(parseMemorySize("6G")).toBe(6 * GiB);
		expect(parseMemorySize("300M")).toBe(300 * 1024 ** 2);
		expect(parseMemorySize("512m")).toBe(512 * 1024 ** 2);
		expect(parseMemorySize("1.5GiB")).toBe(1.5 * GiB);
		expect(parseMemorySize("1048576")).toBe(1048576);
		expect(parseMemorySize("0")).toBeNull();
		expect(parseMemorySize("off")).toBeNull();
		expect(parseMemorySize("OFF")).toBeNull();
		expect(parseMemorySize("six gigs")).toBeUndefined();
		expect(parseMemorySize("-1G")).toBeUndefined();
		expect(parseMemorySize("")).toBeUndefined();
	});

	it("uses the defaults when nothing is set", () => {
		expect(readSessionCgroupSettings({})).toEqual({
			memoryMaxBytes: 6 * GiB,
			pidsMax: 1024,
		});
	});

	it("logs a wrong value and takes the default", () => {
		const logger = fakeLogger();
		expect(
			readSessionCgroupSettings(
				{ CYRUS_SESSION_MEMORY_MAX: "lots", CYRUS_SESSION_PIDS_MAX: "-5" },
				logger,
			),
		).toEqual({ memoryMaxBytes: 6 * GiB, pidsMax: 1024 });
		expect(logger.warn).toHaveBeenCalledTimes(2);
	});

	it("takes valid values", () => {
		expect(
			readSessionCgroupSettings({
				CYRUS_SESSION_MEMORY_MAX: "2G",
				CYRUS_SESSION_PIDS_MAX: "300",
			}),
		).toEqual({ memoryMaxBytes: 2 * GiB, pidsMax: 300 });
	});

	it("formats sizes for people", () => {
		expect(formatBytes(6 * GiB)).toBe("6 GB");
		expect(formatBytes(300 * 1024 ** 2)).toBe("300 MB");
		expect(formatBytes(1.5 * GiB)).toBe("1.5 GB");
	});
});

describe("sessionCgroupName", () => {
	it("keeps only letters, digits and dashes, with a fixed prefix", () => {
		expect(sessionCgroupName("EM-4583")).toBe("cyrus-EM-4583");
		expect(sessionCgroupName("d805a2e6-6fc4-4cdd-a707-6d6107f16723")).toBe(
			"cyrus-d805a2e6-6fc4-4cdd-a707-6d6107f16723",
		);
		expect(sessionCgroupName("../../etc/x y")).toBe("cyrus-etc-x-y");
		expect(sessionCgroupName("main")).toBe("cyrus-main");
		expect(sessionCgroupName("///")).toBe("cyrus-session");
		expect(sessionCgroupName("a".repeat(300)).length).toBe(106);
	});
});

describe("buildCgroupSpawnCommand", () => {
	it("runs the command through the join step with all args unchanged", () => {
		expect(
			buildCgroupSpawnCommand("/cg/cyrus-x/cgroup.procs", "/usr/bin/node", [
				"cli.js",
				"--flag",
				"with space",
			]),
		).toEqual({
			command: "/bin/sh",
			args: [
				"-c",
				CGROUP_JOIN_SCRIPT,
				"cyrus-cgroup",
				"/cg/cyrus-x/cgroup.procs",
				"/usr/bin/node",
				"cli.js",
				"--flag",
				"with space",
			],
		});
	});
});

describe("SessionCgroupManager", () => {
	let dir: string;
	let fake: ReturnType<typeof fakeCgroupRoot>;
	let logger: ReturnType<typeof fakeLogger>;

	function manager(extra: Partial<SessionCgroupManagerOptions> = {}) {
		return new SessionCgroupManager({
			logger,
			root: fake.root,
			selfCgroupFile: fake.selfCgroupFile,
			env: {},
			writeFile: fake.writeFile,
			removeDir: fake.removeDir,
			sleep: async () => {},
			pollIntervalMs: 60_000,
			...extra,
		});
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "cyrus-cgroup-test-"));
		fake = fakeCgroupRoot(dir);
		logger = fakeLogger();
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	describe("initialize", () => {
		it("moves every root process into main, then enables memory and pids", () => {
			const m = manager();
			expect(m.initialize()).toBe(true);
			expect(m.isEnabled()).toBe(true);
			expect(fake.writes).toEqual([
				{ path: "/main/cgroup.procs", data: "1" },
				{ path: "/main/cgroup.procs", data: "7" },
				{ path: "/main/cgroup.procs", data: "42" },
				{ path: "/cgroup.subtree_control", data: "+memory +pids" },
			]);
			expect(readFileSync(join(fake.root, "cgroup.procs"), "utf8")).toBe("");
			expect(logger.info).toHaveBeenCalledWith(
				"Session memory limit: on, 6 GB and 1024 processes per session",
			);
		});

		it("repeats until the root group is empty", () => {
			let extra = ["99"];
			const m = manager({
				writeFile: (path, data) => {
					fake.writeFile(path, data);
					// A process started while we were moving the others.
					if (extra.length && path.endsWith("main/cgroup.procs")) {
						writeFileSync(join(fake.root, "cgroup.procs"), extra.join("\n"));
						extra = [];
					}
				},
			});
			expect(m.initialize()).toBe(true);
			// Second round picks up the process that appeared during the first.
			expect(fake.writes.map((w) => w.data)).toEqual([
				"1",
				"7",
				"42",
				"99",
				"+memory +pids",
			]);
		});

		it("does nothing and logs once when the file system is read-only", () => {
			const m = manager({
				mkdir: () => {
					throw Object.assign(new Error("read-only"), { code: "EROFS" });
				},
			});
			expect(m.initialize()).toBe(false);
			expect(m.initialize()).toBe(false);
			expect(m.isEnabled()).toBe(false);
			expect(fake.writes).toEqual([]);
			expect(logger.info).toHaveBeenCalledTimes(1);
			expect(logger.info.mock.calls[0]![0]).toMatch(
				/^Session memory limit: not available.*EROFS.*read-only/,
			);
			expect(m.prepareSession("EM-1")).toBeNull();
		});

		it("does nothing when it is not cgroup v2", () => {
			rmSync(join(fake.root, "cgroup.controllers"));
			const m = manager();
			expect(m.initialize()).toBe(false);
			expect(logger.info.mock.calls[0]![0]).toMatch(/not a cgroup v2/);
			expect(existsSync(join(fake.root, "main"))).toBe(false);
		});

		it("does nothing when a controller is missing", () => {
			writeFileSync(join(fake.root, "cgroup.controllers"), "cpu io pids\n");
			const m = manager();
			expect(m.initialize()).toBe(false);
			expect(logger.info.mock.calls[0]![0]).toMatch(/"memory" controller/);
			expect(fake.writes).toEqual([]);
		});

		it("does nothing when a process cannot be moved", () => {
			const m = manager({
				writeFile: (path, data) => {
					if (path.endsWith("main/cgroup.procs")) {
						throw Object.assign(new Error("no"), { code: "EINVAL" });
					}
					fake.writeFile(path, data);
				},
			});
			expect(m.initialize()).toBe(false);
			expect(logger.info.mock.calls[0]![0]).toMatch(/cannot move process 1/);
		});

		it("does not touch groups when this process is not at the top of its namespace", () => {
			writeFileSync(fake.selfCgroupFile, "0::/system.slice/cyrus.service\n");
			const m = manager();
			expect(m.initialize()).toBe(false);
			expect(fake.writes).toEqual([]);
		});

		it("reuses an earlier set-up after a restart inside the same container", () => {
			writeFileSync(fake.selfCgroupFile, "0::/main\n");
			writeFileSync(join(fake.root, "cgroup.subtree_control"), "memory pids\n");
			const m = manager();
			expect(m.initialize()).toBe(true);
			expect(fake.writes).toEqual([]);
		});

		it("is off with CYRUS_SESSION_MEMORY_MAX=off", () => {
			const m = manager({ env: { CYRUS_SESSION_MEMORY_MAX: "off" } });
			expect(m.initialize()).toBe(false);
			expect(fake.writes).toEqual([]);
		});

		it("is off with CYRUS_SESSION_MEMORY_MAX=0", () => {
			const m = manager({ env: { CYRUS_SESSION_MEMORY_MAX: "0" } });
			expect(m.initialize()).toBe(false);
		});
	});

	describe("sessions", () => {
		it("creates a group with the limits and reuses it on resume", () => {
			const m = manager({ env: { CYRUS_SESSION_MEMORY_MAX: "300M" } });
			m.initialize();
			const groupPath = join(fake.root, "cyrus-EM-1");
			mkdirSync(groupPath);
			writeFileSync(join(groupPath, "memory.swap.max"), "max");
			fake.writes.length = 0;

			const group = m.prepareSession("EM-1");
			expect(group).toEqual({
				key: "EM-1",
				name: "cyrus-EM-1",
				path: groupPath,
				procsFile: join(groupPath, "cgroup.procs"),
			});
			expect(fake.writes).toEqual([
				{ path: "/cyrus-EM-1/memory.max", data: String(300 * 1024 ** 2) },
				{ path: "/cyrus-EM-1/memory.swap.max", data: String(GiB) },
				{ path: "/cyrus-EM-1/pids.max", data: "1024" },
				{ path: "/cyrus-EM-1/memory.oom.group", data: "0" },
			]);

			// Resume: same group, no error because it exists.
			writeFileSync(join(groupPath, "cgroup.procs"), "123\n");
			expect(m.prepareSession("EM-1")).toEqual(group);
			expect(readFileSync(join(groupPath, "cgroup.procs"), "utf8")).toBe(
				"123\n",
			);
		});

		it("skips memory.swap.max when the kernel has no such file", () => {
			const m = manager();
			m.initialize();
			fake.writes.length = 0;
			m.prepareSession("abc");
			expect(fake.writes.map((w) => w.path)).toEqual([
				"/cyrus-abc/memory.max",
				"/cyrus-abc/pids.max",
				"/cyrus-abc/memory.oom.group",
			]);
		});

		it("returns null and logs when the group cannot be set up", () => {
			let failWrites = false;
			const m = manager({
				writeFile: (path, data) => {
					if (failWrites) {
						throw Object.assign(new Error("x"), { code: "EACCES" });
					}
					fake.writeFile(path, data);
				},
			});
			m.initialize();
			failWrites = true;
			expect(m.prepareSession("EM-2")).toBeNull();
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringMatching(/cannot set up group cyrus-EM-2.*EACCES/),
			);
		});

		it("reports an OOM kill once per minute, with limit and peak", () => {
			let now = 1_000_000;
			const m = manager({ now: () => now });
			m.initialize();
			const group = m.prepareSession("EM-3")!;
			writeFileSync(
				join(group.path, "memory.events"),
				"low 0\noom 0\noom_kill 0\n",
			);
			const onOom = vi.fn();
			const stop = m.watch("EM-3", onOom);

			m.checkOomNow("EM-3");
			expect(onOom).not.toHaveBeenCalled();

			writeFileSync(join(group.path, "memory.events"), "oom 1\noom_kill 1\n");
			writeFileSync(join(group.path, "memory.peak"), String(6 * GiB));
			m.checkOomNow("EM-3");
			expect(onOom).toHaveBeenCalledTimes(1);
			expect(onOom).toHaveBeenCalledWith({
				key: "EM-3",
				groupName: "cyrus-EM-3",
				limitBytes: 6 * GiB,
				limitText: "6 GB",
				peakBytes: 6 * GiB,
				oomKills: 1,
			});
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining("EM-3 used more than 6 GB"),
			);

			// Second kill 10 s later: logged, but no second note.
			now += 10_000;
			writeFileSync(join(group.path, "memory.events"), "oom 2\noom_kill 2\n");
			m.checkOomNow("EM-3");
			expect(onOom).toHaveBeenCalledTimes(1);

			// A minute later: a new note.
			now += 60_000;
			writeFileSync(join(group.path, "memory.events"), "oom 3\noom_kill 3\n");
			m.checkOomNow("EM-3");
			expect(onOom).toHaveBeenCalledTimes(2);

			stop();
			m.checkOomNow("EM-3");
			expect(onOom).toHaveBeenCalledTimes(2);
		});

		it("does not report kills that happened before the watch started", () => {
			const m = manager();
			m.initialize();
			const group = m.prepareSession("EM-4")!;
			writeFileSync(join(group.path, "memory.events"), "oom_kill 5\n");
			const onOom = vi.fn();
			m.watch("EM-4", onOom);
			m.checkOomNow("EM-4");
			expect(onOom).not.toHaveBeenCalled();
			m.stopAll();
		});

		it("at the end of a turn removes the group only when it is empty", () => {
			const m = manager();
			m.initialize();
			const group = m.prepareSession("EM-5")!;
			writeFileSync(group.procsFile, "555\n");
			m.releaseIfEmpty("EM-5");
			expect(fake.removed).toEqual([]);
			expect(fake.writes.some((w) => w.path.endsWith("cgroup.kill"))).toBe(
				false,
			);

			writeFileSync(group.procsFile, "");
			m.releaseIfEmpty("EM-5");
			expect(fake.removed).toEqual(["/cyrus-EM-5"]);
		});

		it("at a final state ends what is left and removes the group", async () => {
			const sleep = vi.fn(async () => {
				// The kernel ended the processes.
				writeFileSync(group.procsFile, "");
			});
			const m = manager({ sleep });
			m.initialize();
			const group = m.prepareSession("EM-6")!;
			writeFileSync(group.procsFile, "555\n556\n");
			m.watch("EM-6", vi.fn());
			fake.writes.length = 0;

			await m.destroy("EM-6");
			expect(fake.writes).toEqual([
				{ path: "/cyrus-EM-6/cgroup.kill", data: "1" },
			]);
			expect(sleep).toHaveBeenCalledTimes(1);
			expect(fake.removed).toEqual(["/cyrus-EM-6"]);
		});

		it("logs at debug level when a group cannot be removed", async () => {
			const m = manager({
				removeDir: () => {
					throw Object.assign(new Error("busy"), { code: "EBUSY" });
				},
			});
			m.initialize();
			m.prepareSession("EM-7");
			await m.destroy("EM-7");
			expect(logger.debug).toHaveBeenCalledWith(
				expect.stringMatching(/could not remove group cyrus-EM-7 \(EBUSY\)/),
			);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it("does nothing for sessions when the feature is off", async () => {
			const m = manager({ env: { CYRUS_SESSION_MEMORY_MAX: "off" } });
			m.initialize();
			expect(m.prepareSession("EM-8")).toBeNull();
			m.releaseIfEmpty("EM-8");
			await m.destroy("EM-8");
			expect(fake.writes).toEqual([]);
			expect(fake.removed).toEqual([]);
		});
	});
});
