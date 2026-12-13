import { spawn } from "node:child_process";
import type {
	SpawnedProcess,
	SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { buildCgroupSpawnCommand, type ILogger } from "cyrus-core";

/**
 * `spawnClaudeCodeProcess` that starts Claude Code inside the session's
 * memory group (cgroup v2). It mirrors the SDK's own local spawn (same
 * command, args, cwd, env, abort signal and piped stdin/stdout) and only
 * puts a tiny `sh` step in front that writes its pid into `procsFile` and
 * then `exec`s Claude Code — so the pid, signals and exit code are Claude's.
 *
 * stderr is drained so a chatty child can never block on a full pipe; it is
 * logged at debug level (the SDK only shows it in debug mode as well).
 */
export function createCgroupSpawn(
	procsFile: string,
	logger: ILogger,
): (options: SpawnOptions) => SpawnedProcess {
	return (options: SpawnOptions): SpawnedProcess => {
		const wrapped = buildCgroupSpawnCommand(
			procsFile,
			options.command,
			options.args,
		);
		const child = spawn(wrapped.command, wrapped.args, {
			cwd: options.cwd,
			env: options.env,
			signal: options.signal,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			if (text.includes("could not join session memory group")) {
				logger.warn(text.trim());
			} else {
				logger.debug(`[claude stderr] ${text.trimEnd()}`);
			}
		});
		child.stderr?.on("error", () => {});
		return child as unknown as SpawnedProcess;
	};
}
