import type { PiScope } from "./settings";

/**
 * Exact argument vectors for the pi CLI. pi's `update` accepts a source but no
 * scope flag; only `remove` and `install` take `-l`.
 */

export function updateArgs(source: string): string[] {
	return ["update", source];
}

export function removeArgs(source: string, scope: PiScope): string[] {
	return scope === "workspace" ? ["remove", source, "-l"] : ["remove", source];
}

export function installArgs(source: string, scope: PiScope): string[] {
	return scope === "workspace" ? ["install", source, "-l"] : ["install", source];
}

const PREFIXED_SOURCE = /^(npm|git):/i;
const URL_OR_SSH = /^(https?:\/\/|ssh:\/\/|git@)/i;
const LOCAL_PATH = /^([./~]|[A-Za-z]:[\\/])/;

/**
 * Accepts what a user actually pastes: a whole `pi install …` command, an
 * already-prefixed source, a git URL or local path, or a bare npm package name.
 * Only the last form is rewritten, and only to `npm:<name>`.
 */
export function normalizeInstallSource(raw: string): string | undefined {
	const unquote = (value: string): string => value.trim().replace(/^["']|["']$/g, "").trim();
	let value = unquote(raw);
	value = unquote(value.replace(/^pi\s+install\b\s*/i, ""));
	value = value.replace(/\s+(?:-l|--local)\s*$/i, "").trim();
	if (!value) return undefined;
	if (PREFIXED_SOURCE.test(value) || URL_OR_SSH.test(value) || LOCAL_PATH.test(value)) return value;
	return `npm:${value}`;
}

export function sessionArgs(sessionFile?: string, options: { lead?: boolean } = {}): string[] {
	const args = sessionFile ? ["--session", sessionFile] : [];
	if (options.lead) args.push("--lead");
	return args;
}
