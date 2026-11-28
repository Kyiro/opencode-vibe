/**
 * The PKCE pair for the console sign-in flow, byte-for-byte what Vibe
 * generates: a 64-byte `token_urlsafe` verifier and its unpadded base64url
 * SHA-256 challenge (RFC 7636 `S256`).
 */

import { createHash, randomBytes } from "node:crypto";

/** Vibe's `_generate_code_verifier()`: `secrets.token_urlsafe(64)`. */
export function createCodeVerifier(): string {
	return randomBytes(64).toString("base64url");
}

/** Vibe's `_generate_code_challenge()`: base64url(SHA-256(verifier)), no padding. */
export function createCodeChallenge(verifier: string): string {
	return createHash("sha256").update(verifier, "ascii").digest("base64url");
}
