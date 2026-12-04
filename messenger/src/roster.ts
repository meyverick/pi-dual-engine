import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isValidSlug } from "./project.ts";

/**
 * Read-only scan of `<canonicalCwd>/.agents/<slug>/AGENTS.md`.
 * Never creates, modifies, or deletes anything inside `.agents/` and never reads `AGENTS.md` contents.
 */
export function discoverRosterSlugs(canonicalCwd: string): string[] {
  const agentsDir = join(canonicalCwd, ".agents");
  let entries: string[];
  try {
    if (!statSync(agentsDir).isDirectory()) return [];
    entries = readdirSync(agentsDir);
  } catch {
    return [];
  }

  const slugs: string[] = [];
  for (const entry of entries) {
    if (!isValidSlug(entry)) continue;
    const candidateDir = join(agentsDir, entry);
    const agentsFile = join(candidateDir, "AGENTS.md");
    try {
      if (statSync(candidateDir).isDirectory() && existsSync(agentsFile) && statSync(agentsFile).isFile()) {
        slugs.push(entry);
      }
    } catch {
      // Ignore unreadable entries without failing discovery.
    }
  }
  return slugs.sort();
}
