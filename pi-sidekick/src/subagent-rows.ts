import * as vscode from "vscode";
import { layoutSessionRuns } from "./pi/session-layout";
import type { ChildRun } from "./pi/subagent-runs";
import type { TurnBoundary } from "./pi/session-turns";

function elapsedSince(timestamp: number, now: number = Date.now()): string {
	const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.floor(seconds / 60 / 60)}h`;
	return `${Math.floor(seconds / 86400)}d`;
}

function statusIcon(state: string, stale: boolean): vscode.ThemeIcon {
	if (stale) return new vscode.ThemeIcon("history");
	switch (state) {
		case "queued":
			return new vscode.ThemeIcon("clock");
		case "running":
			return new vscode.ThemeIcon("sync~spin");
		case "blocked":
			return new vscode.ThemeIcon("bell");
		case "complete":
			return new vscode.ThemeIcon("check");
		case "failed":
			return new vscode.ThemeIcon("error");
		case "partial":
			return new vscode.ThemeIcon("circle-dashed");
		case "paused":
			return new vscode.ThemeIcon("debug-pause");
		case "stopped":
			return new vscode.ThemeIcon("circle-slash");
		case "rejected":
			return new vscode.ThemeIcon("x");
		default:
			return new vscode.ThemeIcon("question");
	}
}

export class SubagentRunItem extends vscode.TreeItem {
	constructor(readonly run: ChildRun) {
		super(
			run.agent ?? run.runId.slice(0, 8),
			run.children.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
		);
		const status = run.stale ? "stale" : run.state;
		const parts = [status];
		if (run.currentTool) parts.push(run.currentTool);
		parts.push(elapsedSince(run.startedAt, run.endedAt ?? Date.now()));
		this.id = `run:${run.runId}`;
		this.contextValue = "piSubagentRun";
		this.description = parts.join(" · ");
		this.iconPath = statusIcon(run.state, run.stale);
		this.tooltip = [
			`Run: ${run.runId}`,
			`Agent: ${run.agent ?? "unknown"}`,
			`State: ${status}`,
			`Session file: ${run.sessionFile}`,
			`Started: ${new Date(run.startedAt).toLocaleString()}`,
			...(run.outputPath ? [`Output: ${run.outputPath}`] : []),
		].join("\n");
		this.command = {
			command: "pi.subagents.open",
			title: "Open Run Output",
			arguments: [run],
		};
	}
}

export class TurnFolderItem extends vscode.TreeItem {
	constructor(
		readonly key: string,
		label: string,
		readonly children: vscode.TreeItem[],
		tooltip?: string,
	) {
		super(label, vscode.TreeItemCollapsibleState.Collapsed);
		this.id = key;
		this.contextValue = "piSubagentTurn";
		this.iconPath = new vscode.ThemeIcon("folder");
		this.tooltip = tooltip ?? label;
	}
}

function formatTurnLabel(boundary: { startMs: number; excerpt: string }): string {
	if (boundary.startMs === 0) return "Earlier";
	return `${new Date(boundary.startMs).toLocaleString()} — ${boundary.excerpt}`;
}

/**
 * Builds the children of one expanded session: the current turn's runs
 * directly, then one "Earlier turns" folder holding a folder per earlier
 * turn (newest first) plus the "Earlier" bucket last. Deleted runs'
 * sessions are untouched: everything here is derived from cached reads.
 */
export function buildSessionChildren(
	sessionFile: string,
	runs: ChildRun[],
	turns: TurnBoundary[] | undefined,
): vscode.TreeItem[] {
	const nodes = layoutSessionRuns(runs, turns);
	const items: vscode.TreeItem[] = [];
	for (const node of nodes) {
		if (node.type === "run") {
			items.push(new SubagentRunItem(node.run));
		} else if (node.type === "turns") {
			const folders = node.turns.map(
				(folder) =>
					new TurnFolderItem(
						`turn:${sessionFile}:${folder.boundary.startMs}`,
						formatTurnLabel(folder.boundary),
						folder.runs.map((run) => new SubagentRunItem(run)),
						`${folder.runs.length} run(s)`,
					),
			);
			if (folders.length > 0) {
				items.push(
					new TurnFolderItem(
						`earlier:${sessionFile}`,
						"Earlier turns",
						folders,
						`${folders.length} earlier turn(s)`,
					),
				);
			}
		}
	}
	return items;
}
