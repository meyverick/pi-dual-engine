import * as vscode from "vscode";
import { messageOf } from "./errors";
import { runPi, MUTATING_TIMEOUT_MS, PROBE_TIMEOUT_MS, type PiExecutableResolver } from "./pi/executable";
import { getAgentDir, getGlobalSettingsPath, getWorkspaceSettingsPath } from "./pi/paths";
import { listPackages, type PiPackageEntry } from "./pi/settings";
import type { SessionTerminalManager } from "./terminal-manager";
import {
	compareVersions,
	createRegistryFetcher,
	findUpdates,
	parseVersionOutput,
	updateKey,
	type FetchLatest,
	type UpdateInfo,
	type ValidatorStore,
} from "./pi/updates";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

export interface UpdateStatus {
	readonly onDidChange: vscode.Event<void>;
	/** Set when a newer pi is published than the one that is installed. */
	readonly pi: UpdateInfo | undefined;
	package(entry: PiPackageEntry): UpdateInfo | undefined;
	/** Starts a check unless one is already running. */
	ensureChecked(): void;
	/** Forces a fresh check, used after a successful install or update. */
	invalidate(): void;
	dispose(): void;
}

export interface UpdateServiceDeps {
	resolver: PiExecutableResolver;
	configuredPath: () => string;
	workspaceRoot?: () => string | undefined;
	fetchLatest?: FetchLatest;
	/** Kept across windows so an unchanged manifest costs a 304. */
	validators?: ValidatorStore;
	readPiVersion?: (executable: string) => Promise<string | undefined>;
}

/**
 * Detects available updates for pi itself and for installed packages. The
 * result is held in memory and recomputed only when asked, never on a tree
 * refresh: network work must not sit behind the sidebar.
 */
export class UpdateService implements UpdateStatus, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChange = this.emitter.event;

	private piInfo: UpdateInfo | undefined;
	private readonly packageUpdates = new Map<string, UpdateInfo>();
	private running: Promise<void> | undefined;
	private rerun = false;
	private disposed = false;

	private readonly fetchLatest: FetchLatest;
	private readonly readPiVersion: (executable: string) => Promise<string | undefined>;

	constructor(private readonly deps: UpdateServiceDeps) {
		this.fetchLatest = deps.fetchLatest ?? createRegistryFetcher(globalThis.fetch.bind(globalThis), deps.validators);
		this.readPiVersion =
			deps.readPiVersion ??
			(async (executable) => parseVersionOutput(await runPi(executable, ["--version"], undefined, PROBE_TIMEOUT_MS)));
	}

	get pi(): UpdateInfo | undefined {
		return this.piInfo;
	}

	package(entry: PiPackageEntry): UpdateInfo | undefined {
		return this.packageUpdates.get(updateKey(entry.scope, entry.source));
	}

	ensureChecked(): void {
		if (this.running || this.disposed) return;
		this.start();
	}

	/** Starts a fresh check now, or one more once the running check finishes. */
	invalidate(): void {
		if (this.disposed) return;
		if (this.running) {
			this.rerun = true;
			return;
		}
		this.start();
	}

	dispose(): void {
		this.disposed = true;
		this.rerun = false;
		this.emitter.dispose();
		this.packageUpdates.clear();
	}

	private start(): void {
		this.running = this.check()
			.catch(() => undefined)
			.finally(() => {
				this.running = undefined;
				if (this.rerun) {
					this.rerun = false;
					this.start();
				}
			});
	}

	private async checkPi(executable: string): Promise<UpdateInfo | undefined> {
		const installed = await this.readPiVersion(executable);
		if (!installed) return undefined;
		const latest = await this.fetchLatest(PI_PACKAGE);
		if (!latest) return undefined;
		return compareVersions(installed, latest) < 0 ? { installed, latest } : undefined;
	}

	private async check(): Promise<void> {
		let executable: string;
		try {
			executable = await this.deps.resolver.resolve(this.deps.configuredPath());
		} catch {
			return;
		}

		const agentDir = getAgentDir();
		const cwd = this.deps.workspaceRoot?.();
		const entries = await listPackages({
			globalSettings: getGlobalSettingsPath(agentDir),
			workspaceSettings: cwd ? getWorkspaceSettingsPath(cwd) : undefined,
		});

		const [piInfo, updates] = await Promise.all([
			this.checkPi(executable),
			findUpdates(entries, { agentDir, cwd, fetchLatest: this.fetchLatest }),
		]);

		if (this.disposed) return;

		this.piInfo = piInfo;
		this.packageUpdates.clear();
		for (const [key, value] of updates) this.packageUpdates.set(key, value);
		this.emitter.fire();
	}
}

/** `pi update` with no target updates pi itself. */
export function updatePi(deps: {
	resolver: PiExecutableResolver;
	configuredPath: () => string;
	updates: UpdateStatus;
	terminals: SessionTerminalManager;
}): Thenable<void> {
	return (async () => {
		if (deps.terminals.hasRunningSessions()) {
			void vscode.window.showWarningMessage(
				"Close the open pi session tabs before updating pi. A running session keeps the old code and can break if files are replaced underneath it.",
			);
			return;
		}

		let executable: string;
		try {
			executable = await deps.resolver.resolve(deps.configuredPath());
		} catch (error) {
			void vscode.window.showErrorMessage(messageOf(error));
			return;
		}

		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: "Updating pi…", cancellable: true },
			async (_progress, token) => {
				try {
					await runPi(executable, ["update"], undefined, MUTATING_TIMEOUT_MS, token);
					deps.updates.invalidate();
					void vscode.window.showInformationMessage("Pi updated. Restart open sessions to use the new version.");
				} catch (error) {
					if (token.isCancellationRequested) {
						void vscode.window.showWarningMessage("Pi update cancelled.");
						return;
					}
					void vscode.window.showErrorMessage(`Update failed: ${messageOf(error)}`);
				}
			},
		);
	})();
}
