import { describe, expect, test } from "bun:test";
import {
  parseAndValidateAgentFrontmatter,
  parseSkillFrontmatterSummary,
  VALID_THINKING_LEVELS,
} from "../src/frontmatter.ts";

describe("parseAndValidateAgentFrontmatter", () => {
  test("accepts valid frontmatter without metadata and strips it from body", () => {
    const content = [
      "---",
      "name: backend-api-1",
      "description: Owns REST APIs, database migrations, and auth.",
      "---",
      "",
      "# Backend Instructions",
      "Always write tests.",
    ].join("\n");

    const result = parseAndValidateAgentFrontmatter(content);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter).toEqual({
      name: "backend-api-1",
      description: "Owns REST APIs, database migrations, and auth.",
      metadata: {},
    });
    expect(result.body).toBe("# Backend Instructions\nAlways write tests.");
    expect(result.body.includes("---")).toBe(false);
  });

  test("accepts valid metadata.model, metadata.thinking, and ignores extra metadata keys", () => {
    for (const level of VALID_THINKING_LEVELS) {
      const content = [
        "---",
        "name: backend",
        "description: Owns backend services.",
        "metadata:",
        "  model: anthropic/claude-sonnet-4-5",
        `  thinking: ${level}`,
        "  author: team",
        "---",
        "Body",
      ].join("\n");

      const result = parseAndValidateAgentFrontmatter(content);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.frontmatter.metadata).toEqual({
        model: "anthropic/claude-sonnet-4-5",
        thinking: level,
      });
    }

    const multiSegment = parseAndValidateAgentFrontmatter(
      [
        "---",
        "name: coder",
        "description: Multi-segment provider/model IDs.",
        "metadata:",
        "  model: openrouter/anthropic/claude-sonnet-4.5",
        "---",
        "Body",
      ].join("\n"),
    );
    expect(multiSegment.ok).toBe(true);
    if (multiSegment.ok) {
      expect(multiSegment.frontmatter.metadata).toEqual({
        model: "openrouter/anthropic/claude-sonnet-4.5",
      });
    }
  });

  test("rejects non-mapping metadata values", () => {
    for (const badMeta of [
      "metadata: invalid",
      "metadata: null",
      "metadata:\n  - a\n  - b",
      "metadata: 42",
    ]) {
      const result = parseAndValidateAgentFrontmatter(
        `---\nname: backend\ndescription: Valid.\n${badMeta}\n---\nBody`,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("'metadata' must be a YAML mapping"))).toBe(true);
      }
    }
  });

  test("rejects invalid metadata.model formats", () => {
    for (const badModel of [
      "gpt-4o",
      "openai/",
      "/gpt-4o",
      "openai//gpt-4o",
      "openai/gpt 4o",
      "openai/<script>",
      "",
      "   ",
    ]) {
      const result = parseAndValidateAgentFrontmatter(
        `---\nname: backend\ndescription: Valid.\nmetadata:\n  model: "${badModel}"\n---\nBody`,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("metadata.model"))).toBe(true);
      }
    }

    const numericModel = parseAndValidateAgentFrontmatter(
      "---\nname: backend\ndescription: Valid.\nmetadata:\n  model: 123\n---\nBody",
    );
    expect(numericModel.ok).toBe(false);
  });

  test("rejects invalid metadata.thinking values", () => {
    for (const badThinking of ["ultra", "none", "HIGH", "", "true"]) {
      const result = parseAndValidateAgentFrontmatter(
        `---\nname: backend\ndescription: Valid.\nmetadata:\n  thinking: "${badThinking}"\n---\nBody`,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("metadata.thinking"))).toBe(true);
      }
    }
  });

  test("handles UTF-8 BOM and CRLF line endings", () => {
    const content =
      "\uFEFF---\r\nname: qa-lead\r\ndescription: Owns end-to-end verification.\r\n---\r\n\r\nBody line.\r\n";
    const result = parseAndValidateAgentFrontmatter(content);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter).toEqual({
      name: "qa-lead",
      description: "Owns end-to-end verification.",
      metadata: {},
    });
    expect(result.body).toBe("Body line.");
  });

  test("rejects missing frontmatter", () => {
    const result = parseAndValidateAgentFrontmatter("# No frontmatter here\nJust instructions.");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => e.includes("YAML frontmatter"))).toBe(true);
  });

  test("rejects missing name or blank description", () => {
    const missingName = parseAndValidateAgentFrontmatter("---\ndescription: Valid description.\n---\nBody");
    expect(missingName.ok).toBe(false);
    if (!missingName.ok) {
      expect(missingName.errors.some((e) => e.includes("'name' is required"))).toBe(true);
    }

    const blankDesc = parseAndValidateAgentFrontmatter("---\nname: backend\ndescription: '   '\n---\nBody");
    expect(blankDesc.ok).toBe(false);
    if (!blankDesc.ok) {
      expect(blankDesc.errors.some((e) => e.includes("'description' is required"))).toBe(true);
    }
  });

  test("accepts exact max-length name (64) and description (1024)", () => {
    const exactName = "a".repeat(64);
    const exactDesc = "d".repeat(1024);
    const result = parseAndValidateAgentFrontmatter(
      `---\nname: ${exactName}\ndescription: ${exactDesc}\n---\nBody`,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.frontmatter.name).toBe(exactName);
    expect(result.frontmatter.description).toBe(exactDesc);
  });

  test("rejects oversized or malformed name", () => {
    const tooLong = "a".repeat(65);
    for (const badName of [
      tooLong,
      "Backend",
      "back_end",
      "-backend",
      "backend-",
      "back--end",
      "back<tag>",
    ]) {
      const result = parseAndValidateAgentFrontmatter(`---\nname: "${badName}"\ndescription: Valid.\n---\n`);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.some((e) => e.includes("'name'"))).toBe(true);
      }
    }
  });

  test("rejects oversized description or XML tags in description", () => {
    const tooLong = "x".repeat(1025);
    const overResult = parseAndValidateAgentFrontmatter(`---\nname: backend\ndescription: ${tooLong}\n---\n`);
    expect(overResult.ok).toBe(false);
    if (!overResult.ok) {
      expect(overResult.errors.some((e) => e.includes("exceeds 1024 characters"))).toBe(true);
    }

    const xmlResult = parseAndValidateAgentFrontmatter(
      "---\nname: backend\ndescription: Owns <script>alert(1)</script> APIs.\n---\n",
    );
    expect(xmlResult.ok).toBe(false);
    if (!xmlResult.ok) {
      expect(xmlResult.errors.some((e) => e.includes("XML tags"))).toBe(true);
    }
  });

  test("rejects malformed YAML cleanly", () => {
    const result = parseAndValidateAgentFrontmatter("---\nname: [unclosed\ndescription: ok\n---\nBody");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes("Invalid YAML frontmatter"))).toBe(true);
    }
  });
});

describe("parseSkillFrontmatterSummary", () => {
  test("extracts name and description from valid skill markdown", () => {
    const parsed = parseSkillFrontmatterSummary(
      "---\nname: db-migrate\ndescription: Run schema migrations.\n---\n# Skill",
    );
    expect(parsed).toEqual({
      name: "db-migrate",
      description: "Run schema migrations.",
    });
  });

  test("returns empty object when frontmatter is missing or invalid", () => {
    expect(parseSkillFrontmatterSummary("# Plain markdown")).toEqual({});
    expect(parseSkillFrontmatterSummary("---\nname: [broken\n---\n")).toEqual({});
  });
});
