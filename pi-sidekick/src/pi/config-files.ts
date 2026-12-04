import { readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * A read-only listing of pi's configuration folder. Only names and kinds are
 * read: the view must never load `auth.json` or anything under `secrets/`.
 */

export interface ConfigEntry {
	name: string;
	path: string;
	directory: boolean;
}

const IGNORED = new Set([".DS_Store"]);

/** Directories first, then files, each alphabetically. */
export function sortEntries(entries: ConfigEntry[]): ConfigEntry[] {
	return [...entries].sort((a, b) => {
		if (a.directory !== b.directory) return a.directory ? -1 : 1;
		return a.name.localeCompare(b.name);
	});
}

export async function listConfigDirectory(dir: string): Promise<ConfigEntry[]> {
	let dirents;
	try {
		dirents = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const entries: ConfigEntry[] = [];
	for (const dirent of dirents) {
		if (IGNORED.has(dirent.name)) continue;
		entries.push({
			name: dirent.name,
			path: join(dir, dirent.name),
			// Symlinked directories are shown as leaves so a cycle cannot recurse.
			directory: dirent.isDirectory(),
		});
	}
	return sortEntries(entries);
}
