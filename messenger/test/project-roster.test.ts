import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeSlug, projectKeyForCwd } from "../src/project.ts";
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
