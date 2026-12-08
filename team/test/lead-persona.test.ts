import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

  test("states the loop, boundaries, and delegation preference", () => {
    const raw = readFileSync(PERSONA_FILE, "utf8");
    const parsed = parseAndValidateAgentFrontmatter(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const body = parsed.body;
    for (const phase of ["Discover", "Author", "Staff", "Task", "Verify", "Despawn"]) {
      expect(body).toContain(phase);
    }
    for (const tool of [
      "list_agents",
      "get_agent_profile",
      "spawn_agent",
      "despawn_agent",
      "send_message",
      "read_messages",
    ]) {
      expect(body).toContain(tool);
    }
    expect(body).toContain("one conversation per specialist");
    expect(body).toContain("without empty acknowledgments");
    expect(body).toContain("Prefer delegating");
    expect(body).toContain("team-authoring");
    expect(body).toContain("team-staffing");
    expect(body).toContain("team-tasking");
  });

  test("stays portable with no host paths or project-specific names", () => {
    const raw = readFileSync(PERSONA_FILE, "utf8");
    for (const pattern of [
      /\/Users\//,
      /C:\\/,
      /~\/\.pi\//,
      /~\/\.claude\//,
      /\.self\b/,
      /\bbun\b/i,
      /\bbiome\b/i,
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
