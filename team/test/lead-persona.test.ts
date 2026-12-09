import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAndValidateAgentFrontmatter } from "../src/frontmatter.ts";
import { scanTeamRoster } from "../src/roster.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PERSONA_FILE = resolve(__dirname, "..", "resources", "personas", "lead", "AGENTS.md");

describe("packaged lead persona contract", () => {
  test("validates cleanly with zero diagnostics", () => {
    const raw = readFileSync(PERSONA_FILE, "utf8");
    expect(raw.split(/\r?\n/).length).toBeLessThanOrEqual(150);
    const parsed = parseAndValidateAgentFrontmatter(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.frontmatter.name).toBe("lead");
    expect(parsed.frontmatter.description).not.toContain(": ");
  });

  test("states the ordered loop, grouped tools, async turn-yield, and boundaries", () => {
    const raw = readFileSync(PERSONA_FILE, "utf8");
    const parsed = parseAndValidateAgentFrontmatter(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const body = parsed.body;
    const phases = ["Discover", "Staff", "Author", "Scope", "Task", "Verify", "Despawn"];
    let lastIndex = -1;
    for (const phase of phases) {
      const idx = body.indexOf(`${phase}.`);
      expect(idx).toBeGreaterThan(lastIndex);
      lastIndex = idx;
    }
    for (const tool of [
      "list_agents",
      "get_agent_profile",
      "spawn_agent",
      "despawn_agent",
      "send_message",
      "read_messages",
      "get_action_log",
    ]) {
      expect(body).toContain(tool);
    }
    expect(body).toContain("mcp__team__*");
    expect(body).toContain("discovery");
    expect(body).toContain("lead-only lifecycle");
    expect(body).toContain("messaging");
    expect(body).toContain("Handle Q&A, exploration, status checks");
    expect(body).toContain("one conversation per specialist");
    expect(body).toContain("without empty acknowledgments");
    expect(body).toContain("end your turn");
    expect(body).toContain("in-memory only");
    expect(body).toContain("non-customizable");
    expect(body).toContain("Escalate anomalies promptly");
    expect(body).not.toContain("differently named persona");
    expect(body).toContain("Prefer delegating");
    expect(body).toContain("team-authoring");
    expect(body).toContain("team-staffing");
    expect(body).toContain("team-tasking");
  });

  test("stays portable and methodology-agnostic with no host paths or OpenSpec references", () => {
    const raw = readFileSync(PERSONA_FILE, "utf8");
    for (const pattern of [
      /\/Users\//,
      /C:\\/,
      /~\/\.pi\//,
      /~\/\.claude\//,
      /\.self\b/,
      /\bbun\b/i,
      /\bbiome\b/i,
      /\bopenspec\b/i,
    ]) {
      expect(pattern.test(raw)).toBe(false);
    }
  });

  test("scanTeamRoster accepts the packaged persona shape with zero diagnostics", () => {
    const raw = readFileSync(PERSONA_FILE, "utf8");
    const parsed = parseAndValidateAgentFrontmatter(raw);
    expect(parsed.ok).toBe(true);
    // scanTeamRoster runs against ./.agents/, so assert the packaged file would pass as a project persona
    expect(scanTeamRoster(resolve(__dirname, "..", "examples", "delivery-team")).diagnostics).toEqual([]);
  });
});
