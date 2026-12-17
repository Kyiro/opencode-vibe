/** Combine OpenCode's Mistral metadata, Vibe's live catalog and local model overrides. */
import type { CatalogModel } from "./catalog.ts";
import { Model, Provider } from "@opencode/plugin";
import { apiBase, PROVIDER_ID, PROVIDER_NAME, PROVIDER_PACKAGE } from "./config.ts";

/** The provider whose catalog Vibe mirrors. */
export const SOURCE_PROVIDER_ID = "mistral";

/** The model OpenCode offers when its Mistral catalog is not available. */
const FALLBACK_MODEL_ID = "mistral-large-latest";
const LEGACY_PACKAGE = "@opencode/ai/providers/openai-compatible";

/** The pieces of OpenCode's provider editor this plugin uses. */
export interface ProviderEditorLike {
	list(): readonly ProviderRecordLike[];
	get(providerID: string): ProviderRecordLike | undefined;
	add(input: { info: unknown; models: readonly unknown[] }): void;
	update(providerID: string, update: (provider: Record<string, unknown>) => void): void;
	readonly models: {
		set(providerID: string, models: readonly unknown[]): void;
	};
}

export interface ProviderRecordLike {
	readonly provider: Record<string, unknown>;
	readonly models: ReadonlyMap<string, Record<string, unknown>>;
}

/**
 * Add or refresh the provider inside one provider transform.
 *
 * The transform is replayed from a fresh registry on every reload, so it reads
 * the Mistral source and the provider's own config entry, then writes a
 * complete definition each time. A model or setting already present under
 * `mistral-vibe` in `opencode.json` wins over the copied catalog default.
 */
export function applyVibeProvider(editor: ProviderEditorLike, catalog: readonly CatalogModel[] = []): void {
	const providerID = Provider.ID.make(PROVIDER_ID);
	const source = editor.get(SOURCE_PROVIDER_ID);
	const existing = editor.get(PROVIDER_ID);
	const sourceInfo = source ? (structuredClone(source.provider) as Record<string, unknown>) : (Provider.Info.empty(providerID) as unknown as Record<string, unknown>);
	const existingInfo = existing ? (structuredClone(existing.provider) as Record<string, unknown>) : {};
	const info = mergeProviderInfo(sourceInfo, existingInfo, providerID);
	const sourceModels = source ? cloneModels(source, providerID) : [];
	if (!sourceModels.length && !catalog.length) sourceModels.push(fallbackModel(providerID));
	const models = mergeModels(sourceModels, catalog, existing, providerID);

	if (existing) {
		editor.update(PROVIDER_ID, (provider) => {
			Object.assign(provider, info);
		});
		editor.models.set(PROVIDER_ID, models);
		return;
	}
	editor.add({ info, models });
}

/** Merge the source definition with the user's config entry for this provider. */
function mergeProviderInfo(
	source: Record<string, unknown>,
	existing: Record<string, unknown>,
	providerID: ReturnType<typeof Provider.ID.make>,
): Record<string, unknown> {
	const info: Record<string, unknown> = { ...source, ...existing };
	info.id = providerID;
	if (!existing.canonical) delete info.canonical;
	info.name = typeof existing.name === "string" && existing.name ? existing.name : PROVIDER_NAME;
	info.activation = existing.activation ?? "auto";
	info.package = existing.package === LEGACY_PACKAGE ? PROVIDER_PACKAGE : existing.package ?? PROVIDER_PACKAGE;
	info.integrationID = existing.integrationID ?? PROVIDER_ID;

	const baseURL = apiBase();
	const sourceSettings = asRecord(source.settings) ?? {};
	const existingSettings = asRecord(existing.settings) ?? {};
	info.settings = { ...sourceSettings, ...existingSettings, baseURL: existingSettings.baseURL ?? baseURL };

	const sourceRequest = asRecord(source.request) ?? {};
	const existingRequest = asRecord(existing.request) ?? {};
	info.request = {
		...sourceRequest,
		...existingRequest,
		settings: { ...(asRecord(sourceRequest.settings) ?? {}), ...(asRecord(existingRequest.settings) ?? {}), baseURL: asRecord(existingRequest.settings)?.baseURL ?? baseURL },
	};
	return info;
}

/** Re-stamp every Mistral model with this provider's id and runtime package. */
function cloneModels(source: ProviderRecordLike, providerID: ReturnType<typeof Provider.ID.make>): Record<string, unknown>[] {
	return [...source.models.values()].map((model) => {
		const clone = structuredClone(model);
		const modelID = typeof clone.modelID === "string" ? clone.modelID : typeof clone.id === "string" ? clone.id : undefined;
		if (modelID !== undefined) {
			clone.id = Model.ID.make(modelID);
			clone.modelID = Model.ID.make(modelID);
		}
		clone.providerID = providerID;
		delete clone.package;
		return clone;
	});
}

/**
 * Overlay the provider's own configured models on the copied source catalog. A
 * config entry often sets only `name` or `modelID`, so a source model of the
 * same id supplies the rest of its metadata.
 */
function mergeModels(
	sourceModels: Record<string, unknown>[],
	catalog: readonly CatalogModel[],
	existing: ProviderRecordLike | undefined,
	providerID: ReturnType<typeof Provider.ID.make>,
): Record<string, unknown>[] {
	const byId = new Map<string, Record<string, unknown>>();
	for (const model of sourceModels) {
		const id = modelIdentifier(model, undefined);
		if (id) byId.set(id, model);
	}
	for (const model of catalog) {
		const id = Model.ID.make(model.id);
		const base = byId.get(id) ?? Model.Info.default(providerID, id);
		const capabilities = { ...asRecord(base.capabilities) };
		if (model.tools !== undefined) capabilities.tools = model.tools;
		if (model.vision !== undefined) {
			const inputs = new Set(Array.isArray(capabilities.input) ? capabilities.input : ["text"]);
			if (model.vision) inputs.add("image");
			else inputs.delete("image");
			capabilities.input = [...inputs];
		}
		byId.set(id, {
			...base,
			name: model.name,
			capabilities,
			limit: model.context ? { ...asRecord(base.limit), context: model.context } : base.limit,
			variants: model.reasoning?.map((level) => ({ id: level, settings: { reasoningEffort: level } })) ?? base.variants,
		});
	}
	if (existing) {
		for (const [key, model] of existing.models) {
			const clone = structuredClone(model);
			const id = modelIdentifier(clone, key);
			if (!id) continue;
			const base = byId.get(id) ?? (Model.Info.default(providerID, Model.ID.make(id)) as unknown as Record<string, unknown>);
			const merged: Record<string, unknown> = { ...base, ...clone };
			merged.id = Model.ID.make(id);
			merged.modelID = Model.ID.make(typeof clone.modelID === "string" ? clone.modelID : id);
			merged.providerID = providerID;
			if (merged.package === LEGACY_PACKAGE) delete merged.package;
			byId.set(id, merged);
		}
	}
	return [...byId.values()];
}

/** A single conservative model for a deployment without OpenCode's catalog. */
function fallbackModel(providerID: ReturnType<typeof Provider.ID.make>): Record<string, unknown> {
	const id = Model.ID.make(FALLBACK_MODEL_ID);
	const model = Model.Info.default(providerID, id) as unknown as Record<string, unknown>;
	const capabilities = asRecord(model.capabilities) ?? {};
	return {
		...model,
		name: "Mistral Large",
		family: "mistral-large",
		modelID: id,
		capabilities: {
			...capabilities,
			tools: true,
			input: ["text", "image"],
			output: ["text"],
			temperature: true,
		},
		limit: { context: 131_072, output: 32_768 },
		cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
		status: "active",
		enabled: true,
		time: { released: Date.now() },
	};
}

function modelIdentifier(model: Record<string, unknown>, fallback: string | undefined): string | undefined {
	if (typeof model.id === "string" && model.id) return model.id;
	if (typeof model.modelID === "string" && model.modelID) return model.modelID;
	return fallback;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
