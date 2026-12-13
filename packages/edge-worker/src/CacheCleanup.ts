/**
 * Weekly cleanup of download caches (npm, npx, Playwright, pnpm store).
 *
 * Runs once a week (Sunday 03:00 UTC by default) and only while Cyrus is
 * idle. Each folder is renamed to `<name>.cleanup-<time>` right after a last
 * idle check and then deleted in the background, so a session that starts
 * later simply gets a fresh, empty cache. Nothing outside the fixed list of
 * cache folders is ever touched, and no symbolic link is followed.
 *
 * Settings: `CYRUS_CACHE_CLEANUP` = `on` (default) | `off` | `dry-run`.
 * Errors are logged and never stop Cyrus.
 */

import { execFile } from "node:child_process";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	statfsSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ILogger } from "cyrus-core";

export type CacheCleanupMode = "on" | "off" | "dry-run";

/** 0 = Sunday. */
export const CACHE_CLEANUP_DAY_UTC = 0;
export const CACHE_CLEANUP_HOUR_UTC = 3;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WEEK = 7 * DAY;
/** How often to look again while Cyrus is busy at the due time. */
export const CACHE_CLEANUP_RETRY_MS = 15 * MINUTE;
/** An overdue cleanup never runs this soon after the start. */
export const CACHE_CLEANUP_START_GRACE_MS = 10 * MINUTE;
/** Upper bound for one timer, so clock changes are noticed. */
const MAX_TIMER_MS = 60 * MINUTE;
const PNPM_PRUNE_TIMEOUT_MS = 10 * MINUTE;
const PNPM_QUERY_TIMEOUT_MS = 30_000;
export const CACHE_CLEANUP_STATE_FILE = "cache-cleanup.json";

export type CommandRunner = (
	command: string,
	args: string[],
	options: { cwd: string; timeoutMs: number },
) => Promise<{ ok: boolean; stdout: string; error?: string }>;

export interface CacheCleanupOptions {
	/** Folder for the small state file with the time of the last run. */
	cyrusHome: string;
	/** True only when no session runs, nothing is queued or being created. */
	isIdle: () => boolean;
	logger: ILogger;
	env?: NodeJS.ProcessEnv;
	/** Defaults to `os.homedir()`. */
	homeDir?: string;
	now?: () => number;
	/** Defaults to `/proc`; used to find processes that use a folder. */
	procRoot?: string;
	runCommand?: CommandRunner;
}

interface CacheTarget {
	label: string;
	/** Path relative to the home folder. */
	relPath: string;
}

const NPM_CACHE: CacheTarget = { label: "npm cache", relPath: ".npm/_cacache" };
const NPX_CACHE: CacheTarget = { label: "npx cache", relPath: ".npm/_npx" };
const PLAYWRIGHT_CACHE: CacheTarget = {
	label: "Playwright cache",
	relPath: ".cache/ms-playwright",
};
/** The only folders this module may ever rename or delete. */
const ALL_TARGETS = [NPM_CACHE, NPX_CACHE, PLAYWRIGHT_CACHE];

export type CacheCleanupCheckResult =
	| "off"
	| "not-due"
	| "busy"
	| "ran"
	| "failed";

/** What the EdgeWorker knows about its own work, for {@link isIdleForCleanup}. */
export interface CleanupIdleInput {
	/** `computeStatus()`, as used by `/status`. */
	status: "idle" | "busy";
	sessionsBeingCreated: number;
	/** Runner slot semaphores: running and queued session starts. */
	slots: Array<{ active: number; waiting: number }>;
	/** Anything on the failover waiting list, handed over or being started. */
	failoverPending: boolean;
	/** GitHub/GitLab PR sessions running or queued. */
	prSessions: number;
}

/** Stricter than `/status`: also nothing queued, waiting or being created. */
export function isIdleForCleanup(input: CleanupIdleInput): boolean {
	return (
		input.status === "idle" &&
		input.sessionsBeingCreated === 0 &&
		input.slots.every((s) => s.active === 0 && s.waiting === 0) &&
		!input.failoverPending &&
		input.prSessions === 0
	);
}

export function parseCacheCleanupMode(
	raw: string | undefined,
): CacheCleanupMode | undefined {
	const value = (raw ?? "").trim().toLowerCase();
	if (value === "" || value === "on") return "on";
	if (value === "off") return "off";
	if (value === "dry-run") return "dry-run";
	return undefined;
}

/** First weekly slot (Sunday 03:00 UTC) strictly after `t`. */
export function nextCacheCleanupSlot(t: number): number {
	const d = new Date(t);
	const today = Date.UTC(
		d.getUTCFullYear(),
		d.getUTCMonth(),
		d.getUTCDate(),
		CACHE_CLEANUP_HOUR_UTC,
	);
	let slot = today + ((CACHE_CLEANUP_DAY_UTC - d.getUTCDay() + 7) % 7) * DAY;
	if (slot <= t) slot += WEEK;
	return slot;
}

function gb(bytes: number): string {
	return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function isInside(child: string, parent: string): boolean {
	return child === parent || child.startsWith(parent + sep);
}

const defaultRunCommand: CommandRunner = (command, args, options) =>
	new Promise((resolvePromise) => {
		execFile(
			command,
			args,
			{
				cwd: options.cwd,
				timeout: options.timeoutMs,
				maxBuffer: 10 * 1024 * 1024,
			},
			(error, stdout) => {
				resolvePromise(
					error
						? { ok: false, stdout: String(stdout ?? ""), error: error.message }
						: { ok: true, stdout: String(stdout) },
				);
			},
		);
	});

/** Disk usage of a folder; does not follow symbolic links. */
async function folderSize(dir: string): Promise<number> {
	let total = 0;
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) {
				stack.push(path);
				continue;
			}
			try {
				const st = await lstat(path);
				total += st.blocks ? st.blocks * 512 : st.size;
			} catch {
				// Gone in the meantime.
			}
		}
	}
	return total;
}

export class CacheCleanup {
	private readonly cyrusHome: string;
	private readonly isIdle: () => boolean;
	private readonly logger: ILogger;
	private readonly env: NodeJS.ProcessEnv;
	private readonly homeDir: string;
	private readonly now: () => number;
	private readonly procRoot: string;
	private readonly runCommand: CommandRunner;
	private mode: CacheCleanupMode = "off";
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stopped = true;
	private running = false;
	private nextDueAt = Number.POSITIVE_INFINITY;
	private postponedLogged = false;

	constructor(options: CacheCleanupOptions) {
		this.cyrusHome = options.cyrusHome;
		this.isIdle = options.isIdle;
		this.logger = options.logger;
		this.env = options.env ?? process.env;
		this.homeDir = options.homeDir ?? homedir();
		this.now = options.now ?? Date.now;
		this.procRoot = options.procRoot ?? "/proc";
		this.runCommand = options.runCommand ?? defaultRunCommand;
	}

	private get statePath(): string {
		return join(this.cyrusHome, CACHE_CLEANUP_STATE_FILE);
	}

	/** Time the next cleanup is due (for logs and tests). */
	get dueAt(): number {
		return this.nextDueAt;
	}

	/**
	 * Read the settings and the stored time, delete leftovers of an
	 * interrupted run and arm the timer. Never throws.
	 */
	async start(): Promise<void> {
		try {
			const raw = this.env.CYRUS_CACHE_CLEANUP;
			const mode = parseCacheCleanupMode(raw);
			if (!mode) {
				this.logger.warn(
					`Cache cleanup: unknown CYRUS_CACHE_CLEANUP value "${raw}" (use on, off or dry-run); cleanup is off`,
				);
				this.mode = "off";
				return;
			}
			this.mode = mode;
			if (mode === "off") return;
			this.stopped = false;
			const startedAt = this.now();
			const lastRun = this.readLastRun();
			this.nextDueAt =
				lastRun === undefined || startedAt - lastRun > WEEK
					? startedAt + CACHE_CLEANUP_START_GRACE_MS
					: nextCacheCleanupSlot(startedAt);
			this.logger.info(
				`Cache cleanup${mode === "dry-run" ? " (dry-run)" : ""}: next run ${new Date(this.nextDueAt).toISOString()}`,
			);
			this.schedule();
			await this.removeLeftovers();
		} catch (error) {
			this.logger.warn(
				"Cache cleanup: could not start (non-fatal):",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	private schedule(delayMs?: number): void {
		if (this.stopped) return;
		if (this.timer) clearTimeout(this.timer);
		const delay =
			delayMs ??
			Math.min(Math.max(this.nextDueAt - this.now(), 0), MAX_TIMER_MS);
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.check().then((result) => {
				this.schedule(result === "busy" ? CACHE_CLEANUP_RETRY_MS : undefined);
			});
		}, delay);
		this.timer.unref?.();
	}

	/**
	 * Run the cleanup if it is due and Cyrus is idle. Called by the timer;
	 * public for tests. Never throws.
	 */
	async check(): Promise<CacheCleanupCheckResult> {
		if (this.mode === "off" || this.stopped) return "off";
		if (this.running) return "busy";
		if (this.now() < this.nextDueAt) return "not-due";
		if (!this.safeIsIdle()) {
			this.logPostponed();
			return "busy";
		}
		this.running = true;
		try {
			const completed = await this.run();
			if (!completed) {
				this.logPostponed();
				return "busy";
			}
			const finishedAt = this.now();
			if (this.mode === "on") this.writeLastRun(finishedAt);
			this.nextDueAt = nextCacheCleanupSlot(finishedAt);
			this.postponedLogged = false;
			return "ran";
		} catch (error) {
			this.logger.warn(
				"Cache cleanup failed (non-fatal):",
				error instanceof Error ? error : new Error(String(error)),
			);
			this.nextDueAt = nextCacheCleanupSlot(this.now());
			return "failed";
		} finally {
			this.running = false;
		}
	}

	private safeIsIdle(): boolean {
		try {
			return this.isIdle();
		} catch {
			return false;
		}
	}

	private logPostponed(): void {
		if (this.postponedLogged) return;
		this.postponedLogged = true;
		this.logger.info(
			`Cache cleanup postponed: Cyrus is busy; looking again every ${CACHE_CLEANUP_RETRY_MS / MINUTE} minutes`,
		);
	}

	/**
	 * One cleanup pass. Returns false when Cyrus became busy before anything
	 * was removed (the run is then retried later).
	 */
	private async run(): Promise<boolean> {
		const dryRun = this.mode === "dry-run";
		const startedAt = this.now();
		const freeBefore = this.freeSpace();
		const done: string[] = [];
		const deletions: Promise<void>[] = [];
		let removedSomething = false;

		for (const target of this.activeTargets()) {
			if (this.stopped) break;
			const path = this.safePath(target);
			if (!path) continue;
			const size = await folderSize(path);
			if (dryRun) {
				const user = this.findUser(path);
				done.push(
					`${target.label} (${gb(size)}${user ? `, in use by pid ${user}` : ""})`,
				);
				continue;
			}
			// From here to the rename nothing awaits, so no session can start
			// in between.
			if (!this.safeIsIdle()) {
				if (!removedSomething) return false;
				this.logger.info(
					`Cache cleanup: Cyrus became busy; stopping before ${target.label}`,
				);
				break;
			}
			const user = this.findUser(path);
			if (user) {
				this.logger.info(
					`Cache cleanup: skipped ${target.label}, in use by pid ${user}`,
				);
				continue;
			}
			// Checked again in the same tick: still a real folder, not a link.
			if (this.safePath(target) !== path) continue;
			const renamed = `${path}.cleanup-${this.now()}`;
			renameSync(path, renamed);
			removedSomething = true;
			done.push(`${target.label} (${gb(size)})`);
			deletions.push(this.removeInBackground(renamed));
		}

		const pnpm = await this.prunePnpmStore(dryRun, removedSomething);
		if (pnpm === "busy" && !removedSomething) return false;
		if (pnpm === "pruned" || pnpm === "would-prune") {
			done.push("pnpm store prune");
		}

		await Promise.all(deletions);
		const freeAfter = this.freeSpace();
		const seconds = Math.round((this.now() - startedAt) / 1000);
		const space =
			freeBefore === undefined
				? "free space unknown"
				: dryRun || freeAfter === undefined
					? `free space ${gb(freeBefore)}`
					: `freed ${gb(Math.max(0, freeAfter - freeBefore))}, free space ${gb(freeBefore)} -> ${gb(freeAfter)}`;
		this.logger.info(
			dryRun
				? `Cache cleanup (dry-run): would remove ${done.join(", ") || "nothing"}; ${space}; took ${seconds}s`
				: `Cache cleanup: removed ${done.join(", ") || "nothing"}; ${space}; took ${seconds}s`,
		);
		return true;
	}

	/** Targets of this run. Playwright only when its browsers live elsewhere. */
	private activeTargets(): CacheTarget[] {
		const targets = [NPM_CACHE, NPX_CACHE];
		if (this.playwrightCacheIsUnused()) targets.push(PLAYWRIGHT_CACHE);
		return targets;
	}

	private playwrightCacheIsUnused(): boolean {
		const browsersPath = this.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
		// "0" means browsers inside node_modules; then the cache may still be used.
		if (!browsersPath || browsersPath === "0") return false;
		let realBrowsers: string;
		try {
			realBrowsers = realpathSync(resolve(this.homeDir, browsersPath));
			if (!statSync(realBrowsers).isDirectory()) return false;
		} catch {
			return false;
		}
		const cache = join(this.homeDir, PLAYWRIGHT_CACHE.relPath);
		let realCache = cache;
		try {
			realCache = realpathSync(cache);
		} catch {
			// The cache does not exist; nothing to compare beyond the path.
		}
		for (const candidate of new Set([cache, realCache])) {
			if (
				isInside(realBrowsers, candidate) ||
				isInside(candidate, realBrowsers)
			) {
				this.logger.info(
					"Cache cleanup: skipped Playwright cache, PLAYWRIGHT_BROWSERS_PATH points to it",
				);
				return false;
			}
		}
		return true;
	}

	/**
	 * Absolute path of a target when it is a real folder inside the home
	 * folder, reached without any symbolic link; undefined otherwise.
	 */
	private safePath(target: CacheTarget): string | undefined {
		let realHome: string;
		try {
			realHome = realpathSync(this.homeDir);
		} catch {
			return undefined;
		}
		const path = join(this.homeDir, target.relPath);
		let st: import("node:fs").Stats;
		try {
			st = lstatSync(path);
		} catch {
			return undefined; // Nothing there.
		}
		if (st.isSymbolicLink()) {
			this.logger.info(
				`Cache cleanup: skipped ${target.label}, ${path} is a symbolic link`,
			);
			return undefined;
		}
		if (!st.isDirectory()) return undefined;
		let real: string;
		try {
			real = realpathSync(path);
		} catch {
			return undefined;
		}
		const expected = join(realHome, target.relPath);
		if (real !== expected || !isInside(real, realHome) || real === realHome) {
			this.logger.info(
				`Cache cleanup: skipped ${target.label}, ${path} resolves to ${real} (symbolic link or outside the home folder)`,
			);
			return undefined;
		}
		return real;
	}

	/** Pid of a process whose working folder or open file is inside `folder`. */
	private findUser(folder: string): string | undefined {
		let pids: string[];
		try {
			pids = readdirSync(this.procRoot).filter((name) => /^\d+$/.test(name));
		} catch {
			return undefined; // No /proc on this system.
		}
		const uses = (link: string): boolean => {
			try {
				return isInside(readlinkSync(link), folder);
			} catch {
				return false;
			}
		};
		for (const pid of pids) {
			if (uses(join(this.procRoot, pid, "cwd"))) return pid;
			let fds: string[];
			try {
				fds = readdirSync(join(this.procRoot, pid, "fd"));
			} catch {
				continue;
			}
			for (const fd of fds) {
				if (uses(join(this.procRoot, pid, "fd", fd))) return pid;
			}
		}
		return undefined;
	}

	private removeInBackground(path: string): Promise<void> {
		return rm(path, { recursive: true, force: true }).catch((error) => {
			this.logger.warn(
				`Cache cleanup: could not delete ${path} (non-fatal):`,
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}

	/** Delete `<name>.cleanup-*` folders an interrupted run left behind. */
	private async removeLeftovers(): Promise<void> {
		const deletions: Promise<void>[] = [];
		for (const target of ALL_TARGETS) {
			const path = join(this.homeDir, target.relPath);
			const parent = dirname(path);
			const prefix = `${basename(path)}.cleanup-`;
			let names: string[];
			try {
				names = readdirSync(parent);
			} catch {
				continue;
			}
			for (const name of names) {
				if (!name.startsWith(prefix)) continue;
				const leftover = join(parent, name);
				try {
					if (!lstatSync(leftover).isDirectory()) continue;
				} catch {
					continue;
				}
				if (this.mode === "dry-run") {
					this.logger.info(
						`Cache cleanup (dry-run): would delete left-over ${leftover}`,
					);
					continue;
				}
				this.logger.info(`Cache cleanup: deleting left-over ${leftover}`);
				deletions.push(this.removeInBackground(leftover));
			}
		}
		await Promise.all(deletions);
	}

	private async prunePnpmStore(
		dryRun: boolean,
		removedSomething: boolean,
	): Promise<"pruned" | "would-prune" | "skipped" | "busy"> {
		if (this.stopped) return "skipped";
		const query = await this.runCommand("pnpm", ["store", "path"], {
			cwd: this.homeDir,
			timeoutMs: PNPM_QUERY_TIMEOUT_MS,
		});
		const storePath = query.stdout.trim().split("\n").pop()?.trim();
		if (!query.ok || !storePath || !existsSync(storePath)) return "skipped";
		if (dryRun) return "would-prune";
		if (!this.safeIsIdle()) {
			if (removedSomething) {
				this.logger.info(
					"Cache cleanup: Cyrus became busy; skipped pnpm store prune",
				);
			}
			return "busy";
		}
		const result = await this.runCommand("pnpm", ["store", "prune"], {
			cwd: this.homeDir,
			timeoutMs: PNPM_PRUNE_TIMEOUT_MS,
		});
		if (!result.ok) {
			this.logger.warn(
				`Cache cleanup: pnpm store prune failed: ${result.error ?? "unknown error"}`,
			);
			return "skipped";
		}
		return "pruned";
	}

	private freeSpace(): number | undefined {
		try {
			const st = statfsSync(this.homeDir);
			return st.bavail * st.bsize;
		} catch {
			return undefined;
		}
	}

	private readLastRun(): number | undefined {
		try {
			const data = JSON.parse(readFileSync(this.statePath, "utf8")) as {
				lastRunAt?: unknown;
			};
			const t =
				typeof data.lastRunAt === "string"
					? Date.parse(data.lastRunAt)
					: Number.NaN;
			return Number.isFinite(t) ? t : undefined;
		} catch {
			return undefined;
		}
	}

	private writeLastRun(t: number): void {
		try {
			const tmp = `${this.statePath}.tmp`;
			writeFileSync(
				tmp,
				`${JSON.stringify({ lastRunAt: new Date(t).toISOString() })}\n`,
			);
			renameSync(tmp, this.statePath);
		} catch (error) {
			this.logger.warn(
				"Cache cleanup: could not store the time of the last run (non-fatal):",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}
}
