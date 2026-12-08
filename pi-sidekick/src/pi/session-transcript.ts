/**
 * Renders a pi session transcript (JSONL) as readable plain text for the
 * read-only session viewer. Unknown or malformed lines are skipped so a
 * single bad record never fails the preview.
 */

export const TRANSCRIPT_PREVIEW_BYTES = 512 * 1024;
export const TRANSCRIPT_TRUNCATION_HEADER = "… session truncated to the last 512 KiB …\n\n";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
	return typeof value === "object" && value !== null ? (value as JsonRecord) : undefined;
}

function textOf(content: unknown): string | undefined {
	if (typeof content === "string") {
		const trimmed = content.trim();
		return trimmed ? trimmed : undefined;
	}
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			if (part.trim()) parts.push(part);
			continue;
		}
		const record = asRecord(part);
		if (!record) continue;
		if (record.type === "text" && typeof record.text === "string" && record.text.trim()) {
			parts.push(record.text);
		}
	}
	return parts.length > 0 ? parts.join("") : undefined;
}

function toolSummary(message: unknown): string | undefined {
	const record = asRecord(message);
	if (!record) return undefined;
	if (record.role === "toolCall" || record.role === "toolcall") {
		const name = typeof record.toolName === "string" ? record.toolName : typeof record.name === "string" ? record.name : "tool";
		return `🔧 ${name}`;
	}
	if (record.role === "toolResult" || record.role === "toolresult") {
		const name = typeof record.toolName === "string" ? record.toolName : "tool";
		const content = textOf(record.content);
		const excerpt = content ? content.replace(/\s+/g, " ").trim().slice(0, 200) : "";
		return excerpt ? `📎 ${name}: ${excerpt}` : `📎 ${name}`;
	}
	return undefined;
}

function formatRecord(record: JsonRecord, lines: string[]): void {
	const type = record.type;
	if (type === "session") {
		if (typeof record.id === "string") lines.push(`Session ${record.id}`);
		return;
	}
	if (type === "session_info") {
		if (typeof record.name === "string" && record.name.trim()) lines.push(`# ${record.name.trim()}`);
		return;
	}
	if (type === "message") {
		const message = asRecord(record.message);
		if (!message) return;
		const role = message.role;
		if (role === "system") return;
		if (role === "user") {
			const text = textOf(message.content);
			if (text) {
				lines.push(`## User`);
				lines.push(text);
				lines.push("");
			}
			return;
		}
		if (role === "assistant") {
			const text = textOf(message.content);
			const model =
				typeof message.model === "string"
					? message.model
					: typeof message.modelId === "string"
						? message.modelId
						: undefined;
			lines.push(model ? `## Assistant (${model})` : `## Assistant`);
			if (text) lines.push(text);
			else lines.push("(no text)");
			lines.push("");
			return;
		}
		const tool = toolSummary(message);
		if (tool) {
			lines.push(tool);
			const text = textOf((message as JsonRecord).content);
			if (text && tool.startsWith("📎")) {
				// Excerpt already included in the summary line.
			} else if (text) {
				lines.push(text);
			}
			lines.push("");
			return;
		}
		// Unknown message role: show any text content rather than dropping it.
		const text = textOf(message.content);
		if (text) {
			lines.push(`## ${String(role)}`);
			lines.push(text);
			lines.push("");
		}
		return;
	}
	if (type === "custom_message") {
		const content = textOf(record.content);
		const customType = typeof record.customType === "string" ? record.customType : "custom";
		if (content) {
			lines.push(`## ${customType}`);
			lines.push(content);
			lines.push("");
		} else {
			lines.push(`(${customType} message)`);
			lines.push("");
		}
		return;
	}
	if (type === "model_change") {
		const model = typeof record.modelId === "string" ? record.modelId : typeof record.model === "string" ? record.model : "unknown";
		const provider = typeof record.provider === "string" ? `${record.provider}/` : "";
		lines.push(`— model changed to ${provider}${model} —`);
		lines.push("");
		return;
	}
	if (type === "thinking_level_change") {
		const level = typeof record.thinkingLevel === "string" ? record.thinkingLevel : "unknown";
		lines.push(`— thinking level changed to ${level} —`);
		lines.push("");
		return;
	}
}

function renderRecords(content: string): string {
	const lines: string[] = [];
	for (const raw of content.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		let record: JsonRecord | undefined;
		try {
			record = asRecord(JSON.parse(line));
		} catch {
			continue;
		}
		if (!record) continue;
		formatRecord(record, lines);
	}
	return lines.join("\n").trimEnd() + (lines.length > 0 ? "\n" : "");
}

/** Renders full JSONL content (no bound). Malformed lines are skipped. */
export function renderSessionTranscript(content: string): string {
	return renderRecords(content);
}

export interface BoundedTranscript {
	content: string;
	truncated: boolean;
}

/**
 * Renders at most the last `maxBytes` of JSONL transcript text, dropping a
 * partial first line so the preview never starts mid-record. Returns the
 * truncation flag so callers can prepend the header.
 */
export function renderBoundedTranscript(content: string, maxBytes: number = TRANSCRIPT_PREVIEW_BYTES): BoundedTranscript {
	const size = Buffer.byteLength(content, "utf8");
	if (size <= maxBytes) {
		return { content: renderRecords(content), truncated: false };
	}
	const tail = Buffer.from(content, "utf8").subarray(size - maxBytes).toString("utf8");
	const newline = tail.indexOf("\n");
	const slice = newline === -1 ? "" : tail.slice(newline + 1);
	const rendered = renderRecords(slice);
	return { content: TRANSCRIPT_TRUNCATION_HEADER + rendered, truncated: true };
}
