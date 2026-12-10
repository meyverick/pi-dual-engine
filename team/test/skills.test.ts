import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAndValidateAgentFrontmatter } from "../src/frontmatter.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, "..");
const SKILLS_ROOT = join(PACKAGE_ROOT, "resources", "personas", "lead", "skills");

const COMMON_FORBIDDEN = [
  /\/Users\//,
  /C:\\/,
  /~\/\.pi\//,
  /~\/\.claude\//,
  /\.self\b/,
  /\bskill-authoring-vision\b/,
  /\bbun\b/i,
  /\bbiome\b/i,
  /\bmacos\b/i,
  /\bpi-messenger\b/i,
  /\bmcp__messenger__/,
  /\bmcp__team__list_team\b/,
  /--agent\b/,
];

const METHODOLOGY_AGNOSTIC_FORBIDDEN = [...COMMON_FORBIDDEN, /\bopenspec\b/i];

type ManagedSkillExpectation = {
  readonly name: string;
  readonly forbidden: RegExp[];
  readonly bodyIncludes: string[];
  readonly bodyExcludes?: string[];
};

const COORDINATOR_SKILLS: ManagedSkillExpectation[] = [
  {
    name: "team-apply",
    forbidden: [...COMMON_FORBIDDEN, /\/skill:/],
    bodyIncludes: [
      "openspec list --json",
      "openspec status --change",
      "openspec validate",
      "openspec instructions apply",
      "openspec-verify-change",
      "team-staffing",
      "team-authoring",
      "team-tasking",
      "mcp__team__spawn_agent",
      "mcp__team__despawn_agent",
      "mcp__team__read_messages",
      "mcp__team__get_action_log",
      "RETIRE / CONSOLIDATE",
      ".pi-team-managed.json",
      "SUGGESTION == 0",
      "round >= 10",
      "Only `@lead` may run `git commit` locally",
      "dedicated local roster commit",
      "git add -A",
      "--no-verify",
      "do NOT commit incomplete feature work",
      "Never run `openspec archive` or `git push`",
      "PI_TEAM_MAX_AUTO_TURNS",
      "## Gotchas",
    ],
  },
  {
    name: "team-authoring",
    forbidden: [...METHODOLOGY_AGNOSTIC_FORBIDDEN, /differently named persona/i],
    bodyIncludes: [
      "Interactive Approval",
      "unattended orchestrating workflow",
      "RETIRE / CONSOLIDATE",
      "Direct Roster Ownership",
      "Managed Folders Read-Only",
      ".pi-team-managed.json",
      "every nested folder or file inside it",
      "./.agents/skills/AGENTS.md",
      "mcp__team__list_agents()",
      "mcp__team__get_agent_profile({ slug })",
      "metadata.model",
      "metadata.thinking",
      "Managed Folder Edit Is Reset",
    ],
  },
  {
    name: "team-staffing",
    forbidden: [...METHODOLOGY_AGNOSTIC_FORBIDDEN, /\/skill:/],
    bodyIncludes: [
      "mcp__team__list_agents()",
      "mcp__team__get_agent_profile({ slug })",
      "./.agents/skills/",
      "Ready",
      "Needs Upgrade",
      "Missing Role",
      "Durable Role",
      ".pi-team-managed.json",
      "team-authoring",
      "unattended orchestrating workflow",
      "launch: foreground",
      "scans disk fresh on every call",
      "## Gotchas",
    ],
  },
  {
    name: "team-tasking",
    forbidden: METHODOLOGY_AGNOSTIC_FORBIDDEN,
    bodyIncludes: [
      "mcp__team__list_agents()",
      'mcp__team__get_agent_profile({ slug: "<slug>" })',
      "mcp__team__send_message",
      "mcp__team__read_messages",
      "mcp__team__get_action_log",
      "End your turn after dispatching",
      "has_more",
      "single bounded fix round",
      "active orchestrating workflow",
    ],
    bodyExcludes: ["mcp__team__spawn_agent", "mcp__team__despawn_agent"],
  },
];

function skillDir(name: string): string {
  return join(SKILLS_ROOT, name);
}

function referenceFiles(name: string): string[] {
  const dir = join(skillDir(name), "references");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".md"))
    .map((entry) => `references/${entry}`)
    .sort();
}

describe("managed team skill suite", () => {
  test("the source tree ships exactly the managed suite", () => {
    const onDisk = readdirSync(SKILLS_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(onDisk).toEqual(COORDINATOR_SKILLS.map((skill) => skill.name).sort());
  });

  test("the package manifest no longer declares package skills", () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
      pi?: { extensions?: string[]; skills?: string[] };
    };
    expect(pkg.pi?.extensions).toContain("./dist/index.js");
    expect(pkg.pi?.skills).toBeUndefined();
  });

  for (const skill of COORDINATOR_SKILLS) {
    test(`${skill.name}: strict frontmatter, density, portability, and workflow contract`, () => {
      const skillPath = join(skillDir(skill.name), "SKILL.md");
      const raw = readFileSync(skillPath, "utf8");
      expect(raw.split(/\r?\n/).length).toBeLessThan(450);

      const parsed = parseAndValidateAgentFrontmatter(raw);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      expect(parsed.frontmatter.name).toBe(skill.name);
      expect(parsed.frontmatter.description.length).toBeLessThanOrEqual(1024);
      expect(parsed.frontmatter.description).toContain("Do NOT use");

      for (const expected of skill.bodyIncludes) {
        expect(parsed.body).toContain(expected);
      }
      for (const excluded of skill.bodyExcludes ?? []) {
        expect(parsed.body).not.toContain(excluded);
      }

      for (const pattern of skill.forbidden) {
        expect(pattern.test(raw)).toBe(false);
      }
    });

    test(`${skill.name}: every progressive-disclosure reference resolves with zero orphans`, () => {
      const raw = readFileSync(join(skillDir(skill.name), "SKILL.md"), "utf8");
      const referenced = new Set<string>();
      for (const match of raw.matchAll(/`(references\/[a-z0-9-]+\.md)`/g)) {
        if (match[1]) referenced.add(match[1]);
      }
      expect([...referenced].sort()).toEqual(referenceFiles(skill.name));

      for (const relativePath of referenceFiles(skill.name)) {
        const content = readFileSync(join(skillDir(skill.name), relativePath), "utf8");
        for (const pattern of [...skill.forbidden, /\bcontextFiles\b/, /\bbefore_agent_start\b/]) {
          expect(pattern.test(content)).toBe(false);
        }
      }
    });
  }

  test("embedded persona template in references/agent-blueprint.md passes strict frontmatter + metadata validation", () => {
    const blueprint = readFileSync(
      join(skillDir("team-authoring"), "references", "agent-blueprint.md"),
      "utf8",
    );
    const match = blueprint.match(/```markdown\n([\s\S]*?)\n```/);
    expect(match?.[1]).toBeDefined();
    const parsed = parseAndValidateAgentFrontmatter(match?.[1] ?? "");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.frontmatter.name).toBe("core-service");
    expect(parsed.frontmatter.metadata).toEqual({
      model: "anthropic/claude-sonnet-4-5",
      thinking: "high",
    });
    expect(parsed.body).toContain("# Core Service Owner");
    expect(blueprint).toContain("YAML Quoting");
    expect(blueprint).toContain("Silent-Skip Traps");
    expect(blueprint).toContain("`skills`");
  });

  test("coordination-norms.md covers metadata profile guidance and full async MCP norms", () => {
    const norms = readFileSync(
      join(skillDir("team-authoring"), "references", "coordination-norms.md"),
      "utf8",
    );
    expect(norms).toContain("Choosing `metadata` Profiles");
    expect(norms).toContain("Omit `metadata.model` by default");
    expect(norms).toContain("has_more");
    expect(norms).toContain("mcp__team__get_action_log");
    expect(norms).toContain("Async Turn-Yield");
    expect(norms).toContain("Session Ephemerality");
  });
});
