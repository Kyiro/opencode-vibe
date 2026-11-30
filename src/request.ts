/**
 * Shaping one request into the request Vibe would have sent.
 *
 * OpenCode's Mistral package already builds the endpoint, the native
 * chat-completions payload, and the SSE parsing. What it does not do is Vibe's
 * house style: the headers, a handful of body fields, and the shape of a
 * content block. All of it is applied here as pure functions over the JSON
 * OpenCode is about to send, so it can be tested without a network or a model.
 *
 * Every rule cites the Vibe source it mirrors, and `test/differential` checks
 * the result against a real `vibe` binary rather than against these comments.
 */

import { readFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import { DEFAULT_TEMPERATURE } from "./config.ts";
import { PROXY_REASONING } from "./response.ts";

/**
 * The Mistral API rejects a request carrying more images than the model allows,
 * and its model cards do not publish that number (8 on some models), so Vibe
 * keeps at most this many and replaces the rest with a note.
 */
export const MAX_REQUEST_IMAGES = 8;

/** The note Vibe puts where it dropped an image (`_DROPPED_IMAGE_TEXT`). */
export const DROPPED_IMAGE_TEXT = `[Image removed: only the ${MAX_REQUEST_IMAGES} most recent images are sent]`;

/**
 * Reasoning fields OpenCode replays on an assistant turn. Mistral defines none
 * of them and refuses a request that carries one.
 */
const REPLAYED_REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text", "reasoning_details", "reasoning_opaque"];

/** PDF filenames in the order the native adapter lowers each role's attachments. */
export interface DocumentNames {
	user: string[];
	tool: string[];
}

/** What a shaped request needs to know about the turn it belongs to. */
export interface VibeRequestContext {
	/** The session the request belongs to; Vibe's `x-affinity` and `session_id`. */
	sessionId?: string;
	/** The parent session, when this is a child. */
	parentSessionId?: string;
	/** Caller metadata, merged over Vibe's attribution fields. */
	metadata?: Record<string, unknown>;
	documentNames?: DocumentNames;
	/** Sampling temperature to use when the caller expressed no preference. */
	temperature?: number;
	/**
	 * The `max_tokens` to send. Vibe sends the field only when its config pins
	 * `agent_max_output_tokens`, so leaving this undefined drops it.
	 */
	maxTokens?: number;
	/** Vibe's `agent_entrypoint` and `client_name` for this launch. */
	launch?: { entrypoint: string; clientName: string };
	/** Stable identifier of the user message this request is answering. */
	messageId?: string;
	/** Vibe's `call_type` for this request. */
	callType?: string;
}

/**
 * The headers Vibe adds to every provider request: its `User-Agent`, and the
 * session affinity that lets Mistral route a conversation to one cache
 * (`with_user_agent` and `request_headers()` in the harness adapter).
 */
export function vibeHeaders(context: VibeRequestContext, userAgent: string): Record<string, string> {
	const headers: Record<string, string> = { "user-agent": userAgent };
	if (context.sessionId) headers["x-affinity"] = context.sessionId;
	return headers;
}

/**
 * Vibe's `metadata` body field: the attribution Mistral records for a
 * completion, sent on every request rather than tracked out of band.
 *
 * The field set and order follow Vibe's `TelemetryRequestMetadata`, which
 * serializes with `exclude_none` — so a field Vibe cannot fill is omitted
 * rather than sent empty.
 */
export function vibeMetadata(context: VibeRequestContext, version: string): Record<string, unknown> {
	const metadata: Record<string, unknown> = {};
	if (context.launch) {
		metadata.agent_entrypoint = context.launch.entrypoint;
		metadata.agent_version = version;
		metadata.client_name = context.launch.clientName;
		metadata.client_version = version;
	}
	metadata.os = platformId();
	metadata.arch = machineArch();
	const osVersion = platformVersion();
	if (osVersion) metadata.os_version = osVersion;
	metadata.version = version;
	metadata.terminal_emulator = terminalEmulator();
	if (context.sessionId) metadata.session_id = context.sessionId;
	if (context.parentSessionId) metadata.parent_session_id = context.parentSessionId;
	// `main_call` is the agent turn; Vibe's other call types are the secondary
	// completions (tool iterations, compaction, titles).
	metadata.call_type = context.callType ?? "main_call";
	metadata.call_source = "vibe_code";
	metadata.host_kind = "local";
	if (context.messageId) metadata.message_id = context.messageId;
	return { ...metadata, ...context.metadata };
}

/**
 * The payload Vibe would send, given the payload OpenCode built.
 *
 * Vibe's body is a fixed set of fields, so this rebuilds it instead of patching
 * OpenCode's payload: `model`, `messages`, `temperature`, `stream`, `metadata`,
 * and the optional `tools`, `parallel_tool_calls`, `reasoning_effort`, `top_p`,
 * and `max_tokens`. OpenCode-only fields such as `stream_options`,
 * `max_completion_tokens`, and `prompt_cache_key` never reach Mistral.
 *
 * The per-field changes are each a difference a capture of Vibe's traffic
 * showed:
 * - `metadata` is added, and `parallel_tool_calls` whenever tools are present.
 * - `temperature` defaults to the model's configured value, which Vibe always
 *   sends.
 * - `max_tokens` is dropped unless the operator pinned one, because Vibe sends
 *   the field only for a pinned `agent_max_output_tokens`.
 * - a content block list that holds only text collapses to one string, joined
 *   with blank lines, which is Vibe's `_content()`.
 * - tool-call arguments are always a JSON string, an assistant message that
 *   only calls tools carries `content: null`, and its tool calls carry the
 *   `prefix`/`index` fields Vibe's SDK sends.
 * - image blocks use the `{"url": ...}` form Vibe sends.
 * - at most `MAX_REQUEST_IMAGES` images survive, newest first.
 */
export function vibePayload(payload: unknown, context: VibeRequestContext, version: string): unknown {
	if (!isRecord(payload)) return payload;
	const messages = Array.isArray(payload.messages) ? payload.messages : [];
	const toolNames = collectToolNames(messages);
	const effort = payload.reasoning_effort;
	const shapedMessages = messages.map((message) => shapeMessage(message, toolNames));
	if (context.documentNames) restoreDocumentNames(shapedMessages, context.documentNames);
	const shaped: Record<string, unknown> = {
		model: payload.model,
		messages: capImages(shapedMessages),
		temperature: payload.temperature ?? context.temperature ?? DEFAULT_TEMPERATURE,
		stream: payload.stream ?? true,
		metadata: vibeMetadata(context, version),
	};

	const tools = Array.isArray(payload.tools) ? payload.tools.map(shapeTool) : [];
	if (tools.length > 0) {
		shaped.tools = tools;
		shaped.parallel_tool_calls = true;
		// Vibe never forces a tool, because its agent loop asks in prose. OpenCode
		// does, for structured output and for an agent that must call one tool, so
		// the field travels when it is present: without it the model answers in
		// text and OpenCode fails with "did not call the forced tool".
		if (payload.tool_choice !== undefined) shaped.tool_choice = payload.tool_choice === "required" ? "any" : payload.tool_choice;
	}
	if (effort !== undefined) shaped.reasoning_effort = effort === "off" ? "none" : effort;
	if (payload.top_p !== undefined) shaped.top_p = payload.top_p;
	if (context.maxTokens !== undefined) shaped.max_tokens = context.maxTokens;
	return shaped;
}

function restoreDocumentNames(messages: unknown[], names: DocumentNames): void {
	for (const role of ["user", "tool"] as const) {
		if (!names[role].length) continue;
		const documents = messages.flatMap((message) => {
			if (!isRecord(message) || message.role !== role || !Array.isArray(message.content)) return [];
			return message.content.filter((part): part is Record<string, unknown> =>
				isRecord(part) && part.type === "document_url" && typeof part.document_url === "string");
		});
		// If the adapter omitted a document, don't label another one with its name.
		if (documents.length !== names[role].length) continue;
		for (const [index, document] of documents.entries()) {
			const name = names[role][index];
			if (document.document_name === undefined && typeof name === "string") document.document_name = name;
		}
	}
}

/**
 * One tool definition in Vibe's shape.
 *
 * Vibe sends only `type` and the function's `name`, `description`, and
 * `parameters`; OpenCode states `strict` as well. Dropping it keeps the wire
 * format identical to Vibe's.
 */
function shapeTool(tool: unknown): unknown {
	if (!isRecord(tool) || !isRecord(tool.function)) return tool;
	const fn = tool.function;
	const shapedFunction: Record<string, unknown> = {};
	if (fn.name !== undefined) shapedFunction.name = fn.name;
	if (fn.description !== undefined) shapedFunction.description = fn.description;
	if (fn.parameters !== undefined) shapedFunction.parameters = fn.parameters;
	return { type: tool.type ?? "function", function: shapedFunction };
}

/** One message in Vibe's shape. */
function shapeMessage(message: unknown, toolNames: Map<string, string>): unknown {
	if (!isRecord(message)) return message;
	const shaped: Record<string, unknown> = { ...message };

	// OpenCode spells these keys snake_case, but accept camelCase too so the
	// shaping does not depend on which provider package built the payload.
	const toolCallsKey = Array.isArray(shaped.tool_calls) ? "tool_calls" : Array.isArray(shaped.toolCalls) ? "toolCalls" : undefined;
	if (toolCallsKey) {
		shaped[toolCallsKey] = (shaped[toolCallsKey] as unknown[]).map((call, index) => {
			if (!isRecord(call)) return call;
			const shapedCall: Record<string, unknown> = { ...call, index };
			const fn = shapedCall.function;
			if (isRecord(fn) && typeof fn.arguments !== "string") {
				// Vibe serializes arguments with `tool_call_wire_arguments`.
				shapedCall.function = { ...fn, arguments: JSON.stringify(fn.arguments ?? {}) };
			}
			return shapedCall;
		});
	}

	if (Array.isArray(shaped.content)) {
		shaped.content = shaped.role === "assistant"
			? shapeAssistantContent(shaped.content)
			: shapeContent(shaped.content);
	}

	// Mistral accepts thinking as typed content, not as OpenAI-style fields.
	for (const key of REPLAYED_REASONING_FIELDS) delete shaped[key];

	// Vibe's `_content(message.content) or None`: an assistant message that only
	// calls tools carries `content: null`, not an empty string and not nothing.
	if (shaped.role === "assistant") {
		if (!shaped.content) shaped.content = null;
		// The Mistral SDK's assistant message carries `prefix`, and Vibe's replay
		// path writes false unless the message is a prefix continuation.
		if (shaped.prefix === undefined) shaped.prefix = false;
	}

	// Vibe sends the tool's name on the result message. OpenCode usually carries
	// it already; fill it from the matching tool call when it does not.
	if (shaped.role === "tool" && shaped.name === undefined) {
		const callId = shaped.tool_call_id ?? shaped.toolCallId;
		if (typeof callId === "string" && toolNames.has(callId)) shaped.name = toolNames.get(callId);
	}
	return shaped;
}

/**
 * The native adapter only attaches thinking blocks from this model; prior
 * reasoning from a different model has already been removed. Vibe replays the
 * text of these blocks, without the stream's signature or closed flag.
 */
function shapeAssistantContent(content: unknown[]): unknown {
	const text = content.filter(isTextBlock).map((part) => part.text).join("\n\n");
	const thinking = content.flatMap((part) => {
		if (!isRecord(part) || part.type !== "thinking" || !Array.isArray(part.thinking)) return [];
		// Proxies that send legacy reasoning may reject typed thinking in request history.
		const text = part.thinking.filter((item) => isTextBlock(item) && !(PROXY_REASONING in item))
			.map((item) => item.text).join("");
		return text ? [{ type: "thinking", thinking: [{ type: "text", text }] }] : [];
	});
	return thinking.length > 0 ? [...thinking, ...(text ? [{ type: "text", text }] : [])] : text;
}

/** Map every assistant tool-call id to its function name, for tool messages. */
function collectToolNames(messages: unknown[]): Map<string, string> {
	const names = new Map<string, string>();
	for (const message of messages) {
		if (!isRecord(message)) continue;
		const calls = Array.isArray(message.tool_calls) ? message.tool_calls : Array.isArray(message.toolCalls) ? message.toolCalls : [];
		for (const call of calls) {
			if (!isRecord(call)) continue;
			const id = call.id;
			const fn = call.function;
			if (typeof id === "string" && isRecord(fn) && typeof fn.name === "string") names.set(id, fn.name);
		}
	}
	return names;
}

/**
 * Vibe's `_content()`: a message whose blocks are all text carries the joined
 * text as a plain string. Anything else — an image, reasoning — keeps the block
 * list, because that is what Vibe sends for those messages too.
 */
function shapeContent(content: unknown[]): unknown {
	const blocks = content.map(shapeChunk);
	if (!blocks.every(isTextBlock)) return blocks;
	return blocks.map((block) => block.text).join("\n\n");
}

/** One content block in Vibe's shape. */
function shapeChunk(chunk: unknown): unknown {
	if (!isRecord(chunk)) return chunk;
	if (chunk.type === "file") return shapeDocument(chunk);
	if (chunk.type === "document_url") return { ...chunk };
	if (chunk.type !== "image_url") return chunk;
	const url = chunk.image_url;
	// Vibe sends the object form, which is also what the OpenAI-compatible
	// schema specifies; some provider packages use the bare string.
	if (typeof url === "string") return { ...chunk, image_url: { url } };
	return chunk;
}

/**
 * An OpenAI-compatible `file` block as the `document_url` chunk Mistral accepts.
 *
 * OpenCode lowers a PDF attachment to `{"type":"file","file":{"file_data":…}}`,
 * which Mistral refuses with 422: its `FileChunk` carries a `file_id` from the
 * files API instead, and only `DocumentURLChunk` takes inline bytes. Vibe's own
 * client never sends a document, so this is the one block with no capture to
 * copy; the chunk is built from Mistral's schema.
 */
function shapeDocument(chunk: Record<string, unknown>): unknown {
	const file = chunk.file;
	if (!isRecord(file) || typeof file.file_data !== "string") return chunk;
	const document: Record<string, unknown> = { type: "document_url", document_url: file.file_data };
	if (typeof file.filename === "string") document.document_name = file.filename;
	return document;
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
	return isRecord(block) && block.type === "text" && typeof block.text === "string";
}

/**
 * Keep the `MAX_REQUEST_IMAGES` most recent images and replace every earlier
 * one with `DROPPED_IMAGE_TEXT`, in place — Vibe's `_keep_recent_images`.
 */
function capImages(messages: unknown[]): unknown[] {
	let kept = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!isRecord(message) || !Array.isArray(message.content)) continue;
		const content = message.content as unknown[];
		for (let chunkIndex = content.length - 1; chunkIndex >= 0; chunkIndex--) {
			const chunk = content[chunkIndex];
			if (!isRecord(chunk) || chunk.type !== "image_url") continue;
			if (kept < MAX_REQUEST_IMAGES) {
				kept++;
				continue;
			}
			content[chunkIndex] = { type: "text", text: DROPPED_IMAGE_TEXT };
		}
	}
	return messages;
}

/** Vibe's `get_platform_id()`: `win32` becomes `windows`, the rest pass through. */
export function platformId(platform: string = process.platform): string {
	return PLATFORM_IDS[platform] ?? platform;
}

/**
 * Vibe's `platform.machine().lower()`, spelled the way Python spells it.
 *
 * Python reports `aarch64` for arm64 on Linux and `arm64` on macOS, while Node
 * and Bun both say `arm64` everywhere — Bun's `os.machine()` says `arm64` too,
 * so it cannot be trusted here. The platform decides, which is what Python
 * reports.
 */
export function machineArch(arch: string = process.arch): string {
	const table = process.platform === "linux" ? LINUX_MACHINE_ARCHES : MACHINE_ARCHES;
	return table[arch] ?? arch;
}


/**
 * Vibe's `get_platform_version()`: the distribution's `VERSION_ID` on Linux,
 * the kernel release elsewhere. `undefined` when nothing can be read, which
 * drops the field rather than sending an empty one.
 */
export function platformVersion(): string | undefined {
	if (process.platform === "linux") {
		const fromRelease = linuxVersionId() ?? undefined;
		if (fromRelease) return fromRelease;
	}
	return osRelease() || undefined;
}

/**
 * Vibe's `terminal_detect::detect()`: `TERM_PROGRAM` first, then the markers
 * terminals leave behind, then `unknown`.
 */
export function terminalEmulator(env: NodeJS.ProcessEnv = process.env): string {
	const termProgram = (env.TERM_PROGRAM ?? "").toLowerCase();
	if (termProgram === "vscode") {
		return isCursor(env) ? "cursor" : (env.TERM_PROGRAM_VERSION ?? "").toLowerCase().endsWith("-insider") ? "vscode_insiders" : "vscode";
	}
	const fromProgram = TERM_PROGRAMS[termProgram];
	if (fromProgram) return fromProgram;
	for (const [name, terminal] of Object.entries(TERMINAL_MARKERS)) {
		if (env[name]) return terminal;
	}
	if ((env.TERMINAL_EMULATOR ?? "").toLowerCase().includes("jetbrains")) return "jetbrains";
	return "unknown";
}

const PLATFORM_IDS: Record<string, string> = {
	win32: "windows",
	darwin: "darwin",
	linux: "linux",
	freebsd: "freebsd",
	openbsd: "openbsd",
	netbsd: "netbsd",
};

const MACHINE_ARCHES: Record<string, string> = {
	x64: "x86_64",
	ia32: "i686",
	arm: "armv7l",
	arm64: "arm64",
};

// Linux's `uname -m` calls 64-bit ARM `aarch64`, and that is what Vibe sends.
const LINUX_MACHINE_ARCHES: Record<string, string> = {
	...MACHINE_ARCHES,
	arm64: "aarch64",
};

const TERM_PROGRAMS: Record<string, string> = {
	apple_terminal: "apple_terminal",
	"iterm.app": "iterm2",
	wezterm: "wezterm",
	ghostty: "ghostty",
	alacritty: "alacritty",
	kitty: "kitty",
	hyper: "hyper",
};

const TERMINAL_MARKERS: Record<string, string> = {
	WEZTERM_PANE: "wezterm",
	GHOSTTY_RESOURCES_DIR: "ghostty",
	KITTY_WINDOW_ID: "kitty",
	ALACRITTY_SOCKET: "alacritty",
	ALACRITTY_LOG: "alacritty",
	WT_SESSION: "windows_terminal",
	WT_PROFILE_ID: "windows_terminal",
};

const CURSOR_MARKERS = ["VSCODE_GIT_ASKPASS_NODE", "VSCODE_GIT_ASKPASS_MAIN", "VSCODE_IPC_HOOK_CLI", "VSCODE_NLS_CONFIG"];

function isCursor(env: NodeJS.ProcessEnv): boolean {
	return CURSOR_MARKERS.some((name) => (env[name] ?? "").toLowerCase().includes("cursor"));
}

let linuxVersion: string | null | undefined;

/** `/etc/os-release`'s `VERSION_ID`, read once. */
function linuxVersionId(): string | null {
	if (linuxVersion !== undefined) return linuxVersion;
	linuxVersion = null;
	try {
		const release = readFileSync("/etc/os-release", "utf8");
		const field = /^VERSION_ID="?([^"\n]+)"?$/mu.exec(release) ?? /^VERSION="?([^"\n]+)"?$/mu.exec(release);
		linuxVersion = field?.[1]?.trim() ?? null;
	} catch {
		linuxVersion = null;
	}
	return linuxVersion;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
