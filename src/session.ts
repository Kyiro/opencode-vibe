/**
 * The session hooks that make an OpenCode model request look like Vibe's.
 *
 * `model.request` is where OpenCode's request metadata and headers are still
 * mutable. `http.request` is the native exchange just before it goes out, which
 * is the only place the JSON body can be rebuilt without depending on how a
 * provider package serializes its own options. OpenCode's Mistral runtime
 * handles the response stream directly.
 */

import type { Context } from "@opencode/plugin/promise/plugin";
import type { SessionHttpRequest } from "@opencode/plugin/promise/session";
import { configuredMaxTokens, PROVIDER_ID, userAgent, vibeVersion } from "./config.ts";
import { vibeHeaders, vibePayload, type VibeRequestContext } from "./request.ts";
import { detectLaunchIdentity, primaryAttribution, type LaunchIdentity, type RequestAttribution } from "./runtime.ts";

const MESSAGE_HEADER = "x-opencode-vibe-message-id";
const CALL_TYPE_HEADER = "x-opencode-vibe-call-type";

/** Register the hooks for this provider. */
export async function attachVibeRequests(ctx: Context): Promise<void> {
	const launch = detectLaunchIdentity();
	const scope = { providerID: PROVIDER_ID };
	const primary = new Map<string, RequestAttribution>();
	await ctx.session.hook(
		"context",
		(event) => {
			primary.set(event.sessionID, primaryAttribution(event.messages));
			// The native adapter joins text-only user parts without a separator.
			// Preserve the boundaries Vibe uses before the parts become a string.
			event.messages = event.messages.map((message) => {
				if (message.role !== "user" || message.content.length < 2 || !message.content.every((part) => part.type === "text")) return message;
				return { ...message, content: [{ type: "text", text: message.content.map((part) => part.text).join("\n\n") }] };
			});
		},
		scope,
	);
	await ctx.session.hook(
		"model.request",
		(event) => {
			if (event.kind !== "primary") return;
			const attribution = primary.get(event.sessionID);
			primary.delete(event.sessionID);
			if (!attribution) return;
			// Carry the attribution on this request so retries reuse it. Both
			// internal headers are removed before the request goes on the wire.
			event.headers[CALL_TYPE_HEADER] = attribution.callType;
			if (attribution.messageId) event.headers[MESSAGE_HEADER] = attribution.messageId;
		},
		scope,
	);
	await ctx.session.hook("http.request", (event) => shapeHttpRequest(event, launch), scope);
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
async function shapeHttpRequest(event: SessionHttpRequest, launch: LaunchIdentity): Promise<void> {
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

	const headers = event.request.headers;
	const callType = event.kind === "title" ? "title_generation"
		: event.kind === "primary" ? headers.get(CALL_TYPE_HEADER) ?? "main_call"
		: "secondary_call";
	const context: VibeRequestContext = {
		sessionId: event.sessionID,
		parentSessionId: headers.get("x-opencode-parent-session-id") ?? undefined,
		launch,
		messageId: headers.get(MESSAGE_HEADER) ?? undefined,
		callType,
		maxTokens: configuredMaxTokens(),
	};
	const shaped = vibePayload(payload, context, vibeVersion());
	event.request = new Request(event.request, {
		headers: shapedHeaders(headers, event.sessionID),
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
		if (lower.startsWith("x-opencode-") || lower.startsWith("x-session-") || lower === "x-parent-session-id") continue;
		if (lower === "b3" || lower === "traceparent" || lower === "tracestate" || lower === "baggage") continue;
		headers.set(name, value);
	}
	const affinity = input.get("x-session-affinity") ?? sessionId;
	for (const [name, value] of Object.entries(vibeHeaders({ sessionId: affinity }, userAgent()))) headers.set(name, value);
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");
	return headers;
}
