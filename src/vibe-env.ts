/**
 * Import the API key an existing Vibe setup already stored.
 *
 * Vibe keeps `MISTRAL_API_KEY` in `$VIBE_HOME/.env` (`~/.vibe/.env` by
 * default). Reading it here means a user who has used `vibe` needs no second
 * login in OpenCode. An explicit process environment value wins, just as it
 * does in Vibe's `load_dotenv_values`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_KEY_ENV_VAR, PROVIDER_ID } from "./config.ts";

/** A key found in Vibe's dotenv file. */
export interface VibeEnvKey {
	path: string;
	key: string;
}

/** The part of the plugin context needed to import a key. */
export interface VibeEnvHostLike {
	integration: {
		connection: {
			active(integrationID: string): Promise<unknown>;
			resolve?(connection: unknown): Promise<unknown>;
		};
		connect: {
			key(input: { integrationID: string; key: string; label?: string }): Promise<void>;
		};
	};
}

/**
 * Read `MISTRAL_API_KEY` from Vibe's `.env`. Returns undefined when the file is
 * missing or does not contain a non-empty key.
 */
export function readVibeEnvKey(env: NodeJS.ProcessEnv = process.env): VibeEnvKey | undefined {
	const path = join(vibeHomeFor(env), ".env");
	if (!existsSync(path)) return undefined;
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const key = parseDotenvValue(content, API_KEY_ENV_VAR);
	return key ? { path, key } : undefined;
}

/**
 * Connect the key from Vibe's `.env` when this integration has no active
 * connection and the process environment has no `MISTRAL_API_KEY`.
 *
 * Failures are ignored: a malformed `.env` must not stop OpenCode from loading,
 * and the user can still connect through `/connect`.
 */
export async function connectVibeEnvKey(ctx: VibeEnvHostLike, env: NodeJS.ProcessEnv = process.env): Promise<void> {
	if (env[API_KEY_ENV_VAR]?.trim()) return;
	if (envFileDisabled(env)) return;
	const found = readVibeEnvKey(env);
	if (!found) return;

	let active: unknown;
	try {
		active = await ctx.integration.connection.active(PROVIDER_ID);
	} catch {
		// The integration registry may not be readable this early; try anyway.
	}
	if (active && !(await shouldRefreshImportedKey(ctx, active, found.key))) return;

	try {
		await ctx.integration.connect.key({ integrationID: PROVIDER_ID, key: found.key, label: "Vibe .env" });
	} catch {
		// A revoked or invalid key remains stored and fails on its next request;
		// OpenCode's connect dialog can replace it.
	}
}

/**
 * Whether the active connection is the key this plugin imported earlier and the
 * `.env` now holds a different one. A user-entered key, an env connection, and
 * browser sign-in are left alone.
 */
async function shouldRefreshImportedKey(ctx: VibeEnvHostLike, active: unknown, fileKey: string): Promise<boolean> {
	if (!isRecord(active)) return false;
	if (active.type !== "credential" || active.method !== "key" || active.label !== "Vibe .env") return false;
	if (!ctx.integration.connection.resolve) return false;
	try {
		const value = await ctx.integration.connection.resolve(active);
		return !(isRecord(value) && value.type === "key" && value.key === fileKey);
	} catch {
		return false;
	}
}

/** The last value assigned to `name`, with dotenv quoting and comments handled. */
export function parseDotenvValue(content: string, name: string): string | undefined {
	let value: string | undefined;
	for (const rawLine of content.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const assignment = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
		const equals = assignment.indexOf("=");
		if (equals <= 0) continue;
		if (assignment.slice(0, equals).trim() !== name) continue;
		value = unquote(assignment.slice(equals + 1).trim());
	}
	return value || undefined;
}

function unquote(raw: string): string {
	const first = raw[0];
	if (first === '"' || first === "'") {
		const end = raw.lastIndexOf(first);
		if (end > 0) {
			const inner = raw.slice(1, end);
			return first === '"' ? inner.replace(/\\n/gu, "\n").replace(/\\r/gu, "\r").replace(/\\"/gu, '"').replace(/\\\\/gu, "\\") : inner;
		}
	}
	// An unquoted value ends at an unescaped comment marker.
	return raw.replace(/\s+#.*$/u, "").trim();
}

function envFileDisabled(env: NodeJS.ProcessEnv): boolean {
	const value = env.MISTRAL_VIBE_NO_ENV_FILE?.trim().toLowerCase();
	return value === "1" || value === "true";
}

function vibeHomeFor(env: NodeJS.ProcessEnv): string {
	const home = env.HOME ?? env.USERPROFILE ?? "";
	const configured = env.VIBE_HOME?.trim();
	if (!configured) return home ? join(home, ".vibe") : "";
	return configured.replace(/^~(?=$|\/)/u, home);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
