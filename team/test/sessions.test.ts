import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLinkedSessionFile } from "../src/sessions.ts";
import { TEAM_AGENT_ENTRY_TYPE } from "../src/state.ts";

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("createLinkedSessionFile", () => {
  test("creates a child session file with lineage and only the team-agent entry", () => {
    const cwd = makeDir("pi-team-sess-cwd-");
    const sessionDir = makeDir("pi-team-sess-dir-");
    const parentFile = join(makeDir("pi-team-sess-parent-"), "parent.jsonl");

    const created = createLinkedSessionFile({
      cwd,
      sessionDir,
      parentSessionFile: parentFile,
      slug: "backend",
      id: "test-child-1",
    });

    expect(created.sessionId).toBe("test-child-1");
    const loaded = SessionManager.open(created.file);
    expect(loaded.getHeader()?.parentSession).toBe(parentFile);
    expect(loaded.getHeader()?.id).toBe("test-child-1");
    const entries = loaded.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.type).toBe("custom");
    expect(entries[0]).toMatchObject({ customType: TEAM_AGENT_ENTRY_TYPE, data: { slug: "backend" } });

    // No other entry type appears in the file.
    const raw = readFileSync(created.file, "utf8").trim().split("\n");
    expect(raw).toHaveLength(2);
    expect(raw.map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(["session", "custom"]);
  });

  test("never overwrites an existing file", async () => {
    const cwd = makeDir("pi-team-sess-noc-");
    const sessionDir = makeDir("pi-team-sess-nod-");
    const parentFile = join(makeDir("pi-team-sess-nop-"), "parent.jsonl");

    const first = createLinkedSessionFile({
      cwd,
      sessionDir,
      parentSessionFile: parentFile,
      slug: "backend",
      id: "test-child-fixed",
    });
    const before = readFileSync(first.file, "utf8");
    await new Promise((r) => setTimeout(r, 10));
    const second = createLinkedSessionFile({
      cwd,
      sessionDir,
      parentSessionFile: parentFile,
      slug: "qa",
      id: "test-child-fixed",
    });
    // A different timestamp means a different file; the first file is untouched.
    expect(second.file).not.toBe(first.file);
    expect(readFileSync(first.file, "utf8")).toBe(before);
    expect(readdirSync(sessionDir)).toHaveLength(2);
  });
});
