import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function resolveMessengerHome(override?: string): string {
  return override ?? process.env.PI_MESSENGER_HOME ?? join(homedir(), ".pi", "agent", "messenger");
}

/**
 * Canonicalize the starting directory so symlink aliases share one project scope
 * while parent and child directories stay strictly isolated.
 */
export function canonicalizeCwd(cwd: string): string {
  const absolute = resolve(cwd);
  try {
    return realpathSync.native(absolute);
  } catch {
    try {
      return realpathSync(absolute);
    } catch {
      return absolute;
    }
  }
}

export function projectKeyForCwd(cwd: string): {
  readonly canonicalCwd: string;
  readonly projectKey: string;
} {
  const canonicalCwd = canonicalizeCwd(cwd);
  const projectKey = createHash("sha256").update(canonicalCwd, "utf8").digest("hex").slice(0, 32);
  return { canonicalCwd, projectKey };
}

/**
 * Normalize an arbitrary name or topic into a lowercase slug.
 * Returns `undefined` when no alphanumeric characters remain.
 */
export function normalizeSlug(input: string, maxLength = 64): string | undefined {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, maxLength)
    .replace(/[-_]+$/g, "");
  if (!normalized || !SLUG_PATTERN.test(normalized)) return undefined;
  return normalized;
}

export function isValidSlug(input: string): boolean {
  return SLUG_PATTERN.test(input);
}
