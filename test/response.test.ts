/**
 * The response rule: Mistral's typed content parts become the string fields the
 * OpenAI Chat runtime parses, and nothing else about the stream changes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeSseBody, normalizeSseText, normalizeStreamEvent, normalizeVibeResponse, splitContentParts } from "../src/response.ts";

const thinking = (text: string) => ({ type: "thinking", thinking: [{ type: "text", text }], closed: true });
const textPart = (text: string) => ({ type: "text", text });

function chunk(content: unknown): string {
	return `data: ${JSON.stringify({
		id: "chunk-1",
		object: "chat.completion.chunk",
		model: "mistral-large-latest",
		choices: [{ index: 0, delta: { content }, finish_reason: null }],
	})}\n\n`;
}

function eventOf(line: string): Record<string, unknown> {
	return JSON.parse(line.slice("data: ".length)) as Record<string, unknown>;
}

function deltaOf(sse: string): Record<string, unknown> {
	const choice = (eventOf(sse.trimEnd()) as { choices: Array<{ delta: Record<string, unknown> }> }).choices[0]!;
	return choice.delta;
}

test("a thinking chunk moves to reasoning_content with string content", () => {
	const delta = deltaOf(normalizeSseText(chunk([thinking("The user wants")])));
	assert.equal(delta.reasoning_content, "The user wants");
	assert.equal("content" in delta, false);
});

test("a text part collapses into a content string", () => {
	const delta = deltaOf(normalizeSseText(chunk([textPart("ok")])));
	assert.equal(delta.content, "ok");
	assert.equal("reasoning_content" in delta, false);
});

test("thinking and text in one chunk become the two string fields", () => {
	const delta = deltaOf(normalizeSseText(chunk([thinking("hmm"), textPart("ok")])));
	assert.equal(delta.reasoning_content, "hmm");
	assert.equal(delta.content, "ok");
});

test("several parts of one kind are joined in order", () => {
	assert.deepEqual(splitContentParts([textPart("a"), textPart("b")]), { content: "ab" });
	assert.deepEqual(splitContentParts([thinking("a"), thinking("b")]), { reasoning_content: "ab" });
});

test("a string content, [DONE], comments, and other fields are untouched bytes", () => {
	const untouched = [
		": keepalive\n",
		"event: message\n",
		chunk("plain"),
		"data: [DONE]\n\n",
		"data: not json\n\n",
	];
	assert.equal(normalizeSseText(untouched.join("")), untouched.join(""));
});

test("an event without content parts is returned unchanged", () => {
	const event = { choices: [{ index: 0, delta: { content: "plain" }, finish_reason: "stop" }] };
	assert.equal(normalizeStreamEvent(event), event);
	const toolCall = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-1" }] }, finish_reason: null }] };
	assert.equal(normalizeStreamEvent(toolCall), toolCall);
});

test("a non-streaming message with typed content is flattened too", () => {
	const sse = `data: ${JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: [thinking("hmm"), textPart("ok")] } }] })}\n\n`;
	const message = (eventOf(normalizeSseText(sse).trimEnd()) as { choices: Array<{ message: Record<string, unknown> }> }).choices[0]!.message;
	assert.equal(message.reasoning_content, "hmm");
	assert.equal(message.content, "ok");
});

test("a data line split across chunks is reassembled before it is rewritten", async () => {
	const sse = chunk([thinking("split")]) + chunk([textPart("ok")]) + "data: [DONE]\n\n";
	const split = Math.floor(sse.length / 2);
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(sse.slice(0, split)));
			controller.enqueue(encoder.encode(sse.slice(split)));
			controller.close();
		},
	});
	const normalized = await new Response(normalizeSseBody(body)).text();
	assert.deepEqual(
		normalized
			.split("\n\n")
			.filter((frame) => frame.startsWith("data: {"))
			.map((frame) => deltaOf(frame)),
		[{ reasoning_content: "split" }, { content: "ok" }],
	);
	assert.ok(normalized.endsWith("data: [DONE]\n\n"));
});

test("a response that is not an event stream is left alone", () => {
	const event = { request: new Request("https://api.mistral.ai/v1/chat/completions"), response: new Response("{}", { headers: { "content-type": "application/json" } }) };
	const response = event.response;
	normalizeVibeResponse(event);
	assert.equal(event.response, response);
});

test("an event-stream response is re-wrapped with the original status and type", async () => {
	const event = {
		request: new Request("https://api.mistral.ai/v1/chat/completions"),
		response: new Response(chunk([thinking("hmm")]), {
			status: 200,
			headers: { "content-type": "text/event-stream", "content-length": "10", "x-request-id": "req-1" },
		}),
	};
	normalizeVibeResponse(event);
	assert.equal(event.response.status, 200);
	assert.equal(event.response.headers.get("content-type"), "text/event-stream");
	assert.equal(event.response.headers.get("x-request-id"), "req-1");
	assert.equal(event.response.headers.get("content-length"), null);
	assert.equal(deltaOf(await event.response.text()).reasoning_content, "hmm");
});
