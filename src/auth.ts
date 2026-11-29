/**
 * Credentials for the `mistral-vibe` integration.
 *
 * Three methods, matching what Vibe accepts:
 * - `MISTRAL_API_KEY`, read from the OpenCode server's environment.
 * - A Mistral API key entered through `/connect`.
 * - Browser sign-in through the Mistral console, which is what `vibe` does on
 *   first start. It returns a workspace API key, not a rotating OAuth token, so
 *   the stored credential has no refresh token: it is the key.
 */

import { API_KEY_ENV_VAR, consoleApiBase, consoleBase, PROVIDER_ID, userAgent } from "./config.ts";
import { beginConsoleSignIn } from "./sign-in.ts";

/** The integration method id for console sign-in. */
export const OAUTH_METHOD_ID = "browser";

/**
 * The lifetime stored for a console-minted key. The console issues an API key
 * with no expiry of its own and no refresh token, so this only keeps OpenCode
 * from asking for a refresh that cannot exist; a revoked key fails on its next
 * request and is replaced by signing in again.
 */
const CONSOLE_CREDENTIAL_LIFETIME_MS = 10 * 365 * 24 * 60 * 60 * 1_000;

/** The metadata marker for a browser sign-in. */
export const CONSOLE_CREDENTIAL_SOURCE = "mistral-console-sign-in";

/** A console-minted API key in the credential shape OpenCode stores. */
export interface ConsoleCredential {
	type: "oauth";
	methodID: string;
	refresh: string;
	access: string;
	expires: number;
	metadata?: Record<string, unknown>;
}

/** A console-minted API key as an OAuth-shaped credential. */
export function consoleCredential(apiKey: string): ConsoleCredential {
	return {
		type: "oauth",
		methodID: OAUTH_METHOD_ID,
		access: apiKey,
		// No refresh token exists; the key is both halves.
		refresh: apiKey,
		expires: Date.now() + CONSOLE_CREDENTIAL_LIFETIME_MS,
		metadata: { source: CONSOLE_CREDENTIAL_SOURCE },
	};
}

/** The environment, key, and console sign-in methods this integration offers. */
export function vibeIntegrationMethods(integrationID: string = PROVIDER_ID): unknown[] {
	return [
		{ integrationID, method: { type: "env", names: [API_KEY_ENV_VAR] } },
		{ integrationID, method: { type: "key", label: "Mistral API key" } },
		vibeOAuthRegistration(integrationID),
	];
}

/**
 * Browser sign-in through the Mistral console, the flow `vibe` runs when no API
 * key is configured. The returned method plugs into OpenCode's integration
 * transform.
 */
export function vibeOAuthRegistration(integrationID: string = PROVIDER_ID): {
	integrationID: string;
	method: { id: string; type: "oauth"; label: string };
	authorize: () => Promise<{
		url: string;
		instructions: string;
		expiresAt: number;
		mode: "auto";
		callback: Promise<ConsoleCredential>;
	}>;
	refresh: (credential: ConsoleCredential) => Promise<ConsoleCredential>;
} {
	return {
		integrationID,
		method: { id: OAUTH_METHOD_ID, type: "oauth", label: "Sign in with Mistral" },
		async authorize() {
			const started = await beginConsoleSignIn({
				consoleBase: consoleBase(),
				consoleApiBase: consoleApiBase(),
				userAgent: userAgent(),
				signal: AbortSignal.timeout(15 * 60 * 1_000),
			});
			const callback = started.completion.then(({ apiKey }) => consoleCredential(apiKey));
			// A dialog closed before approval orphans this promise, and an unhandled
			// rejection there ends the server process. The catch marks it handled; a
			// caller that does await it still receives the failure.
			callback.catch(() => {});
			return {
				url: started.url,
				instructions: started.instructions,
				expiresAt: started.expiresAt,
				mode: "auto",
				callback,
			};
		},
		async refresh(credential) {
			// A console key cannot be exchanged for a new one; sign-in is the only
			// way to replace it. Returning it with a fresh window keeps a cosmetic
			// expiry from failing a request that the key would still serve.
			if (!credential.access) throw new Error("No Mistral API key is stored; sign in again.");
			return { ...credential, expires: Date.now() + CONSOLE_CREDENTIAL_LIFETIME_MS };
		},
	};
}
