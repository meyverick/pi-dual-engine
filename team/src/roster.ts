import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type AgentMetadata,
  parseAndValidateAgentFrontmatter,
  parseSkillFrontmatterSummary,
} from "./frontmatter.ts";

const AGENT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const RESERVED_MAIN_HANDLE = "main";
export const MAIN_ROLE_DESCRIPTION = "Main foreground Pi coordinator session.";

export type ForegroundIdentity = {
  readonly handle: string;
  readonly role: string;
  readonly persona?: AgentPersona;
};

export function anonymousForeground(): ForegroundIdentity {
  return { handle: RESERVED_MAIN_HANDLE, role: MAIN_ROLE_DESCRIPTION };
}

export const FOREGROUND_PERSONAS = ["lead"] as const;
export type ForegroundPersonaSlug = (typeof FOREGROUND_PERSONAS)[number];

export function isForegroundPersonaSlug(slug: string): boolean {
  return (FOREGROUND_PERSONAS as readonly string[]).includes(slug);
}

/**
 * Handles that always reach the foreground session, whichever one is running:
 * `main` (the plain-session handle) and every foreground persona slug (`lead`).
 */
export const COORDINATOR_ALIASES: readonly string[] = [RESERVED_MAIN_HANDLE, ...FOREGROUND_PERSONAS];

export function isCoordinatorAlias(handle: string): boolean {
  return COORDINATOR_ALIASES.includes(handle);
}

/** The coordinator handles other than the foreground's own handle. */
export function foregroundAliases(foregroundHandle: string): string[] {
  return COORDINATOR_ALIASES.filter((handle) => handle !== foregroundHandle);
}

/** Resolve any coordinator alias to the foreground handle; strip a leading `@`. */
export function resolveHandle(foregroundHandle: string, raw: string): string {
  const target = raw.trim().replace(/^@/, "");
  if (isCoordinatorAlias(target)) return foregroundHandle;
  return target;
}

export type AgentSkillSummary = {
  readonly name: string;
  readonly description: string;
};

export type AgentPersona = {
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly metadata: AgentMetadata;
  readonly agentsFile: string;
  readonly skillsDir?: string;
  readonly body: string;
};

export type AgentResolveResult =
  | {
      readonly ok: true;
      readonly persona: AgentPersona;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_slug" | "not_found" | "invalid_frontmatter";
      readonly slug: string;
      readonly errors: readonly string[];
    };

export type TeamRosterEntry = {
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly metadata: AgentMetadata;
  readonly skills: readonly AgentSkillSummary[];
};

export type TeamDiagnostic = {
  readonly slug: string;
  readonly errors: readonly string[];
};

export type TeamRosterScan = {
  readonly agents: readonly TeamRosterEntry[];
  readonly diagnostics: readonly TeamDiagnostic[];
};

export function isValidAgentSlug(slug: string): boolean {
  return AGENT_SLUG_PATTERN.test(slug) && slug !== RESERVED_MAIN_HANDLE;
}

function isContainedInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * Read-only skill summary scan for `<skillsDir>/*\/SKILL.md` and `<skillsDir>/*.md`.
 */
export function discoverAgentSkillSummaries(skillsDir?: string): AgentSkillSummary[] {
  if (!skillsDir) return [];

  let entries: Dirent[];
  let realSkillsDir: string;
  try {
    if (!statSync(skillsDir).isDirectory()) return [];
    realSkillsDir = realpathSync(skillsDir);
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: AgentSkillSummary[] = [];
  const seenNames = new Set<string>();
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

    const fullPath = join(skillsDir, entry.name);
    let skillFile: string | undefined;
    let fallbackName: string | undefined;

    try {
      const stats = statSync(fullPath);
      if (stats.isDirectory()) {
        const candidate = join(fullPath, "SKILL.md");
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          skillFile = candidate;
          fallbackName = entry.name;
        }
      } else if (stats.isFile() && entry.name.endsWith(".md")) {
        skillFile = fullPath;
        fallbackName = entry.name.slice(0, -3);
      }
    } catch {
      continue;
    }

    if (!skillFile || !fallbackName) continue;

    try {
      const realSkillFile = realpathSync(skillFile);
      if (!isContainedInside(realSkillsDir, realSkillFile)) continue;
      const content = readFileSync(realSkillFile, "utf8");
      const parsed = parseSkillFrontmatterSummary(content);
      if (!parsed.description) continue;
      const name = parsed.name ?? fallbackName;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      summaries.push({
        name,
        description: parsed.description,
      });
    } catch {
      // Skip unreadable skill files.
    }
  }

  return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveAgentResult(cwd: string, slug: string): AgentResolveResult {
  if (slug === RESERVED_MAIN_HANDLE) {
    return {
      ok: false,
      reason: "invalid_slug",
      slug,
      errors: [`'${RESERVED_MAIN_HANDLE}' is reserved for the main Pi session`],
    };
  }
  if (!isValidAgentSlug(slug)) {
    return {
      ok: false,
      reason: "invalid_slug",
      slug,
      errors: [`Invalid agent slug '${slug}'`],
    };
  }

  const agentsRoot = join(cwd, ".agents");
  let realAgentsRoot: string;
  try {
    realAgentsRoot = realpathSync(agentsRoot);
  } catch {
    return {
      ok: false,
      reason: "not_found",
      slug,
      errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
    };
  }

  const agentDir = join(agentsRoot, slug);
  const agentsFile = join(agentDir, "AGENTS.md");
  try {
    if (!existsSync(agentsFile) || !statSync(agentsFile).isFile()) {
      return {
        ok: false,
        reason: "not_found",
        slug,
        errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
      };
    }

    const realAgentsFile = realpathSync(agentsFile);
    if (!isContainedInside(realAgentsRoot, realAgentsFile)) {
      return {
        ok: false,
        reason: "not_found",
        slug,
        errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
      };
    }

    const rawContent = readFileSync(realAgentsFile, "utf8");
    const validation = parseAndValidateAgentFrontmatter(rawContent);
    if (!validation.ok) {
      return {
        ok: false,
        reason: "invalid_frontmatter",
        slug,
        errors: validation.errors,
      };
    }

    const candidateSkills = join(agentDir, "skills");
    let skillsDir: string | undefined;
    if (existsSync(candidateSkills) && statSync(candidateSkills).isDirectory()) {
      const realSkillsDir = realpathSync(candidateSkills);
      if (isContainedInside(realAgentsRoot, realSkillsDir)) {
        skillsDir = resolve(candidateSkills);
      }
    }

    return {
      ok: true,
      persona: {
        slug,
        name: validation.frontmatter.name,
        role: validation.frontmatter.description,
        metadata: validation.frontmatter.metadata,
        agentsFile: resolve(agentsFile),
        skillsDir,
        body: validation.body,
      },
    };
  } catch {
    return {
      ok: false,
      reason: "not_found",
      slug,
      errors: [`Unknown project agent '${slug}' (expected ./.agents/${slug}/AGENTS.md)`],
    };
  }
}

export function resolveAgentPersona(cwd: string, slug: string): AgentPersona | undefined {
  const result = resolveAgentResult(cwd, slug);
  return result.ok ? result.persona : undefined;
}

/**
 * Read-only scan of `<cwd>/.agents/<slug>/AGENTS.md`.
 * Valid agents are returned sorted by slug; agents failing frontmatter validation are reported in `diagnostics`.
 */
export function scanTeamRoster(cwd: string): TeamRosterScan {
  const agentsRoot = join(cwd, ".agents");
  let entries: string[];
  try {
    if (!statSync(agentsRoot).isDirectory()) return { agents: [], diagnostics: [] };
    entries = readdirSync(agentsRoot).sort();
  } catch {
    return { agents: [], diagnostics: [] };
  }

  const agents: TeamRosterEntry[] = [];
  const diagnostics: TeamDiagnostic[] = [];

  for (const entry of entries) {
    if (entry === RESERVED_MAIN_HANDLE) {
      if (existsSync(join(agentsRoot, entry, "AGENTS.md"))) {
        diagnostics.push({
          slug: entry,
          errors: [`'${RESERVED_MAIN_HANDLE}' is reserved for the main Pi session`],
        });
      }
      continue;
    }
    if (!isValidAgentSlug(entry)) continue;
    const result = resolveAgentResult(cwd, entry);
    if (result.ok) {
      agents.push({
        slug: result.persona.slug,
        name: result.persona.name,
        role: result.persona.role,
        metadata: result.persona.metadata,
        skills: discoverAgentSkillSummaries(result.persona.skillsDir),
      });
    } else if (result.reason === "invalid_frontmatter") {
      diagnostics.push({
        slug: entry,
        errors: result.errors,
      });
    }
  }

  return { agents, diagnostics };
}

export function discoverProjectAgents(cwd: string): string[] {
  return scanTeamRoster(cwd).agents.map((agent) => agent.slug);
}
