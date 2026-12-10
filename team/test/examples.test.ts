import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAndValidateAgentFrontmatter } from "../src/frontmatter.ts";
import { scanTeamRoster } from "../src/roster.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = resolve(__dirname, "..", "examples", "delivery-team");
const AGENTS_ROOT = join(EXAMPLE_ROOT, ".agents");
const MANAGED_COORDINATOR_SKILLS = ["team-apply", "team-authoring", "team-staffing", "team-tasking"];
const FORBIDDEN_PATTERNS = [
  /\/Users\//,
  /C:\\/,
  /~\/\.pi\//,
  /~\/\.claude\//,
  /\.self\b/,
  /\bbun\b/i,
  /\bbiome\b/i,
  /\bpi-messenger\b/i,
  /\bmcp__messenger__/,
  /\bmcp__team__list_team\b/,
  /--agent\b/,
  /\bteam-member-creation\b/,
  /\bteam-dispatch\b/,
];

describe("delivery-team example roster and skills", () => {
  test("scanTeamRoster discovers backend and frontend with zero diagnostics and no legacy lead persona", () => {
    expect(existsSync(join(AGENTS_ROOT, "lead"))).toBe(false);

    const scan = scanTeamRoster(EXAMPLE_ROOT);
    expect(scan.diagnostics).toEqual([]);
    expect(scan.agents.map((a) => a.slug)).toEqual(["backend", "frontend"]);

    const backend = scan.agents.find((a) => a.slug === "backend");
    expect(backend?.metadata).toEqual({ thinking: "high" });

    for (const agent of scan.agents) {
      expect(agent.name).toBe(agent.slug);
      expect(agent.role).toContain("Do NOT");
    }
  });

  test("all example AGENTS.md files stay concise, valid, and portable", () => {
    for (const slug of ["backend", "frontend"]) {
      const raw = readFileSync(join(AGENTS_ROOT, slug, "AGENTS.md"), "utf8");
      expect(raw.split(/\r?\n/).length).toBeLessThanOrEqual(150);
      const parsed = parseAndValidateAgentFrontmatter(raw);
      expect(parsed.ok).toBe(true);
      for (const pattern of FORBIDDEN_PATTERNS) {
        expect(pattern.test(raw)).toBe(false);
      }
    }
  });

  test("the example ships only team-propose as a shared skill", () => {
    const onDisk = readdirSync(join(AGENTS_ROOT, "skills"))
      .filter((entry) => !entry.startsWith("."))
      .sort();
    expect(onDisk).toEqual(["team-propose"]);
    for (const managed of MANAGED_COORDINATOR_SKILLS) {
      expect(existsSync(join(AGENTS_ROOT, "skills", managed))).toBe(false);
    }
  });

  test("team-propose satisfies strict frontmatter, density, portability, and OpenSpec contracts", () => {
    const raw = readFileSync(join(AGENTS_ROOT, "skills", "team-propose", "SKILL.md"), "utf8");
    expect(raw.split(/\r?\n/).length).toBeLessThan(450);

    const parsed = parseAndValidateAgentFrontmatter(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.frontmatter.name).toBe("team-propose");
    expect(parsed.frontmatter.description).toContain("Do NOT use");
    for (const pattern of FORBIDDEN_PATTERNS) {
      expect(pattern.test(raw)).toBe(false);
    }

    expect(raw).toContain("openspec new change");
    expect(raw).toContain("openspec validate");
    expect(raw).toContain("Owner");
    expect(raw).toContain("Depends on");
    expect(raw).toContain("/skill:team-tasking");
  });

  test("the example README stays free of retired names and tools", () => {
    const readme = readFileSync(join(EXAMPLE_ROOT, "README.md"), "utf8");
    for (const pattern of FORBIDDEN_PATTERNS) {
      expect(pattern.test(readme)).toBe(false);
    }
  });
});
