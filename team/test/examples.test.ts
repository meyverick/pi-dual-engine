import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAndValidateAgentFrontmatter } from "../src/frontmatter.ts";
import { scanTeamRoster } from "../src/roster.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EXAMPLE_ROOT = resolve(__dirname, "..", "examples", "delivery-team");
const AGENTS_ROOT = join(EXAMPLE_ROOT, ".agents");
const FORBIDDEN_PATTERNS = [
  /\/Users\//,
  /C:\\/,
  /~\/\.pi\//,
  /~\/\.claude\//,
  /\.self\b/,
  /\bbun\b/i,
  /\bbiome\b/i,
];

describe("delivery-team example roster and skills", () => {
  test("scanTeamRoster discovers lead, backend, and frontend with zero diagnostics", () => {
    const scan = scanTeamRoster(EXAMPLE_ROOT);
    expect(scan.diagnostics).toEqual([]);
    expect(scan.agents.map((a) => a.slug)).toEqual(["backend", "frontend", "lead"]);

    const lead = scan.agents.find((a) => a.slug === "lead");
    expect(lead?.skills.map((s) => s.name)).toEqual(["team-dispatch", "team-propose", "team-staffing"]);

    for (const agent of scan.agents) {
      expect(agent.name).toBe(agent.slug);
      expect(agent.role).toContain("Do NOT");
    }
  });

  test("all example AGENTS.md files stay concise, valid, and portable", () => {
    for (const slug of ["lead", "backend", "frontend"]) {
      const raw = readFileSync(join(AGENTS_ROOT, slug, "AGENTS.md"), "utf8");
      expect(raw.split(/\r?\n/).length).toBeLessThanOrEqual(150);
      const parsed = parseAndValidateAgentFrontmatter(raw);
      expect(parsed.ok).toBe(true);
      for (const pattern of FORBIDDEN_PATTERNS) {
        expect(pattern.test(raw)).toBe(false);
      }
    }

    const leadRaw = readFileSync(join(AGENTS_ROOT, "lead", "AGENTS.md"), "utf8");
    expect(leadRaw).toContain("Do NOT edit application source code directly");
  });

  test("lead orchestration skills satisfy strict frontmatter, density, portability, and protocol contracts", () => {
    for (const skillName of ["team-staffing", "team-propose", "team-dispatch"]) {
      const raw = readFileSync(join(AGENTS_ROOT, "lead", "skills", skillName, "SKILL.md"), "utf8");
      expect(raw.split(/\r?\n/).length).toBeLessThan(450);

      const parsed = parseAndValidateAgentFrontmatter(raw);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;

      expect(parsed.frontmatter.name).toBe(skillName);
      expect(parsed.frontmatter.description).toContain("Do NOT use");
      for (const pattern of FORBIDDEN_PATTERNS) {
        expect(pattern.test(raw)).toBe(false);
      }
    }

    const staffing = readFileSync(join(AGENTS_ROOT, "lead", "skills", "team-staffing", "SKILL.md"), "utf8");
    expect(staffing).toContain("mcp__team__list_team()");
    expect(staffing).toContain("mcp__team__get_agent_profile(slug)");
    expect(staffing).toContain("/skill:team-member-creation");

    const propose = readFileSync(join(AGENTS_ROOT, "lead", "skills", "team-propose", "SKILL.md"), "utf8");
    expect(propose).toContain("openspec new change");
    expect(propose).toContain("openspec validate");
    expect(propose).toContain("Owner");
    expect(propose).toContain("Depends on");

    const dispatch = readFileSync(join(AGENTS_ROOT, "lead", "skills", "team-dispatch", "SKILL.md"), "utf8");
    expect(dispatch).toContain("mcp__messenger__list_agents()");
    expect(dispatch).toContain("mcp__messenger__create_thread");
    expect(dispatch).toContain("body:");
    expect(dispatch).not.toContain("message:");
    expect(dispatch).toContain("openspec-apply-change");
    expect(dispatch).toContain("pi --agent <slug>");
  });
});
