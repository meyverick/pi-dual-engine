import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PiPackageEntry, PiScope } from "./settings";

/**
 * Update detection. pi records no update state of its own, so the extension
 * compares the installed version with the registry's `latest` tag. Everything
 * here is pure or takes its I/O as a parameter, so the network and the disk stay
 * at the edges.
 */

export interface UpdateInfo {
	installed: string;
	latest: string;
}

export type FetchLatest = (packageName: string) => Promise<string | undefined>;

const SEMVER = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parse(version: string): { parts: number[]; prerelease: string | undefined } | undefined {
	const match = SEMVER.exec(version.trim());
	if (!match) return undefined;
	return {
		parts: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
		prerelease: match[4],
	};
}

function comparePrerelease(a: string, b: string): number {
	const left = a.split(".");
	const right = b.split(".");
	const length = Math.max(left.length, right.length);

	for (let index = 0; index < length; index += 1) {
		const l = left[index];
		const r = right[index];
		// SemVer 2.0.0 §11.4: a set with fewer identifiers has lower precedence.
		if (l === undefined) return -1;
		if (r === undefined) return 1;

		const lNumeric = /^\d+$/.test(l);
		const rNumeric = /^\d+$/.test(r);
		if (lNumeric && rNumeric) {
			const difference = Number(l) - Number(r);
			if (difference !== 0) return difference < 0 ? -1 : 1;
			continue;
		}
		if (lNumeric) return -1;
		if (rNumeric) return 1;
		if (l !== r) return l < r ? -1 : 1;
	}
	return 0;
}

/** Negative when `a` is older than `b`. A release outranks its prereleases. */
export function compareVersions(a: string, b: string): number {
	const left = parse(a);
	const right = parse(b);
	if (!left || !right) return 0;

	for (let index = 0; index < 3; index += 1) {
		const difference = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
		if (difference !== 0) return difference;
	}

	if (left.prerelease === right.prerelease) return 0;
	if (left.prerelease === undefined) return 1;
	if (right.prerelease === undefined) return -1;
	return comparePrerelease(left.prerelease, right.prerelease);
}

/** `npm:@scope/name@1.2.3` -> `@scope/name`; other sources have no registry entry. */
export function npmNameOf(source: string): string | undefined {
	if (!source.startsWith("npm:")) return undefined;
	const spec = source.slice(4);
	if (spec.startsWith("@")) {
		const slash = spec.indexOf("/");
		if (slash === -1) return undefined;
		const at = spec.indexOf("@", slash);
		return at === -1 ? spec : spec.slice(0, at);
	}
	const at = spec.indexOf("@");
	return at === -1 ? spec : spec.slice(0, at);
}

export function parseInstalledVersion(manifest: unknown): string | undefined {
	if (typeof manifest !== "object" || manifest === null) return undefined;
	const version = (manifest as { version?: unknown }).version;
	return typeof version === "string" && version.length > 0 ? version : undefined;
}

/** Where pi keeps a package's manifest after installing it. */
export function installedManifestPath(entry: PiPackageEntry, roots: { agentDir: string; cwd?: string }): string | undefined {
	const name = npmNameOf(entry.source);
	if (!name) return undefined;
	let root: string | undefined;
	if (entry.scope !== "workspace") {
		root = join(roots.agentDir, "npm");
	} else if (roots.cwd) {
		root = join(roots.cwd, ".pi", "npm");
	}
	if (!root) return undefined;
	return join(root, "node_modules", name, "package.json");
}

export async function readInstalledVersion(path: string): Promise<string | undefined> {
	try {
		return parseInstalledVersion(JSON.parse(await readFile(path, "utf8")));
	} catch {
		return undefined;
	}
}

export function registryPackageUrl(packageName: string): string {
	return `https://registry.npmjs.org/${packageName.startsWith("@") ? packageName.replace("/", "%2F") : packageName}/latest`;
}

/** What the registry said last time, so the next request can be conditional. */
export interface RegistryValidator {
	etag: string;
	version: string;
}

export interface ValidatorStore {
	get(packageName: string): RegistryValidator | undefined;
	set(packageName: string, validator: RegistryValidator): void;
}

/** Just enough of vscode.Memento to persist validators without importing the API. */
export interface ValidatorMemento {
	get<T>(key: string): T | undefined;
	update(key: string, value: Record<string, RegistryValidator>): void;
}

type FetchLike = (
	url: string,
	init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{
	ok: boolean;
	status?: number;
	headers?: { get(name: string): string | null };
	json(): Promise<unknown>;
	body?: { cancel?(): Promise<void> } | null;
}>;

/**
 * Reads the registry's `latest` tag, returning undefined on any failure. The
 * abbreviated metadata type keeps the response to the fields this needs. A
 * stored validator makes the next request conditional: a 304 keeps the version
 * already known instead of downloading the manifest again.
 */
export function createRegistryFetcher(
	fetchImpl: FetchLike,
	validators?: ValidatorStore,
	timeoutMs = 5000,
): FetchLatest {
	return async (packageName) => {
		const known = validators?.get(packageName);
		const headers: Record<string, string> = { Accept: "application/vnd.npm.install-v1+json" };
		if (known) headers["If-None-Match"] = known.etag;

		try {
			const response = await fetchImpl(registryPackageUrl(packageName), {
				signal: AbortSignal.timeout(timeoutMs),
				headers,
			});
			if (response.status === 304) {
				await response.body?.cancel?.();
				return known?.version;
			}
			if (!response.ok) {
				// Nothing will read this body; release the socket.
				await response.body?.cancel?.();
				return undefined;
			}
			const body = await response.json();
			const version = parseInstalledVersion(body);
			const etag = response.headers?.get("etag");
			if (version && etag && validators) validators.set(packageName, { etag, version });
			return version;
		} catch {
			return undefined;
		}
	};
}

const VALIDATORS_KEY = "pi.registryValidators";

/** Persists registry validators in the extension's global storage, across windows. */
export function mementoValidators(memento: ValidatorMemento): ValidatorStore {
	let cache = { ...(memento.get<Record<string, RegistryValidator>>(VALIDATORS_KEY) ?? {}) };
	return {
		get: (packageName) => cache[packageName],
		set: (packageName, validator) => {
			cache = { ...cache, [packageName]: validator };
			void memento.update(VALIDATORS_KEY, cache);
		},
	};
}

/** First version-looking token of `pi --version`. */
export function parseVersionOutput(output: string): string | undefined {
	const match = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(output);
	return match?.[0];
}

const REGISTRY_CONCURRENCY = 6;

/** Runs `task` over `items` with at most `limit` tasks in flight. */
async function forEachLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const item = items[next];
			next += 1;
			await task(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Only packages with a newer version in the registry are reported. */
export async function findUpdates(
	entries: readonly PiPackageEntry[],
	options: {
		agentDir: string;
		cwd?: string;
		fetchLatest: FetchLatest;
		readVersion?: (path: string) => Promise<string | undefined>;
	},
): Promise<Map<string, UpdateInfo>> {
	const readVersion = options.readVersion ?? readInstalledVersion;
	const updates = new Map<string, UpdateInfo>();

	// A package installed in both scopes is one registry question.
	const lookups = new Map<string, Promise<string | undefined>>();
	const fetchOnce = (name: string): Promise<string | undefined> => {
		const pending = lookups.get(name);
		if (pending) return pending;
		const created = options.fetchLatest(name);
		lookups.set(name, created);
		return created;
	};

	const candidates: { entry: PiPackageEntry; name: string; manifest: string }[] = [];
	for (const entry of entries) {
		if (entry.kind !== "package") continue;
		const name = npmNameOf(entry.source);
		if (!name) continue;
		const manifest = installedManifestPath(entry, { agentDir: options.agentDir, cwd: options.cwd });
		if (!manifest) continue;
		candidates.push({ entry, name, manifest });
	}

	await forEachLimited(candidates, REGISTRY_CONCURRENCY, async ({ entry, name, manifest }) => {
		const installed = await readVersion(manifest);
		if (!installed) return;

		const latest = await fetchOnce(name);
		if (!latest) return;
		if (compareVersions(installed, latest) >= 0) return;

		updates.set(updateKey(entry.scope, entry.source), { installed, latest });
	});

	return updates;
}

export function updateKey(scope: PiScope, source: string): string {
	return `${scope}:${source}`;
}
