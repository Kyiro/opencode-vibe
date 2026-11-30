/** Marks translated reasoning so it stays in the transcript and out of proxy requests. */
export const PROXY_REASONING = "opencode_vibe_proxy_reasoning";

/** Bridge OpenAI-style reasoning fields into the native Mistral stream format. */
export function restoreProxyReasoning(event: { response: Response }): void {
	const { response } = event;
	const contentType = response.headers.get("content-type") ?? "";
	if (!response.body || !contentType.toLowerCase().includes("text/event-stream")) return;

	const headers = new Headers(response.headers);
	for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
	let pending = "";
	const body = response.body
		.pipeThrough(new TextDecoderStream())
		.pipeThrough(new TransformStream<string, string>({
			transform(chunk, controller) {
				pending += chunk;
				let start = 0;
				// A trailing CR may be the first half of a CRLF split across chunks.
				const complete = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
				for (const boundary of complete.matchAll(/(?:\r\n|\r(?!\n)|(?<!\r)\n){2}/gu)) {
					controller.enqueue(translateFrame(pending.slice(start, boundary.index)) + boundary[0]);
					start = boundary.index + boundary[0].length;
				}
				pending = pending.slice(start);
			},
			flush(controller) {
				if (pending) controller.enqueue(translateFrame(pending));
			},
		}))
		.pipeThrough(new TextEncoderStream());
	event.response = new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function isDataLine(line: string): boolean {
	return line === "data" || line.startsWith("data:");
}

function translateFrame(frame: string): string {
	const lines = frame.split(/\r\n|[\r\n]/u);
	const firstData = lines.findIndex(isDataLine);
	if (firstData < 0) return frame;
	const data = lines.filter(isDataLine).map((line) => line.slice(5).replace(/^ /u, "")).join("\n");
	if (!data || data === "[DONE]") return frame;

	let event: { choices?: Array<{ delta?: Record<string, unknown> }> } | null;
	try {
		event = JSON.parse(data);
	} catch {
		return frame;
	}
	if (!Array.isArray(event?.choices)) return frame;
	let changed = false;
	for (const choice of event.choices) {
		const delta = choice?.delta;
		if (!delta) continue;
		const reasoning = [delta.reasoning_content, delta.reasoning, delta.reasoning_text]
			.find((text) => typeof text === "string" && text.length > 0);
		if (reasoning === undefined) continue;

		const { content } = delta;
		// Some proxies expose both formats. Keep native thinking without repeating it.
		if (Array.isArray(content) && content.some((part) => part?.type === "thinking")) continue;
		if (content != null && typeof content !== "string" && !Array.isArray(content)) continue;
		const parts = Array.isArray(content) ? content : content ? [{ type: "text", text: content }] : [];
		delta.content = [
			{ type: "thinking", thinking: [{ type: "text", text: reasoning, [PROXY_REASONING]: true }] },
			...parts,
		];
		changed = true;
	}
	if (!changed) return frame;

	const updated = lines.filter((line, index) => index === firstData || !isDataLine(line));
	updated[firstData] = `data: ${JSON.stringify(event)}`;
	return updated.join(frame.match(/\r\n|[\r\n]/u)?.[0] ?? "\n");
}
