import { parse } from "yaml";

export const MAX_AGENT_NAME_LENGTH = 64;
export const MAX_AGENT_DESCRIPTION_LENGTH = 1024;

const AGENT_NAME_PATTERN = /^[a-z0-9-]+$/;
const XML_TAG_PATTERN = /<\/?[a-zA-Z!?][^>]*>/;

export type AgentFrontmatter = {
  readonly name: string;
  readonly description: string;
};

export type FrontmatterValidationResult =
  | {
      readonly ok: true;
      readonly frontmatter: AgentFrontmatter;
      readonly body: string;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
    };

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function extractFrontmatterBlock(content: string): {
  yamlString: string | null;
  body: string;
} {
  const normalized = normalizeNewlines(stripBom(content));
  if (!normalized.startsWith("---\n")) {
    return { yamlString: null, body: normalized };
  }

  let searchFrom = 3;
  while (searchFrom < normalized.length) {
    const endIndex = normalized.indexOf("\n---", searchFrom);
    if (endIndex === -1) {
      return { yamlString: null, body: normalized };
    }
    const afterDelimiter = normalized[endIndex + 4];
    if (afterDelimiter === undefined || afterDelimiter === "\n") {
      return {
        yamlString: normalized.slice(4, endIndex),
        body: normalized.slice(endIndex + 4).trim(),
      };
    }
    searchFrom = endIndex + 4;
  }

  return { yamlString: null, body: normalized };
}

function validateAgentName(rawName: unknown): { value?: string; errors: string[] } {
  if (typeof rawName !== "string") {
    return { errors: ["frontmatter 'name' is required"] };
  }

  const name = rawName.trim();
  if (name.length === 0) {
    return { errors: ["frontmatter 'name' is required"] };
  }

  const errors: string[] = [];
  if (XML_TAG_PATTERN.test(name)) {
    errors.push("frontmatter 'name' must not contain XML tags");
  }
  if (name.length > MAX_AGENT_NAME_LENGTH) {
    errors.push(`frontmatter 'name' exceeds ${MAX_AGENT_NAME_LENGTH} characters (${name.length})`);
  }
  if (!AGENT_NAME_PATTERN.test(name)) {
    errors.push("frontmatter 'name' must contain only lowercase letters (a-z), numbers (0-9), and hyphens");
  }
  if (name.startsWith("-") || name.endsWith("-")) {
    errors.push("frontmatter 'name' must not start or end with a hyphen");
  }
  if (name.includes("--")) {
    errors.push("frontmatter 'name' must not contain consecutive hyphens");
  }

  return errors.length > 0 ? { errors } : { value: name, errors: [] };
}

function validateAgentDescription(rawDescription: unknown): { value?: string; errors: string[] } {
  if (typeof rawDescription !== "string") {
    return { errors: ["frontmatter 'description' is required"] };
  }

  const description = rawDescription.trim();
  if (description.length === 0) {
    return { errors: ["frontmatter 'description' is required"] };
  }

  const errors: string[] = [];
  if (description.length > MAX_AGENT_DESCRIPTION_LENGTH) {
    errors.push(
      `frontmatter 'description' exceeds ${MAX_AGENT_DESCRIPTION_LENGTH} characters (${description.length})`,
    );
  }
  if (XML_TAG_PATTERN.test(description)) {
    errors.push("frontmatter 'description' must not contain XML tags");
  }

  return errors.length > 0 ? { errors } : { value: description, errors: [] };
}

/**
 * Parse and strictly validate `./.agents/<slug>/AGENTS.md` YAML frontmatter.
 */
export function parseAndValidateAgentFrontmatter(content: string): FrontmatterValidationResult {
  const { yamlString, body } = extractFrontmatterBlock(content);
  if (yamlString === null) {
    return {
      ok: false,
      errors: [
        "AGENTS.md must begin with valid YAML frontmatter (--- ... ---) containing 'name' and 'description'",
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = parse(yamlString);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      errors: [`Invalid YAML frontmatter: ${message}`],
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: ["YAML frontmatter must be a mapping with 'name' and 'description' fields"],
    };
  }

  const record = parsed as Record<string, unknown>;
  const nameResult = validateAgentName(record.name);
  const descResult = validateAgentDescription(record.description);
  const errors = [...nameResult.errors, ...descResult.errors];

  if (errors.length > 0 || nameResult.value === undefined || descResult.value === undefined) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    frontmatter: {
      name: nameResult.value,
      description: descResult.value,
    },
    body,
  };
}

/**
 * Parse optional `name` and `description` from a skill markdown file's YAML frontmatter.
 */
export function parseSkillFrontmatterSummary(content: string): {
  name?: string;
  description?: string;
} {
  const { yamlString } = extractFrontmatterBlock(content);
  if (yamlString === null) return {};

  let parsed: unknown;
  try {
    parsed = parse(yamlString);
  } catch {
    return {};
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : undefined;
  const description =
    typeof record.description === "string" && record.description.trim()
      ? record.description.trim()
      : undefined;

  return { name, description };
}
