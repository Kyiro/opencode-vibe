/**
 * A console stand-in for the tests.
 *
 * It answers the three sign-in endpoints the way the real console does and
 * records what each request carried, so a test can assert on the wire as well as
 * on the flow's outcome.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One poll answer, or the `410` the console sends for a dead process. */
export interface PollAnswer {
	status: "pending" | "completed" | "expired" | "denied" | "error" | "http-gone";
	exchange_token?: string;
	message?: string;
}

export interface MockConsoleOptions {
	/** Answers in order; the last one repeats. */
	polls?: PollAnswer[];
	exchangeStatus?: number;
	exchangePayload?: Record<string, unknown>;
}

export interface RecordedRequest {
	method: string | undefined;
	url: string | undefined;
	headers: Record<string, string | string[] | undefined>;
	body: Record<string, unknown> | undefined;
}

export interface MockConsole {
	base: string;
	requests: RecordedRequest[];
	close(): Promise<void>;
}

/** A console that answers sign-in requests, on a port the OS picks. */
export async function mockConsole(options: MockConsoleOptions = {}): Promise<MockConsole> {
	const requests: RecordedRequest[] = [];
	const polls = options.polls ?? [{ status: "completed", exchange_token: "exchange-token" }];
	let pollIndex = 0;
	let port = 0;

	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			requests.push({
				method: request.method,
				url: request.url,
				headers: request.headers,
				body: body ? (JSON.parse(body) as Record<string, unknown>) : undefined,
			});
			const json = (status: number, payload: unknown) => {
				response.writeHead(status, { "content-type": "application/json" });
				response.end(JSON.stringify(payload));
			};

			if (request.method === "POST" && request.url === "/api/vibe/sign-in") {
				json(200, {
					process_id: "process-1",
					sign_in_url: `http://127.0.0.1:${port}/codestral/cli/authenticate?process_id=process-1`,
					poll_url: `http://127.0.0.1:${port}/api/vibe/sign-in/poll/token-1`,
					expires_at: new Date(Date.now() + 60_000).toISOString(),
				});
				return;
			}
			if (request.method === "GET" && request.url === "/api/vibe/sign-in/poll/token-1") {
				const answer = polls[Math.min(pollIndex, polls.length - 1)];
				pollIndex++;
				if (!answer || answer.status === "http-gone") {
					response.writeHead(410).end();
					return;
				}
				json(200, answer);
				return;
			}
			if (request.method === "POST" && request.url === "/api/vibe/sign-in/process-1/exchange") {
				json(options.exchangeStatus ?? 200, options.exchangePayload ?? { api_key: "minted-api-key" });
				return;
			}
			json(404, { detail: "unexpected" });
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("the mock console did not bind a TCP port");
	port = (address as AddressInfo).port;

	return {
		base: `http://127.0.0.1:${port}`,
		requests,
		async close() {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

/** A sign-in that takes no time to poll through. */
export const instantSleep = async (): Promise<void> => {};
