/**
 * The request-shaping rules, one test per rule a change could break.
 *
 * The differential test compares a whole request against a real `vibe`; these
 * pin the individual rules, so a failure names the rule instead of a diff.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DROPPED_IMAGE_TEXT,
	MAX_REQUEST_IMAGES,
	type VibeRequestContext,
	machineArch,
	platformId,
	terminalEmulator,
	vibeHeaders,
	vibeMetadata,
	vibePayload,
} from "../src/request.ts";
import { detectLaunchIdentity, primaryAttribution } from "../src/runtime.ts";
import { shapedHeaders } from "../src/session.ts";

const VERSION = "3.2.4";
const SESSION = "0193f0c4-1a2b-7c3d-8e4f-5a6b7c8d9e0f";
const launch = { entrypoint: "programmatic" as const, clientName: "vibe_programmatic" };
const userTurnId = "msg-user-turn";

function shaped<T = Record<string, unknown>>(payload: Record<string, unknown>, context: VibeRequestContext = {}): T {
	return vibePayload(payload, context, VERSION) as T;
}

function messageContent(message: Record<string, unknown>): unknown {
	return shaped<{ messages: Array<{ content: unknown }> }>({ messages: [message] }).messages[0]!.content;
}

test("headers carry the User-Agent, and affinity only for a session", () => {
	assert.deepEqual(vibeHeaders({ sessionId: SESSION }, "ua"), { "user-agent": "ua", "x-affinity": SESSION });
	assert.deepEqual(vibeHeaders({}, "ua"), { "user-agent": "ua" });
});

test("metadata carries Vibe's attribution, and caller metadata wins", () => {
	const metadata = vibeMetadata({ sessionId: SESSION, parentSessionId: "parent", launch, messageId: userTurnId, callType: "secondary_call" }, VERSION);
	assert.equal(metadata.agent_version, VERSION);
	assert.equal(metadata.client_name, "vibe_programmatic");
	assert.equal(metadata.call_source, "vibe_code");
	assert.equal(metadata.host_kind, "local");
	assert.equal(metadata.call_type, "secondary_call");
	assert.equal(metadata.message_id, userTurnId);
	assert.equal(metadata.parent_session_id, "parent");
	assert.equal(vibeMetadata({ metadata: { call_type: "custom" } }, VERSION).call_type, "custom");
});

test("child requests keep their cache affinity and drop internal identity headers", () => {
	const headers = shapedHeaders(new Headers({
		"x-session-affinity": "root",
		"x-parent-session-id": "parent",
		"x-opencode-vibe-message-id": userTurnId,
	}), "child");
	assert.equal(headers.get("user-agent"), "mistral-client-python/Mistral-Vibe/3.2.4");
	assert.equal(headers.get("accept-encoding"), "gzip, deflate, br");
	assert.equal(headers.get("x-affinity"), "root");
	assert.equal(headers.has("x-parent-session-id"), false);
	assert.equal(headers.has("x-opencode-vibe-message-id"), false);
});

test("temperature defaults to Vibe's value, and an explicit one survives", () => {
	assert.equal(shaped({}).temperature, 1);
	assert.equal(shaped({ temperature: 0.2 }).temperature, 0.2);
});

test("only Vibe's body fields survive, and max_tokens is dropped unless pinned", () => {
	const dropped = shaped({
		maxTokens: 32_768,
		max_completion_tokens: 32_768,
		promptCacheKey: SESSION,
		prompt_cache_key: SESSION,
		stream_options: { include_usage: true },
	});
	for (const key of ["maxTokens", "max_tokens", "max_completion_tokens", "promptCacheKey", "prompt_cache_key", "stream_options"]) {
		assert.equal(key in dropped, false, `${key} should have been dropped`);
	}
	assert.equal(shaped({ maxTokens: 1024 }, { maxTokens: 4096 }).max_tokens, 4096);
});

test("a forced tool choice reaches Mistral, because OpenCode depends on it", () => {
	const tools = [{ type: "function", function: { name: "read", parameters: {} } }];
	assert.equal(
		shaped<{ tool_choice: unknown }>({ tools, tool_choice: "required" }).tool_choice,
		"any",
	);
	assert.deepEqual(
		shaped<{ tool_choice: unknown }>({ tools, tool_choice: { type: "function", function: { name: "read" } } }).tool_choice,
		{ type: "function", function: { name: "read" } },
	);
	// A tool choice without tools is not a body Mistral accepts, and Vibe has none.
	assert.equal("tool_choice" in shaped({ tool_choice: "required" }), false);
});

test("tools get parallel_tool_calls, and strict is never sent", () => {
	const tool = (strict: boolean) => ({ type: "function", function: { name: "bash", description: "Run", strict, parameters: {} } });
	const payload = shaped<{ tools: Array<{ function: Record<string, unknown> }>; parallel_tool_calls: boolean }>({
		tools: [tool(false), tool(true)],
	});
	assert.equal(payload.parallel_tool_calls, true);
	assert.deepEqual(Object.keys(payload.tools[0]!.function).sort(), ["description", "name", "parameters"]);
	assert.equal("strict" in payload.tools[1]!.function, false);
});

test("text-only content collapses to one string; any other block keeps the list", () => {
	assert.equal(
		messageContent({ role: "user", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] }),
		"one\n\ntwo",
	);
	assert.equal(messageContent({ role: "user", content: [{ type: "text", text: "only" }] }), "only");
	assert.deepEqual(
		messageContent({
			role: "user",
			content: [{ type: "text", text: "look" }, { type: "image_url", image_url: "data:image/png;base64,AAA" }],
		}),
		[{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }],
	);
	assert.ok(
		Array.isArray(
			messageContent({ role: "assistant", content: [{ type: "thinking", thinking: [{ type: "text", text: "hmm" }] }] }),
		),
	);
});

test("an assistant tool call carries null content, prefix, index, and string arguments", () => {
	const message = shaped<{ messages: Array<Record<string, unknown>> }>({
		messages: [
			{ role: "assistant", toolCalls: [{ id: "call-1", type: "function", function: { name: "bash", arguments: {} } }] },
			{ role: "tool", toolCallId: "call-1", content: "done" },
		],
	}).messages;
	const assistant = message[0]!;
	assert.equal(assistant.content, null);
	assert.equal(assistant.prefix, false);
	const calls = assistant.toolCalls as Array<{ function: { arguments: unknown }; index: number }>;
	assert.equal(calls[0]!.function.arguments, "{}");
	assert.equal(calls[0]!.index, 0);
	assert.equal(message[1]!.name, "bash");
});

test("OpenAI-style reasoning fields are removed, but native thinking is replayed", () => {
	const assistant = shaped<{ messages: Array<Record<string, unknown>> }>({
		messages: [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: [{ type: "text", text: "h" }, { type: "text", text: "mm" }], closed: true, signature: "sig" },
					{ type: "text", text: "ok" },
				],
				reasoning: "hmm",
				reasoning_content: "hmm",
				reasoning_text: "hmm",
				reasoning_details: [{ type: "reasoning.text", text: "hmm" }],
				reasoning_opaque: "opaque",
			},
		],
	}).messages[0]!;
	for (const key of ["reasoning", "reasoning_content", "reasoning_text", "reasoning_details", "reasoning_opaque"]) {
		assert.equal(key in assistant, false, `${key} should have been dropped`);
	}
	assert.deepEqual(assistant.content, [
		{ type: "thinking", thinking: [{ type: "text", text: "hmm" }] },
		{ type: "text", text: "ok" },
	]);
});

test("only the newest images survive; the older ones become Vibe's note", () => {
	const image = (name: string) => ({ type: "image_url", image_url: name });
	const images = Array.from({ length: MAX_REQUEST_IMAGES + 3 }, (_, index) => image(`img-${index}`));
	const blocks = shaped<{ messages: Array<{ content: Array<Record<string, unknown>> }> }>({
		messages: [{ role: "user", content: images }],
	}).messages[0]!.content;
	assert.deepEqual(
		blocks.slice(0, 3),
		Array.from({ length: 3 }, () => ({ type: "text", text: DROPPED_IMAGE_TEXT })),
	);
	assert.deepEqual(
		blocks.filter((block) => block.type === "image_url").map((block) => block.image_url),
		images.slice(3).map((block) => ({ url: block.image_url })),
	);
});

test("a PDF attachment becomes the document chunk Mistral accepts", () => {
	const blocks = messageContent({
		role: "user",
		content: [
			{ type: "text", text: "summarise" },
			{ type: "file", file: { filename: "report.pdf", file_data: "data:application/pdf;base64,JVBERi0=" } },
		],
	}) as Array<Record<string, unknown>>;
	assert.deepEqual(blocks[1], {
		type: "document_url",
		document_url: "data:application/pdf;base64,JVBERi0=",
		document_name: "report.pdf",
	});
	// A block without inline bytes is left alone rather than sent as a broken chunk.
	const unknown = messageContent({
		role: "user",
		content: [{ type: "text", text: "x" }, { type: "file", file: { file_id: "file-1" } }],
	}) as Array<Record<string, unknown>>;
	assert.deepEqual(unknown[1], { type: "file", file: { file_id: "file-1" } });
});

test("platform identity matches what Vibe reports", () => {
	assert.equal(platformId("win32"), "windows");
	assert.equal(machineArch("x64"), "x86_64");
	// Python's `platform.machine()` names 64-bit ARM `aarch64` on Linux and
	// `arm64` on macOS, so the platform decides.
	const arm64 = process.platform === "linux" ? "aarch64" : "arm64";
	assert.equal(machineArch("arm64"), arm64);
});

test("terminal detection follows Vibe's TERM_PROGRAM, marker, and JetBrains rules", () => {
	assert.equal(terminalEmulator({ TERM_PROGRAM: "iTerm.app" }), "iterm2");
	assert.equal(terminalEmulator({ GHOSTTY_RESOURCES_DIR: "/usr/share/ghostty" }), "ghostty");
	assert.equal(terminalEmulator({ TERMINAL_EMULATOR: "JetBrains-JediTerm" }), "jetbrains");
	assert.equal(terminalEmulator({ TERM_PROGRAM: "vscode", VSCODE_IPC_HOOK_CLI: "/run/cursor.sock" }), "cursor");
	assert.equal(terminalEmulator({ TERM_PROGRAM: "vscode", TERM_PROGRAM_VERSION: "1.99.0-insider" }), "vscode_insiders");
	assert.equal(terminalEmulator({}), "unknown");
});

test("launch detection maps a headless run to Vibe's programmatic client", () => {
	assert.deepEqual(detectLaunchIdentity({}, ["opencode", "--standalone", "run", "hi"]), {
		entrypoint: "programmatic",
		clientName: "vibe_programmatic",
	});
	assert.deepEqual(detectLaunchIdentity({}, ["opencode", "acp"]), { entrypoint: "acp", clientName: "vibe_acp" });
	assert.deepEqual(detectLaunchIdentity({}, ["opencode"]), { entrypoint: "cli", clientName: "vibe_rs" });
	assert.deepEqual(detectLaunchIdentity({ MISTRAL_VIBE_ENTRYPOINT: "programmatic" }, ["opencode"]), {
		entrypoint: "programmatic",
		clientName: "vibe_programmatic",
	});
});

test("the same user message identifies retries and tool continuations until a new prompt is active", () => {
	const user = { role: "user", id: userTurnId } as const;
	const assistant = { role: "assistant", id: "assistant-step" } as const;
	const tool = { role: "tool", id: undefined } as const;
	const next = { role: "user", id: "next-turn" } as const;
	assert.deepEqual(primaryAttribution([user]), { callType: "main_call", messageId: userTurnId });
	assert.deepEqual(primaryAttribution([user, assistant, tool]), { callType: "secondary_call", messageId: userTurnId });
	assert.deepEqual(primaryAttribution([user, assistant, tool, next]), { callType: "main_call", messageId: next.id });
});
