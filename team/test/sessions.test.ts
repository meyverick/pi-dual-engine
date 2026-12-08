import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLinkedSessionFile } from "../src/sessions.ts";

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
  test("creates a blank child session file carrying only the parentSession lineage header", () => {
    const cwd = makeDir("pi-team-sess-cwd-");
    const sessionDir = makeDir("pi-team-sess-dir-");
    const parentFile = join(makeDir("pi-team-sess-parent-"), "parent.jsonl");

    const created = createLinkedSessionFile({
      cwd,
      sessionDir,
      parentSessionFile: parentFile,
      id: "test-child-1",
    });

    expect(created.sessionId).toBe("test-child-1");
    const loaded = SessionManager.open(created.file);
    expect(loaded.getHeader()?.parentSession).toBe(parentFile);
    expect(loaded.getHeader()?.id).toBe("test-child-1");
    expect(loaded.getEntries()).toHaveLength(0);

    const raw = readFileSync(created.file, "utf8").trim().split("\n");
    expect(raw).toHaveLength(1);
    expect((JSON.parse(raw[0] ?? "{}") as { type: string }).type).toBe("session");
  });

  test("never overwrites an existing file", async () => {
    const cwd = makeDir("pi-team-sess-noc-");
    const sessionDir = makeDir("pi-team-sess-nod-");
    const parentFile = join(makeDir("pi-team-sess-nop-"), "parent.jsonl");

    const first = createLinkedSessionFile({
      cwd,
      sessionDir,
      parentSessionFile: parentFile,
      id: "test-child-fixed",
    });
    const before = readFileSync(first.file, "utf8");
    await new Promise((r) => setTimeout(r, 10));
    const second = createLinkedSessionFile({
      cwd,
      sessionDir,
      parentSessionFile: parentFile,
      id: "test-child-fixed",
    });
    expect(second.file).not.toBe(first.file);
    expect(readFileSync(first.file, "utf8")).toBe(before);
    expect(readdirSync(sessionDir)).toHaveLength(2);
  });
});
