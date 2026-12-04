import type { ChildRun } from "./subagent-runs";
import type { TurnBoundary } from "./session-turns";

/**
 * Per-session layout: current-turn runs directly, earlier turns collapsed
 * into folders, pre-window runs in an unlabeled "Earlier" bucket. Nesting is
 * preserved: children always ride with their parent, wherever it lands.
 * Active top-level runs are promoted to the direct list so running work is
 * never hidden inside a collapsed folder; stale runs never promote. Nested
 * active children stay with their parent.
 */

export interface TurnFolder {
	boundary: TurnBoundary;
	runs: ChildRun[];
}

export type LayoutNode =
	| { type: "run"; run: ChildRun }
	| { type: "turns"; turns: TurnFolder[] };

function isActive(run: ChildRun): boolean {
	return (run.state === "queued" || run.state === "running") && !run.stale;
}

function byNewest(a: ChildRun, b: ChildRun): number {
	return b.startedAt - a.startedAt;
}

function sortNested(run: ChildRun): ChildRun {
	return { ...run, children: run.children.map(sortNested).sort(byNewest) };
}

/**
 * Lays out one session's top-level runs (children already nested). When
 * `turns` is undefined the file could not be read and runs are listed flat
 * and newest first.
 */
export function layoutSessionRuns(
	runs: ChildRun[],
	turns: TurnBoundary[] | undefined,
): LayoutNode[] {
	const ordered = runs.map(sortNested).sort(byNewest);
	if (turns === undefined) {
		return ordered.map((run) => ({ type: "run", run }));
	}
	if (turns.length === 0) {
		return ordered.length > 0
			? [{ type: "turns", turns: [{ boundary: { startMs: 0, excerpt: "Earlier" }, runs: ordered }] }]
			: [];
	}
	const latest = turns.reduce((a, b) => (a.startMs >= b.startMs ? a : b));
	const direct: ChildRun[] = [];
	const byTurn = new Map<number, ChildRun[]>();
	const earlier: ChildRun[] = [];
	for (const run of ordered) {
		if (run.startedAt >= latest.startMs || isActive(run)) {
			if (!direct.includes(run)) direct.push(run);
			continue;
		}
		let placed = false;
		for (const boundary of turns) {
			if (boundary.startMs <= run.startedAt && boundary !== latest) {
				const list = byTurn.get(boundary.startMs) ?? [];
				list.push(run);
				byTurn.set(boundary.startMs, list);
				placed = true;
				break;
			}
		}
		if (!placed) earlier.push(run);
	}
	direct.sort(byNewest);
	const nodes: LayoutNode[] = direct.map((run) => ({ type: "run", run }));
	const turnFolders: TurnFolder[] = [...byTurn.entries()]
		.map(([startMs, turnRuns]) => ({
			boundary: turns.find((t) => t.startMs === startMs) as TurnBoundary,
			runs: turnRuns.sort(byNewest),
		}))
		.sort((a, b) => b.boundary.startMs - a.boundary.startMs);
	if (turnFolders.length > 0 || earlier.length > 0) {
		const folders: TurnFolder[] = [...turnFolders];
		if (earlier.length > 0) {
			earlier.sort(byNewest);
			folders.push({
				boundary: { startMs: 0, excerpt: "Earlier" },
				runs: earlier,
			});
		}
		nodes.push({ type: "turns", turns: folders });
	}
	return nodes;
}
