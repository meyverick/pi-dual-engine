import * as vscode from "vscode";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { messageOf } from "./errors";
import { getAgentDir, getGlobalSettingsPath, getWorkspaceSessionDir } from "./pi/paths";
import {
	appendSessionName,
	listSessions,
	sessionLabel,
	type SessionSummary,
	type SessionSummaryCache,
	type SessionSummaryReader,
} from "./pi/sessions";
import { readSettingsFile } from "./pi/settings";
import type { SessionTerminalManager } from "./terminal-manager";
import {
	buildModel,
	createRunCache,
	discoverRuns,
	findRunRoots,
	type ChildRun,
	type RunFileCache,
} from "./pi/subagent-runs";
import {
	createTurnCache,
	readTurnBoundaries,
	readTailBytes,
	type TurnBoundary,
	type TurnCache,
} from "./pi/session-turns";
import { buildSessionChildren, SubagentRunItem, TurnFolderItem } from "./subagent-rows";

/** A turn streams many writes; collapse them into one rebuild. */
const WATCH_DEBOUNCE_MS = 750;

/** Active runs keep the view fresh while it is visible. */
const SUBAGENT_POLL_INTERVAL_MS = 5000;

function hasActiveRun(run: ChildRun): boolean {
	if ((run.state === "queued" || run.state === "running") && !run.stale) return true;
	return run.children.some(hasActiveRun);
}

function relativeTime(timestamp: number): string {
	const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
	if (seconds < 60) return "just now";
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
	return `${Math.floor(seconds / 86400)}d ago`;
}

export class SessionItem extends vscode.TreeItem {
	constructor(
		readonly summary: SessionSummary,
		readonly cwd: string,
		folderName: string,
		multipleFolders: boolean,
		hasChildren = false,
	) {
		super(sessionLabel(summary), hasChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);

		const relative = relativeTime(summary.lastActivity);
		this.id = summary.filePath;
		this.contextValue = "piSessionItem";
		this.description = multipleFolders ? `${folderName} · ${relative}` : relative;

		const tooltip = [
			`ID: ${summary.id}`,
			`Folder: ${cwd}`,
			`File: ${summary.filePath}`,
			`Last activity: ${new Date(summary.lastActivity).toLocaleString()}`,
		];
		if (summary.preview) tooltip.unshift(`First message: ${summary.preview}`);
		this.tooltip = tooltip.join("\n");

		this.iconPath = new vscode.ThemeIcon("history");
		this.command = {
			command: "pi.session.open",
			title: "Open Session",
			arguments: [{ filePath: summary.filePath, label: sessionLabel(summary), cwd }],
		};
	}
}

interface SessionRow {
	summary: SessionSummary;
	cwd: string;
	folderName: string;
}

export interface SessionsProviderOptions {
	/** Reused across refreshes so unchanged session files are never read again. */
	cache?: SessionSummaryCache;
	/** Injected in tests so reads can be counted or delayed. */
	readSummary?: SessionSummaryReader;
	/** Reused across refreshes so unchanged run files are never re-read. */
	runCache?: RunFileCache;
	/** Reused across expansions so turn boundaries are read once per session file. */
	turnCache?: TurnCache;
	/** Injected in tests; defaults to discovering run files on disk. */
	listRuns?: (roots: string[]) => ChildRun[] | Promise<ChildRun[]>;
	/** Injected in tests; defaults to scanning the temp directory. */
	findRoots?: () => string[];
	/** Injected in tests; defaults to reading the session file's tail. */
	readTurns?: (filePath: string) => { boundaries: TurnBoundary[]; truncated: boolean } | undefined | Promise<{ boundaries: TurnBoundary[]; truncated: boolean } | undefined>;
	env?: NodeJS.ProcessEnv;
	tmpDir?: string;
	debounceMs?: number;
	pollIntervalMs?: number;
}

/**
 * The Sessions view: every pi session belonging to the open folder, newest
 * first. It watches the session folders so a name changed from inside pi shows
 * up without a manual refresh.
 */
export class SessionsTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<vscode.TreeItem | undefined>();
	readonly onDidChangeTreeData = this.emitter.event;

	private readonly cache: SessionSummaryCache;
	private readonly readSummary: SessionSummaryReader | undefined;
	private readonly runCache: RunFileCache;
	private readonly turnCache: TurnCache;
	private watchers: vscode.FileSystemWatcher[] = [];
	private watchedKey = "";
	private runWatchers: vscode.FileSystemWatcher[] = [];
	private runWatchedKey = "";
	private timer: NodeJS.Timeout | undefined;
	private pollTimer: NodeJS.Timeout | undefined;
	private runTimer: NodeJS.Timeout | undefined;
	private visible = false;
	private listing: Promise<vscode.TreeItem[]> | undefined;
	private followUp: Promise<vscode.TreeItem[]> | undefined;
	private lastSessionItems = new Map<string, SessionItem>();
	private lastRunsBySession = new Map<string, ChildRun[]>();
	private lastSessionDirs: string[] = [];

	constructor(private readonly options: SessionsProviderOptions = {}) {
		this.cache = options.cache ?? new Map();
		this.readSummary = options.readSummary;
		this.runCache = options.runCache ?? createRunCache();
		this.turnCache =
			options.turnCache ??
			createTurnCache(
				(path) => {
					const stat = statSync(path);
					return { mtimeMs: stat.mtimeMs, size: stat.size, isFile: stat.isFile() };
				},
				readTailBytes,
			);
	}

	refresh(): void {
		this.emitter.fire(undefined);
	}

	getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
		return element;
	}

	/**
	 * Never runs two root listings at once. A request that arrives mid-listing
	 * gets one further listing after it, so writes made before the request are
	 * reflected instead of dropped. Child rows are built on demand and cheap.
	 */
	async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
		if (element === undefined) {
			if (!this.listing) return this.startListing();
			if (!this.followUp) {
				this.followUp = this.listing
					.catch(() => [])
					.then(() => {
						this.followUp = undefined;
						return this.startListing();
					});
			}
			return this.followUp;
		}
		if (element instanceof SessionItem) return this.getSessionChildren(element.summary.filePath);
		if (element instanceof TurnFolderItem) return element.children;
		if (element instanceof SubagentRunItem) return element.run.children.map((child) => new SubagentRunItem(child));
		return [];
	}

	private startListing(): Promise<vscode.TreeItem[]> {
		const listing = this.buildRows().finally(() => {
			if (this.listing === listing) this.listing = undefined;
		});
		this.listing = listing;
		return listing;
	}

	private async buildRows(): Promise<vscode.TreeItem[]> {
		const folders = vscode.workspace.workspaceFolders ?? [];
		if (folders.length === 0) {
			this.ensureWatchers([]);
			return [];
		}

		const settings = await readSettingsFile(getGlobalSettingsPath(getAgentDir()));

		// Several folders can resolve to one directory through a sessionDir override,
		// so the directory is the unit of work, not the folder.
		const targets = new Map<string, { cwd: string; folderName: string }>();
		for (const folder of folders) {
			const cwd = folder.uri.fsPath;
			const sessionDir = getWorkspaceSessionDir({ cwd, settingsSessionDir: settings?.sessionDir });
			if (!targets.has(sessionDir)) targets.set(sessionDir, { cwd, folderName: folder.name });
		}

		this.pruneCache([...targets.keys()]);
		this.lastSessionDirs = [...targets.keys()];

		const rows: SessionRow[] = [];
		await Promise.all(
			[...targets].map(async ([sessionDir, owner]) => {
				const sessions = await listSessions(sessionDir, { cache: this.cache, readSummary: this.readSummary });
				for (const summary of sessions) {
					rows.push({ summary, cwd: owner.cwd, folderName: owner.folderName });
				}
			}),
		);

		this.ensureWatchers([...targets.keys()]);

		// Child runs ride along with their session: discover once per listing,
		// group by session file, and mark sessions that can expand.
		const roots = this.findRoots();
		this.ensureRunWatchers(roots);
		let runs: ChildRun[] = [];
		try {
			runs = await this.listRuns(roots);
		} catch {
			// Run discovery must never break the sessions list.
			runs = [];
		}
		const groups = buildModel(runs, [...targets.keys()]);
		this.lastRunsBySession = new Map(groups.map((group) => [group.sessionFile, group.runs]));

		rows.sort((a, b) => b.summary.lastActivity - a.summary.lastActivity);
		const multipleFolders = folders.length > 1;
		const items = rows.map(
			(row) =>
				new SessionItem(
					row.summary,
					row.cwd,
					row.folderName,
					multipleFolders,
					(this.lastRunsBySession.get(row.summary.filePath) ?? []).length > 0,
				),
		);
		this.lastSessionItems = new Map(items.map((item) => [item.summary.filePath, item]));
		this.armPollTimer(groups.some((group) => group.runs.some(hasActiveRun)));
		return items;
	}

	/** Drops summaries whose directory no longer belongs to the workspace. */
	private pruneCache(seenDirs: readonly string[]): void {
		const keep = new Set(seenDirs);
		for (const key of [...this.cache.keys()]) {
			if (!keep.has(dirname(key))) this.cache.delete(key);
		}
	}

	dispose(): void {
		this.clearTimer();
		this.clearPollTimer();
		this.clearRunTimer();
		this.disposeWatchers();
		this.disposeRunWatchers();
		this.cache.clear();
		this.runCache.clear();
		this.turnCache.entries.clear();
		this.lastSessionItems.clear();
		this.lastRunsBySession.clear();
		this.listing = undefined;
		this.followUp = undefined;
		this.emitter.dispose();
	}

	private ensureWatchers(dirs: string[]): void {
		// A watcher created before its folder exists never fires, so the folder's
		// presence is part of the identity that decides whether to rebuild.
		const infos = dirs.map((dir) => ({ dir, exists: existsSync(dir) }));
		const key = infos.map((info) => `${info.dir}:${info.exists}`).join("|");
		if (key === this.watchedKey) return;

		this.disposeWatchers();
		this.watchedKey = key;

		for (const info of infos) {
			if (!info.exists) continue;
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(vscode.Uri.file(info.dir), "*.jsonl"),
			);
			const schedule = (): void => this.scheduleRefresh();
			watcher.onDidChange(schedule);
			watcher.onDidCreate(schedule);
			watcher.onDidDelete(schedule);
			this.watchers.push(watcher);
		}
	}

	private disposeWatchers(): void {
		for (const watcher of this.watchers) watcher.dispose();
		this.watchers = [];
	}

	private scheduleRefresh(): void {
		this.clearTimer();
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.refresh();
		}, WATCH_DEBOUNCE_MS);
	}

	private clearTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	/** Children of one expanded session, grouped by turn. Reads the turn
	 * boundaries on demand so collapsed sessions never touch session files. */
	private async getSessionChildren(sessionFile: string): Promise<vscode.TreeItem[]> {
		let runs = this.lastRunsBySession.get(sessionFile);
		if (runs === undefined) {
			const discovered = await this.listRuns(this.findRoots());
			runs = discovered.filter((run) => run.sessionFile === sessionFile);
		}
		if (runs.length === 0) return [];
		const turns = await this.readTurns(sessionFile);
		return buildSessionChildren(sessionFile, runs, turns ?? undefined);
	}

	private findRoots(): string[] {
		if (this.options.findRoots) return this.options.findRoots();
		return findRunRoots(this.options.env ?? process.env, this.options.tmpDir ?? tmpdir());
	}

	private listRuns(roots: string[]): ChildRun[] | Promise<ChildRun[]> {
		if (this.options.listRuns) return this.options.listRuns(roots);
		return discoverRuns(roots, this.runCache);
	}

	private async readTurns(filePath: string): Promise<TurnBoundary[] | undefined> {
		if (this.options.readTurns) {
			const result = await this.options.readTurns(filePath);
			return result?.boundaries;
		}
		return readTurnBoundaries(filePath, this.turnCache)?.boundaries;
	}

	private runSignature(runs: ChildRun[] | undefined): string {
		if (!runs || runs.length === 0) return "";
		const parts: string[] = [];
		const walk = (run: ChildRun): void => {
			parts.push(`${run.runId}:${run.state}:${run.stale ? 1 : 0}`);
			[...run.children]
				.sort((a, b) => (a.runId < b.runId ? -1 : 1))
				.forEach(walk);
		};
		[...runs].sort((a, b) => (a.runId < b.runId ? -1 : 1)).forEach(walk);
		return parts.join("|");
	}

	/**
	 * Refreshes only the sessions whose runs changed. A session that gained
	 * or lost all of its runs changes shape, so the whole tree rebuilds.
	 */
	private async refreshRuns(): Promise<void> {
		const roots = this.findRoots();
		this.ensureRunWatchers(roots);
		let runs: ChildRun[];
		try {
			runs = await this.listRuns(roots);
		} catch {
			return;
		}
		const groups = buildModel(runs, this.lastSessionDirs);
		const next = new Map(groups.map((group) => [group.sessionFile, group.runs]));
		const expandable = (map: Map<string, ChildRun[]>): Set<string> =>
			new Set([...map.keys()].filter((key) => (map.get(key) ?? []).length > 0));
		const before = expandable(this.lastRunsBySession);
		const after = expandable(next);
		const structural = before.size !== after.size || [...before].some((key) => !after.has(key));
		const previous = this.lastRunsBySession;
		this.lastRunsBySession = next;
		if (structural) {
			this.refresh();
			return;
		}
		for (const [file, item] of this.lastSessionItems) {
			const changed = this.runSignature(previous.get(file)) !== this.runSignature(next.get(file));
			if (changed && next.get(file)?.length) this.emitter.fire(item);
		}
		this.armPollTimer(this.hasActiveRuns(next));
	}

	private hasActiveRuns(groups: Map<string, ChildRun[]>): boolean {
		const active = (run: ChildRun): boolean =>
			((run.state === "queued" || run.state === "running") && !run.stale) || run.children.some(active);
		for (const runs of groups.values()) {
			if (runs.some(active)) return true;
		}
		return false;
	}

	/** Called by the view's visibility handler; polling runs only while visible. */
	setVisible(visible: boolean): void {
		this.visible = visible;
		if (visible) {
			this.refresh();
		} else {
			this.clearPollTimer();
		}
	}

	private armPollTimer(active: boolean): void {
		if (!active || !this.visible || this.pollTimer) return;
		const interval = this.options.pollIntervalMs ?? SUBAGENT_POLL_INTERVAL_MS;
		this.pollTimer = setTimeout(() => {
			this.pollTimer = undefined;
			this.refresh();
		}, interval);
	}

	private clearPollTimer(): void {
		if (this.pollTimer) {
			clearTimeout(this.pollTimer);
			this.pollTimer = undefined;
		}
	}

	private ensureRunWatchers(roots: string[]): void {
		const infos = roots.map((root) => ({ root, exists: existsSync(root) }));
		const key = infos.map((info) => `${info.root}:${info.exists}`).join("|");
		if (key === this.runWatchedKey) return;

		this.disposeRunWatchers();
		this.runWatchedKey = key;

		for (const info of infos) {
			if (!info.exists) continue;
			const watcher = vscode.workspace.createFileSystemWatcher(
				new vscode.RelativePattern(vscode.Uri.file(info.root), "*/status.json"),
			);
			const schedule = (): void => this.scheduleRunRefresh();
			watcher.onDidChange(schedule);
			watcher.onDidCreate(schedule);
			watcher.onDidDelete(schedule);
			this.runWatchers.push(watcher);
		}
	}

	private disposeRunWatchers(): void {
		for (const watcher of this.runWatchers) watcher.dispose();
		this.runWatchers = [];
	}

	private scheduleRunRefresh(): void {
		this.clearRunTimer();
		const debounceMs = this.options.debounceMs ?? WATCH_DEBOUNCE_MS;
		this.runTimer = setTimeout(() => {
			this.runTimer = undefined;
			void this.refreshRuns();
		}, debounceMs);
	}

	private clearRunTimer(): void {
		if (this.runTimer) {
			clearTimeout(this.runTimer);
			this.runTimer = undefined;
		}
	}
}

export interface RenameDeps {
	terminals: SessionTerminalManager;
	provider: SessionsTreeProvider;
}

export async function deleteSession(item: SessionItem, deps: RenameDeps): Promise<void> {
	const filePath = item.summary.filePath;
	const label = sessionLabel(item.summary);

	// Checked before the dialog: a refused delete should not ask for permission.
	if (deps.terminals.isSessionOpen(filePath)) {
		void vscode.window.showInformationMessage(
			`Close the terminal tab running "${label}" before deleting it.`,
		);
		return;
	}

	const confirmation = await vscode.window.showWarningMessage(
		`Delete session "${label}"?`,
		{
			modal: true,
			detail: `${filePath}\n\nThe file is moved to the system trash where the platform provides one.`,
		},
		"Delete",
	);
	if (confirmation !== "Delete") return;

	try {
		await vscode.workspace.fs.delete(vscode.Uri.file(filePath), { useTrash: true });
		deps.provider.refresh();
		void vscode.window.showInformationMessage(`Deleted "${label}".`);
	} catch (error) {
		void vscode.window.showErrorMessage(`Delete failed: ${messageOf(error)}`);
	}
}

export async function renameSession(item: SessionItem, deps: RenameDeps): Promise<void> {
	if (deps.terminals.isSessionOpen(item.summary.filePath)) {
		void vscode.window.showInformationMessage(
			"This session is open in a terminal. Rename it there with /name so the running session stays in sync.",
		);
		return;
	}

	const name = await vscode.window.showInputBox({
		prompt: "Session name",
		value: item.summary.name ?? "",
		placeHolder: "e.g. refactor-auth",
		validateInput: (value) => (value.trim().length > 0 ? undefined : "Enter a name"),
	});
	if (name === undefined) return;

	try {
		await appendSessionName(item.summary.filePath, name);
		deps.provider.refresh();
		void vscode.window.showInformationMessage(`Renamed session to "${name.trim()}".`);
	} catch (error) {
		void vscode.window.showErrorMessage(`Rename failed: ${messageOf(error)}`);
	}
}
