import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamRegistry } from "../src/teams.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-messenger-teams-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("TeamRegistry", () => {
  test("unbound session starts a team of one and re-resolving is idempotent", () => {
    const home = makeTempDir();
    const registry = new TeamRegistry(home);

    const first = registry.resolve("pi-session-1", "lead");
    expect(first.created).toBe(true);

    const second = registry.resolve("pi-session-1", "lead-renamed");
    expect(second).toEqual({ teamId: first.teamId, created: false });

    // Handle refresh is persisted: a re-instantiated registry sees it.
    const reopened = new TeamRegistry(home);
    expect(reopened.teamOf("pi-session-1")).toBe(first.teamId);
    const raw = JSON.parse(readFileSync(join(home, "teams.json"), "utf8")) as {
      teams: Record<string, { members: { handle: string; sessionId: string }[] }>;
    };
    expect(raw.teams[first.teamId]?.members).toEqual([
      expect.objectContaining({ handle: "lead-renamed", sessionId: "pi-session-1" }),
    ]);
  });

  test("bindMembers is all-or-nothing on already-bound identifiers", () => {
    const home = makeTempDir();
    const registry = new TeamRegistry(home);
    const { teamId } = registry.resolve("pi-session-1", "lead");

    const ok = registry.bindMembers(teamId, [
      { handle: "backend", sessionId: "pi-session-2" },
      { handle: "qa", sessionId: "pi-session-3" },
    ]);
    expect(ok).toEqual({ ok: true });
    expect(registry.teamOf("pi-session-2")).toBe(teamId);

    // One already-bound identifier rejects the whole batch.
    const bad = registry.bindMembers(teamId, [
      { handle: "fresh", sessionId: "pi-session-4" },
      { handle: "backend-clone", sessionId: "pi-session-2" },
    ]);
    expect(bad.ok).toBe(false);
    expect(registry.teamOf("pi-session-4")).toBeUndefined();

    // Duplicate identifier within the batch rejects the whole batch.
    const dup = registry.bindMembers(teamId, [
      { handle: "x", sessionId: "pi-session-5" },
      { handle: "y", sessionId: "pi-session-5" },
    ]);
    expect(dup.ok).toBe(false);
    expect(registry.teamOf("pi-session-5")).toBeUndefined();

    // Unknown team is rejected.
    expect(registry.bindMembers("no-such-team", [{ handle: "z", sessionId: "pi-session-6" }]).ok).toBe(false);
  });

  test("release removes idle solo teams but keeps teams with threads or members", () => {
    const home = makeTempDir();
    const registry = new TeamRegistry(home);

    // Solo team with no threads is removed on disconnect.
    const solo = registry.resolve("pi-session-1", "solo");
    expect(registry.release("pi-session-1", () => false)).toEqual({ removedTeam: solo.teamId });
    expect(registry.teamOf("pi-session-1")).toBeUndefined();
    expect(new TeamRegistry(home).teamOf("pi-session-1")).toBeUndefined();

    // Solo team with threads is kept, binding retained for reload/resume.
    const withThreads = registry.resolve("pi-session-2", "writer");
    expect(registry.release("pi-session-2", () => true)).toEqual({});
    const kept = JSON.parse(readFileSync(join(home, "teams.json"), "utf8")) as {
      teams: Record<string, { members: { handle: string; sessionId: string }[] }>;
    };
    expect(kept.teams[withThreads.teamId]?.members.map((m) => m.sessionId)).toEqual(["pi-session-2"]);
    expect(new TeamRegistry(home).teamOf("pi-session-2")).toBe(withThreads.teamId);

    // Team with two members keeps the team when one leaves.
    const team = registry.resolve("pi-session-3", "lead");
    const bound = registry.bindMembers(team.teamId, [{ handle: "backend", sessionId: "pi-session-4" }]);
    expect(bound).toEqual({ ok: true });
    expect(registry.release("pi-session-3", () => false)).toEqual({});
    expect(registry.teamOf("pi-session-4")).toBe(team.teamId);
  });

  test("state round-trips through a simulated restart", () => {
    const home = makeTempDir();
    const before = new TeamRegistry(home);
    const { teamId } = before.resolve("pi-session-1", "lead");
    before.bindMembers(teamId, [{ handle: "backend", sessionId: "pi-session-2" }]);

    const after = new TeamRegistry(home);
    expect(after.teamOf("pi-session-1")).toBe(teamId);
    expect(after.teamOf("pi-session-2")).toBe(teamId);
    expect(after.teamOf("pi-session-unknown")).toBeUndefined();

    // Corrupt JSON reads as empty rather than throwing.
    writeFileSync(join(home, "teams.json"), "not json{{", "utf8");
    const corrupt = new TeamRegistry(home);
    expect(corrupt.teamOf("pi-session-1")).toBeUndefined();
  });

  test("constructor creates the state directory with its ignore file", () => {
    const dir = join(makeTempDir(), ".pi", "messenger");
    expect(existsSync(dir)).toBe(false);
    new TeamRegistry(dir);
    expect(existsSync(join(dir, ".gitignore"))).toBe(true);
  });
});
