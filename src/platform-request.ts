/**
 * One GET to a Mistral platform host, sent the way Vibe's account reads are.
 *
 * Vibe reads the plan and the Vibe Code budget through `httpx2` with no headers
 * of its own beyond the credential (`vibe/app_server/_billing.py`,
 * `vibe/setup/auth/whoami.py`), so these requests carry httpx2's defaults, not
 * Vibe's `User-Agent`. Captured from Vibe 3.2.1:
 *
 *     GET /v1/billing/budget HTTP/1.1
 *     Host: api.mistral.ai
 *     Accept: *\/*
 *     Accept-Encoding: gzip, deflate, br
 *     Connection: keep-alive
 *     User-Agent: python-httpx2/2.16.0
 *     Authorization: Bearer <key>
 *
 * `fetch` sorts its headers and appends `Host` last, so this goes through
 * `node:http(s)` with a raw header list, which keeps the order above.
 */

import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";

/** The client token httpx2 2.16.0, the version Vibe pins, sends by default. */
export const HTTPX2_USER_AGENT = "python-httpx2/2.16.0";

/** What a platform read needs from its answer. */
export interface PlatformResponse {
	status: number;
	/** The parsed JSON body, or undefined when the body is not JSON. */
	json: unknown;
	/** The `Location` header, for the one read that follows redirects. */
	location: string | undefined;
}

export interface PlatformRequestOptions {
	/** httpx's per-phase timeout: connecting, and each wait for data. */
	timeoutMs: number;
	signal?: AbortSignal;
}

/** The request function, injectable for tests. */
export type PlatformGet = (url: URL, apiKey: string | undefined, options: PlatformRequestOptions) => Promise<PlatformResponse>;

/** GET `url` with httpx2's default headers and, when given, the key as a bearer token. */
export const platformGet: PlatformGet = (url, apiKey, options) =>
	new Promise((resolve, reject) => {
		const headers = [
			"Host", url.host,
			"Accept", "*/*",
			"Accept-Encoding", "gzip, deflate, br",
			"Connection", "keep-alive",
			"User-Agent", HTTPX2_USER_AGENT,
		];
		if (apiKey !== undefined) headers.push("Authorization", `Bearer ${apiKey}`);

		const send = url.protocol === "https:" ? httpsRequest : httpRequest;
		const request = send({
			method: "GET",
			hostname: url.hostname.replace(/^\[(.*)\]$/u, "$1"),
			port: url.port || undefined,
			path: `${url.pathname}${url.search}`,
			headers,
			setHost: false,
			timeout: options.timeoutMs,
			signal: options.signal,
		});
		request.on("timeout", () => request.destroy(new Error(`Timed out after ${options.timeoutMs} ms`)));
		request.on("error", reject);
		request.on("response", (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.on("error", reject);
			response.on("end", () => {
				try {
					resolve({
						status: response.statusCode ?? 0,
						json: parseJson(decode(Buffer.concat(chunks), response)),
						location: header(response, "location"),
					});
				} catch (error) {
					reject(error);
				}
			});
		});
		request.end();
	});

/** Undo `Content-Encoding`, last coding first, as httpx does. */
function decode(body: Buffer, response: IncomingMessage): Buffer {
	const codings = (header(response, "content-encoding") ?? "")
		.split(",")
		.map((coding) => coding.trim().toLowerCase())
		.filter((coding) => coding && coding !== "identity");
	let decoded = body;
	for (const coding of codings.reverse()) {
		if (coding === "gzip" || coding === "x-gzip") decoded = gunzipSync(decoded);
		else if (coding === "br") decoded = brotliDecompressSync(decoded);
		else if (coding === "deflate") decoded = inflateDeflate(decoded);
		else throw new Error(`Unsupported content encoding: ${coding}`);
	}
	return decoded;
}

/** httpx accepts both zlib-wrapped and raw deflate. */
function inflateDeflate(body: Buffer): Buffer {
	try {
		return inflateSync(body);
	} catch {
		return inflateRawSync(body);
	}
}

function parseJson(body: Buffer): unknown {
	try {
		return JSON.parse(body.toString("utf8"));
	} catch {
		return undefined;
	}
}

function header(response: IncomingMessage, name: string): string | undefined {
	const value = response.headers[name];
	return Array.isArray(value) ? value[0] : value;
}
