/**
 * Per-session memory limits with Linux control groups (cgroup v2).
 *
 * One runaway command (for example a test that leaks memory) must not take
 * the memory of every other session on the machine. When the cgroup file
 * system is available and writable, every agent session runs in its own
 * group with its own `memory.max` and `pids.max`. When it is not, the
 * feature logs one line at start and everything works as before.
 *
 * Layout under the cgroup root (normally `/sys/fs/cgroup`):
 *
 *   <root>/main            every process that was in the root group at start
 *   <root>/cyrus-<name>    one group per session (or Linear issue)
 *
 * The root group itself must be empty before `+memory +pids` can be enabled
 * in its `cgroup.subtree_control` ("no internal processes" rule), so all
 * processes are moved into `main` first.
 *
 * Plain Node and `fs` only, no native module.
 */

import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ILogger } from "../logging/ILogger.js";

/** Default cgroup v2 mount point. */
export const DEFAULT_CGROUP_ROOT = "/sys/fs/cgroup";
/** Default `memory.max` for a session group. */
export const DEFAULT_SESSION_MEMORY_MAX = "6G";
/** Default `pids.max` for a session group. */
export const DEFAULT_SESSION_PIDS_MAX = 1024;
/** `memory.swap.max` for a session group (when the file exists). */
export const SESSION_SWAP_MAX_BYTES = 1024 * 1024 * 1024;
/** How often `memory.events` is read while a session runs. */
export const DEFAULT_OOM_POLL_INTERVAL_MS = 3000;
/** At most one OOM note per session group in this window. */
export const OOM_NOTICE_MIN_INTERVAL_MS = 60_000;

const MAIN_GROUP = "main";
const GROUP_PREFIX = "cyrus-";
const MAX_MOVE_ROUNDS = 20;
const KILL_WAIT_MS = 2000;

/** Information passed to the OOM callback. */
export interface SessionCgroupOomEvent {
	/** Group key (issue id or session id) the group was created for. */
	key: string;
	/** Directory name of the group. */
	groupName: string;
	/** `memory.max` of the group in bytes. */
	limitBytes: number;
	/** Human-readable limit, e.g. "6 GB". */
	limitText: string;
	/** `memory.peak` of the group in bytes, when the kernel provides it. */
	peakBytes?: number;
	/** New total of `oom_kill` in `memory.events`. */
	oomKills: number;
}

export interface SessionCgroupGroup {
	key: string;
	name: string;
	path: string;
	/** File a process writes its pid into to join the group. */
	procsFile: string;
}

export interface SessionCgroupManagerOptions {
	logger: ILogger;
	/** cgroup v2 mount point. Tests point this at a temp folder. */
	root?: string;
	/** Environment for `CYRUS_SESSION_MEMORY_MAX` / `CYRUS_SESSION_PIDS_MAX`. */
	env?: NodeJS.ProcessEnv;
	/** Path of `/proc/self/cgroup` (tests use a fake file). */
	selfCgroupFile?: string;
	pollIntervalMs?: number;
	/** Clock for the OOM note rate limit (tests). */
	now?: () => number;
	/** Remove a group directory. Tests replace this; real cgroupfs uses rmdir. */
	removeDir?: (path: string) => void;
	/** Create a group directory. Tests replace this to emulate errors. */
	mkdir?: (path: string) => void;
	/** Write a cgroup file. Tests replace this to emulate cgroupfs. */
	writeFile?: (path: string, data: string) => void;
	/** Sleep used while waiting for killed processes to leave a group. */
	sleep?: (ms: number) => Promise<void>;
}

export interface SessionCgroupSettings {
	/** `memory.max` in bytes, or null when the feature is switched off. */
	memoryMaxBytes: number | null;
	pidsMax: number;
}

const SIZE_UNITS: Record<string, number> = {
	"": 1,
	K: 1024,
	M: 1024 ** 2,
	G: 1024 ** 3,
	T: 1024 ** 4,
};

/**
 * Parse `CYRUS_SESSION_MEMORY_MAX`. Returns bytes, `null` for "off"/"0",
 * or `undefined` for a value that cannot be read.
 */
export function parseMemorySize(
	value: string | undefined,
): number | null | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	if (trimmed === "") return undefined;
	if (/^(off|0)$/i.test(trimmed)) return null;
	const match = /^(\d+(?:\.\d+)?)\s*([KMGT]?)(?:i?B)?$/i.exec(trimmed);
	if (!match) return undefined;
	const bytes = Math.floor(
		Number(match[1]) * SIZE_UNITS[match[2]!.toUpperCase()]!,
	);
	if (!Number.isFinite(bytes) || bytes <= 0) return undefined;
	return bytes;
}

/** Read the limits from the environment. Wrong values log and use defaults. */
export function readSessionCgroupSettings(
	env: NodeJS.ProcessEnv,
	logger?: ILogger,
): SessionCgroupSettings {
	const defaultMemory = parseMemorySize(DEFAULT_SESSION_MEMORY_MAX) as number;
	let memoryMaxBytes: number | null = defaultMemory;
	const rawMemory = env.CYRUS_SESSION_MEMORY_MAX;
	if (rawMemory !== undefined && rawMemory.trim() !== "") {
		const parsed = parseMemorySize(rawMemory);
		if (parsed === undefined) {
			logger?.warn(
				`Session memory limit: CYRUS_SESSION_MEMORY_MAX="${rawMemory}" is not a size like 6G or 512M; using ${DEFAULT_SESSION_MEMORY_MAX}`,
			);
		} else {
			memoryMaxBytes = parsed;
		}
	}

	let pidsMax = DEFAULT_SESSION_PIDS_MAX;
	const rawPids = env.CYRUS_SESSION_PIDS_MAX;
	if (rawPids !== undefined && rawPids.trim() !== "") {
		if (/^\d+$/.test(rawPids.trim()) && Number(rawPids.trim()) > 0) {
			pidsMax = Number(rawPids.trim());
		} else {
			logger?.warn(
				`Session memory limit: CYRUS_SESSION_PIDS_MAX="${rawPids}" is not a positive whole number; using ${DEFAULT_SESSION_PIDS_MAX}`,
			);
		}
	}
	return { memoryMaxBytes, pidsMax };
}

/** "6 GB", "300 MB", "1.5 GB" — for log lines and the Linear note. */
export function formatBytes(bytes: number): string {
	const units = ["bytes", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	const rounded = Math.round(value * 10) / 10;
	return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} ${units[unit]}`;
}

/**
 * Group directory name for an issue or session id: only `[A-Za-z0-9-]`,
 * with a fixed prefix so it can never clash with `main` or kernel files.
 */
export function sessionCgroupName(key: string): string {
	const safe = key
		.replace(/[^A-Za-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 100);
	return `${GROUP_PREFIX}${safe || "session"}`;
}

/**
 * The tiny shell step that puts a process into a group before it runs the
 * agent: `sh -c '<script>' cyrus-cgroup <procsFile> <command> <args...>`.
 * The shell writes its own pid (`$$`) into the group and then `exec`s the
 * command, so the agent and all its children start inside the group with
 * the same pid, stdio, cwd, env, signals and exit code. When the write
 * fails, the command starts anyway and one line goes to stderr.
 */
export const CGROUP_JOIN_SCRIPT =
	'p="$1"; shift; if ! (echo $$ > "$p") 2>/dev/null; then echo "cyrus: could not join session memory group $p; running without a session limit" >&2; fi; exec "$@"';

export function buildCgroupSpawnCommand(
	procsFile: string,
	command: string,
	args: readonly string[],
): { command: string; args: string[] } {
	return {
		command: "/bin/sh",
		args: [
			"-c",
			CGROUP_JOIN_SCRIPT,
			"cyrus-cgroup",
			procsFile,
			command,
			...args,
		],
	};
}

function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function errorText(error: unknown): string {
	if (error && typeof error === "object" && "code" in error) {
		return String((error as { code: unknown }).code);
	}
	return error instanceof Error ? error.message : String(error);
}

interface Watcher {
	onOom: (event: SessionCgroupOomEvent) => void;
	timer: ReturnType<typeof setInterval>;
	lastOomKills: number;
	lastNoticeAt: number | undefined;
}

/**
 * Sets up and manages the per-session groups. Create one per process and
 * call {@link initialize} once before the first session.
 */
export class SessionCgroupManager {
	private readonly logger: ILogger;
	private readonly root: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly selfCgroupFile: string;
	private readonly pollIntervalMs: number;
	private readonly now: () => number;
	private readonly removeDir: (path: string) => void;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly writeFile: (path: string, data: string) => void;
	private readonly makeDir: (path: string) => void;
	private settings: SessionCgroupSettings | undefined;
	private enabled = false;
	private initialized = false;
	private readonly prepared = new Set<string>();
	private readonly watchers = new Map<string, Watcher>();

	constructor(options: SessionCgroupManagerOptions) {
		this.logger = options.logger;
		this.root = options.root ?? DEFAULT_CGROUP_ROOT;
		this.env = options.env ?? process.env;
		this.selfCgroupFile = options.selfCgroupFile ?? "/proc/self/cgroup";
		this.pollIntervalMs =
			options.pollIntervalMs ?? DEFAULT_OOM_POLL_INTERVAL_MS;
		this.now = options.now ?? Date.now;
		this.removeDir = options.removeDir ?? ((path) => rmdirSync(path));
		this.makeDir = options.mkdir ?? ((path) => mkdirSync(path));
		this.writeFile =
			options.writeFile ?? ((path, data) => writeFileSync(path, data));
		this.sleep =
			options.sleep ??
			((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	}

	/** True after a successful {@link initialize}. */
	isEnabled(): boolean {
		return this.enabled;
	}

	/** `memory.max` in bytes (null when switched off or not initialized). */
	getMemoryMaxBytes(): number | null {
		return this.settings?.memoryMaxBytes ?? null;
	}

	/**
	 * Check the cgroup file system and set up `main` + the controllers.
	 * Runs once; later calls return the first result. Never throws: when
	 * anything is missing it logs one line with the reason and returns false.
	 */
	initialize(): boolean {
		if (this.initialized) return this.enabled;
		this.initialized = true;
		this.settings = readSessionCgroupSettings(this.env, this.logger);
		if (this.settings.memoryMaxBytes === null) {
			this.logger.info(
				"Session memory limit: off (CYRUS_SESSION_MEMORY_MAX is 0 or off)",
			);
			return false;
		}
		const reason = this.setUpRoot();
		if (reason) {
			this.logger.info(
				`Session memory limit: not available, sessions run without their own limit (${reason})`,
			);
			return false;
		}
		this.enabled = true;
		this.logger.info(
			`Session memory limit: on, ${formatBytes(this.settings.memoryMaxBytes)} and ${this.settings.pidsMax} processes per session`,
		);
		return true;
	}

	/** Returns a reason string when the set-up is not possible. */
	private setUpRoot(): string | undefined {
		const controllersFile = join(this.root, "cgroup.controllers");
		const controllers = readText(controllersFile);
		if (controllers === undefined) {
			return `${this.root} is not a cgroup v2 file system`;
		}
		const available = controllers.trim().split(/\s+/);
		for (const controller of ["memory", "pids"]) {
			if (!available.includes(controller)) {
				return `the "${controller}" controller is not in ${controllersFile}`;
			}
		}

		const selfGroup = this.readSelfGroup();
		const subtreeFile = join(this.root, "cgroup.subtree_control");
		const mainPath = join(this.root, MAIN_GROUP);
		const enabledNow = (readText(subtreeFile) ?? "").trim().split(/\s+/);
		if (
			selfGroup === `/${MAIN_GROUP}` &&
			enabledNow.includes("memory") &&
			enabledNow.includes("pids")
		) {
			// Set up earlier in this container (Cyrus restarted in place).
			return undefined;
		}
		if (selfGroup !== "/") {
			// Only the group at the top of our own cgroup namespace is ours to
			// divide. On a host (not a container) this keeps us from touching
			// the system's groups.
			return `this process is in cgroup ${selfGroup ?? "(unknown)"}, not at the top of its own cgroup namespace`;
		}

		try {
			if (!existsSync(mainPath)) this.makeDir(mainPath);
		} catch (error) {
			return `cannot create ${mainPath}: ${errorText(error)} (is ${this.root} read-only?)`;
		}

		const rootProcs = join(this.root, "cgroup.procs");
		const mainProcs = join(mainPath, "cgroup.procs");
		let emptied = false;
		for (let round = 0; round < MAX_MOVE_ROUNDS; round++) {
			const pids = (readText(rootProcs) ?? "")
				.split(/\s+/)
				.filter((pid) => pid.length > 0);
			if (pids.length === 0) {
				emptied = true;
				break;
			}
			for (const pid of pids) {
				try {
					this.writeFile(mainProcs, pid);
				} catch (error) {
					const code = errorText(error);
					// The process may have exited in between.
					if (code === "ESRCH") continue;
					return `cannot move process ${pid} into ${mainPath}: ${code}`;
				}
			}
		}
		if (!emptied) {
			return `processes keep appearing in ${rootProcs}`;
		}

		try {
			this.writeFile(subtreeFile, "+memory +pids");
		} catch (error) {
			return `cannot enable memory and pids in ${subtreeFile}: ${errorText(error)}`;
		}
		return undefined;
	}

	private readSelfGroup(): string | undefined {
		const text = readText(this.selfCgroupFile);
		if (text === undefined) return undefined;
		for (const line of text.split("\n")) {
			if (line.startsWith("0::")) return line.slice(3).trim();
		}
		return undefined;
	}

	/** Directory and procs file for a key, without touching the disk. */
	groupFor(key: string): SessionCgroupGroup {
		const name = sessionCgroupName(key);
		const path = join(this.root, name);
		return { key, name, path, procsFile: join(path, "cgroup.procs") };
	}

	/**
	 * Create (or reuse) the group for an issue / session and write its limits.
	 * Returns null when the feature is off or the group cannot be set up;
	 * the session then starts as today.
	 */
	prepareSession(key: string): SessionCgroupGroup | null {
		if (!this.enabled || !this.settings?.memoryMaxBytes) return null;
		const group = this.groupFor(key);
		try {
			if (!existsSync(group.path)) {
				this.makeDir(group.path);
			} else if (!statSync(group.path).isDirectory()) {
				throw new Error(`${group.path} is not a directory`);
			}
			this.writeFile(
				join(group.path, "memory.max"),
				String(this.settings.memoryMaxBytes),
			);
			const swapFile = join(group.path, "memory.swap.max");
			if (existsSync(swapFile)) {
				this.writeFile(swapFile, String(SESSION_SWAP_MAX_BYTES));
			}
			this.writeFile(
				join(group.path, "pids.max"),
				String(this.settings.pidsMax),
			);
			// 0: the kernel ends only the biggest process (normally the test),
			// not the whole group, so the agent process lives on.
			this.writeFile(join(group.path, "memory.oom.group"), "0");
		} catch (error) {
			this.logger.warn(
				`Session memory limit: cannot set up group ${group.name}, the session runs without its own limit (${errorText(error)})`,
			);
			return null;
		}
		if (!this.prepared.has(key)) {
			this.prepared.add(key);
			this.logger.debug(`Session memory limit: group ${group.name} ready`);
		}
		return group;
	}

	/** Number of `oom_kill` events in the group's `memory.events`. */
	private readOomKills(group: SessionCgroupGroup): number | undefined {
		const text = readText(join(group.path, "memory.events"));
		if (text === undefined) return undefined;
		const match = /^oom_kill\s+(\d+)/m.exec(text);
		return match ? Number(match[1]) : 0;
	}

	/**
	 * Watch `memory.events` while a session runs. `onOom` is called when
	 * `oom_kill` rises, at most once per minute per group. Calling it again
	 * for the same key keeps the existing watcher. Returns a stop function.
	 */
	watch(
		key: string,
		onOom: (event: SessionCgroupOomEvent) => void,
	): () => void {
		if (!this.enabled) return () => {};
		const existing = this.watchers.get(key);
		if (existing) {
			// A new run of the same issue / session: report to it from now on.
			existing.onOom = onOom;
			return () => this.stopWatching(key);
		}

		const group = this.groupFor(key);
		const watcher: Watcher = {
			onOom,
			lastOomKills: this.readOomKills(group) ?? 0,
			lastNoticeAt: undefined,
			timer: setInterval(
				() => this.checkOom(group, watcher),
				this.pollIntervalMs,
			),
		};
		watcher.timer.unref?.();
		this.watchers.set(key, watcher);
		return () => this.stopWatching(key);
	}

	/** One poll of `memory.events`; public for tests. */
	checkOomNow(key: string): void {
		const watcher = this.watchers.get(key);
		if (watcher) this.checkOom(this.groupFor(key), watcher);
	}

	private checkOom(group: SessionCgroupGroup, watcher: Watcher): void {
		const kills = this.readOomKills(group);
		if (kills === undefined || kills <= watcher.lastOomKills) return;
		watcher.lastOomKills = kills;

		const limitBytes = this.settings?.memoryMaxBytes ?? 0;
		const peakText = readText(join(group.path, "memory.peak"))?.trim();
		const peakBytes =
			peakText && /^\d+$/.test(peakText) ? Number(peakText) : undefined;
		this.logger.warn(
			`Session memory limit: a process in ${group.key} used more than ${formatBytes(limitBytes)} and was stopped by the kernel (limit ${formatBytes(limitBytes)}, peak ${peakBytes === undefined ? "unknown" : formatBytes(peakBytes)}, oom_kill ${kills})`,
		);

		const now = this.now();
		if (
			watcher.lastNoticeAt !== undefined &&
			now - watcher.lastNoticeAt < OOM_NOTICE_MIN_INTERVAL_MS
		) {
			return;
		}
		watcher.lastNoticeAt = now;
		try {
			watcher.onOom({
				key: group.key,
				groupName: group.name,
				limitBytes,
				limitText: formatBytes(limitBytes),
				peakBytes,
				oomKills: kills,
			});
		} catch (error) {
			this.logger.debug(
				`Session memory limit: OOM note for ${group.key} failed (${errorText(error)})`,
			);
		}
	}

	private stopWatching(key: string): void {
		const watcher = this.watchers.get(key);
		if (!watcher) return;
		clearInterval(watcher.timer);
		this.watchers.delete(key);
	}

	private groupIsEmpty(group: SessionCgroupGroup): boolean {
		const procs = readText(group.procsFile);
		return procs === undefined || procs.trim() === "";
	}

	/**
	 * End of a turn: stop the watcher and remove the group only when no
	 * process is left in it. Background processes are left alone.
	 */
	releaseIfEmpty(key: string): void {
		if (!this.enabled) return;
		const group = this.groupFor(key);
		if (!existsSync(group.path)) {
			this.stopWatching(key);
			return;
		}
		if (!this.groupIsEmpty(group)) {
			this.logger.debug(
				`Session memory limit: group ${group.name} still has processes, keeping it`,
			);
			return;
		}
		this.stopWatching(key);
		this.tryRemove(group);
	}

	/**
	 * The issue reached a final state: end whatever is left in the group
	 * (`cgroup.kill`) and remove it.
	 */
	async destroy(key: string): Promise<void> {
		if (!this.enabled) return;
		this.stopWatching(key);
		const group = this.groupFor(key);
		if (!existsSync(group.path)) return;
		if (!this.groupIsEmpty(group)) {
			try {
				this.writeFile(join(group.path, "cgroup.kill"), "1");
			} catch (error) {
				this.logger.debug(
					`Session memory limit: cgroup.kill for ${group.name} failed (${errorText(error)})`,
				);
			}
			for (let waited = 0; waited < KILL_WAIT_MS; waited += 100) {
				if (this.groupIsEmpty(group)) break;
				await this.sleep(100);
			}
		}
		this.tryRemove(group);
	}

	private tryRemove(group: SessionCgroupGroup): void {
		try {
			this.removeDir(group.path);
			this.prepared.delete(group.key);
			this.logger.debug(`Session memory limit: removed group ${group.name}`);
		} catch (error) {
			this.logger.debug(
				`Session memory limit: could not remove group ${group.name} (${errorText(error)})`,
			);
		}
	}

	/** Stop all watchers (process shutdown). Groups stay as they are. */
	stopAll(): void {
		for (const key of [...this.watchers.keys()]) this.stopWatching(key);
	}
}
