import * as vscode from "vscode";
import { messageOf } from "./errors";
import { getAgentDir, getGlobalSettingsPath, getWorkspaceSettingsPath } from "./pi/paths";
import { installArgs, normalizeInstallSource, removeArgs, updateArgs } from "./pi/commands";
import { runPi, MUTATING_TIMEOUT_MS, type PiExecutableResolver } from "./pi/executable";
import { listPackages, type PiPackageEntry, type PiScope } from "./pi/settings";
import type { UpdateInfo } from "./pi/updates";
import type { SessionTerminalManager } from "./terminal-manager";
import type { UpdateStatus } from "./update-service";

export class PiPackageItem extends vscode.TreeItem {
	constructor(
		readonly entry: PiPackageEntry,
		readonly update?: UpdateInfo,
	) {
		super(entry.source, vscode.TreeItemCollapsibleState.None);
		this.id = `${entry.scope}:${entry.source}`;
		this.description = update ? `${update.installed} → ${update.latest}` : entry.version;

		const tooltip = [`${entry.source} (${entry.scope})`];
		if (update) tooltip.push(`Update available: ${update.installed} → ${update.latest}`);
		this.tooltip = tooltip.join("\n");

		this.contextValue =
			entry.kind !== "package" ? "piExtensionEntry" : update ? "piPackageItemUpdatable" : "piPackageItem";
		this.iconPath = new vscode.ThemeIcon(entry.kind === "package" ? "package" : "extensions");
	}
}

export class ScopeGroupItem extends vscode.TreeItem {
	constructor(readonly scope: PiScope, label: string) {
		super(label, vscode.TreeItemCollapsibleState.Expanded);
		this.id = `group:${scope}`;
		this.contextValue = "piScopeGroup";
	}
}

type PackageLoader = () => Promise<PiPackageEntry[]>;

function loadInstalledPackages(): Promise<PiPackageEntry[]> {
	const folder = vscode.workspace.workspaceFolders?.[0];
	return listPackages({
		globalSettings: getGlobalSettingsPath(getAgentDir()),
		workspaceSettings: folder ? getWorkspaceSettingsPath(folder.uri.fsPath) : undefined,
	});
}

/** Installed pi packages, grouped by the scope they were installed in. */
export class ExtensionsTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.emitter.event;

	private loaded: Promise<PiPackageEntry[]> | undefined;

	constructor(
		private readonly updates: UpdateStatus,
		private readonly loadPackages: PackageLoader = loadInstalledPackages,
		private readonly onRefresh: () => void = () => {},
	) {}

	dispose(): void {
		this.loaded = undefined;
		this.emitter.dispose();
	}

	refresh(): void {
		this.loaded = undefined;
		this.emitter.fire();
		this.onRefresh();
	}

	getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
		return element;
	}

	async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
		if (element === undefined) {
			return [new ScopeGroupItem("workspace", "Workspace"), new ScopeGroupItem("global", "Global")];
		}
		if (!(element instanceof ScopeGroupItem)) return [];
		return (await this.load())
			.filter((entry) => entry.scope === element.scope)
			.map((entry) => new PiPackageItem(entry, this.updates.package(entry)));
	}

	/** Both scope groups share one read; a refresh drops it. */
	private load(): Promise<PiPackageEntry[]> {
		this.loaded ??= this.loadPackages();
		return this.loaded;
	}
}

export interface PackageActionDeps {
	resolver: PiExecutableResolver;
	terminals: SessionTerminalManager;
	provider: ExtensionsTreeProvider;
	updates: UpdateStatus;
	configuredPath: () => string;
	/** pi resolves project-scoped packages relative to its working directory. */
	workspaceRoot: () => string | undefined;
}

async function withExecutable(deps: PackageActionDeps, scope: PiScope, run: (executable: string) => Promise<void>): Promise<void> {
	if (scope === "workspace" && !deps.workspaceRoot()) {
		void vscode.window.showErrorMessage("Open a folder before changing workspace-scoped packages.");
		return;
	}

	let executable: string;
	try {
		executable = await deps.resolver.resolve(deps.configuredPath());
	} catch (error) {
		void vscode.window.showErrorMessage(messageOf(error));
		return;
	}
	await run(executable);
}

export function installPackage(group: ScopeGroupItem, deps: PackageActionDeps): Thenable<void> {
	const scope = group.scope;
	return (async () => {
		const input = await vscode.window.showInputBox({
			title: `Install into ${scope} scope`,
			prompt: "Package name, npm:<name>, git URL, local path, or a full pi install command",
			placeHolder: "pi-token-speed",
		});
		const source = normalizeInstallSource(input ?? "");
		if (!source) return;

		await withExecutable(deps, scope, async (executable) => {
			await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: `Installing ${source}…`, cancellable: true },
				async (_progress, token) => {
					try {
						await runPi(executable, installArgs(source, scope), deps.workspaceRoot(), MUTATING_TIMEOUT_MS, token);
						deps.provider.refresh();
						deps.updates.invalidate();
						deps.terminals.reloadSessions();
						void vscode.window.showInformationMessage(`Installed ${source}.`);
					} catch (error) {
						// A cancelled install may be half applied: show what is on disk.
						deps.provider.refresh();
						if (token.isCancellationRequested) {
							void vscode.window.showWarningMessage(`Install of ${source} cancelled.`);
							return;
						}
						void vscode.window.showErrorMessage(`Install failed: ${messageOf(error)}`);
					}
				},
			);
		});
	})();
}

export function updatePackage(item: PiPackageItem, deps: PackageActionDeps): Thenable<void> {
	const source = item.entry.source;
	return withExecutable(deps, item.entry.scope, async (executable) => {
		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `Updating ${source}…`, cancellable: true },
			async (_progress, token) => {
				try {
					await runPi(executable, updateArgs(source), deps.workspaceRoot(), MUTATING_TIMEOUT_MS, token);
					deps.provider.refresh();
					deps.updates.invalidate();
					deps.terminals.reloadSessions();
					void vscode.window.showInformationMessage(`Updated ${source}.`);
				} catch (error) {
					deps.provider.refresh();
					if (token.isCancellationRequested) {
						void vscode.window.showWarningMessage(`Update of ${source} cancelled.`);
						return;
					}
					void vscode.window.showErrorMessage(`Update failed: ${messageOf(error)}`);
				}
			},
		);
	});
}

export async function uninstallPackage(item: PiPackageItem, deps: PackageActionDeps): Promise<void> {
	const source = item.entry.source;
	const confirmation = await vscode.window.showWarningMessage(
		`Uninstall pi package "${source}"?`,
		{ modal: true },
		"Uninstall",
	);
	if (confirmation !== "Uninstall") return;

	await withExecutable(deps, item.entry.scope, async (executable) => {
		await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: `Uninstalling ${source}…`, cancellable: true },
			async (_progress, token) => {
				try {
					await runPi(executable, removeArgs(source, item.entry.scope), deps.workspaceRoot(), MUTATING_TIMEOUT_MS, token);
					deps.provider.refresh();
					deps.updates.invalidate();
					deps.terminals.reloadSessions();
					void vscode.window.showInformationMessage(`Uninstalled ${source}.`);
				} catch (error) {
					deps.provider.refresh();
					if (token.isCancellationRequested) {
						void vscode.window.showWarningMessage(`Uninstall of ${source} cancelled.`);
						return;
					}
					void vscode.window.showErrorMessage(`Uninstall failed: ${messageOf(error)}`);
				}
			},
		);
	});
}
