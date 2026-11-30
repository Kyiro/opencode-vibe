/**
 * The capture proxy both CLIs are pointed at.
 *
 * It records the raw request line, headers, and body of every request it
 * receives, and answers `/v1/chat/completions` with a canned Mistral SSE stream
 * so the CLI finishes one turn without a real model. Everything else gets a
 * quiet 404, which both CLIs tolerate (they probe `/whoami`, model catalogs, and
 * update checks that this test does not compare).
 *
 * Written as plain JavaScript on purpose: it runs before the plugin's own
 * toolchain, and it must not be able to fail for a reason inside the plugin.
 */

import { createServer } from "node:http";
import { writeFileSync } from "node:fs";

const CHAT_COMPLETIONS = /\/v1\/chat\/completions$/u;

/**
 * Start the proxy on `port` (0 picks a free one).
 *
 * Resolves with the base URL, every captured request, and `close()`. A capture
 * keeps the raw body text as well as the parsed JSON, because the byte-level
 * body is what the comparison normalizes.
 */
export async function startCaptureProxy({
	port = 0,
	response = "ok",
	scenario = "text",
	toolArguments = '{"command":"echo vibe-differential"}',
} = {}) {
	const captures = [];
	let primaryAttempts = 0;
	const server = createServer((request, response_) => {
		const chunks = [];
		request.on("data", (chunk) => chunks.push(chunk));
		request.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			const capture = {
				method: request.method,
				// The path only: the origin differs per test run and is not compared.
				path: request.url,
				headers: lowerCaseHeaders(request.rawHeaders),
				body,
			};
			captures.push(capture);

			if (request.method === "POST" && CHAT_COMPLETIONS.test(request.url ?? "")) {
				const payload = JSON.parse(body);
				const primary = payload.tools?.length > 0;
				const retry = scenario === "object-tool" && primary && primaryAttempts++ === 0;
				sendCompletion(response_, { payload, text: response, scenario, toolArguments, retry });
				return;
			}
			response_.writeHead(404, { "content-type": "application/json" });
			response_.end(JSON.stringify({ error: "not part of the differential test" }));
		});
	});

	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	const address = server.address();
	const baseUrl = `http://127.0.0.1:${address.port}`;

	return {
		baseUrl,
		captures,
		/** A marker for "everything captured so far", for `since()`. */
		mark: () => captures.length,
		/** Captures added since `mark`, so one CLI's requests can be isolated. */
		since: (mark) =>
			captures.slice(mark).filter((capture) => capture.method === "POST" && CHAT_COMPLETIONS.test(capture.path ?? "")),
		/** Every captured POST to the chat endpoint, in order. */
		chatRequests: () => captures.filter((capture) => CHAT_COMPLETIONS.test(capture.path ?? "")),
		/** Other paths the CLI touched, for the report. */
		otherPaths: () => [...new Set(captures.filter((c) => !CHAT_COMPLETIONS.test(c.path ?? "")).map((c) => c.path))],
		/** Write the raw captures to `path` for inspection after a failure. */
		save(path) {
			writeFileSync(path, `${JSON.stringify(captures, null, 2)}\n`);
		},
		async close() {
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

/**
 * The two CLIs ship different shell tools: Vibe's is `bash`, OpenCode's is
 * `shell`. The canned call must name a tool the answering CLI actually has, so
 * read the tool list from the request the CLI just sent.
 */
function toolName(payload) {
	return payload.tools.some((tool) => tool?.function?.name === "shell") ? "shell" : "bash";
}

function sendCompletion(response, { payload, text, scenario, toolArguments, retry }) {
	const { model = "mistral-large-4-0", stream } = payload;
	const wantsToolCall = scenario !== "text" && payload.tools?.length > 0 && !payload.messages.some((message) => message.role === "tool");
	if (stream === false) {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(
			JSON.stringify({
				id: "01differentialtest0000000",
				object: "chat.completion",
				created: 1_700_000_000,
				model,
				choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
				usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
			}),
		);
		return;
	}

	const chunk = (delta, finishReason, usage) =>
		`data: ${JSON.stringify({
			id: "01differentialtest0000000",
			object: "chat.completion.chunk",
			created: 1_700_000_000,
			model,
			choices: [{ index: 0, delta, finish_reason: finishReason }],
			...(usage ? { usage } : {}),
		})}\n\n`;

	response.writeHead(200, {
		"content-type": "text/event-stream",
		"cache-control": "no-cache",
		connection: "keep-alive",
	});
	if (retry) {
		response.end(chunk({}, "network_error"));
		return;
	}
	if (wantsToolCall) {
		const reasoning = scenario === "compat"
			? { reasoning_content: "Review the attached PDF.", content: "Checking." }
			: { content: [{ type: "thinking", thinking: [{ type: "text", text: "Run the requested command." }], closed: true }] };
		response.write(chunk({ role: "assistant", ...reasoning }, null));
		const name = toolName(payload);
		const args = JSON.parse(toolArguments);
		if (name === "shell") args.description = "Print the differential test marker";
		response.write(
			chunk(
				{
					tool_calls: [
						{
							index: 0,
							id: scenario === "object-tool" ? "non_mistral_tool_id" : "D1ffTool1",
							type: "function",
							function: { name, arguments: scenario === "object-tool" ? args : JSON.stringify(args) },
						},
					],
				},
				null,
			),
		);
		// Vibe refuses a stream that never reports usage, so the final chunk
		// carries it here exactly as it does on a text turn.
		response.write(chunk({}, "tool_calls", { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 }));
		response.write("data: [DONE]\n\n");
		response.end();
		return;
	}

	response.write(chunk({ role: "assistant", content: "" }, null));
	const content = scenario === "text" || scenario === "compat" ? text : [{ type: "text", text }];
	response.write(chunk({ content }, "stop"));
	response.write(chunk({ content: "" }, "stop", { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 }));
	response.write("data: [DONE]\n\n");
	response.end();
}

/** `rawHeaders` is a flat [name, value, ...] list; keep every duplicate. */
function lowerCaseHeaders(rawHeaders) {
	const headers = {};
	for (let index = 0; index < rawHeaders.length; index += 2) {
		const name = rawHeaders[index].toLowerCase();
		const value = rawHeaders[index + 1];
		headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
	}
	return headers;
}
