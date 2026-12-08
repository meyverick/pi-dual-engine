import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Foreground personas `pi-team` reconciles into every trusted project. */
export const MANAGED_PERSONAS = ["lead"] as const;

export type ManagedPersona = (typeof MANAGED_PERSONAS)[number];

/** Retired managed skills removed when owned by a valid marker. */
export const RETIRED_MANAGED_SKILLS = [
  "team-coordination",
  "team-authoring",
  "team-staffing",
  "team-tasking",
] as const;

export type RetiredManagedSkill = (typeof RETIRED_MANAGED_SKILLS)[number];

/** Marker written inside each managed skill directory. */
export const MANAGED_MARKER_FILE = ".pi-team-managed.json";

export type ManagedMarker = {
  readonly schema: 2;
  readonly name: string;
  readonly version: string;
  readonly sourceHash: string;
};

export type StoredManagedMarker = {
  readonly schema: 1 | 2;
  readonly name: string;
  readonly version: string;
  readonly sourceHash: string;
};

export type ReconcileOutcome =
  | "created"
  | "updated"
  | "reset"
  | "unchanged"
  | "skipped-foreign"
  | "skipped-untrusted"
  | "skipped-missing-source";

export type PersonaReconcileResult = {
  readonly persona: ManagedPersona;
  readonly outcome: ReconcileOutcome;
};

export type RetiredSkillOutcome = "retired" | "skipped-foreign" | "absent" | "skipped-untrusted";

export type RetiredSkillResult = {
  readonly skill: RetiredManagedSkill;
  readonly outcome: RetiredSkillOutcome;
};

export type ReconcileResult = {
  readonly projectRoot: string;
  /** Root of the retired shared-skills directory (`.agents/skills`). */
  readonly skillsRoot: string;
  readonly personasRoot: string;
  readonly personaResults: readonly PersonaReconcileResult[];
  readonly retiredResults: readonly RetiredSkillResult[];
};

export type ReconcileOptions = {
  /** Session working directory; the repository root is derived from it. */
  readonly cwd: string;
  /** Project trust; untrusted projects receive no writes. */
  readonly trusted: boolean;
  /** Override the bundled persona source (tests, embedding). */
  readonly personasSourceRoot?: string;
  /** Override the installed package version (tests). */
  readonly version?: string;
  /** Warning sink; defaults to silence. */
  readonly warn?: (message: string) => void;
};

/**
 * Walk up from `moduleUrl` to the nearest directory containing `package.json`.
 * Works from `dist/index.js` and from `src/project-skills.ts`.
 */
export function resolvePackageRoot(moduleUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  while (true) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`pi-team: could not find package.json above ${fileURLToPath(moduleUrl)}`);
    }
    dir = parent;
  }
}

/** Canonical source of the managed persona suite. */
export function resolvePersonasSourceRoot(moduleUrl: string = import.meta.url): string {
  return join(resolvePackageRoot(moduleUrl), "resources", "personas");
}

export function readPackageVersion(packageRoot: string = resolvePackageRoot()): string {
  const raw = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version?: unknown };
  return typeof raw.version === "string" ? raw.version : "0.0.0";
}

/**
 * Nearest ancestor of `cwd` containing `.git` or `.agents`, falling back to `cwd`.
 * Matches Pi's skill discovery, which stops at the repository root.
 */
export function resolveProjectRoot(cwd: string): string {
  const start = resolve(cwd);
  let dir = start;
  while (true) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".agents"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

const IGNORED_BASENAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export type HashSkillTreeOptions = {
  /** Exclude the top-level ownership marker from the hash (on-disk comparison). */
  readonly excludeMarker?: boolean;
};

type TreeEntry =
  | { readonly rel: string; readonly kind: "file" }
  | { readonly rel: string; readonly kind: "dir" }
  | { readonly rel: string; readonly kind: "symlink"; readonly target: string }
  | { readonly rel: string; readonly kind: "other"; readonly tag: string };

function collectTreeEntries(root: string, base: string, out: TreeEntry[]): void {
  let dirents: import("node:fs").Dirent[] | undefined;
  try {
    dirents = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of dirents) {
    if (IGNORED_BASENAMES.has(entry.name)) {
      continue;
    }
    const full = join(root, entry.name);
    const rel = relative(base, full).split(sep).join("/");
    if (entry.isSymbolicLink()) {
      let target = "";
      try {
        target = readlinkSync(full);
      } catch {
        target = "";
      }
      out.push({ rel, kind: "symlink", target });
    } else if (entry.isDirectory()) {
      out.push({ rel, kind: "dir" });
      collectTreeEntries(full, base, out);
    } else if (entry.isFile()) {
      out.push({ rel, kind: "file" });
    } else {
      const tag = entry.isFIFO()
        ? "fifo"
        : entry.isSocket()
          ? "socket"
          : entry.isBlockDevice()
            ? "block"
            : entry.isCharacterDevice()
              ? "char"
              : "other";
      out.push({ rel, kind: "other", tag });
    }
  }
}

/**
 * Deterministic hash over every entry in a skill tree (hash v2).
 * Covers regular files (path and content), directories (path), symlinks
 * (path and link target, never followed), and any other entry type
 * (path and type tag). Operating-system metadata files are skipped at any
 * depth. Pass `excludeMarker` to skip the top-level ownership marker when
 * hashing a managed folder on disk.
 */
export function hashSkillTree(dir: string, options?: HashSkillTreeOptions): string {
  const entries: TreeEntry[] = [];
  collectTreeEntries(dir, dir, entries);
  const filtered = options?.excludeMarker
    ? entries.filter((entry) => entry.rel !== MANAGED_MARKER_FILE)
    : entries;
  filtered.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const entry of filtered) {
    if (entry.kind === "file") {
      hash.update("f\0");
      hash.update(entry.rel);
      hash.update("\0");
      hash.update(readFileSync(join(dir, entry.rel)));
      hash.update("\0");
    } else if (entry.kind === "dir") {
      hash.update("d\0");
      hash.update(entry.rel);
      hash.update("\0");
    } else if (entry.kind === "symlink") {
      hash.update("l\0");
      hash.update(entry.rel);
      hash.update("\0");
      hash.update(entry.target);
      hash.update("\0");
    } else {
      hash.update("o\0");
      hash.update(entry.rel);
      hash.update("\0");
      hash.update(entry.tag);
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

export function readManagedMarker(skillDir: string, expectedName: string): StoredManagedMarker | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(skillDir, MANAGED_MARKER_FILE), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.schema !== 1 && record.schema !== 2) return undefined;
  if (record.name !== expectedName) return undefined;
  if (typeof record.version !== "string" || typeof record.sourceHash !== "string") return undefined;
  return {
    schema: record.schema,
    name: expectedName,
    version: record.version,
    sourceHash: record.sourceHash,
  };
}

function replaceSkillDir(sourceDir: string, targetDir: string, marker: ManagedMarker): void {
  const parent = dirname(targetDir);
  mkdirSync(parent, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const name = basename(targetDir);
  const tempDir = join(parent, `.${name}.tmp-${suffix}`);
  const backupDir = join(parent, `.${name}.old-${suffix}`);

  rmSync(tempDir, { recursive: true, force: true });
  cpSync(sourceDir, tempDir, { recursive: true });
  writeFileSync(join(tempDir, MANAGED_MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);

  let backedUp = false;
  try {
    if (existsSync(targetDir)) {
      renameSync(targetDir, backupDir);
      backedUp = true;
    }
    renameSync(tempDir, targetDir);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    if (backedUp && !existsSync(targetDir)) renameSync(backupDir, targetDir);
    throw error;
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }
}

/**
 * Reconcile the managed persona suite into `./.agents/` of the project and retire
 * former shared skills. Owned directories are replaced wholesale; foreign
 * directories are never touched. Retired managed skills are removed only when
 * they carry a valid ownership marker.
 */
export function reconcileProjectSkills(options: ReconcileOptions): ReconcileResult {
  const projectRoot = resolveProjectRoot(options.cwd);
  const skillsRoot = join(projectRoot, ".agents", "skills");
  const personasRoot = join(projectRoot, ".agents");

  if (!options.trusted) {
    return {
      projectRoot,
      skillsRoot,
      personasRoot,
      personaResults: MANAGED_PERSONAS.map((persona) => ({
        persona,
        outcome: "skipped-untrusted" as const,
      })),
      retiredResults: RETIRED_MANAGED_SKILLS.map((skill) => ({
        skill,
        outcome: "skipped-untrusted" as const,
      })),
    };
  }

  const personasSourceRoot = options.personasSourceRoot ?? resolvePersonasSourceRoot();
  const version = options.version ?? readPackageVersion();
  const warn = options.warn ?? (() => {});
  const personaResults: PersonaReconcileResult[] = [];
  const retiredResults: RetiredSkillResult[] = [];

  for (const skill of RETIRED_MANAGED_SKILLS) {
    const targetDir = join(skillsRoot, skill);
    if (!existsSync(targetDir)) {
      retiredResults.push({ skill, outcome: "absent" });
      continue;
    }
    const marker = readManagedMarker(targetDir, skill);
    if (!marker) {
      retiredResults.push({ skill, outcome: "skipped-foreign" });
      continue;
    }
    rmSync(targetDir, { recursive: true, force: true });
    warn(`pi-team: removed retired managed ${skill}`);
    retiredResults.push({ skill, outcome: "retired" });
  }

  for (const persona of MANAGED_PERSONAS) {
    personaResults.push(reconcileOnePersonaDir(personasSourceRoot, personasRoot, persona, version, warn));
  }

  return { projectRoot, skillsRoot, personasRoot, personaResults, retiredResults };
}

function reconcileOnePersonaDir(
  personasSourceRoot: string,
  personasRoot: string,
  name: ManagedPersona,
  version: string,
  warn: (message: string) => void,
): PersonaReconcileResult {
  const sourceDir = join(personasSourceRoot, name);
  if (!existsSync(sourceDir)) {
    return { persona: name, outcome: "skipped-missing-source" };
  }
  const targetDir = join(personasRoot, name);
  const outcome = reconcileDirContent(sourceDir, targetDir, name, version, warn);
  return { persona: name, outcome };
}

function reconcileDirContent(
  sourceDir: string,
  targetDir: string,
  name: string,
  version: string,
  warn: (message: string) => void,
): ReconcileOutcome {
  const sourceHash = hashSkillTree(sourceDir);
  if (!existsSync(targetDir)) {
    replaceSkillDir(sourceDir, targetDir, { schema: 2, name, version, sourceHash });
    return "created";
  }
  const marker = readManagedMarker(targetDir, name);
  if (!marker) {
    warn(`pi-team: ${targetDir} exists without a ${MANAGED_MARKER_FILE} marker; leaving it untouched`);
    return "skipped-foreign";
  }
  const targetHash = hashSkillTree(targetDir, { excludeMarker: true });
  if (targetHash === sourceHash && marker.version === version && marker.schema === 2) {
    return "unchanged";
  }
  if (marker.schema === 1) {
    replaceSkillDir(sourceDir, targetDir, { schema: 2, name, version, sourceHash });
    return "updated";
  }
  if (targetHash !== marker.sourceHash) {
    replaceSkillDir(sourceDir, targetDir, { schema: 2, name, version, sourceHash });
    warn(`pi-team: reset managed ${name} (local edits discarded)`);
    return "reset";
  }
  replaceSkillDir(sourceDir, targetDir, { schema: 2, name, version, sourceHash });
  return "updated";
}
