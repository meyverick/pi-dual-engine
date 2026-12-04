import { createHash } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function resolveMessengerHome(canonicalCwd: string, override?: string): string {
  return override ?? process.env.PI_MESSENGER_HOME ?? join(canonicalCwd, ".pi", "messenger");
}

/**
 * Create the project-local messenger state directory (owner-only where supported)
 * and place a self-ignoring `.gitignore` inside it. Never touches files outside `dir`.
 * Idempotent: safe to call on every startup.
 */
export function ensureStateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  const ignoreFile = join(dir, ".gitignore");
  try {
    const fd = openSync(ignoreFile, "wx", 0o600);
    try {
      writeFileSync(fd, "*\n", "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return dir;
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
