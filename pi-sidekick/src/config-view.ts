import * as vscode from "vscode";
import { listConfigDirectory, type ConfigEntry } from "./pi/config-files";
import { getAgentDir } from "./pi/paths";

export class ConfigItem extends vscode.TreeItem {
	constructor(readonly entry: ConfigEntry) {
		super(
			entry.name,
			entry.directory ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
		);
		this.id = entry.path;
		this.resourceUri = vscode.Uri.file(entry.path);
		this.tooltip = entry.path;
		this.contextValue = entry.directory ? "piConfigFolder" : "piConfigFile";
		if (!entry.directory) {
			this.command = { command: "vscode.open", title: "Open", arguments: [this.resourceUri] };
		}
	}
}

/** pi's configuration folder, browsable as a read-only file tree. */
export class ConfigTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.emitter.event;

	dispose(): void {
		this.emitter.dispose();
	}

	refresh(): void {
		this.emitter.fire();
	}

	getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
		return element;
	}

	async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
		const dir = element instanceof ConfigItem ? element.entry.path : getAgentDir();
		return (await listConfigDirectory(dir)).map((entry) => new ConfigItem(entry));
	}
}
