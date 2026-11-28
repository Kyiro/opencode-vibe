/**
 * Where `opencode-vibe` requests go and who they claim to be.
 *
 * Every value here mirrors Vibe (`vibe/core/config/_defaults.py`,
 * `vibe/utils/http.py`, and the harness's Mistral adapter), so an OpenCode
 * request is indistinguishable from one the Vibe CLI sends. The environment
 * overrides mirror Vibe's provider config fields, which is how Vibe itself
 * points at a regional or self-hosted deployment.
 */

/** Provider id: the key in `opencode.json`, credential storage, and model refs. */
export const PROVIDER_ID = "mistral-vibe";

/** Display name in `/connect`, `/models`, and the status line. */
export const PROVIDER_NAME = "Mistral Vibe";

/** The OpenCode provider package that speaks the OpenAI chat-completions wire format. */
export const PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible";

/** Vibe's own API-key variable, so an existing Vibe setup needs no second login. */
export const API_KEY_ENV_VAR = "MISTRAL_API_KEY";

/**
 * The Vibe release this plugin mirrors. It rides the `User-Agent`, and it is
 * what `MISTRAL_VIBE_VERSION` overrides when a newer Vibe ships.
 */
export const VIBE_VERSION = "3.1.5";

/** `DEFAULT_MISTRAL_SERVER_URL`: the host serving `/v1/chat/completions`. */
const DEFAULT_API_BASE = "https://api.mistral.ai";

/** `DEFAULT_MISTRAL_BROWSER_AUTH_BASE_URL`: the console that brokers sign-in. */
const DEFAULT_CONSOLE_BASE = "https://console.mistral.ai";

/**
 * The provider's `baseURL`, including the `/v1` suffix OpenCode's provider
 * package expects. A configured value may include `/v1` already.
 */
export function apiBase(): string {
	const value = stripTrailingSlashes(env("MISTRAL_VIBE_API_BASE") ?? DEFAULT_API_BASE);
	return /\/v\d+$/u.test(value) ? value : `${value}/v1`;
}

/** Vibe's `browser_auth_base_url`: where the human-facing sign-in page lives. */
export function consoleBase(): string {
	return stripTrailingSlashes(env("MISTRAL_VIBE_CONSOLE_BASE") ?? DEFAULT_CONSOLE_BASE);
}

/** Vibe's `browser_auth_api_base_url`: the console API that brokers sign-in. */
export function consoleApiBase(): string {
	return `${consoleBase()}/api`;
}

/** The Vibe version in outgoing requests. */
export function vibeVersion(): string {
	return env("MISTRAL_VIBE_VERSION") ?? VIBE_VERSION;
}

/**
 * The `User-Agent` Vibe sends on a Mistral-backend request: the Python SDK's
 * prefix followed by the CLI's own product token.
 */
export function userAgent(): string {
	return `mistral-client-python/Mistral-Vibe/${vibeVersion()}`;
}

/**
 * Whether to leave the browser alone and rely on OpenCode's printed sign-in
 * URL. Vibe always opens the URL itself; on a headless machine that either
 * fails or opens a window nobody is looking at.
 */
export function browserOpeningDisabled(): boolean {
	const value = env("MISTRAL_VIBE_NO_BROWSER")?.toLowerCase();
	return value === "1" || value === "true";
}

/** Per-model temperature Vibe's shipped model config uses. */
export const DEFAULT_TEMPERATURE = 1.0;

/**
 * A `max_tokens` to send, or undefined to leave the field out.
 *
 * Vibe sends `max_tokens` only when its config pins `agent_max_output_tokens`,
 * so the default keeps the request identical to Vibe's. Setting
 * `MISTRAL_VIBE_MAX_TOKENS` caps every turn.
 */
export function configuredMaxTokens(): number | undefined {
	const raw = env("MISTRAL_VIBE_MAX_TOKENS");
	if (!raw) return undefined;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function env(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

function stripTrailingSlashes(value: string): string {
	return value.replace(/\/+$/u, "");
}
