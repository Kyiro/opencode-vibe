/**
 * The browser sign-in flow, exercised against a console the test stands up.
 *
 * The happy path is checked end-to-end; every failure is checked for the
 * wording a user actually sees.
 */

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createCodeChallenge, createCodeVerifier } from "../src/pkce.ts";
import { type ConsoleSignInOptions, beginConsoleSignIn, consoleSignIn } from "../src/sign-in.ts";
import { type MockConsole, type PollAnswer, instantSleep, mockConsole } from "./mock-console.ts";

const USER_AGENT = "mistral-client-python/Mistral-Vibe/3.1.5";

const openServer: MockConsole[] = [];
after(async () => {
	await Promise.all(openServer.map((server) => server.close()));
});

async function consoleFor(options: Parameters<typeof mockConsole>[0] = {}): Promise<MockConsole> {
	const server = await mockConsole(options);
	openServer.push(server);
	return server;
}

function signIn(server: MockConsole, overrides: Partial<ConsoleSignInOptions> = {}) {
	return consoleSignIn({
		consoleBase: server.base,
		consoleApiBase: `${server.base}/api`,
		userAgent: USER_AGENT,
		openBrowser: () => {},
		sleep: instantSleep,
		...overrides,
	});
}

test("sign-in polls to approval and exchanges the PKCE verifier for a key", async () => {
	const server = await consoleFor({
		polls: [{ status: "pending" }, { status: "completed", exchange_token: "exchange-1" }],
	});
	const opened: string[] = [];

	const result = await signIn(server, { openBrowser: (url) => opened.push(url) });

	assert.equal(result.apiKey, "minted-api-key");
	assert.equal(opened.length, 1);
	const signInUrl = opened[0] ?? "";
	assert.match(signInUrl, /\/codestral\/cli\/authenticate\?process_id=process-1$/u);

	// The process is opened with an S256 challenge; the exchange sends the
	// verifier that must hash to it.
	const start = server.requests.find((request) => request.url === "/api/vibe/sign-in");
	assert.equal(start?.headers["user-agent"], USER_AGENT);
	assert.equal(start?.body?.code_challenge_method, "S256");
	const exchange = server.requests.find((request) => request.url?.endsWith("/exchange"));
	assert.equal(exchange?.body?.exchange_token, "exchange-1");
	assert.equal(createCodeChallenge(String(exchange?.body?.code_verifier)), start?.body?.code_challenge);
	assert.equal(server.requests.filter((request) => request.method === "GET").length, 2);
});

test("the sign-in URL is available before the human approves", async () => {
	const server = await consoleFor({ polls: [{ status: "pending" }, { status: "completed", exchange_token: "exchange-1" }] });
	const started = await beginConsoleSignIn({
		consoleBase: server.base,
		consoleApiBase: `${server.base}/api`,
		userAgent: USER_AGENT,
		openBrowser: () => {},
		sleep: instantSleep,
	});
	assert.match(started.url, /\/codestral\/cli\/authenticate\?process_id=process-1$/u);
	assert.equal(started.instructions.includes("Approve the sign-in"), true);
	const result = await started.completion;
	assert.equal(result.apiKey, "minted-api-key");
});

const failedPolls: Array<{ polls: PollAnswer[]; message: RegExp }> = [
	{ polls: [{ status: "denied" }], message: /Browser sign-in was denied\./u },
	{ polls: [{ status: "http-gone" }], message: /Browser sign-in expired\./u },
	{ polls: [{ status: "error", message: "Workspace is locked." }], message: /Workspace is locked\./u },
];

test("a failed poll fails with the console's own wording", async () => {
	for (const failure of failedPolls) {
		await assert.rejects(signIn(await consoleFor({ polls: failure.polls })), failure.message);
	}
});

test("an exchange that cannot mint a key fails with a specific message", async () => {
	await assert.rejects(
		signIn(await consoleFor({ exchangeStatus: 403, exchangePayload: { error_code: 9_004 } })),
		/workspace can't be used for Mistral Vibe/u,
	);
	await assert.rejects(signIn(await consoleFor({ exchangePayload: {} })), /did not return an API key/u);
});

test("cancellation stops the wait", async () => {
	const server = await consoleFor({ polls: [{ status: "pending" }] });
	const controller = new AbortController();
	await assert.rejects(
		signIn(server, {
			signal: controller.signal,
			// Abort on the first poll sleep, which is where a cancelled login sits.
			sleep: async () => controller.abort(new Error("cancelled")),
		}),
		/cancelled/u,
	);
});

test("an abandoned sign-in does not leave an unhandled rejection", async () => {
	const server = await consoleFor({ polls: [{ status: "expired" }] });
	let seen: unknown;
	const onRejection = (reason: unknown) => {
		seen = reason;
	};
	process.once("unhandledRejection", onRejection);
	const started = await beginConsoleSignIn({
		consoleBase: server.base,
		consoleApiBase: `${server.base}/api`,
		userAgent: USER_AGENT,
		openBrowser: () => {},
		sleep: instantSleep,
	});
	// Ask for the URL and walk away, as closing the dialog does, then let the
	// poll fail. The failure must stay with the promise, not reach the process.
	await assert.rejects(started.completion, /expired/u);
	await new Promise((resolve) => setImmediate(resolve));
	process.off("unhandledRejection", onRejection);
	assert.equal(seen, undefined);
});

test("a poll URL outside the console is refused rather than followed", async () => {
	const start = new Response(
		JSON.stringify({
			process_id: "process-1",
			sign_in_url: "https://console.mistral.ai/codestral/cli/authenticate",
			poll_url: "https://evil.example/api/vibe/sign-in/poll/token-1",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
	await assert.rejects(
		consoleSignIn({
			consoleBase: "https://console.mistral.ai",
			consoleApiBase: "https://console.mistral.ai/api",
			userAgent: USER_AGENT,
			fetch: async () => start,
			openBrowser: () => {},
			sleep: instantSleep,
		}),
		/outside the Mistral console/u,
	);
});

test("PKCE pairs are Vibe's 64-byte verifier and unpadded challenge", () => {
	const verifier = createCodeVerifier();
	assert.match(verifier, /^[A-Za-z0-9_-]{86}$/u);
	assert.match(createCodeChallenge(verifier), /^[A-Za-z0-9_-]{43}$/u);
});
