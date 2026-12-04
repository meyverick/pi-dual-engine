import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Filesystem locations pi uses, mirrored so the extension can find sessions and
 * packages without importing pi. Every rule here is a copy of pi's own; when pi
 * changes one, this module is the only place to follow.
 */

function expandTilde(value: string, home: string): string {
	if (value === "~") return home;
	if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
	return value;
}

function stripTrailingSeparators(value: string): string {
	const trimmed = value.replace(/[/\\]+$/, "");
	return trimmed.length === 0 ? value : trimmed;
}

/** Mirrors pi's encoding of a workspace path into its session folder name. */
export function encodeWorkspaceFolder(cwd: string): string {
	const withoutRoot = stripTrailingSeparators(cwd).replace(/^[/\\]/, "");
	return `--${withoutRoot.replace(/[/\\:]/g, "-")}--`;
}

/** The agent directory holding settings, packages and sessions. */
export function getAgentDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const override = env.PI_CODING_AGENT_DIR;
	return override ? expandTilde(override, home) : join(home, ".pi", "agent");
}

export function getGlobalSettingsPath(agentDir: string): string {
	return join(agentDir, "settings.json");
}

export function getWorkspaceSettingsPath(folder: string): string {
	return join(folder, ".pi", "settings.json");
}

export interface SessionDirInput {
	cwd: string;
	env?: NodeJS.ProcessEnv;
	home?: string;
	/** Value of the `sessionDir` key in the global settings, when present. */
	settingsSessionDir?: string;
}

/**
 * Where this workspace's sessions live. A session-directory override (env or
 * settings) replaces the whole default directory; only the default form is
 * scoped per workspace by an encoded folder name.
 */
export function getWorkspaceSessionDir(input: SessionDirInput): string {
	const env = input.env ?? process.env;
	const home = input.home ?? homedir();
	const envDir = env.PI_CODING_AGENT_SESSION_DIR;
	if (envDir) return expandTilde(envDir, home);
	if (input.settingsSessionDir) return expandTilde(input.settingsSessionDir, home);
	return join(getAgentDir(env, home), "sessions", encodeWorkspaceFolder(input.cwd));
}
