/**
 * pi extension: reports which session this process has open.
 *
 * The extension host knows only the session a terminal was launched with, and
 * pi switches sessions in-process (`/resume`, `/new`, `/fork`, `/clone`,
 * `/import`). This reporter writes that fact to a file the host reads when it
 * needs to decide whether a session is in use.
 *
 * It is deliberately tiny and inert: no imports from pi, one file per terminal,
 * every failure swallowed. A reporter must never break the session it reports on.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** @param {any} pi */
export default function sessionBridge(pi) {
	const terminalId = process.env.PI_VSCODE_TERMINAL_ID;
	const identityDir = process.env.PI_VSCODE_IDENTITY_DIR;
	if (!terminalId || !identityDir) return;
	// The id names a file; path syntax would escape the identity directory.
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(terminalId)) return;

	/** @param {{ reason?: string, previousSessionFile?: string }} event */
	/** @param {{ sessionManager?: { getSessionFile?: () => string | undefined } }} ctx */
	const report = async (event, ctx) => {
		try {
			const sessionFile = ctx?.sessionManager?.getSessionFile?.();
			const payload = {
				terminalId,
				sessionFile: sessionFile ?? null,
				reason: event?.reason ?? "unknown",
				previousSessionFile: event?.previousSessionFile ?? null,
				updatedAt: new Date().toISOString(),
			};

			await mkdir(identityDir, { recursive: true });
			const target = join(identityDir, `${terminalId}.json`);
			const temporary = `${target}.${process.pid}.tmp`;
			await writeFile(temporary, `${JSON.stringify(payload)}\n`, "utf8");
			await rename(temporary, target);
		} catch {
			// Losing a report degrades the guard to launch-time information.
		}
	};

	pi.on("session_start", report);
}
