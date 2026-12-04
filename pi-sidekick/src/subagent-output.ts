import * as vscode from "vscode";
import { openSync, closeSync, fstatSync, readSync } from "node:fs";
import type { ChildRun } from "./pi/subagent-runs";

/** Custom document scheme for run output previews. */
export const SUBAGENT_OUTPUT_SCHEME = "pi-subagent-output";

/** Largest preview served; larger files open at a bounded tail with a header. */
export const MAX_OUTPUT_PREVIEW_BYTES = 512 * 1024;

export interface BoundedTail {
	content: string;
	truncated: boolean;
}

/**
 * Reads at most the last maxBytes of a file without loading the whole file.
 * A partial first line is dropped so the preview never starts mid-line.
 * Returns undefined when the file cannot be read.
 */
export function readBoundedTail(filePath: string, maxBytes: number = MAX_OUTPUT_PREVIEW_BYTES): BoundedTail | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - maxBytes);
		const buffer = Buffer.alloc(Math.min(size, maxBytes));
		if (buffer.length > 0) readSync(fd, buffer, 0, buffer.length, start);
		let content = buffer.toString("utf8");
		let truncated = start > 0;
		if (truncated) {
			const newline = content.indexOf("\n");
			content = newline === -1 ? "" : content.slice(newline + 1);
		}
		return { content, truncated };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Already closed or closing failed; nothing to report.
			}
		}
	}
}

const TRUNCATION_HEADER = "… output truncated to the last 512 KiB …\n\n";

/**
 * Content provider for run output previews. Documents are inherently
 * read-only; the source file is only ever read, never written.
 */
export class SubagentOutputProvider implements vscode.TextDocumentContentProvider {
	provideTextDocumentContent(uri: vscode.Uri): string {
		const path = new URLSearchParams(uri.query).get("path");
		if (!path) return "";
		const tail = readBoundedTail(path);
		if (tail === undefined) return "";
		return tail.truncated ? TRUNCATION_HEADER + tail.content : tail.content;
	}
}

export interface OpenRunOutputDeps {
	openDocument?: (uri: unknown) => Promise<unknown>;
	showDocument?: (document: unknown) => Promise<unknown>;
	showMessage?: (message: string) => Promise<unknown>;
	provider?: SubagentOutputProvider;
}

/**
 * Opens the recorded output of a run in a read-only editor. Shows a message
 * and opens nothing when the run has no recorded output.
 */
export async function openRunOutput(run: ChildRun, deps: OpenRunOutputDeps = {}): Promise<boolean> {
	const openDocument =
		deps.openDocument ??
		((uri: unknown) => vscode.workspace.openTextDocument(uri as vscode.Uri));
	const showDocument =
		deps.showDocument ??
		((document: unknown) => vscode.window.showTextDocument(document as vscode.TextDocument));
	const showMessage =
		deps.showMessage ?? ((message: string) => vscode.window.showInformationMessage(message));
	if (!run.outputPath) {
		await showMessage("This run has no recorded output.");
		return false;
	}
	const query = new URLSearchParams({ path: run.outputPath, run: run.runId }).toString();
	const uri = vscode.Uri.parse(`${SUBAGENT_OUTPUT_SCHEME}:${run.runId}?${query}`);
	const content = (deps.provider ?? new SubagentOutputProvider()).provideTextDocumentContent(uri);
	if (content === "") {
		await showMessage("This run has no recorded output.");
		return false;
	}
	const document = await openDocument(uri);
	await showDocument(document);
	return true;
}
