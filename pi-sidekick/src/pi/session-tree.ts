import type { SessionSummary } from "./sessions";

/** One session with its nested children. */
export interface SessionTreeNode {
	summary: SessionSummary;
	/** Nested child sessions, newest first. */
	children: SessionTreeNode[];
	/** True when parentSession names a file absent from the listing. */
	orphan: boolean;
}

/** True when the summary links to another listed session (not itself). */
function validParentOf(summary: SessionSummary, byPath: Map<string, SessionSummary>): string | undefined {
	const parent = summary.parentSession;
	if (!parent) return undefined;
	if (parent === summary.filePath) return undefined;
	if (!byPath.has(parent)) return undefined;
	return parent;
}

/**
 * Groups summaries into a forest of linked sessions.
 *
 * - Only nests when the parent file is also listed; otherwise the row stays
 *   at the top level with `orphan: true`.
 * - Self-references and cycles terminate: each file renders once.
 * - Siblings and roots sort newest first (`lastActivity` descending).
 */
export function buildSessionTree(summaries: SessionSummary[]): SessionTreeNode[] {
	const byPath = new Map(summaries.map((summary) => [summary.filePath, summary]));
	const childrenByParent = new Map<string, SessionSummary[]>();
	for (const summary of summaries) {
		const parent = validParentOf(summary, byPath);
		if (parent === undefined) continue;
		const list = childrenByParent.get(parent);
		if (list) list.push(summary);
		else childrenByParent.set(parent, [summary]);
	}
	for (const list of childrenByParent.values()) {
		list.sort((a, b) => b.lastActivity - a.lastActivity);
	}

	const visited = new Set<string>();
	const buildNode = (summary: SessionSummary, orphan: boolean): SessionTreeNode | null => {
		if (visited.has(summary.filePath)) return null;
		visited.add(summary.filePath);
		const children: SessionTreeNode[] = [];
		for (const child of childrenByParent.get(summary.filePath) ?? []) {
			const node = buildNode(child, false);
			if (node) children.push(node);
		}
		return { summary, children, orphan };
	};

	const roots: SessionTreeNode[] = [];
	const ordered = [...summaries].sort((a, b) => b.lastActivity - a.lastActivity);
	for (const summary of ordered) {
		if (visited.has(summary.filePath)) continue;
		const parent = validParentOf(summary, byPath);
		if (parent !== undefined) continue;
		const orphan = !!summary.parentSession && summary.parentSession !== summary.filePath && !byPath.has(summary.parentSession);
		const node = buildNode(summary, orphan);
		if (node) roots.push(node);
	}
	// Cycle components have no root: promote each unvisited file so every
	// session still renders once instead of disappearing.
	for (const summary of ordered) {
		if (visited.has(summary.filePath)) continue;
		const node = buildNode(summary, false);
		if (node) roots.push(node);
	}
	roots.sort((a, b) => b.summary.lastActivity - a.summary.lastActivity);
	return roots;
}

/**
 * Collects a session and every descendant reachable through `parentSession`,
 * deepest first (children before parents). Each file appears once, so cycles
 * and self-references terminate.
 */
export function collectSessionSubtree(rootFilePath: string, summaries: SessionSummary[]): SessionSummary[] {
	const byPath = new Map(summaries.map((summary) => [summary.filePath, summary]));
	const childrenByParent = new Map<string, SessionSummary[]>();
	for (const summary of summaries) {
		const parent = summary.parentSession;
		if (!parent || parent === summary.filePath || !byPath.has(parent)) continue;
		const list = childrenByParent.get(parent);
		if (list) list.push(summary);
		else childrenByParent.set(parent, [summary]);
	}

	const root = byPath.get(rootFilePath);
	if (!root) return [];
	const visited = new Set<string>([rootFilePath]);
	const ordered: SessionSummary[] = [];
	const walk = (filePath: string): void => {
		for (const child of childrenByParent.get(filePath) ?? []) {
			if (visited.has(child.filePath)) continue;
			visited.add(child.filePath);
			walk(child.filePath);
			const resolved = byPath.get(child.filePath);
			if (resolved) ordered.push(resolved);
		}
	};
	walk(rootFilePath);
	ordered.push(root);
	return ordered;
}
