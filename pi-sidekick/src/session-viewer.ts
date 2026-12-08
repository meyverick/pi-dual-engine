import * as vscode from "vscode";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { renderSessionTranscript, TRANSCRIPT_TRUNCATION_HEADER } from "./pi/session-transcript";

/** Custom document scheme for read-only session previews. */
export const SESSION_VIEW_SCHEME = "pi-session-view";

/** Largest preview served; larger files open at a bounded tail with a header. */
export const SESSION_VIEW_MAX_BYTES = 512 * 1024;

export interface SessionTail {
	content: string;
	truncated: boolean;
}

/**
 * Reads at most the last maxBytes of a session file without loading the whole
 * file. A partial first line is dropped so rendering never starts mid-record.
 * Returns undefined when the file cannot be read.
 */
export function readSessionTail(filePath: string, maxBytes: number = SESSION_VIEW_MAX_BYTES): SessionTail | undefined {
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

/** Builds the virtual-document URI for a session file. */
export function sessionViewUri(filePath: string): vscode.Uri {
	const query = new URLSearchParams({ path: filePath }).toString();
	return vscode.Uri.parse(`${SESSION_VIEW_SCHEME}:${encodeURIComponent(filePath)}?${query}`);
}

/**
 * Content provider for read-only session previews. Documents are inherently
 * read-only; the source file is only ever read, never written.
 */
export class SessionViewerProvider implements vscode.TextDocumentContentProvider {
	provideTextDocumentContent(uri: vscode.Uri): string {
		const path = new URLSearchParams(uri.query).get("path");
		if (!path) return "";
		const tail = readSessionTail(path);
		if (tail === undefined) return "";
		const rendered = renderSessionTranscript(tail.content);
		if (!rendered) return "(empty session)";
		return tail.truncated ? TRANSCRIPT_TRUNCATION_HEADER + rendered : rendered;
	}
}

export interface OpenViewerDeps {
	openDocument?: (uri: unknown) => Promise<unknown>;
	showDocument?: (document: unknown) => Promise<unknown>;
	showMessage?: (message: string) => Promise<unknown>;
	provider?: SessionViewerProvider;
}

/**
 * Opens a session transcript in a read-only editor. Creates no terminal.
 * Returns true when a document was shown.
 */
export async function openSessionViewer(
	filePath: string,
	deps: OpenViewerDeps = {},
): Promise<boolean> {
	const provider = deps.provider ?? new SessionViewerProvider();
	const uri = sessionViewUri(filePath);
	const content = provider.provideTextDocumentContent(uri);
	if (!content) {
		const showMessage = deps.showMessage ?? ((message: string) => vscode.window.showInformationMessage(message));
		await showMessage("This session has no readable content.");
		return false;
	}
	const openDocument = deps.openDocument ?? ((u: unknown) => vscode.workspace.openTextDocument(u as vscode.Uri));
	const showDocument = deps.showDocument ?? ((d: unknown) => vscode.window.showTextDocument(d as vscode.TextDocument));
	const document = await openDocument(uri);
	await showDocument(document);
	return true;
}
