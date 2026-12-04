import { readFile } from "node:fs/promises";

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
