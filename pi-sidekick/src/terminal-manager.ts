import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { sessionArgs } from "./pi/commands";
import type { PiExecutableResolver } from "./pi/executable";
import { forgetTerminalReport, readTerminalReport, sweepTerminalReports } from "./pi/identity-report";

export interface OpenSessionInput {
	cwd: string;
	label: string;
	/** Absolute path of the session file to resume; omit to start a new session. */
	sessionFile?: string;
	/** Start the session as a pi-team lead coordinator (`--lead`). */
	lead?: boolean;
}

function sessionFileFrom(args: readonly string[]): string | undefined {
	const index = args.indexOf("--session");
	return index === -1 ? undefined : args[index + 1];
}

/** A renamed binary is not detected; `pi` is what this extension launches. */
function isPiShell(shellPath: string | undefined): boolean {
	if (!shellPath) return false;
	return basename(shellPath).replace(/\.(exe|cmd|bat)$/i, "") === "pi";
}

/**
 * Opens pi sessions as terminals in the editor area, so they share the tab strip
 * with files, and keeps the set needed to broadcast `/reload`.
 */
export interface TrackedTerminal {
	terminalId: string;
	/** The file the terminal was launched with; the fallback when no report exists. */
	sessionFile?: string;
	/** Launch mode; undefined for terminals with no recorded arguments, treated as plain. */
	lead?: boolean;
}

export class SessionTerminalManager implements vscode.Disposable {
	private readonly terminals = new Map<vscode.Terminal, TrackedTerminal>();
	private readonly pendingOpens = new Map<string, Promise<void>>();
	private readonly closeListener: vscode.Disposable;

	constructor(
		private readonly resolver: PiExecutableResolver,
		private readonly identityDir: string,
		private readonly bridgePath: string,
	) {
		this.closeListener = vscode.window.onDidCloseTerminal((terminal) => {
			const tracked = this.terminals.get(terminal);
			if (!tracked) return;
			this.terminals.delete(terminal);
			forgetTerminalReport(this.identityDir, tracked.terminalId);
		});
		// A window that dies without closing its terminals leaves their reports behind.
		sweepTerminalReports(this.identityDir);
		this.adoptExistingTerminals();
	}

	/**
	 * Terminals survive a window reload when persistent sessions are enabled, but
	 * this extension host restarts and loses the map. Rebuild it from the launch
	 * options VS Code kept, so reloaded sessions are still guarded against rename
	 * and still receive `/reload`.
	 */
	private adoptExistingTerminals(): void {
		for (const terminal of vscode.window.terminals) {
			if (terminal.exitStatus !== undefined) continue;

			const options = terminal.creationOptions as vscode.TerminalOptions;
			const args = options?.shellArgs;
			const lead = Array.isArray(args) ? args.includes("--lead") : undefined;
			const env = options?.env as Record<string, string | null | undefined> | undefined;
			const launchedId = env?.PI_VSCODE_TERMINAL_ID ?? undefined;
			if (launchedId) {
				const reported = readTerminalReport(this.identityDir, launchedId)?.sessionFile;
				this.terminals.set(terminal, { terminalId: launchedId, sessionFile: reported, lead });
				continue;
			}

			const sessionFile = Array.isArray(args) ? sessionFileFrom(args) : undefined;
			if (sessionFile) {
				this.terminals.set(terminal, { terminalId: randomUUID(), sessionFile, lead });
				continue;
			}
			if (isPiShell(options?.shellPath)) this.terminals.set(terminal, { terminalId: randomUUID(), lead });
		}
	}

	/** The session this terminal reports it has open, or the one it launched with. */
	private runningSession(tracked: TrackedTerminal): string | undefined {
		return readTerminalReport(this.identityDir, tracked.terminalId)?.sessionFile ?? tracked.sessionFile;
	}

	async open(input: OpenSessionInput): Promise<void> {
		const executable = await this.resolver.resolve(configuredExecutablePath());
		const terminalId = randomUUID();
		// No `name`: VS Code only listens to the shell's title sequence when the
		// extension leaves the title alone, and pi sets it to the session name.
		const terminal = vscode.window.createTerminal({
			shellPath: executable,
			shellArgs: [...sessionArgs(input.sessionFile, { lead: input.lead }), "-e", this.bridgePath],
			cwd: input.cwd,
			iconPath: new vscode.ThemeIcon("hubot"),
			location: vscode.TerminalLocation.Editor,
			env: { PI_VSCODE_TERMINAL_ID: terminalId, PI_VSCODE_IDENTITY_DIR: this.identityDir },
		});
		this.terminals.set(terminal, { terminalId, sessionFile: input.sessionFile, lead: input.lead });
		terminal.show(false);
	}

	/** The live terminal running that session file, oldest first. */
	private findSessionTerminal(sessionFile: string):
		| { terminal: vscode.Terminal; tracked: TrackedTerminal }
		| undefined {
		for (const [terminal, tracked] of this.terminals) {
			if (terminal.exitStatus !== undefined) continue;
			if (this.runningSession(tracked) !== sessionFile) continue;
			return { terminal, tracked };
		}
		return undefined;
	}

	private focusTerminal(terminal: vscode.Terminal): void {
		try {
			terminal.show(false);
		} catch {
			// The terminal is gone; the session is still on disk.
		}
	}

	/**
	 * A session file has one terminal, whatever mode it was started in: two pi
	 * processes appending to one file interleave writes. The mode is only
	 * explained, never used to open a second tab.
	 */
	private explainModeMismatch(tracked: TrackedTerminal, input: OpenSessionInput): void {
		const runningLead = tracked.lead === true;
		const requestedLead = input.lead === true;
		if (runningLead === requestedLead) return;
		const runningMode = runningLead ? "lead" : "plain";
		const requestedMode = requestedLead ? "lead" : "plain";
		void vscode.window.showInformationMessage(
			`This session is already open as a ${runningMode} session. Close its terminal to restart it as a ${requestedMode} session.`,
		);
	}

	/**
	 * Reveals and focuses the first terminal running that session file.
	 * Insertion order wins, so the oldest tab is focused when duplicates exist.
	 * Returns true when a terminal was focused.
	 */
	focusSession(sessionFile: string): boolean {
		const running = this.findSessionTerminal(sessionFile);
		if (!running) return false;
		this.focusTerminal(running.terminal);
		return true;
	}

	/**
	 * Focuses the terminal running that session, opening one only when none
	 * does. Two quick activations share one in-flight open, so exactly one
	 * terminal is created. Inputs without a session file always open.
	 */
	async openOrFocus(input: OpenSessionInput): Promise<void> {
		if (!input.sessionFile) {
			await this.open(input);
			return;
		}
		const running = this.findSessionTerminal(input.sessionFile);
		if (running) {
			this.focusTerminal(running.terminal);
			this.explainModeMismatch(running.tracked, input);
			return;
		}
		const inFlight = this.pendingOpens.get(input.sessionFile);
		if (inFlight) {
			await inFlight;
			const opened = this.findSessionTerminal(input.sessionFile);
			if (opened) {
				this.focusTerminal(opened.terminal);
				this.explainModeMismatch(opened.tracked, input);
				return;
			}
			await this.openOrFocus(input);
			return;
		}
		const task = this.open(input);
		this.pendingOpens.set(input.sessionFile, task);
		try {
			await task;
		} finally {
			this.pendingOpens.delete(input.sessionFile);
		}
	}

	/** True when this window still runs that exact session file. */
	isSessionOpen(sessionFile: string): boolean {
		for (const [terminal, tracked] of this.terminals) {
			if (terminal.exitStatus !== undefined) continue;
			if (this.runningSession(tracked) === sessionFile) return true;
		}
		return false;
	}

	/** True while at least one tracked terminal still has a live process. */
	hasRunningSessions(): boolean {
		for (const terminal of this.terminals.keys()) {
			if (terminal.exitStatus === undefined) return true;
		}
		return false;
	}

	/** Best effort: a terminal that already exited must not fail the caller. */
	reloadSessions(): void {
		for (const terminal of this.terminals.keys()) {
			if (terminal.exitStatus !== undefined) continue;
			try {
				terminal.sendText("/reload", true);
			} catch {
				// The terminal is gone; the session is still on disk.
			}
		}
	}

	dispose(): void {
		this.closeListener.dispose();
		this.terminals.clear();
	}
}

export function configuredExecutablePath(): string {
	return vscode.workspace.getConfiguration("pi").get<string>("executablePath", "");
}
