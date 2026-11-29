/**
 * The browser half of the console sign-in flow Vibe runs on first start.
 *
 * Vibe brokers sign-in through the Mistral console rather than talking OIDC to
 * the API directly: `POST {console}/api/vibe/sign-in` opens a PKCE process, the
 * human approves it in a browser, and a poll plus an exchange return an API key.
 * This module is that flow, call for call, so a login through OpenCode and a
 * login through `vibe` land on the same credential.
 *
 * Reference: `vibe/setup/auth/browser_sign_in.py` and
 * `vibe/setup/auth/http_browser_sign_in_gateway.py`.
 */

import { openBrowser as openSystemBrowser } from "./browser.ts";
import { browserOpeningDisabled } from "./config.ts";
import { createCodeChallenge, createCodeVerifier } from "./pkce.ts";

/** Vibe's default poll cadence. */
const POLL_INTERVAL_MS = 3_000;

/** Vibe's `_max_consecutive_poll_failures`. */
const MAX_CONSECUTIVE_POLL_FAILURES = 3;

/** `HTTP_GONE`: the console's answer for a process that expired. */
const HTTP_GONE = 410;

/** A sign-in nobody finishes is abandoned rather than left polling forever. */
const DEFAULT_SIGN_IN_TIMEOUT_MS = 15 * 60 * 1_000;

/** How the console's start answer is read. */
interface StartResponse {
	processId: string;
	signInUrl: string;
	pollUrl: string;
	/** The process deadline; a missing deadline is treated as no deadline. */
	expiresAt: number;
}

/** What one poll says. */
type PollStatus = "pending" | "completed" | "expired" | "denied" | "error";

/** The pieces of a sign-in the flow needs, injectable for tests. */
export interface ConsoleSignInOptions {
	/** `https://console.mistral.ai` — the origin the human-facing pages live on. */
	consoleBase: string;
	/** `https://console.mistral.ai/api` — the console API base. */
	consoleApiBase: string;
	/** Vibe's `User-Agent`, sent on every console call. */
	userAgent: string;
	/** Injected in tests; defaults to `globalThis.fetch`. */
	fetch?: typeof fetch;
	/** Injected in tests; defaults to spawning the platform's URL opener. */
	openBrowser?: (url: string) => void;
	/** Injected in tests; defaults to a real timer. */
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	/** Injected in tests; the poll cadence. */
	pollIntervalMs?: number;
	/** Cancels the poll and every network call; defaults to a 15-minute deadline. */
	signal?: AbortSignal;
}

/** A sign-in that has been opened but not yet finished. */
export interface SignInStarted {
	url: string;
	instructions: string;
	/** The console's process deadline, for an attempt that wants to show it. */
	expiresAt: number;
	completion: Promise<{ apiKey: string }>;
}

/** A signed-in API key, ready to store. */
export interface ConsoleSignInResult {
	apiKey: string;
}

/**
 * Open the console process and return as soon as the sign-in URL exists, with
 * a promise that settles when the human approves and the exchange mints a key.
 *
 * This is the shape OpenCode's integration OAuth method needs: it returns the
 * URL it will show, and its `callback` is the completion promise.
 */
export async function beginConsoleSignIn(options: ConsoleSignInOptions): Promise<SignInStarted> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const signal = options.signal ?? AbortSignal.timeout(DEFAULT_SIGN_IN_TIMEOUT_MS);
	const open = options.openBrowser ?? (browserOpeningDisabled() ? () => {} : openSystemBrowser);
	const sleep = options.sleep ?? abortableSleep;
	const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;

	const verifier = createCodeVerifier();
	const start = await startSignIn(options, fetchImpl, createCodeChallenge(verifier), signal);
	const instructions = "Approve the sign-in in your browser. This window continues on its own.";
	try {
		open(start.signInUrl);
	} catch {
		// The URL is still available in OpenCode's connect dialog.
	}

	const completion = (async () => {
		const exchangeToken = await waitForApproval({
			...options,
			fetch: fetchImpl,
			sleep,
			pollIntervalMs,
			signal,
			start,
		});
		const apiKey = await exchange({ ...options, fetch: fetchImpl, signal, start, exchangeToken, verifier });
		return { apiKey };
	})();

	// The caller may close the sign-in dialog without ever awaiting `completion`,
	// and then a deadline or a `410` rejects a promise nobody handles, which takes
	// the whole server process down. Handling it here keeps the rejection for the
	// real consumer while making an abandoned attempt harmless.
	completion.catch(() => {});

	return { url: start.signInUrl, instructions, expiresAt: start.expiresAt, completion };
}

/**
 * Run the console sign-in flow to completion and return the API key the console
 * minted for it. Used by tests and by callers that do not need the URL early.
 */
export async function consoleSignIn(options: ConsoleSignInOptions): Promise<ConsoleSignInResult> {
	const started = await beginConsoleSignIn(options);
	return started.completion;
}

/** `POST /vibe/sign-in`: open a process for this PKCE challenge. */
async function startSignIn(
	options: ConsoleSignInOptions,
	fetchImpl: typeof fetch,
	codeChallenge: string,
	signal: AbortSignal,
): Promise<StartResponse> {
	const url = `${options.consoleApiBase}/vibe/sign-in`;
	const response = await fetchImpl(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			"user-agent": options.userAgent,
		},
		body: JSON.stringify({ code_challenge: codeChallenge, code_challenge_method: "S256" }),
		signal,
	});
	if (!response.ok) {
		throw new Error(`Starting browser sign-in failed (${response.status} ${response.statusText}).`);
	}
	const payload = await readJson(response);
	const { process_id: processId, sign_in_url: signInUrl, poll_url: pollUrl, expires_at: expiresAt } = payload;
	if (typeof processId !== "string" || typeof signInUrl !== "string" || typeof pollUrl !== "string") {
		throw new Error("Browser sign-in returned an unusable answer.");
	}
	return {
		processId,
		signInUrl: assertUnderBase(signInUrl, options.consoleBase),
		pollUrl: assertUnderBase(pollUrl, options.consoleApiBase),
		expiresAt: typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.POSITIVE_INFINITY,
	};
}

/**
 * Poll the process until it is approved. Mirrors Vibe's loop: transient poll
 * failures are tolerated up to a limit, a `410` means the process expired, and
 * the poll backs off to the deadline rather than sleeping past it.
 */
async function waitForApproval(
	options: ConsoleSignInOptions & {
		fetch: typeof fetch;
		sleep: (ms: number, signal: AbortSignal) => Promise<void>;
		pollIntervalMs: number;
		signal: AbortSignal;
		start: StartResponse;
	},
): Promise<string> {
	const { fetch: fetchImpl, sleep, pollIntervalMs, signal, start } = options;
	let consecutiveFailures = 0;

	while (Date.now() < start.expiresAt) {
		let payload: Record<string, unknown>;
		try {
			const response = await fetchImpl(start.pollUrl, {
				headers: { accept: "application/json", "user-agent": options.userAgent },
				signal,
			});
			if (response.status === HTTP_GONE) throw new Error("Browser sign-in expired.");
			if (!response.ok) throw new PollFailure(`Polling browser sign-in failed (${response.status}).`);
			payload = await readJson(response);
		} catch (error) {
			if (isAbort(error, signal) || !(error instanceof PollFailure)) throw error;
			consecutiveFailures++;
			if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) throw error;
			await sleepBeforeNextPoll({ start, sleep, pollIntervalMs, signal });
			continue;
		}

		consecutiveFailures = 0;
		const status = payload.status as PollStatus | undefined;
		switch (status) {
			case "pending":
				await sleepBeforeNextPoll({ start, sleep, pollIntervalMs, signal });
				break;
			case "completed": {
				const exchangeToken = payload.exchange_token;
				if (typeof exchangeToken !== "string" || !exchangeToken) {
					throw new Error("Sign-in worked, but setup couldn't finish.");
				}
				return exchangeToken;
			}
			case "expired":
				throw new Error("Browser sign-in expired.");
			case "denied":
				throw new Error("Browser sign-in was denied.");
			case "error":
				throw new Error(
					typeof payload.message === "string" && payload.message ? payload.message : "Browser sign-in failed.",
				);
			default:
				throw new Error("Browser sign-in returned an unknown state.");
		}
	}
	throw new Error("Browser sign-in timed out.");
}

/** `POST /vibe/sign-in/{process_id}/exchange`: trade the code for an API key. */
async function exchange(
	options: ConsoleSignInOptions & {
		fetch: typeof fetch;
		signal: AbortSignal;
		start: StartResponse;
		exchangeToken: string;
		verifier: string;
	},
): Promise<string> {
	const url = `${options.consoleApiBase}/vibe/sign-in/${encodeURIComponent(options.start.processId)}/exchange`;
	const response = await options.fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			"user-agent": options.userAgent,
		},
		body: JSON.stringify({ exchange_token: options.exchangeToken, code_verifier: options.verifier }),
		signal: options.signal,
	});
	if (response.status === 403) {
		// Vibe's `API_KEYS_CREATE_UNAUTHORIZED_ERROR_CODE` answer, which has its own
		// message because the fix is picking a workspace, not retrying.
		const payload = await readJson(response).catch(() => undefined);
		if (payload?.error_code === 9_004) {
			throw new Error(
				"Your current workspace can't be used for Mistral Vibe. Sign in again and select another workspace in the browser, or contact your administrator.",
			);
		}
	}
	if (!response.ok) {
		throw new Error(`Exchanging browser sign-in for an API key failed (${response.status}).`);
	}
	const payload = await readJson(response);
	const apiKey = payload.api_key;
	if (typeof apiKey !== "string" || !apiKey) {
		throw new Error("Browser sign-in exchange did not return an API key.");
	}
	return apiKey;
}

/** A poll that failed in a way that may pass on the next attempt. */
class PollFailure extends Error {}

async function sleepBeforeNextPoll(input: {
	start: StartResponse;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	pollIntervalMs: number;
	signal: AbortSignal;
}): Promise<void> {
	const remaining = input.start.expiresAt - Date.now();
	if (remaining <= 0) throw new Error("Browser sign-in timed out.");
	await input.sleep(Math.min(input.pollIntervalMs, remaining), input.signal);
}

/** Resolve after `ms`, or reject with the signal's reason on cancellation. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
	const payload: unknown = await response.json();
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
		throw new Error("Browser sign-in returned an unusable answer.");
	}
	return payload as Record<string, unknown>;
}

/**
 * Refuse a URL that does not belong to the configured base, the way Vibe
 * validates what the console hands back: same origin, path under the base path.
 */
function assertUnderBase(value: string, base: string): string {
	let url: URL;
	let baseUrl: URL;
	try {
		url = new URL(value);
		baseUrl = new URL(base);
	} catch {
		throw new Error("Browser sign-in returned an invalid URL.");
	}
	const basePath = baseUrl.pathname.replace(/\/+$/u, "");
	const sameOrigin = url.origin === baseUrl.origin;
	const underBasePath = !basePath || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
	if (!sameOrigin || !underBasePath) throw new Error("Browser sign-in returned a URL outside the Mistral console.");
	return value;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
	return signal.aborted || (error as { name?: string } | undefined)?.name === "AbortError";
}
