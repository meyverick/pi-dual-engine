import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureStateDir } from "./project.ts";
import { writeJsonAtomic } from "./store.ts";

export type TeamMember = {
  readonly handle: string;
  readonly sessionId: string;
  readonly joinedAt: string;
};

export type TeamRecord = {
  readonly members: TeamMember[];
};

type TeamsFile = {
  readonly teams: Record<string, TeamRecord>;
};

function readJsonSafe(filePath: string): TeamsFile | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as TeamsFile;
  } catch {
    return undefined;
  }
}

/**
 * Project registry binding Pi sessions to teams, stored at `<state>/teams.json`.
 * A session belongs to exactly one team; teams are written only by the daemon
 * through this class (single writer, atomic writes).
 */
export class TeamRegistry {
  readonly homeDir: string;
  private cache: Record<string, TeamRecord> | undefined;

  constructor(homeDir: string) {
    this.homeDir = homeDir;
    ensureStateDir(this.homeDir);
  }

  private teamsPath(): string {
    return join(this.homeDir, "teams.json");
  }

  private load(): Record<string, TeamRecord> {
    if (!this.cache) {
      const loaded = readJsonSafe(this.teamsPath());
      this.cache = loaded?.teams ? { ...loaded.teams } : {};
    }
    return this.cache;
  }

  private save(map: Record<string, TeamRecord>): void {
    writeJsonAtomic(this.teamsPath(), { teams: map });
  }

  private findTeamId(map: Record<string, TeamRecord>, sessionId: string): string | undefined {
    for (const [teamId, team] of Object.entries(map)) {
      if (team.members.some((m) => m.sessionId === sessionId)) return teamId;
    }
    return undefined;
  }

  teamOf(sessionId: string): string | undefined {
    return this.findTeamId(this.load(), sessionId);
  }

  /**
   * Resolve the team for a registering session: a bound session rejoins its
   * team (refreshing its handle), otherwise a new team of one is created.
   */
  resolve(piSessionId: string, handle: string): { readonly teamId: string; readonly created: boolean } {
    const map = this.load();
    const existingId = this.findTeamId(map, piSessionId);
    if (existingId) {
      const team = map[existingId];
      if (!team) throw new Error("Team registry is inconsistent.");
      map[existingId] = {
        members: team.members.map((m) => (m.sessionId === piSessionId ? { ...m, handle } : m)),
      };
      this.save(map);
      return { teamId: existingId, created: false };
    }
    const teamId = randomUUID();
    map[teamId] = {
      members: [{ handle, sessionId: piSessionId, joinedAt: new Date().toISOString() }],
    };
    this.save(map);
    return { teamId, created: true };
  }

  /**
   * Bind a batch of new members into a team. All-or-nothing: any already-bound
   * Pi session ID (anywhere, including within the batch) or unknown team
   * rejects the whole batch with no change.
   */
  bindMembers(
    teamId: string,
    members: readonly { readonly handle: string; readonly sessionId: string }[],
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const map = this.load();
    const team = map[teamId];
    if (!team) {
      return { ok: false, reason: `Team "${teamId}" does not exist.` };
    }
    const seen = new Set<string>();
    for (const member of members) {
      if (seen.has(member.sessionId)) {
        return { ok: false, reason: `Pi session "${member.sessionId}" is listed twice.` };
      }
      seen.add(member.sessionId);
      const bound = this.findTeamId(map, member.sessionId);
      if (bound) {
        return { ok: false, reason: `Pi session "${member.sessionId}" is already bound to a team.` };
      }
    }
    const now = new Date().toISOString();
    map[teamId] = {
      members: [
        ...team.members,
        ...members.map((m) => ({ handle: m.handle, sessionId: m.sessionId, joinedAt: now })),
      ],
    };
    this.save(map);
    return { ok: true };
  }

  /**
   * Release a session's membership on disconnect. The binding is retained so a
   * reload or resume with the same Pi session ID rejoins the same team; only a
   * team left with no members and no threads is removed entirely.
   */
  release(sessionId: string, hasThreads: (teamId: string) => boolean): { readonly removedTeam?: string } {
    const map = this.load();
    const teamId = this.findTeamId(map, sessionId);
    if (!teamId) return {};
    const team = map[teamId];
    if (!team) return {};
    const remaining = team.members.filter((m) => m.sessionId !== sessionId);
    if (remaining.length === 0 && !hasThreads(teamId)) {
      delete map[teamId];
      this.save(map);
      return { removedTeam: teamId };
    }
    return {};
  }

  exists(): boolean {
    return existsSync(this.teamsPath());
  }

  /** Ensure a team record exists (used for the legacy team, which has no members). */
  ensureTeam(teamId: string): void {
    const map = this.load();
    if (!map[teamId]) {
      map[teamId] = { members: [] };
      this.save(map);
    }
  }
}

/**
 * One-time move of the pre-team flat mailbox (`threads.json` + `threads/`)
 * into the member-less `legacy` team, stamping each thread with its home.
 * Runs at daemon start; a no-op once the legacy folder exists.
 */
export function migrateLegacyThreads(homeDir: string, teams: TeamRegistry): void {
  const flatJson = join(homeDir, "threads.json");
  const legacyDir = join(homeDir, "legacy");
  if (!existsSync(flatJson) || existsSync(join(legacyDir, "threads.json"))) return;

  mkdirSync(join(legacyDir, "threads"), { recursive: true });
  const raw = readJsonSafe(join(homeDir, "threads.json")) as
    | { threads?: Record<string, { slug?: string; home?: string }> }
    | undefined;
  const threads: Record<string, unknown> = {};
  if (raw?.threads) {
    for (const [slug, thread] of Object.entries(raw.threads)) {
      threads[slug] = { ...thread, slug: thread.slug ?? slug, home: thread.home ?? "legacy" };
    }
  }
  writeJsonAtomic(join(legacyDir, "threads.json"), { threads });
  const flatThreadsDir = join(homeDir, "threads");
  if (existsSync(flatThreadsDir)) {
    for (const entry of readdirSync(flatThreadsDir)) {
      if (entry.endsWith(".jsonl")) {
        renameSync(join(flatThreadsDir, entry), join(legacyDir, "threads", entry));
      }
    }
    try {
      rmSync(flatThreadsDir, { recursive: true });
    } catch {
      // Leave an unreadable directory alone.
    }
  }
  rmSync(flatJson);
  teams.ensureTeam("legacy");
}
