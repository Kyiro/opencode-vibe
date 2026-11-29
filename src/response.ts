/**
 * Mistral's typed content parts, rewritten into the shape the OpenAI Chat
 * runtime reads.
 *
 * A Mistral reasoning model streams its thinking as content parts instead of a
 * string: `choices[].delta.content` is a list of `thinking` and `text` blocks.
 * The OpenAI-compatible stream schema accepts only `string | null` there, so
 * the first such chunk aborts the turn with
 *
 *     Invalid mistral-vibe/openai-compatible-chat stream event
 *
 * The thinking moves to `reasoning_content` and the text to a plain `content`
 * string, which is how Mistral's own Chat Completions clients read the same
 * stream. Events whose content is already a string are passed through byte for
 * byte, so a model without thinking sees an untouched response.
 */

/** One `choices[].delta` or `choices[].message` rebuilt from content parts. */
export interface NormalizedContent {
	content?: string;
	reasoning_content?: string;
}

/**
 * Replace this response's SSE body with one whose content parts are strings.
 * Anything that is not an event stream is left alone.
 */
export function normalizeVibeResponse(event: { request: Request; response: Response }): void {
	const { response } = event;
	const contentType = response.headers.get("content-type") ?? "";
	if (!response.body || !contentType.includes("text/event-stream")) return;
	// The body is re-encoded here, so framing headers from the original response
	// no longer describe it. OpenCode's own transport already decoded it.
	const headers = new Headers(response.headers);
	for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
	event.response = new Response(normalizeSseBody(response.body), {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/** One SSE byte stream with every JSON event normalized. */
export function normalizeSseBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let pending = "";

	const emit = (controller: TransformStreamDefaultController<Uint8Array>, final: boolean) => {
		let complete = "";
		if (final) {
			complete = pending;
			pending = "";
		} else {
			const end = pending.lastIndexOf("\n");
			if (end < 0) return;
			complete = pending.slice(0, end + 1);
			pending = pending.slice(end + 1);
		}
		if (complete) controller.enqueue(encoder.encode(normalizeSseText(complete)));
	};

	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				pending += decoder.decode(chunk, { stream: true });
				emit(controller, false);
			},
			flush(controller) {
				pending += decoder.decode();
				emit(controller, true);
			},
		}),
	);
}

/**
 * Rewrite the `data:` lines in one slice of SSE text. Lines are handled one at
 * a time because a frame carries one JSON payload, and an untouched line keeps
 * its original bytes.
 */
export function normalizeSseText(text: string): string {
	const lines = text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
	let normalized = "";
	for (const line of lines) normalized += normalizeSseLine(line);
	return normalized;
}

/** One SSE line, rewritten when it carries a chat chunk with content parts. */
function normalizeSseLine(line: string): string {
	const newline = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
	const body = newline ? line.slice(0, -newline.length) : line;
	// `data:` is the only field this provider sends payloads on; comments,
	// `event:`, and `id:` lines pass through.
	if (!body.startsWith("data:")) return line;
	const data = body.slice("data:".length).replace(/^ /u, "");
	if (!data || data === "[DONE]") return line;

	let event: unknown;
	try {
		event = JSON.parse(data);
	} catch {
		return line;
	}
	const normalized = normalizeStreamEvent(event);
	if (normalized === event) return line;
	return `data: ${JSON.stringify(normalized)}${newline}`;
}

/**
 * Rewrite every choice of one streamed event. The event object is returned
 * unchanged when no choice carried content parts.
 */
export function normalizeStreamEvent(event: unknown): unknown {
	if (!isRecord(event) || !Array.isArray(event.choices)) return event;
	let changed = false;
	const choices = event.choices.map((choice) => {
		const normalized = normalizeChoice(choice);
		if (normalized !== choice) changed = true;
		return normalized;
	});
	return changed ? { ...event, choices } : event;
}

/** A choice's `delta` and `message`, each rewritten when its content is a list. */
function normalizeChoice(choice: unknown): unknown {
	if (!isRecord(choice)) return choice;
	const delta = normalizeContentParts(choice.delta);
	const message = normalizeContentParts(choice.message);
	if (delta === choice.delta && message === choice.message) return choice;
	const next: Record<string, unknown> = { ...choice };
	if (delta !== choice.delta) next.delta = delta;
	if (message !== choice.message) next.message = message;
	return next;
}

/**
 * One `delta`/`message` with content parts flattened: `text` parts join into
 * `content`, `thinking` parts join into `reasoning_content`. A record whose
 * `content` is not a list is returned as-is.
 */
function normalizeContentParts(record: unknown): unknown {
	if (!isRecord(record) || !Array.isArray(record.content)) return record;
	const { content: text, reasoning_content: thinking } = splitContentParts(record.content);
	const next: Record<string, unknown> = { ...record };
	delete next.content;
	if (text) next.content = text;
	if (thinking) {
		const existing = typeof record.reasoning_content === "string" ? record.reasoning_content : "";
		next.reasoning_content = existing + thinking;
	}
	return next;
}

/** The text and thinking one content-part list carries, joined in order. */
export function splitContentParts(parts: unknown[]): NormalizedContent {
	let content = "";
	let reasoning = "";
	for (const part of parts) {
		if (!isRecord(part)) continue;
		if (part.type === "text" && typeof part.text === "string") content += part.text;
		else if (part.type === "thinking") reasoning += thinkingText(part.thinking);
	}
	const result: NormalizedContent = {};
	if (content) result.content = content;
	if (reasoning) result.reasoning_content = reasoning;
	return result;
}

/** A thinking part's text: a string, or the `text` blocks it wraps. */
function thinkingText(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	let text = "";
	for (const part of value) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") text += part.text;
	}
	return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
