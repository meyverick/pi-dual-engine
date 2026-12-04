import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalizeCwd,
  ensureStateDir,
  normalizeSlug,
  projectKeyForCwd,
  resolveMessengerHome,
} from "../src/project.ts";
import { discoverRosterSlugs } from "../src/roster.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-messenger-proj-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("project scoping and slug normalization", () => {
  test("symlink aliases resolve to identical project key", () => {
    const root = makeTempDir();
    const realProject = join(root, "real-app");
    const linkProject = join(root, "link-app");
    mkdirSync(realProject, { recursive: true });
    symlinkSync(realProject, linkProject);

    const a = projectKeyForCwd(realProject);
    const b = projectKeyForCwd(linkProject);
    expect(a.canonicalCwd).toBe(b.canonicalCwd);
    expect(a.projectKey).toBe(b.projectKey);
  });

  test("parent and child directories remain strictly isolated", () => {
    const root = makeTempDir();
    const parent = join(root, "app");
    const child = join(parent, "frontend");
    mkdirSync(child, { recursive: true });

    const a = projectKeyForCwd(parent);
    const b = projectKeyForCwd(child);
    expect(a.projectKey).not.toBe(b.projectKey);
  });

  test("normalizes topic and agent slugs", () => {
    expect(normalizeSlug("UI Offset Issue!")).toBe("ui-offset-issue");
    expect(normalizeSlug("  Backend_API  ")).toBe("backend_api");
    expect(normalizeSlug("---")).toBeUndefined();
  });
});

describe("read-only offline roster discovery", () => {
  test("discovers directories containing AGENTS.md and ignores others without mutating .agents", () => {
    const project = makeTempDir();
    const agentsDir = join(project, ".agents");
    mkdirSync(join(agentsDir, "qa"), { recursive: true });
    mkdirSync(join(agentsDir, "backend"), { recursive: true });
    mkdirSync(join(agentsDir, "skills"), { recursive: true });
    mkdirSync(join(agentsDir, "Invalid Name"), { recursive: true });

    writeFileSync(join(agentsDir, "qa", "AGENTS.md"), "# QA Persona\n", "utf8");
    writeFileSync(join(agentsDir, "backend", "AGENTS.md"), "# Backend Persona\n", "utf8");
    writeFileSync(join(agentsDir, "Invalid Name", "AGENTS.md"), "# Ignored\n", "utf8");

    const slugs = discoverRosterSlugs(project);
    expect(slugs).toEqual(["backend", "qa"]);
    expect(readdirSync(join(agentsDir, "qa"))).toEqual(["AGENTS.md"]);
    expect(readdirSync(join(agentsDir, "skills"))).toEqual([]);
  });
});

describe("project-local messenger home", () => {
  test("defaults to <cwd>/.pi/messenger", () => {
    const prev = process.env.PI_MESSENGER_HOME;
    delete process.env.PI_MESSENGER_HOME;
    try {
      const cwd = canonicalizeCwd(makeTempDir());
      expect(resolveMessengerHome(cwd)).toBe(join(cwd, ".pi", "messenger"));
    } finally {
      if (prev === undefined) delete process.env.PI_MESSENGER_HOME;
      else process.env.PI_MESSENGER_HOME = prev;
    }
  });

  test("PI_MESSENGER_HOME overrides the default and explicit override wins", () => {
    const cwd = canonicalizeCwd(makeTempDir());
    const prev = process.env.PI_MESSENGER_HOME;
    try {
      process.env.PI_MESSENGER_HOME = join("env", "override");
      expect(resolveMessengerHome(cwd)).toBe(join("env", "override"));
      expect(resolveMessengerHome(cwd, join("explicit", "home"))).toBe(join("explicit", "home"));
    } finally {
      if (prev === undefined) delete process.env.PI_MESSENGER_HOME;
      else process.env.PI_MESSENGER_HOME = prev;
    }
  });

  test("ensureStateDir creates an owner-only self-ignoring directory", () => {
    if (process.platform === "win32") return;
    const dir = join(makeTempDir(), ".pi", "messenger");
    ensureStateDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
  });

  test("ensureStateDir leaves an existing .gitignore byte-identical", () => {
    const dir = join(makeTempDir(), ".pi", "messenger");
    ensureStateDir(dir);
    writeFileSync(join(dir, ".gitignore"), "# custom\n!important\n", "utf8");
    ensureStateDir(dir);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("# custom\n!important\n");
  });

  test("ensureStateDir never touches the project root .gitignore", () => {
    const project = makeTempDir();
    writeFileSync(join(project, ".gitignore"), "dist/\n", "utf8");
    ensureStateDir(join(project, ".pi", "messenger"));
    expect(readFileSync(join(project, ".gitignore"), "utf8")).toBe("dist/\n");
  });

  test("messenger state is invisible to git status", () => {
    const project = makeTempDir();
    try {
      execFileSync("git", ["init", "-q", project]);
    } catch {
      return;
    }
    ensureStateDir(join(project, ".pi", "messenger"));
    writeFileSync(join(project, ".pi", "messenger", "daemon.json"), "{}", "utf8");
    const porcelain = execFileSync("git", ["-C", project, "status", "--porcelain"], {
      encoding: "utf8",
    });
    expect(porcelain).toBe("");
  });
});

describe("state directory properties", () => {
  test("ensureStateDir is idempotent", () => {
    const dir = join(makeTempDir(), ".pi", "messenger");
    ensureStateDir(dir);
    const before = readdirSync(dir).sort();
    ensureStateDir(ensureStateDir(dir));
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
  });

  test("symlink alias resolves to the same state directory", () => {
    const root = makeTempDir();
    const realProject = join(root, "real-app");
    const linkProject = join(root, "link-app");
    mkdirSync(realProject, { recursive: true });
    symlinkSync(realProject, linkProject);
    expect(resolveMessengerHome(canonicalizeCwd(linkProject))).toBe(
      resolveMessengerHome(canonicalizeCwd(realProject)),
    );
  });
});
