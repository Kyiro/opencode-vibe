/**
 * The session hooks that make an OpenCode model request look like Vibe's.
 *
 * `model.request` is where OpenCode's request metadata and headers are still
 * mutable. `http.request` is the native exchange just before it goes out, which
 * is the only place the JSON body can be rebuilt without depending on how a
 * provider package serializes its own options. `http.response` is the mirror
 * image: Mistral's typed content parts are not what the OpenAI Chat runtime
 * parses, so the stream is rewritten on the way back (see `response.ts`).
 */

import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionHttpRequest } from "@opencode/plugin/promise/session";
import { configuredMaxTokens, PROVIDER_ID, userAgent, vibeVersion } from "./config.ts";
import { vibePayload, type VibeRequestContext } from "./request.ts";
import { normalizeVibeResponse } from "./response.ts";
import type { VibeRuntime } from "./runtime.ts";

/** Register the hooks for this provider. */
export async function attachVibeRequests(ctx: Context, runtime: VibeRuntime): Promise<void> {
	await ctx.session.hook("prompt", (event) => {
		runtime.notePrompt(event.sessionID);
	});
	await ctx.session.hook(
		"model.request",
		(event) => {
			if (event.model.providerID !== PROVIDER_ID) return;
			// Claim the call's place in the turn before the body is built, so a
			// concurrent title request cannot renumber the agent's next iteration.
			runtime.noteModelRequest(event.sessionID, event.kind);
		},
		{ providerID: PROVIDER_ID },
	);
	await ctx.session.hook(
		"http.request",
		async (event) => {
			if (event.model.providerID !== PROVIDER_ID) return;
			await shapeHttpRequest(event, runtime);
		},
		{ providerID: PROVIDER_ID },
	);
	await ctx.session.hook(
		"http.response",
		(event) => {
			if (event.model.providerID !== PROVIDER_ID) return;
			if (!isChatCompletions(event.request.url)) return;
			normalizeVibeResponse(event);
		},
		{ providerID: PROVIDER_ID },
	);
}

/** Whether a request is a chat completion, the only exchange with an SSE reply. */
function isChatCompletions(rawURL: string): boolean {
	try {
		return new URL(rawURL).pathname.endsWith("/chat/completions");
	} catch {
		return false;
	}
}

/** Rewrite one outgoing chat-completions request into Vibe's wire format. */
export async function shapeHttpRequest(event: SessionHttpRequest, runtime: VibeRuntime): Promise<void> {
	// Image, embedding, and model-list requests are not part of the Vibe chat
	// wire format and are left alone.
	if (!isChatCompletions(event.request.url)) return;

	const body = await event.request.clone().text();
	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		return;
	}

	const attribution = runtime.takeRequest(event.sessionID, event.kind);
	const context: VibeRequestContext = {
		sessionId: event.sessionID,
		launch: runtime.launch,
		iteration: attribution.iteration,
		callType: attribution.callType,
		maxTokens: configuredMaxTokens(),
	};
	const shaped = vibePayload(payload, context, vibeVersion());
	event.request = new Request(event.request, {
		headers: shapedHeaders(event.request.headers, event.sessionID),
		body: JSON.stringify(shaped),
	});
}

/**
 * Vibe's header set: its User-Agent and session affinity, and none of
 * OpenCode's identity or tracing headers. Tracing headers that OpenCode's HTTP
 * stack injects below this hook are left for the transport layer; the
 * differential test excludes them alongside `host` and `content-length`.
 */
export function shapedHeaders(input: Headers, sessionId: string): Headers {
	const headers = new Headers();
	for (const [name, value] of input) {
		const lower = name.toLowerCase();
		if (lower === "host" || lower === "content-length" || lower === "connection") continue;
		if (lower === "user-agent" || lower === "x-affinity") continue;
		if (lower.startsWith("x-opencode-") || lower.startsWith("x-session-")) continue;
		if (lower === "b3" || lower === "traceparent" || lower === "tracestate" || lower === "baggage") continue;
		headers.set(name, value);
	}
	headers.set("user-agent", userAgent());
	headers.set("x-affinity", sessionId);
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");
	return headers;
}
