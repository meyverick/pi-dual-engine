import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Reads the two pi settings files the sidebar needs. `packages` holds installed
 * package sources; `extensions` holds extension resources and builtin toggles.
 * Both are plain JSON owned by pi, so parsing is defensive.
 */

export type PiScope = "workspace" | "global";

export interface PiPackageEntry {
	source: string;
	scope: PiScope;
	/** `package` entries can be updated; `resource` entries are informational. */
	kind: "package" | "resource";
	version?: string;
}

export interface PiSettingsFile {
	packages: string[];
	resources: string[];
	sessionDir?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function stringEntries(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/** Returns undefined when the file is missing or cannot be parsed. */
export async function readSettingsFile(filePath: string): Promise<PiSettingsFile | undefined> {
	let parsed: Record<string, unknown> | undefined;
	try {
		parsed = asRecord(JSON.parse(await readFile(filePath, "utf8")));
	} catch {
		return undefined;
	}
	if (!parsed) return undefined;

	const sessionDir = typeof parsed.sessionDir === "string" && parsed.sessionDir.length > 0 ? parsed.sessionDir : undefined;
	return {
		packages: stringEntries(parsed.packages),
		resources: stringEntries(parsed.extensions),
		sessionDir,
	};
}

/** `npm:name@1.2.3` carries a version; other sources do not. */
export function packageVersion(source: string): string | undefined {
	if (!source.startsWith("npm:")) return undefined;
	const spec = source.slice(4);
	const separator = spec.lastIndexOf("@");
	if (separator <= 0) return undefined;
	const version = spec.slice(separator + 1).trim();
	return version.length > 0 ? version : undefined;
}

/** The package name of an npm source, without its version. */
export function npmPackageName(source: string): string | undefined {
	if (!source.startsWith("npm:")) return undefined;
	const spec = source.slice(4).trim();
	const separator = spec.lastIndexOf("@");
	const name = (separator > 0 ? spec.slice(0, separator) : spec).trim();
	return name.length > 0 ? name : undefined;
}

const PI_TEAM_PACKAGE = "@meyverick/pi-team";
const LOCAL_SOURCE = /^([./~]|[A-Za-z]:[\\/])/;

/** Expands `~` and resolves a relative package source against its settings file's folder. */
function resolveLocalSource(source: string, baseDir: string): string {
	const expanded =
		source === "~" || source.startsWith("~/") || source.startsWith("~\\")
			? join(homedir(), source.slice(1))
			: source;
	return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

export interface PackageSettingsDirs {
	/** Folder containing the global settings file. */
	global: string;
	/** Folder containing the workspace settings file, when the folder has one. */
	workspace?: string;
}

/**
 * Whether pi-team is installed: an npm source naming the package, or a local
 * path whose package.json names it. Reads are best effort and fail closed.
 */
export async function isPiTeamInstalled(
	entries: readonly PiPackageEntry[],
	dirs: PackageSettingsDirs,
): Promise<boolean> {
	for (const entry of entries) {
		if (npmPackageName(entry.source) === PI_TEAM_PACKAGE) return true;
		if (!LOCAL_SOURCE.test(entry.source)) continue;

		const baseDir = entry.scope === "workspace" ? dirs.workspace ?? dirs.global : dirs.global;
		try {
			const parsed = asRecord(
				JSON.parse(await readFile(join(resolveLocalSource(entry.source, baseDir), "package.json"), "utf8")),
			);
			if (parsed?.name === PI_TEAM_PACKAGE) return true;
		} catch {
			// Missing, unreadable or malformed: this entry is not evidence of pi-team.
		}
	}
	return false;
}

function toEntry(source: string, scope: PiScope, kind: PiPackageEntry["kind"]): PiPackageEntry {
	const version = packageVersion(source);
	return version === undefined ? { source, scope, kind } : { source, scope, kind, version };
}

/** Lists installed packages and extension resources for both scopes. */
export async function listPackages(paths: {
	globalSettings: string;
	workspaceSettings?: string;
}): Promise<PiPackageEntry[]> {
	const [globalSettings, workspaceSettings] = await Promise.all([
		readSettingsFile(paths.globalSettings),
		paths.workspaceSettings ? readSettingsFile(paths.workspaceSettings) : Promise.resolve(undefined),
	]);

	const entries: PiPackageEntry[] = [];
	for (const source of workspaceSettings?.packages ?? []) entries.push(toEntry(source, "workspace", "package"));
	for (const source of globalSettings?.packages ?? []) entries.push(toEntry(source, "global", "package"));
	for (const source of workspaceSettings?.resources ?? []) entries.push(toEntry(source, "workspace", "resource"));
	for (const source of globalSettings?.resources ?? []) entries.push(toEntry(source, "global", "resource"));
	return entries;
}
