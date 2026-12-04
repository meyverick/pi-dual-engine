import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAndValidateAgentFrontmatter } from "../src/frontmatter.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, "..");
const SKILL_DIR = join(PACKAGE_ROOT, "skills", "team-member-creation");
const SKILL_MD_PATH = join(SKILL_DIR, "SKILL.md");
const REFERENCES_DIR = join(SKILL_DIR, "references");

describe("bundled team-member-creation skill", () => {
  test("package.json declares ./skills in pi manifest", () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
      pi?: { extensions?: string[]; skills?: string[] };
    };
    expect(pkg.pi?.skills).toContain("./skills");
  });

  test("SKILL.md satisfies strict frontmatter, trigger boundaries, and <450-line ceiling", () => {
    const raw = readFileSync(SKILL_MD_PATH, "utf8");
    const lines = raw.split(/\r?\n/);
    expect(lines.length).toBeLessThan(450);

    const parsed = parseAndValidateAgentFrontmatter(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.frontmatter.name).toBe("team-member-creation");
    expect(parsed.frontmatter.description).toContain("Use when");
    expect(parsed.frontmatter.description).toContain("Do NOT use");
    expect(parsed.body).toContain("Interactive Approval");
    expect(parsed.body).toContain("Direct Roster Ownership");
    expect(parsed.body).toContain("mcp__team__list_team()");
    expect(parsed.body).toContain("mcp__team__get_agent_profile(slug)");
  });

  test("all progressive-disclosure references exist with zero orphans and stay project- and language-agnostic", () => {
    const skillRaw = readFileSync(SKILL_MD_PATH, "utf8");
    const referenced = new Set<string>();
    for (const match of skillRaw.matchAll(/`(references\/[a-z0-9-]+\.md)`/g)) {
      if (match[1]) referenced.add(match[1]);
    }
    expect(referenced.size).toBeGreaterThanOrEqual(2);

    const onDisk = readdirSync(REFERENCES_DIR)
      .filter((name) => name.endsWith(".md"))
      .map((name) => `references/${name}`)
      .sort();

    expect([...referenced].sort()).toEqual(onDisk);

    const forbiddenPatterns = [
      /\/Users\//,
      /C:\\/,
      /~\/\.pi\//,
      /~\/\.claude\//,
      /\.self\b/,
      /\bskill-authoring-vision\b/,
      /\bbun\b/i,
      /\bbiome\b/i,
      /\bopenspec\b/i,
      /\bmacos\b/i,
    ];
    for (const relPath of ["SKILL.md", ...onDisk]) {
      const fullPath = join(SKILL_DIR, relPath);
      expect(existsSync(fullPath)).toBe(true);
      const content = readFileSync(fullPath, "utf8");
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(content)).toBe(false);
      }
    }
  });

  test("embedded persona template in references/agent-blueprint.md passes strict frontmatter validation", () => {
    const blueprint = readFileSync(join(REFERENCES_DIR, "agent-blueprint.md"), "utf8");
    const match = blueprint.match(/```markdown\n([\s\S]*?)\n```/);
    expect(match?.[1]).toBeDefined();
    const parsed = parseAndValidateAgentFrontmatter(match?.[1] ?? "");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.frontmatter.name).toBe("core-service");
    expect(parsed.body).toContain("# Core Service Owner");
  });
});
