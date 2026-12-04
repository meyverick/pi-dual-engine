import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Read-only probes must never hold a view open. */
export const PROBE_TIMEOUT_MS = 5_000;
/** Installs and updates talk to npm and can legitimately take minutes. */
export const MUTATING_TIMEOUT_MS = 600_000;
const STREAM_LIMIT = 1024 * 1024;

export class PiExecutableNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PiExecutableNotFoundError";
	}
}

export interface ExecutableDeps {
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	exists: (candidate: string) => Promise<boolean>;
	runShell: (file: string, args: string[]) => Promise<string>;
	/** Injectable so a negative-cache window can be tested without waiting. */
	now?: () => number;
}

export function defaultDeps(): ExecutableDeps {
	return {
		env: process.env,
		platform: process.platform,
		exists: async (candidate) => {
			try {
				await access(candidate, constants.X_OK);
				return true;
			} catch {
				return false;
			}
		},
		runShell: async (file, args) => {
			const stdout = await execFileAsync(file, args, { timeout: PROBE_TIMEOUT_MS });
			return String(stdout);
		},
		now: () => Date.now(),
	};
}

/**
 * Scans a PATH value for an executable, honouring the platform separator.
 * Candidates are probed one at a time in PATH order and the scan stops at the
 * first match, so the earliest directory wins and a hit near the front costs
 * one probe instead of one per entry.
 */
export async function findOnPath(
	name: string,
	pathValue: string | undefined,
	exists: (candidate: string) => Promise<boolean>,
	platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
	if (!pathValue) return undefined;
	const extensions = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

	const candidates: string[] = [];
	for (const directory of pathValue.split(delimiter)) {
		if (!directory) continue;
		for (const extension of extensions) {
			candidates.push(join(directory, `${name}${extension}`));
		}
	}

	for (const candidate of candidates) {
		if (await exists(candidate)) return candidate;
	}
	return undefined;
}

function shellProbe(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): { file: string; args: string[] } {
	if (platform === "win32") return { file: "cmd.exe", args: ["/c", "where", "pi"] };
	const shell = platform === "darwin" ? "/bin/zsh" : env.SHELL || "/bin/bash";
	return { file: shell, args: ["-lic", "command -v pi"] };
}

function firstLine(output: string): string | undefined {
	const line = output
		.split(/\r?\n/)
		.map((entry) => entry.trim())
		.find((entry) => entry.length > 0);
	return line;
}

/**
 * Resolves the pi executable once per window. The login-shell probe costs
 * seconds, so a success is cached and reused; a failure is not cached, so
 * installing pi later recovers without reloading the window. Concurrent calls
 * share one probe, and a probe that lands after `invalidate()` is discarded.
 */
/** A failed lookup costs a login-shell spawn; do not repeat it immediately. */
const NOT_FOUND_TTL_MS = 5_000;

export class PiExecutableResolver {
	private cached: string | undefined;
	private inFlight: Promise<string> | undefined;
	private inFlightKey: string | undefined;
	private failed: { at: number; error: Error } | undefined;
	private generation = 0;

	constructor(private readonly deps: ExecutableDeps = defaultDeps()) {}

	invalidate(): void {
		this.cached = undefined;
		this.failed = undefined;
		this.inFlight = undefined;
		this.inFlightKey = undefined;
		this.generation += 1;
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	async resolve(configuredPath: string): Promise<string> {
		if (this.cached) return this.cached;
		if (this.failed && this.now() - this.failed.at < NOT_FOUND_TTL_MS) throw this.failed.error;

		const key = configuredPath.trim();
		if (this.inFlight && this.inFlightKey === key) return this.inFlight;

		const generation = this.generation;
		let attempt: Promise<string> | undefined;
		attempt = this.resolveUncached(key)
			.then((found) => {
				// A setting change during a slow login-shell probe must win.
				if (generation === this.generation) {
					this.cached = found;
					this.failed = undefined;
				}
				return found;
			})
			.catch((error: unknown) => {
				if (generation === this.generation && error instanceof PiExecutableNotFoundError) {
					this.failed = { at: this.now(), error };
				}
				throw error;
			})
			.finally(() => {
				if (this.inFlight === attempt) {
					this.inFlight = undefined;
					this.inFlightKey = undefined;
				}
			});

		this.inFlight = attempt;
		this.inFlightKey = key;
		return attempt;
	}

	private async resolveUncached(configured: string): Promise<string> {
		if (configured.length > 0 && (await this.deps.exists(configured))) {
			return configured;
		}

		const onPath = await findOnPath("pi", this.deps.env.PATH, this.deps.exists, this.deps.platform);
		if (onPath) return onPath;

		const probe = shellProbe(this.deps.platform, this.deps.env);
		let probed: string | undefined;
		try {
			probed = firstLine(await this.deps.runShell(probe.file, probe.args));
		} catch {
			probed = undefined;
		}
		if (probed && (await this.deps.exists(probed))) return probed;

		const attempted = configured.length > 0 ? `Configured path: ${configured}. ` : "";
		throw new PiExecutableNotFoundError(
			`Could not find the pi executable. ${attempted}Set "pi.executablePath" to its location, or make sure pi is on your PATH.`,
		);
	}
}

/** Structural form of vscode.CancellationToken, so this module stays UI-free. */
export interface CancellationLike {
	readonly isCancellationRequested: boolean;
	onCancellationRequested(listener: () => void): { dispose(): void };
}

/** How long a terminated process group gets before it is killed outright. */
const KILL_GRACE_MS = 2_000;

function signalTree(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
	try {
		// The child leads its own group (detached), so the signal reaches npm too.
		if (process.platform === "win32") child.kill(signal);
		else process.kill(-pid, signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			// Already gone.
		}
	}
}

function killProcessTree(child: ChildProcess): void {
	const pid = child.pid;
	if (pid === undefined) return;
	signalTree(child, pid, "SIGTERM");
	// A wedged npm can ignore SIGTERM; the caller has already given up on it.
	setTimeout(() => signalTree(child, pid, "SIGKILL"), KILL_GRACE_MS).unref();
}

function collector() {
	const chunks: Buffer[] = [];
	let bytes = 0;
	return {
		push(chunk: Buffer): void {
			if (bytes >= STREAM_LIMIT) return;
			const room = STREAM_LIMIT - bytes;
			const slice = chunk.length <= room ? chunk : chunk.subarray(0, room);
			chunks.push(slice);
			bytes += slice.length;
		},
		text(): string {
			return Buffer.concat(chunks, bytes).toString("utf8");
		},
	};
}

/**
 * Runs pi without a shell, rejecting with pi's own stderr on a non-zero exit or
 * after `timeoutMs`. Output is accumulated as buffers and decoded once, so a
 * thousand chunks do not allocate a thousand growing strings.
 */
export function runPi(
	executable: string,
	args: string[],
	cwd?: string,
	timeoutMs: number = MUTATING_TIMEOUT_MS,
	cancel?: CancellationLike,
): Promise<string> {
	const label = `pi ${args[0] ?? ""}`;
	return new Promise((resolve, reject) => {
		if (cancel?.isCancellationRequested) {
			reject(new Error(`${label} was cancelled`));
			return;
		}

		const child = spawn(executable, args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		const stdout = collector();
		const stderr = collector();
		let settled = false;
		let subscription: { dispose(): void } | undefined;
		let timer: NodeJS.Timeout | undefined;

		const finish = (action: () => void): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			subscription?.dispose();
			action();
		};

		subscription = cancel?.onCancellationRequested(() => {
			finish(() => {
				killProcessTree(child);
				reject(new Error(`${label} was cancelled`));
			});
		});

		timer = setTimeout(() => {
			finish(() => {
				killProcessTree(child);
				const budget = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
				reject(new Error(`${label} timed out after ${budget}`));
			});
		}, timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.on("error", (error) => finish(() => reject(error)));
		child.on("close", (code) => {
			finish(() => {
				if (code === 0) {
					resolve(stdout.text());
					return;
				}
				reject(new Error(stderr.text().trim() || `pi exited with code ${code ?? "unknown"}`));
			});
		});
	});
}
