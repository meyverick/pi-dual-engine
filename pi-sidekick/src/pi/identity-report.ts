import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Reads the session reports written by `bridge/pi-session-bridge.js`. Reads
 * happen on demand: one small file, synchronously, at the moment a guard runs.
 * No watcher and no cache, so a report can never be stale relative to disk.
 */

export interface TerminalReport {
	terminalId: string;
	sessionFile?: string;
	reason: string;
	previousSessionFile?: string;
	updatedAt: string;
}

/** The identifier names a file, so it may not carry path syntax. */
const REPORT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function reportFileName(terminalId: string): string | undefined {
	return REPORT_NAME.test(terminalId) ? `${terminalId}.json` : undefined;
}

/** Returns undefined for a missing, truncated, or foreign report. */
export function parseReport(text: string): TerminalReport | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;

	const record = parsed as Record<string, unknown>;
	if (typeof record.terminalId !== "string" || record.terminalId.length === 0) return undefined;

	const report: TerminalReport = {
		terminalId: record.terminalId,
		reason: typeof record.reason === "string" ? record.reason : "unknown",
		updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
	};
	if (typeof record.sessionFile === "string") report.sessionFile = record.sessionFile;
	if (typeof record.previousSessionFile === "string") report.previousSessionFile = record.previousSessionFile;
	return report;
}

export function readTerminalReport(directory: string, terminalId: string): TerminalReport | undefined {
	const name = reportFileName(terminalId);
	if (!name) return undefined;
	try {
		return parseReport(readFileSync(join(directory, name), "utf8"));
	} catch {
		return undefined;
	}
}

export function forgetTerminalReport(directory: string, terminalId: string): void {
	const name = reportFileName(terminalId);
	if (!name) return;
	try {
		rmSync(join(directory, name), { force: true });
	} catch {
		// A report that cannot be removed is ignored by terminal id.
	}
}

/** Reports outlive a crashed window; one scan at activation keeps the folder bounded. */
const REPORT_SWEEP_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Removes reports last updated before `maxAgeMs` ago. Every failure is ignored:
 * a report that cannot be read or removed is not worth failing activation over.
 */
export function sweepTerminalReports(directory: string, maxAgeMs: number = REPORT_SWEEP_AGE_MS): void {
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return;
	}

	const cutoff = Date.now() - maxAgeMs;
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const report = parseReport(readFileSync(join(directory, name), "utf8"));
			const updatedAt = report ? Date.parse(report.updatedAt) : Number.NaN;
			if (Number.isFinite(updatedAt) && updatedAt < cutoff) rmSync(join(directory, name), { force: true });
		} catch {
			// Leave a report that cannot be read or removed in place.
		}
	}
}
