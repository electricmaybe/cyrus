import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ILogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CACHE_CLEANUP_STATE_FILE,
	CacheCleanup,
	type CacheCleanupOptions,
	type CommandRunner,
	isIdleForCleanup,
	nextCacheCleanupSlot,
} from "../src/CacheCleanup.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Sunday 03:00 UTC. */
const SUNDAY_SLOT = Date.parse("2026-12-13T03:00:00Z");

let root: string;
let home: string;
let cyrusHome: string;
let proc: string;
let clock: number;
let logs: string[];
let logger: ILogger;
let instances: CacheCleanup[];

const noPnpm: CommandRunner = async () => ({
	ok: false,
	stdout: "",
	error: "not found",
});

function file(path: string, bytes = 1024): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, Buffer.alloc(bytes));
}

function makeCaches(): void {
	file(join(home, ".npm/_cacache/index-v5/aa/entry"));
	file(join(home, ".npm/_npx/abc/package.json"));
	file(join(home, ".cache/ms-playwright/chromium-1/chrome"));
}

/** Folders that must survive every run. */
const KEEP = [
	".cyrus/worktrees/EM-1/node_modules/x/index.js",
	".cyrus/config.json",
	".cyrus/logs/cyrus.log",
	".claude/projects/session.jsonl",
	".claude/.credentials.json",
	"repos/app/node_modules/y/index.js",
	".npm/_logs/debug.log",
	".npmrc",
	".cache/other-tool/data",
	"browsers/chromium-1/chrome",
];

function makeKeep(): void {
	for (const rel of KEEP) file(join(home, rel));
}

function expectKeepIntact(): void {
	for (const rel of KEEP) expect(existsSync(join(home, rel)), rel).toBe(true);
}

function create(
	overrides: Partial<CacheCleanupOptions> = {},
	env: NodeJS.ProcessEnv = {},
): CacheCleanup {
	const cleanup = new CacheCleanup({
		cyrusHome,
		homeDir: home,
		isIdle: () => true,
		logger,
		env,
		now: () => clock,
		procRoot: proc,
		runCommand: noPnpm,
		...overrides,
	});
	instances.push(cleanup);
	return cleanup;
}

function storeLastRun(t: number): void {
	writeFileSync(
		join(cyrusHome, CACHE_CLEANUP_STATE_FILE),
		JSON.stringify({ lastRunAt: new Date(t).toISOString() }),
	);
}

function storedLastRun(): number | undefined {
	const path = join(cyrusHome, CACHE_CLEANUP_STATE_FILE);
	if (!existsSync(path)) return undefined;
	return Date.parse(JSON.parse(readFileSync(path, "utf8")).lastRunAt);
}

function leftovers(dir: string): string[] {
	return readdirSync(dir).filter((n) => n.includes(".cleanup-"));
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	root = mkdtempSync(join(tmpdir(), "cache-cleanup-"));
	home = join(root, "home");
	cyrusHome = join(home, ".cyrus");
	proc = join(root, "proc");
	mkdirSync(cyrusHome, { recursive: true });
	mkdirSync(proc);
	clock = SUNDAY_SLOT;
	logs = [];
	const push = (message: string) => logs.push(message);
	logger = {
		debug: push,
		info: push,
		warn: push,
		error: push,
	} as unknown as ILogger;
	instances = [];
	makeKeep();
});

afterEach(() => {
	for (const cleanup of instances) cleanup.stop();
	vi.useRealTimers();
	rmSync(root, { recursive: true, force: true });
});

describe("schedule", () => {
	it("picks the next Sunday 03:00 UTC", () => {
		expect(nextCacheCleanupSlot(SUNDAY_SLOT - 1)).toBe(SUNDAY_SLOT);
		expect(nextCacheCleanupSlot(SUNDAY_SLOT)).toBe(SUNDAY_SLOT + 7 * DAY);
		expect(nextCacheCleanupSlot(SUNDAY_SLOT - 3 * DAY)).toBe(SUNDAY_SLOT);
	});

	it("is not due when the last run is recent", async () => {
		makeCaches();
		storeLastRun(SUNDAY_SLOT - 7 * DAY + 5 * MIN);
		clock = SUNDAY_SLOT - 2 * DAY;
		const cleanup = create();
		await cleanup.start();
		expect(cleanup.dueAt).toBe(SUNDAY_SLOT);
		expect(await cleanup.check()).toBe("not-due");
		expect(existsSync(join(home, ".npm/_cacache"))).toBe(true);

		clock = SUNDAY_SLOT;
		expect(await cleanup.check()).toBe("ran");
		expect(existsSync(join(home, ".npm/_cacache"))).toBe(false);
	});

	it("runs an overdue cleanup, but not in the first 10 minutes", async () => {
		makeCaches();
		storeLastRun(SUNDAY_SLOT - 9 * DAY);
		clock = SUNDAY_SLOT + 2 * DAY;
		const startedAt = clock;
		const cleanup = create();
		await cleanup.start();
		clock = startedAt + 9 * MIN;
		expect(await cleanup.check()).toBe("not-due");
		clock = startedAt + 10 * MIN;
		expect(await cleanup.check()).toBe("ran");
		expect(storedLastRun()).toBe(clock);
		expect(cleanup.dueAt).toBe(SUNDAY_SLOT + 7 * DAY);
	});

	it("keeps the stored time across a restart", async () => {
		makeCaches();
		clock = SUNDAY_SLOT - 20 * MIN;
		const first = create();
		await first.start();
		clock = SUNDAY_SLOT;
		expect(await first.check()).toBe("ran");
		first.stop();

		// Restart half an hour later: no repeat.
		clock = SUNDAY_SLOT + 30 * MIN;
		const second = create();
		await second.start();
		expect(second.dueAt).toBe(SUNDAY_SLOT + 7 * DAY);
		clock += 20 * MIN;
		expect(await second.check()).toBe("not-due");
		second.stop();

		// Restart after a missed Sunday: due again, 10 minutes after start.
		clock = SUNDAY_SLOT + 8 * DAY;
		const third = create();
		await third.start();
		expect(third.dueAt).toBe(clock + 10 * MIN);
	});

	it("postpones while busy and runs 15 minutes later when idle", async () => {
		makeCaches();
		storeLastRun(SUNDAY_SLOT - 7 * DAY);
		clock = SUNDAY_SLOT - 30 * MIN;
		let idle = false;
		const cleanup = create({ isIdle: () => idle });
		await cleanup.start();

		const advance = async (ms: number) => {
			clock += ms;
			await vi.advanceTimersByTimeAsync(ms);
		};
		await advance(30 * MIN);
		await advance(15 * MIN);
		expect(existsSync(join(home, ".npm/_cacache"))).toBe(true);
		expect(logs.filter((l) => l.includes("postponed"))).toHaveLength(1);

		idle = true;
		await advance(15 * MIN);
		await vi.waitFor(() => expect(storedLastRun()).toBe(clock));
		expect(existsSync(join(home, ".npm/_cacache"))).toBe(false);
	});
});

describe("idle check", () => {
	const idle = {
		status: "idle" as const,
		sessionsBeingCreated: 0,
		slots: [{ active: 0, waiting: 0 }],
		failoverPending: false,
		prSessions: 0,
	};

	it("requires every part to be idle", () => {
		expect(isIdleForCleanup(idle)).toBe(true);
		expect(isIdleForCleanup({ ...idle, status: "busy" })).toBe(false);
		expect(isIdleForCleanup({ ...idle, sessionsBeingCreated: 1 })).toBe(false);
		expect(
			isIdleForCleanup({ ...idle, slots: [{ active: 0, waiting: 1 }] }),
		).toBe(false);
		expect(
			isIdleForCleanup({ ...idle, slots: [{ active: 1, waiting: 0 }] }),
		).toBe(false);
		expect(isIdleForCleanup({ ...idle, failoverPending: true })).toBe(false);
		expect(isIdleForCleanup({ ...idle, prSessions: 1 })).toBe(false);
	});

	it("removes nothing when the queue is not empty", async () => {
		makeCaches();
		const queue = { active: 0, waiting: 1 };
		const cleanup = create({
			isIdle: () => isIdleForCleanup({ ...idle, slots: [queue] }),
		});
		await cleanup.start();
		clock += 10 * MIN;
		expect(await cleanup.check()).toBe("busy");
		expect(existsSync(join(home, ".npm/_cacache/index-v5/aa/entry"))).toBe(
			true,
		);
		expect(storedLastRun()).toBeUndefined();
	});

	it("removes nothing when a session starts between the check and the rename", async () => {
		makeCaches();
		const isIdle = vi
			.fn<() => boolean>()
			.mockReturnValueOnce(true)
			.mockReturnValue(false);
		const cleanup = create({ isIdle });
		await cleanup.start();
		clock += 10 * MIN;
		expect(await cleanup.check()).toBe("busy");
		expect(isIdle).toHaveBeenCalledTimes(2);
		expect(existsSync(join(home, ".npm/_cacache/index-v5/aa/entry"))).toBe(
			true,
		);
		expect(existsSync(join(home, ".npm/_npx/abc/package.json"))).toBe(true);
		expect(leftovers(join(home, ".npm"))).toEqual([]);
		expect(storedLastRun()).toBeUndefined();
	});
});

describe("what is removed", () => {
	async function runOnce(
		overrides: Partial<CacheCleanupOptions> = {},
		env: NodeJS.ProcessEnv = {},
	) {
		const cleanup = create(overrides, env);
		await cleanup.start();
		clock += 10 * MIN;
		return cleanup.check();
	}

	it("removes the npm and npx caches and nothing else", async () => {
		makeCaches();
		expect(await runOnce()).toBe("ran");
		expect(existsSync(join(home, ".npm/_cacache"))).toBe(false);
		expect(existsSync(join(home, ".npm/_npx"))).toBe(false);
		expect(leftovers(join(home, ".npm"))).toEqual([]);
		// No PLAYWRIGHT_BROWSERS_PATH: the Playwright cache stays.
		expect(existsSync(join(home, ".cache/ms-playwright/chromium-1"))).toBe(
			true,
		);
		expectKeepIntact();
		const line = logs.find((l) => l.startsWith("Cache cleanup: removed"));
		expect(line).toMatch(/npm cache \(.* GB\), npx cache \(.* GB\)/);
		expect(line).toMatch(/free space .* GB -> .* GB; took \d+s/);
	});

	it("skips a folder that a process uses as working folder or open file", async () => {
		makeCaches();
		mkdirSync(join(proc, "123"));
		symlinkSync(join(home, ".npm/_cacache/index-v5"), join(proc, "123/cwd"));
		mkdirSync(join(proc, "456/fd"), { recursive: true });
		symlinkSync(
			join(home, ".npm/_npx/abc/package.json"),
			join(proc, "456/fd/7"),
		);
		expect(await runOnce()).toBe("ran");
		expect(existsSync(join(home, ".npm/_cacache/index-v5/aa/entry"))).toBe(
			true,
		);
		expect(existsSync(join(home, ".npm/_npx/abc/package.json"))).toBe(true);
		expect(logs.some((l) => l.includes("in use by pid 123"))).toBe(true);
		expect(logs.some((l) => l.includes("in use by pid 456"))).toBe(true);
	});

	it("follows no symbolic link", async () => {
		const outside = join(root, "outside-cache");
		file(join(outside, "precious"));
		mkdirSync(join(home, ".npm"), { recursive: true });
		symlinkSync(outside, join(home, ".npm/_cacache"));
		expect(await runOnce()).toBe("ran");
		expect(existsSync(join(outside, "precious"))).toBe(true);
		expect(existsSync(join(home, ".npm/_cacache"))).toBe(true);
		expect(logs.some((l) => l.includes("is a symbolic link"))).toBe(true);
	});

	it("skips a cache whose parent folder is a link", async () => {
		const outsideNpm = join(root, "outside-npm");
		file(join(outsideNpm, "_cacache/precious"));
		rmSync(join(home, ".npm"), { recursive: true });
		symlinkSync(outsideNpm, join(home, ".npm"));
		expect(await runOnce()).toBe("ran");
		expect(existsSync(join(outsideNpm, "_cacache/precious"))).toBe(true);
		expect(logs.some((l) => l.includes("outside the home folder"))).toBe(true);
	});

	it("removes the Playwright cache only when the browsers live elsewhere", async () => {
		makeCaches();
		const browsers = join(home, "browsers");
		expect(await runOnce({}, { PLAYWRIGHT_BROWSERS_PATH: browsers })).toBe(
			"ran",
		);
		expect(existsSync(join(home, ".cache/ms-playwright"))).toBe(false);
		expect(existsSync(join(browsers, "chromium-1/chrome"))).toBe(true);
		expectKeepIntact();
	});

	it("keeps the Playwright cache when PLAYWRIGHT_BROWSERS_PATH points to it", async () => {
		makeCaches();
		const cache = join(home, ".cache/ms-playwright");
		expect(await runOnce({}, { PLAYWRIGHT_BROWSERS_PATH: cache })).toBe("ran");
		expect(existsSync(join(cache, "chromium-1/chrome"))).toBe(true);
	});

	it("keeps the Playwright cache when PLAYWRIGHT_BROWSERS_PATH does not exist", async () => {
		makeCaches();
		expect(
			await runOnce({}, { PLAYWRIGHT_BROWSERS_PATH: join(root, "missing") }),
		).toBe("ran");
		expect(existsSync(join(home, ".cache/ms-playwright/chromium-1"))).toBe(
			true,
		);
	});

	it("prunes the pnpm store when pnpm and a store exist", async () => {
		const store = join(home, ".local/share/pnpm/store/v10");
		mkdirSync(store, { recursive: true });
		const runCommand = vi.fn<CommandRunner>(async (_cmd, args) =>
			args[1] === "path"
				? { ok: true, stdout: `${store}\n` }
				: { ok: true, stdout: "" },
		);
		expect(await runOnce({ runCommand })).toBe("ran");
		expect(runCommand).toHaveBeenCalledWith(
			"pnpm",
			["store", "prune"],
			expect.objectContaining({ timeoutMs: 10 * MIN }),
		);
		expect(logs.some((l) => l.includes("pnpm store prune"))).toBe(true);
	});
});

describe("settings and leftovers", () => {
	function makeLeftovers(): string[] {
		const paths = [
			join(home, ".npm/_cacache.cleanup-1700000000000"),
			join(home, ".npm/_npx.cleanup-1700000000000"),
			join(home, ".cache/ms-playwright.cleanup-1700000000000"),
		];
		for (const p of paths) file(join(p, "data"));
		return paths;
	}

	it("deletes leftovers of a crashed run at start, and only those", async () => {
		const paths = makeLeftovers();
		file(join(home, ".npm/other.cleanup-1/data"));
		file(join(home, ".cache/other-tool.cleanup-1/data"));
		await create().start();
		for (const p of paths) expect(existsSync(p), p).toBe(false);
		expect(existsSync(join(home, ".npm/other.cleanup-1/data"))).toBe(true);
		expect(existsSync(join(home, ".cache/other-tool.cleanup-1/data"))).toBe(
			true,
		);
		expectKeepIntact();
	});

	it("dry-run logs sizes and deletes nothing", async () => {
		makeCaches();
		const paths = makeLeftovers();
		const store = join(home, "pnpm-store");
		mkdirSync(store);
		const runCommand = vi.fn<CommandRunner>(async () => ({
			ok: true,
			stdout: store,
		}));
		const cleanup = create(
			{ runCommand },
			{
				CYRUS_CACHE_CLEANUP: "dry-run",
				PLAYWRIGHT_BROWSERS_PATH: join(home, "browsers"),
			},
		);
		await cleanup.start();
		clock += 10 * MIN;
		expect(await cleanup.check()).toBe("ran");
		expect(existsSync(join(home, ".npm/_cacache/index-v5/aa/entry"))).toBe(
			true,
		);
		expect(existsSync(join(home, ".npm/_npx/abc/package.json"))).toBe(true);
		expect(existsSync(join(home, ".cache/ms-playwright/chromium-1"))).toBe(
			true,
		);
		for (const p of paths) expect(existsSync(p)).toBe(true);
		expect(runCommand).not.toHaveBeenCalledWith(
			"pnpm",
			["store", "prune"],
			expect.anything(),
		);
		expect(storedLastRun()).toBeUndefined();
		const line = logs.find((l) => l.includes("would remove"));
		expect(line).toMatch(
			/would remove npm cache \(.* GB\), npx cache \(.* GB\), Playwright cache \(.* GB\), pnpm store prune/,
		);
		expectKeepIntact();
	});

	it("off does nothing at all", async () => {
		makeCaches();
		const paths = makeLeftovers();
		const cleanup = create({}, { CYRUS_CACHE_CLEANUP: "off" });
		await cleanup.start();
		clock += 30 * DAY;
		expect(await cleanup.check()).toBe("off");
		await vi.advanceTimersByTimeAsync(30 * DAY);
		for (const p of paths) expect(existsSync(p)).toBe(true);
		expect(existsSync(join(home, ".npm/_cacache"))).toBe(true);
		expect(storedLastRun()).toBeUndefined();
	});

	it("an unknown setting turns the cleanup off", async () => {
		makeCaches();
		const cleanup = create({}, { CYRUS_CACHE_CLEANUP: "yes please" });
		await cleanup.start();
		clock += 30 * DAY;
		expect(await cleanup.check()).toBe("off");
		expect(logs.some((l) => l.includes("unknown CYRUS_CACHE_CLEANUP"))).toBe(
			true,
		);
	});

	it("an error never escapes", async () => {
		makeCaches();
		const cleanup = create({
			isIdle: () => {
				throw new Error("boom");
			},
		});
		await cleanup.start();
		clock += 10 * MIN;
		await expect(cleanup.check()).resolves.toBe("busy");
	});
});
