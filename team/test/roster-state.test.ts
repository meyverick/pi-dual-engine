import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverAgentSkillSummaries,
  discoverProjectAgents,
  isValidAgentSlug,
  resolveAgentPersona,
  resolveAgentResult,
  scanTeamRoster,
} from "../src/roster.ts";
import { TEAM_AGENT_ENTRY_TYPE, resolveTargetSlug } from "../src/state.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-team-roster-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("roster discovery, frontmatter validation, and path containment", () => {
  test("discovers valid agents sorted, extracts skill summaries, and ignores invalid dirs", () => {
    const cwd = makeTempDir();
    const agentsDir = join(cwd, ".agents");
    mkdirSync(join(agentsDir, "frontend"), { recursive: true });
    mkdirSync(join(agentsDir, "backend", "skills", "db-migrate"), { recursive: true });
    mkdirSync(join(agentsDir, "skills"), { recursive: true });
    mkdirSync(join(agentsDir, "Bad Name"), { recursive: true });

    writeFileSync(
      join(agentsDir, "frontend", "AGENTS.md"),
      "---\nname: frontend-ui\ndescription: Owns React components and CSS.\n---\n# Frontend\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "backend", "AGENTS.md"),
      "---\nname: backend-api\ndescription: Owns REST APIs and database migrations.\n---\n# Backend\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "backend", "skills", "db-migrate", "SKILL.md"),
      "---\nname: db-migrate\ndescription: Run database schema migrations safely.\n---\n# Skill\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "backend", "skills", "api-lint.md"),
      "---\ndescription: Lint OpenAPI schemas.\n---\n# Lint\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "Bad Name", "AGENTS.md"),
      "---\nname: bad\ndescription: Ignored.\n---\n# Ignored\n",
      "utf8",
    );

    expect(discoverProjectAgents(cwd)).toEqual(["backend", "frontend"]);
    expect(readdirSync(join(agentsDir, "skills"))).toEqual([]);

    const scan = scanTeamRoster(cwd);
    expect(scan.diagnostics).toEqual([]);
    expect(scan.agents).toEqual([
      {
        slug: "backend",
        name: "backend-api",
        role: "Owns REST APIs and database migrations.",
        skills: [
          { name: "api-lint", description: "Lint OpenAPI schemas." },
          { name: "db-migrate", description: "Run database schema migrations safely." },
        ],
      },
      {
        slug: "frontend",
        name: "frontend-ui",
        role: "Owns React components and CSS.",
        skills: [],
      },
    ]);

    const backend = resolveAgentPersona(cwd, "backend");
    expect(backend?.slug).toBe("backend");
    expect(backend?.name).toBe("backend-api");
    expect(backend?.role).toBe("Owns REST APIs and database migrations.");
    expect(backend?.body).toBe("# Backend");
    expect(backend?.agentsFile).toBe(join(agentsDir, "backend", "AGENTS.md"));
    expect(backend?.skillsDir).toBe(join(agentsDir, "backend", "skills"));

    const frontend = resolveAgentPersona(cwd, "frontend");
    expect(frontend?.slug).toBe("frontend");
    expect(frontend?.skillsDir).toBeUndefined();
  });

  test("skips invalid frontmatter agents with diagnostics and distinguishes resolveAgentResult errors", () => {
    const cwd = makeTempDir();
    const agentsDir = join(cwd, ".agents");
    mkdirSync(join(agentsDir, "backend"), { recursive: true });
    mkdirSync(join(agentsDir, "broken"), { recursive: true });

    writeFileSync(
      join(agentsDir, "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Valid backend agent.\n---\n# Backend\n",
      "utf8",
    );
    writeFileSync(
      join(agentsDir, "broken", "AGENTS.md"),
      "---\nname: Broken_Name\n---\n# Missing desc\n",
      "utf8",
    );

    const scan = scanTeamRoster(cwd);
    expect(scan.agents.map((a) => a.slug)).toEqual(["backend"]);
    expect(scan.diagnostics).toHaveLength(1);
    expect(scan.diagnostics[0]?.slug).toBe("broken");
    expect(scan.diagnostics[0]?.errors.length).toBeGreaterThanOrEqual(2);

    const broken = resolveAgentResult(cwd, "broken");
    expect(broken.ok).toBe(false);
    if (!broken.ok) {
      expect(broken.reason).toBe("invalid_frontmatter");
    }

    const ghost = resolveAgentResult(cwd, "ghost");
    expect(ghost.ok).toBe(false);
    if (!ghost.ok) {
      expect(ghost.reason).toBe("not_found");
    }

    const badSlug = resolveAgentResult(cwd, "../outside");
    expect(badSlug.ok).toBe(false);
    if (!badSlug.ok) {
      expect(badSlug.reason).toBe("invalid_slug");
    }
  });

  test("returns empty roster when .agents directory is missing", () => {
    const cwd = makeTempDir();
    expect(discoverProjectAgents(cwd)).toEqual([]);
    expect(scanTeamRoster(cwd)).toEqual({ agents: [], diagnostics: [] });
    expect(discoverAgentSkillSummaries(undefined)).toEqual([]);
  });

  test("rejects path traversal and escaping symlinks", () => {
    const cwd = makeTempDir();
    const outside = makeTempDir();
    writeFileSync(
      join(outside, "AGENTS.md"),
      "---\nname: secret\ndescription: Outside secret.\n---\n# Secret\n",
      "utf8",
    );
    mkdirSync(join(cwd, ".agents"), { recursive: true });
    symlinkSync(outside, join(cwd, ".agents", "escaped"));

    const outsideSkill = makeTempDir();
    writeFileSync(
      join(outsideSkill, "SKILL.md"),
      "---\nname: escaped-skill\ndescription: Outside skill.\n---\n",
      "utf8",
    );
    mkdirSync(join(cwd, ".agents", "backend", "skills"), { recursive: true });
    symlinkSync(outsideSkill, join(cwd, ".agents", "backend", "skills", "escaped-skill"));
    writeFileSync(
      join(cwd, ".agents", "backend", "AGENTS.md"),
      "---\nname: backend\ndescription: Backend.\n---\n# Backend\n",
      "utf8",
    );

    expect(isValidAgentSlug("../outside")).toBe(false);
    expect(resolveAgentPersona(cwd, "../outside")).toBeUndefined();
    expect(resolveAgentPersona(cwd, "escaped")).toBeUndefined();
    expect(discoverAgentSkillSummaries(join(cwd, ".agents", "backend", "skills"))).toEqual([]);
  });

  test("deduplicates duplicate skill names", () => {
    const cwd = makeTempDir();
    const skillsDir = join(cwd, ".agents", "backend", "skills");
    mkdirSync(join(skillsDir, "db-migrate"), { recursive: true });
    writeFileSync(
      join(skillsDir, "db-migrate", "SKILL.md"),
      "---\nname: db-migrate\ndescription: Directory skill.\n---\n",
      "utf8",
    );
    writeFileSync(
      join(skillsDir, "db-migrate.md"),
      "---\nname: db-migrate\ndescription: File skill.\n---\n",
      "utf8",
    );

    expect(discoverAgentSkillSummaries(skillsDir)).toHaveLength(1);
  });
});

describe("reload-safe target slug resolution", () => {
  const entry = (slug: string | null) => ({
    type: "custom" as const,
    id: "1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    customType: TEAM_AGENT_ENTRY_TYPE,
    data: { slug },
  });

  test("prioritizes CLI on startup and persisted entries across reload/resume", () => {
    expect(resolveTargetSlug({ reason: "startup", flagValue: "backend", branchEntries: [] })).toEqual({
      slug: "backend",
      source: "cli",
    });

    expect(resolveTargetSlug({ reason: "startup", flagValue: undefined, branchEntries: [] })).toEqual({
      slug: null,
      source: "none",
    });

    // /agent qa overrides --agent backend across /reload
    expect(
      resolveTargetSlug({ reason: "reload", flagValue: "backend", branchEntries: [entry("qa")] }),
    ).toEqual({ slug: "qa", source: "persisted" });

    // /agent off clears --agent backend across /reload
    expect(
      resolveTargetSlug({
        reason: "reload",
        flagValue: "backend",
        branchEntries: [entry("qa"), entry(null)],
      }),
    ).toEqual({ slug: null, source: "persisted" });

    // pi --resume without --agent restores persisted persona
    expect(
      resolveTargetSlug({ reason: "startup", flagValue: undefined, branchEntries: [entry("qa")] }),
    ).toEqual({ slug: "qa", source: "persisted" });
  });
});
