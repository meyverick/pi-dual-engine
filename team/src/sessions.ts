import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export type LinkedSessionFile = {
  readonly file: string;
  readonly sessionId: string;
};

/**
 * Create a fresh, unstarted Pi session file as a child of the given main session.
 * The child starts blank with only the `parentSession` lineage header; worker
 * persona identity comes from the hub's environment handshake rather than custom
 * session entries. Created exclusively (`wx`) so an existing file is never overwritten.
 */
export function createLinkedSessionFile(options: {
  readonly cwd: string;
  readonly sessionDir: string;
  readonly parentSessionFile: string;
  readonly id?: string;
}): LinkedSessionFile {
  const manager = SessionManager.create(options.cwd, options.sessionDir, {
    parentSession: options.parentSessionFile,
    ...(options.id === undefined ? {} : { id: options.id }),
  });

  const header = manager.getHeader();
  const file = manager.getSessionFile();
  if (!header || !file) {
    throw new Error("Failed to create linked session: no session file was produced.");
  }
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, "wx");
  try {
    writeFileSync(fd, `${JSON.stringify(header)}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
  return { file, sessionId: header.id };
}
