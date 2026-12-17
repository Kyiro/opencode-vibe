/** The signed-in Vibe Code catalog, read once before OpenCode's synchronous provider transform. */
import { activeApiKey, type AccountHostLike } from "./account.ts";
import { apiBase } from "./config.ts";
import { platformGet, type PlatformGet } from "./platform-request.ts";

const TIMEOUT_MS = 5_000;

export interface CatalogModel {
	id: string;
	name: string;
	context?: number;
	tools?: boolean;
	vision?: boolean;
	reasoning?: string[];
}

export async function readCatalog(ctx: AccountHostLike, get: PlatformGet = platformGet): Promise<CatalogModel[]> {
	try {
		const key = await activeApiKey(ctx);
		if (!key) return [];
		const url = new URL(`${apiBase()}/model-catalog?surface=vibe-code`);
		const { status, json } = await get(url, key, { timeoutMs: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) });
		if (status !== 200 || !record(json) || !Array.isArray(json.models)) return [];
		return json.models.flatMap(parseModel);
	} catch {
		// Offline startup and unavailable credentials still get OpenCode's Mistral models.
		return [];
	}
}

function parseModel(entry: unknown): CatalogModel[] {
	if (!record(entry)) return [];
	const { id, label, max_context_length: context, capabilities, parameters } = entry;
	if (typeof id !== "string" || !id.trim() || typeof label !== "string" || !label.trim()) return [];
	// OpenCode cannot unlock plan-gated models or route another provider through this integration.
	if (entry.requires != null || (entry.provider != null && entry.provider !== "mistral")) return [];
	const model: CatalogModel = { id, name: label };
	if (typeof context === "number" && Number.isSafeInteger(context) && context > 0) model.context = context;
	if (record(capabilities)) {
		if (capabilities.completion_chat === false) return [];
		if (typeof capabilities.function_calling === "boolean") model.tools = capabilities.function_calling;
		if (typeof capabilities.vision === "boolean") model.vision = capabilities.vision;
	}
	if (record(parameters) && Array.isArray(parameters.reasoning)) {
		model.reasoning = parameters.reasoning.filter((level): level is string => typeof level === "string" && !!level.trim());
	}
	return [model];
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
