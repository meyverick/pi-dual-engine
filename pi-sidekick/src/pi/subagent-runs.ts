import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

/**
 * Reads the background child runs `pi-subagents` records, so the Subagents
 * view can list them without calling pi. Only `status.json` files are read,
 * and never in full beyond the size cap: event logs and output files stay on
 * disk until the user opens one.
 */

/** status.json files larger than this are skipped, not read in full. */
export const MAX_STATUS_BYTES = 256 * 1024;

/** The view shows at most this many runs, newest first. */
export const MAX_RUNS = 100;

/** Run states reported by pi-subagents; anything else renders generically. */
export type ChildRunState =
	| "queued"
	| "running"
	| "complete"
	| "failed"
	| "partial"
	| "paused"
	| "stopped"
	| "rejected";

export interface ChildRun {
	runId: string;
	/** Parent session file path, as recorded by the run. */
	sessionFile: string;
	agent?: string;
	state: string;
	startedAt: number;
	endedAt?: number;
	currentTool?: string;
	pid?: number;
	parentRunId?: string;
	depth?: number;
	outputPath?: string;
	/** True when recorded as active but its process no longer exists. */
	stale: boolean;
	children: ChildRun[];
}

export interface RunGroup {
	/** Session file path shared by every run in the group. */
	sessionFile: string;
	runs: ChildRun[];
}

export type RunFileCache = Map<string, { mtimeMs: number; size: number; parsed: unknown | null }>;

export function createRunCache(): RunFileCache {
	return new Map();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Finds run roots: every `<tmp>/pi-subagents-<scope>/async-subagent-runs`
 * directory, plus the relocated root when PI_SUBAGENTS_TEMP_ROOT is set. On
 * macOS the per-user temp roots are swept too: GUI-launched hosts have no
 * TMPDIR, so os.tmpdir() falls back to /tmp while pi-subagents writes under
 * the launchd temp dir (/var/folders/.../T). Never reads pi-subagents'
 * private scope rule; only directory prefixes are matched.
 */
export interface FindRootsOptions {
	macTempRoot?: string | false;
}

export function findRunRoots(
	env: NodeJS.ProcessEnv = process.env,
	baseTmp: string = tmpdir(),
	options: FindRootsOptions = {},
): string[] {
	const roots: string[] = [];
	const override = env.PI_SUBAGENTS_TEMP_ROOT?.trim();
	if (override) {
		const candidate = join(override, "async-subagent-runs");
		if (isDirectory(candidate) && !roots.includes(candidate)) roots.push(candidate);
	}
	try {
		for (const entry of readdirSync(baseTmp)) {
			if (!entry.startsWith("pi-subagents-")) continue;
			const candidate = join(baseTmp, entry, "async-subagent-runs");
			if (isDirectory(candidate) && !roots.includes(candidate)) roots.push(candidate);
		}
	} catch {
		// Unreadable temp dir: fall through to the remaining sources.
	}
	if (process.platform === "darwin" && options.macTempRoot !== false) {
		for (const root of findDarwinTempRoots(options.macTempRoot)) {
			if (!roots.includes(root)) roots.push(root);
		}
	}
	return roots;
}

/**
 * Sweeps a /var/folders-style root for per-user temp dirs holding run roots.
 * fsRoot exists so tests can point it at a fixture tree.
 */
export function findDarwinTempRoots(fsRoot: string = "/var/folders"): string[] {
	const roots: string[] = [];
	let level1: string[];
	try {
		level1 = readdirSync(fsRoot);
	} catch {
		return roots;
	}
	for (const a of level1) {
		let level2: string[];
		try {
			level2 = readdirSync(join(fsRoot, a));
		} catch {
			continue;
		}
		for (const b of level2) {
			const temp = join(fsRoot, a, b, "T");
			let entries: string[];
			try {
				entries = readdirSync(temp);
			} catch {
				continue;
			}
		for (const entry of entries) {
			if (!entry.startsWith("pi-subagents-")) continue;
			const candidate = join(temp, entry, "async-subagent-runs");
			if (isDirectory(candidate) && !roots.includes(candidate)) roots.push(candidate);
		}
	}
}
	return roots;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function readStatusFile(
	filePath: string,
	cache: RunFileCache,
	maxBytes: number = MAX_STATUS_BYTES,
): unknown | null | undefined {
	let size = 0;
	let mtimeMs = 0;
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) return undefined;
		size = stat.size;
		mtimeMs = stat.mtimeMs;
	} catch {
		return undefined;
	}
	if (size > maxBytes) return undefined;
	const cached = cache.get(filePath);
	if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.parsed;
	let parsed: unknown | null = null;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		parsed = null;
	}
	cache.set(filePath, { mtimeMs, size, parsed });
	return parsed;
}

/** A recorded pid counts as alive unless the OS says the process is gone. */
export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ESRCH") {
			return false;
		}
		return true;
	}
}

function toChildRun(status: unknown): ChildRun | null {
	if (!isRecord(status)) return null;
	const runId = asString(status.runId);
	const sessionFile = asString(status.sessionId);
	const startedAt = asNumber(status.startedAt);
	if (!runId || !sessionFile || startedAt === undefined) return null;
	const state = asString(status.state) ?? "unknown";
	const steps = Array.isArray(status.steps) ? status.steps : [];
	const firstStep = steps.length > 0 && isRecord(steps[0]) ? steps[0] : undefined;
	const pid = asNumber(status.pid);
	const active = state === "queued" || state === "running";
	return {
		runId,
		sessionFile,
		agent: (firstStep && asString(firstStep.agent)) || undefined,
		state,
		startedAt,
		endedAt: asNumber(status.endedAt),
		currentTool: asString(status.currentTool),
		pid,
		parentRunId: asString(status.parentRunId),
		depth: asNumber(status.depth),
		outputPath: asString(status.outputFile),
		stale: active && pid !== undefined && !isPidAlive(pid),
		children: [],
	};
}

/**
 * Reads every run recorded under the given roots. Unreadable, unparseable and
 * oversized files are skipped; unknown fields are ignored.
 */
export function discoverRuns(roots: string[], cache: RunFileCache = createRunCache()): ChildRun[] {
	const runs: ChildRun[] = [];
	for (const root of roots) {
		let entries: string[] = [];
		try {
			entries = readdirSync(root);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const parsed = readStatusFile(join(root, entry, "status.json"), cache);
			if (parsed === undefined || parsed === null) continue;
			const run = toChildRun(parsed);
			if (run) runs.push(run);
		}
	}
	return runs;
}

/**
 * Keeps runs whose session file sits in one of the given session directories,
 * orders newest first, caps at MAX_RUNS, groups by session file and nests
 * children under the recorded parent run. Runs whose parent is absent sit at
 * session level.
 */
export function buildModel(runs: ChildRun[], sessionDirs: string[]): RunGroup[] {
	const dirs = new Set(sessionDirs);
	const kept = runs
		.filter((run) => dirs.has(dirname(run.sessionFile)))
		.slice()
		.sort((a, b) => b.startedAt - a.startedAt)
		.slice(0, MAX_RUNS);
	const byId = new Map(kept.map((run) => [run.runId, { ...run, children: [] as ChildRun[] }]));
	const groups = new Map<string, ChildRun[]>();
	for (const run of byId.values()) {
		const parent = run.parentRunId !== undefined ? byId.get(run.parentRunId) : undefined;
		if (parent) {
			parent.children.push(run);
		} else {
			const list = groups.get(run.sessionFile) ?? [];
			list.push(run);
			groups.set(run.sessionFile, list);
		}
	}
	return [...groups.entries()]
		.map(([sessionFile, groupRuns]) => ({ sessionFile, runs: groupRuns }))
		.sort((a, b) => b.runs[0].startedAt - a.runs[0].startedAt);
}

export function runRootsFor(env: NodeJS.ProcessEnv = process.env): string[] {
	return findRunRoots(env);
}
