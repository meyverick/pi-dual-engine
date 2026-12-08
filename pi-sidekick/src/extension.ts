import * as vscode from "vscode";
import { basename, dirname, join } from "node:path";
import { messageOf } from "./errors";
import { PiExecutableResolver } from "./pi/executable";
import { getAgentDir, getGlobalSettingsPath, getWorkspaceSettingsPath } from "./pi/paths";
import { isPiTeamInstalled, listPackages } from "./pi/settings";
import { mementoValidators } from "./pi/updates";
import { sessionLabel } from "./pi/sessions";
import { ConfigTreeProvider } from "./config-view";
import { SessionsTreeProvider, SessionItem, deleteSession, renameSession } from "./sessions-view";
import { SubagentRunItem } from "./subagent-rows";
import type { ChildRun } from "./pi/subagent-runs";
import { SubagentOutputProvider, SUBAGENT_OUTPUT_SCHEME, openRunOutput } from "./subagent-output";
import { SessionViewerProvider, SESSION_VIEW_SCHEME, openSessionViewer } from "./session-viewer";
import {
	ExtensionsTreeProvider,
	PiPackageItem,
	ScopeGroupItem,
	installPackage,
	uninstallPackage,
	updatePackage,
} from "./extensions-view";
import { SessionTerminalManager, configuredExecutablePath } from "./terminal-manager";
import { UpdateService, updatePi, type UpdateStatus } from "./update-service";

/**
 * Normalizes the `pi.subagents.open` argument: the context menu sends the
 * tree item, while a row click sends the plain run object the row was built
 * with. Accepts either; anything else is ignored.
 */
function asChildRun(item: SubagentRunItem | ChildRun | undefined): ChildRun | undefined {
	if (item instanceof SubagentRunItem) return item.run;
	if (item && typeof (item as ChildRun).runId === "string" && typeof (item as ChildRun).sessionFile === "string") {
		return item as ChildRun;
	}
	return undefined;
}

/** Resolves the folder a new session should run in, asking only when ambiguous. */
async function pickWorkspaceFolder(): Promise<string | undefined> {
	const folders = vscode.workspace.workspaceFolders ?? [];
	if (folders.length === 0) {
		void vscode.window.showInformationMessage("Open a folder before starting a pi session.");
		return undefined;
	}
	if (folders.length === 1) return folders[0]?.uri.fsPath;
	const picked = await vscode.window.showQuickPick(
		folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, path: folder.uri.fsPath })),
		{ placeHolder: "Select the folder for the new pi session" },
	);
	return picked?.path;
}

export interface ActivationOptions {
	/** Injected in tests; the real service talks to the registry. */
	updates?: UpdateStatus;
}

export function activate(context: vscode.ExtensionContext, options?: ActivationOptions): void {
	const resolver = new PiExecutableResolver();
	const identityDir = join(context.globalStorageUri.fsPath, "terminal-identity");
	const bridgePath = join(context.extensionUri.fsPath, "bridge", "pi-session-bridge.js");
	const terminals = new SessionTerminalManager(resolver, identityDir, bridgePath);
	const sessions = new SessionsTreeProvider();
	const subagentOutput = new SubagentOutputProvider();
	const sessionViewer = new SessionViewerProvider();
	const updates =
		options?.updates ??
		new UpdateService({
			resolver,
			configuredPath: configuredExecutablePath,
			workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
			validators: mementoValidators(context.globalState),
		});
	const extensions = new ExtensionsTreeProvider(updates, undefined, () => void refreshTeamInstalled());
	const config = new ConfigTreeProvider();

	const packageSettingsPaths = () => {
		const folder = vscode.workspace.workspaceFolders?.[0];
		return {
			globalSettings: getGlobalSettingsPath(getAgentDir()),
			workspaceSettings: folder ? getWorkspaceSettingsPath(folder.uri.fsPath) : undefined,
		};
	};

	let teamInstalledRequest = 0;
	const refreshTeamInstalled = async (): Promise<void> => {
		const request = ++teamInstalledRequest;
		const paths = packageSettingsPaths();
		const entries = await listPackages(paths);
		const installed = await isPiTeamInstalled(entries, {
			global: dirname(paths.globalSettings),
			workspace: paths.workspaceSettings ? dirname(paths.workspaceSettings) : undefined,
		});
		// A slow read must not overwrite a newer answer.
		if (request !== teamInstalledRequest) return;
		await vscode.commands.executeCommand("setContext", "pi.teamInstalled", installed);
	};

	let settingsWatchers: vscode.Disposable[] = [];
	const watchSettingsFiles = (): void => {
		for (const watcher of settingsWatchers) watcher.dispose();
		settingsWatchers = [];
		const paths = packageSettingsPaths();
		const onChange = (): void => extensions.refresh();
		const watch = (filePath: string): void => {
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(vscode.Uri.file(dirname(filePath)), basename(filePath)),
			);
			watcher.onDidChange(onChange);
			watcher.onDidCreate(onChange);
			watcher.onDidDelete(onChange);
			settingsWatchers.push(watcher);
		};
		watch(paths.globalSettings);
		if (paths.workspaceSettings) watch(paths.workspaceSettings);
	};
	watchSettingsFiles();
	void refreshTeamInstalled();

	const sessionsView = vscode.window.createTreeView("pi.sessionsView", { treeDataProvider: sessions });
	const extensionsView = vscode.window.createTreeView("pi.extensionsView", { treeDataProvider: extensions });
	const configView = vscode.window.createTreeView("pi.configView", { treeDataProvider: config });

	const packageDeps = {
		resolver,
		terminals,
		provider: extensions,
		updates,
		configuredPath: configuredExecutablePath,
		workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
	};
	const renameDeps = { terminals, provider: sessions };

	let updatesStarted = false;
	const startUpdates = (): void => {
		if (updatesStarted) return;
		updatesStarted = true;
		updates.ensureChecked();
	};

	void vscode.commands.executeCommand("setContext", "pi.piUpdateAvailable", updates.pi !== undefined);

	context.subscriptions.push(
		terminals,
		sessions,
		extensions,
		config,
		updates,
		sessionsView,
		extensionsView,
		configView,

		updates.onDidChange(() => {
			extensions.refresh();
			void vscode.commands.executeCommand("setContext", "pi.piUpdateAvailable", updates.pi !== undefined);
		}),

		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			watchSettingsFiles();
			sessions.refresh();
			extensions.refresh();
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("pi.executablePath")) resolver.invalidate();
		}),
		sessionsView.onDidChangeVisibility((event) => {
			sessions.setVisible(event.visible);
			if (!event.visible) return;
			sessions.refresh();
			startUpdates();
		}),
		vscode.workspace.registerTextDocumentContentProvider(SUBAGENT_OUTPUT_SCHEME, subagentOutput),
		vscode.workspace.registerTextDocumentContentProvider(SESSION_VIEW_SCHEME, sessionViewer),
		extensionsView.onDidChangeVisibility((event) => {
			if (!event.visible) return;
			extensions.refresh();
			startUpdates();
		}),
		configView.onDidChangeVisibility((event) => {
			if (event.visible) config.refresh();
		}),

		vscode.commands.registerCommand("pi.session.new", async () => {
			const cwd = await pickWorkspaceFolder();
			if (!cwd) return;
			try {
				await terminals.open({ cwd, label: "new session" });
				sessions.refresh();
			} catch (error) {
				void vscode.window.showErrorMessage(messageOf(error));
			}
		}),

		vscode.commands.registerCommand("pi.session.newLead", async () => {
			const cwd = await pickWorkspaceFolder();
			if (!cwd) return;
			try {
				await terminals.open({ cwd, label: "new lead session", lead: true });
				sessions.refresh();
			} catch (error) {
				void vscode.window.showErrorMessage(messageOf(error));
			}
		}),

		vscode.commands.registerCommand(
			"pi.session.open",
			async (argument: { filePath: string; label: string; cwd: string }) => {
				try {
					await terminals.openOrFocus({ cwd: argument.cwd, label: argument.label, sessionFile: argument.filePath });
					sessions.refresh();
				} catch (error) {
					void vscode.window.showErrorMessage(messageOf(error));
				}
			},
		),

		vscode.commands.registerCommand(
			"pi.session.openLead",
			// A context-menu click passes the tree item itself; other callers pass the plain shape.
			async (argument: SessionItem | { filePath: string; label: string; cwd: string } | undefined) => {
				try {
					const target =
						argument instanceof SessionItem
							? { filePath: argument.summary.filePath, label: sessionLabel(argument.summary), cwd: argument.cwd }
							: argument;
					if (!target?.filePath) return;
					await terminals.openOrFocus({
						cwd: target.cwd,
						label: target.label,
						sessionFile: target.filePath,
						lead: true,
					});
					sessions.refresh();
				} catch (error) {
					void vscode.window.showErrorMessage(messageOf(error));
				}
			},
		),

		vscode.commands.registerCommand(
			"pi.session.view",
			async (argument: SessionItem | { filePath: string; label?: string } | undefined) => {
				try {
					const filePath = argument instanceof SessionItem ? argument.summary.filePath : argument?.filePath;
					if (!filePath) return;
					await openSessionViewer(filePath);
				} catch (error) {
					void vscode.window.showErrorMessage(messageOf(error));
				}
			},
		),
		vscode.commands.registerCommand("pi.session.rename", (item: SessionItem | undefined) =>
			item instanceof SessionItem ? renameSession(item, renameDeps) : undefined,
		),
		vscode.commands.registerCommand("pi.session.delete", (item: SessionItem | undefined) =>
			item instanceof SessionItem ? deleteSession(item, renameDeps) : undefined,
		),

		vscode.commands.registerCommand("pi.extension.install", (item: ScopeGroupItem) =>
			item instanceof ScopeGroupItem ? installPackage(item, packageDeps) : undefined,
		),
		vscode.commands.registerCommand("pi.extension.update", (item: PiPackageItem | undefined) =>
			item instanceof PiPackageItem ? updatePackage(item, packageDeps) : undefined,
		),
		vscode.commands.registerCommand("pi.extension.uninstall", (item: PiPackageItem | undefined) =>
			item instanceof PiPackageItem ? uninstallPackage(item, packageDeps) : undefined,
		),
		vscode.commands.registerCommand("pi.self.update", () =>
			updatePi({ resolver, configuredPath: configuredExecutablePath, updates, terminals }),
		),
		vscode.commands.registerCommand("pi.updates.refresh", () => updates.invalidate()),
		vscode.commands.registerCommand("pi.config.refresh", () => config.refresh()),
		vscode.commands.registerCommand("pi.subagents.open", (item: SubagentRunItem | ChildRun | undefined) =>
			asChildRun(item) ? openRunOutput(asChildRun(item) as ChildRun) : undefined,
		),
		{ dispose: () => settingsWatchers.forEach((watcher) => watcher.dispose()) },
	);
}

export function deactivate(): void {}
