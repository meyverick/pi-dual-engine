import { SessionManager } from "@earendil-works/pi-coding-agent";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { TEAM_AGENT_ENTRY_TYPE } from "./state.ts";

export type LinkedSessionFile = {
  readonly file: string;
  readonly sessionId: string;
};

/**
 * Create a fresh, unstarted Pi session file as a child of the given session.
 * The child starts blank: only the `team-agent` entry is seeded (so it loads
 * the persona on resume) plus the `parentSession` lineage header. Nothing is
 * started, reloaded, or switched. The file is created exclusively and an
 * existing file is never overwritten.
 */
export function createLinkedSessionFile(options: {
  readonly cwd: string;
  readonly sessionDir: string;
  readonly parentSessionFile: string;
  readonly slug: string;
  readonly id?: string;
}): LinkedSessionFile {
  const manager = SessionManager.create(options.cwd, options.sessionDir, {
    parentSession: options.parentSessionFile,
    ...(options.id === undefined ? {} : { id: options.id }),
  });
  manager.appendCustomEntry(TEAM_AGENT_ENTRY_TYPE, { slug: options.slug });

  const header = manager.getHeader();
  const file = manager.getSessionFile();
  if (!header || !file) {
    throw new Error("Failed to create linked session: no session file was produced.");
  }
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, "wx");
  try {
    writeFileSync(fd, `${JSON.stringify(header)}\n`, "utf8");
    for (const entry of manager.getEntries()) {
      writeFileSync(fd, `${JSON.stringify(entry)}\n`, "utf8");
    }
  } finally {
    closeSync(fd);
  }
  return { file, sessionId: header.id };
}
