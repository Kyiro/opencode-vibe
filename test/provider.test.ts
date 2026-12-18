/**
 * The catalog rule: offer OpenCode's Mistral models under this provider,
 * re-stamped and pointed at the configured endpoint.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { PROVIDER_ID, PROVIDER_PACKAGE } from "../src/config.ts";
import { applyVibeProvider, type ProviderEditorLike, type ProviderRecordLike } from "../src/provider.ts";
import { connectVibeEnvKey, parseDotenvValue, readVibeEnvKey } from "../src/vibe-env.ts";

const originalApiBase = process.env.MISTRAL_VIBE_API_BASE;
afterEach(() => {
	if (originalApiBase === undefined) delete process.env.MISTRAL_VIBE_API_BASE;
	else process.env.MISTRAL_VIBE_API_BASE = originalApiBase;
});

function fakeEditor(
	source: ProviderRecordLike | undefined,
	existing?: ProviderRecordLike,
): ProviderEditorLike & { added: unknown[]; updated: unknown[] } {
	const added: unknown[] = [];
	const updated: unknown[] = [];
	const byId = new Map<string, ProviderRecordLike>();
	if (source) byId.set(String(source.provider.id), source);
	if (existing) byId.set(String(existing.provider.id), existing);
	return {
		added,
		updated,
		list: () => [...byId.values()],
		get: (id) => byId.get(id),
		add(input) {
			added.push(input);
		},
		update(id, update) {
			const existing = byId.get(id) ?? { provider: { id, name: "" }, models: new Map() };
			const clone = { provider: structuredClone(existing.provider), models: new Map(existing.models) };
			update(clone.provider);
			byId.set(id, clone);
			updated.push(id);
		},
		models: {
			set(id, models) {
				byId.set(id, { provider: byId.get(id)?.provider ?? { id }, models: new Map(models.map((model) => [String((model as Record<string, unknown>).id), model as Record<string, unknown>])) });
			},
		},
	};
}

function sourceRecord(): ProviderRecordLike {
	return {
		provider: {
			id: "mistral",
			name: "Mistral",
			activation: "auto",
			package: "@opencode/ai/providers/mistral",
			integrationID: "mistral",
			settings: { baseURL: "https://api.mistral.ai/v1" },
		},
		models: new Map([
			[
				"mistral-large-latest",
				{
					id: "mistral-large-latest",
					modelID: "mistral-large-latest",
					providerID: "mistral",
					name: "Mistral Large",
					package: "@opencode/ai/providers/mistral",
				},
			],
			[
				"deepseek-v4-1-flash-1017",
				{
					id: "deepseek-v4-1-flash-1017",
					modelID: "deepseek-v4-1-flash-1017",
					providerID: "mistral",
					name: "DeepSeek V4.1 Flash",
				},
			],
		]),
	};
}

test("every Mistral model is re-stamped with this provider and package", () => {
	const editor = fakeEditor(sourceRecord());
	applyVibeProvider(editor);

	const added = editor.added[0] as { info: Record<string, unknown>; models: Array<Record<string, unknown>> };
	assert.equal(added.info.id, PROVIDER_ID);
	assert.equal(added.info.name, "Mistral Vibe");
	assert.equal(added.info.activation, "auto");
	assert.equal(added.info.package, PROVIDER_PACKAGE);
	assert.equal(added.info.integrationID, PROVIDER_ID);
	assert.equal((added.info.settings as Record<string, unknown>).baseURL, "https://api.mistral.ai/v1");
	assert.equal(added.models.length, 2);
	for (const model of added.models) {
		assert.equal(model.providerID, PROVIDER_ID);
		assert.equal("package" in model, false);
	}
});

test("the configured endpoint applies, and /v1 is not repeated", () => {
	process.env.MISTRAL_VIBE_API_BASE = "https://api.eu.mistral.ai/";
	const editor = fakeEditor(sourceRecord());
	applyVibeProvider(editor);
	const added = editor.added[0] as { info: Record<string, unknown> };
	assert.equal((added.info.settings as Record<string, unknown>).baseURL, "https://api.eu.mistral.ai/v1");

	process.env.MISTRAL_VIBE_API_BASE = "http://127.0.0.1:8000/v1";
	const second = fakeEditor(sourceRecord());
	applyVibeProvider(second);
	const secondAdded = second.added[0] as { info: Record<string, unknown> };
	assert.equal((secondAdded.info.settings as Record<string, unknown>).baseURL, "http://127.0.0.1:8000/v1");
});


test("a provider config entry keeps its models and overrides while getting the catalog defaults", () => {
	const existing: ProviderRecordLike = {
		provider: {
			id: "mistral-vibe",
			name: "Custom Vibe",
			activation: "enabled",
			package: "@opencode/ai/providers/openai-compatible",
			settings: { baseURL: "https://proxy.example/v1" },
		},
		models: new Map([
			["deepseek-v4-1-flash-1017", { id: "deepseek-v4-1-flash-1017", modelID: "custom-model-id", providerID: "mistral-vibe", name: "Custom DeepSeek" }],
			["my-model", { id: "my-model", providerID: "mistral-vibe", name: "My Model", package: "@opencode/ai/providers/openai-compatible" }],
		]),
	};
	const editor = fakeEditor(sourceRecord(), existing);
	applyVibeProvider(editor);
	const record = editor.get("mistral-vibe");
	assert.ok(record);
	assert.equal(record.provider.name, "Custom Vibe");
	assert.equal(record.provider.activation, "enabled");
	assert.equal(record.provider.package, PROVIDER_PACKAGE);
	assert.equal((record.provider.settings as Record<string, unknown>).baseURL, "https://proxy.example/v1");
	assert.equal(record.models.size, 3);
	assert.equal(record.models.get("deepseek-v4-1-flash-1017")?.name, "Custom DeepSeek");
	assert.equal(record.models.get("deepseek-v4-1-flash-1017")?.modelID, "custom-model-id");
	assert.equal(record.models.get("my-model")?.name, "My Model");
	assert.equal(record.models.get("my-model")?.package, undefined);
	assert.equal(record.models.get("my-model")?.providerID, PROVIDER_ID);
});

test("copying leaves the source provider and its models alone", () => {
	const source = sourceRecord();
	const editor = fakeEditor(source);
	applyVibeProvider(editor);
	assert.equal(source.provider.integrationID, "mistral");
	assert.equal(source.models.get("mistral-large-latest")?.providerID, "mistral");
});

test("a deployment without the Mistral catalog still gets one model", () => {
	const editor = fakeEditor(undefined);
	applyVibeProvider(editor);
	const added = editor.added[0] as { models: Array<Record<string, unknown>> };
	assert.equal(added.models.length, 1);
	assert.equal(added.models[0]!.providerID, PROVIDER_ID);
});

test("dotenv parsing follows Vibe's key, quotes, and comments", () => {
	assert.equal(parseDotenvValue("MISTRAL_API_KEY=plain\n", "MISTRAL_API_KEY"), "plain");
	assert.equal(parseDotenvValue('MISTRAL_API_KEY="quoted # not a comment"\n', "MISTRAL_API_KEY"), "quoted # not a comment");
	assert.equal(parseDotenvValue("MISTRAL_API_KEY=value # comment\n", "MISTRAL_API_KEY"), "value");
	assert.equal(parseDotenvValue("export MISTRAL_API_KEY=exported\n", "MISTRAL_API_KEY"), "exported");
	assert.equal(parseDotenvValue("OTHER=value\n", "MISTRAL_API_KEY"), undefined);
});

test("Vibe's .env key is imported when needed and refreshed when rotated", async () => {
	const home = mkdtempSync(join(tmpdir(), "opencode-vibe-env-"));
	mkdirSync(join(home, ".vibe"), { recursive: true });
	writeFileSync(join(home, ".vibe", ".env"), "MISTRAL_API_KEY=from-vibe\n");
	const env = { HOME: home };
	const found = readVibeEnvKey(env);
	assert.equal(found?.key, "from-vibe");

	const connected: string[] = [];
	await connectVibeEnvKey(
		{
			integration: {
				connection: { active: async () => undefined },
				connect: { key: async (input) => void connected.push(input.key) },
			},
		},
		env,
	);
	assert.deepEqual(connected, ["from-vibe"]);

	await connectVibeEnvKey(
		{
			integration: {
				connection: { active: async () => ({ type: "env", name: "MISTRAL_API_KEY" }) },
				connect: { key: async (input) => void connected.push(input.key) },
			},
		},
		env,
	);
	assert.deepEqual(connected, ["from-vibe"]);

	const imported = { type: "credential", method: "key", label: "Vibe .env" };
	await connectVibeEnvKey(
		{
			integration: {
				connection: {
					active: async () => imported,
					resolve: async () => ({ type: "key", key: "from-vibe" }),
				},
				connect: { key: async (input) => void connected.push(input.key) },
			},
		},
		env,
	);
	assert.deepEqual(connected, ["from-vibe"]);

	writeFileSync(join(home, ".vibe", ".env"), "MISTRAL_API_KEY=rotated\n");
	await connectVibeEnvKey(
		{
			integration: {
				connection: {
					active: async () => imported,
					resolve: async () => ({ type: "key", key: "from-vibe" }),
				},
				connect: { key: async (input) => void connected.push(input.key) },
			},
		},
		env,
	);
	assert.deepEqual(connected, ["from-vibe", "rotated"]);
	rmSync(home, { recursive: true, force: true });
});

test("Vibe adds new models and updates shared models before local overrides", () => {
	const source = sourceRecord();
	const shared = "mistral-large-latest";
	const original = source.models.get(shared)!;
	original.limit = { context: 128_000, output: 64_000 };
	original.capabilities = { input: ["text", "image", "pdf"], tools: true };
	const editor = fakeEditor(source, {
		provider: { id: PROVIDER_ID },
		models: new Map([[shared, { name: "My Large" }]]),
	});
	applyVibeProvider(editor, [
		{ id: shared, name: "Large", context: 1_048_576, vision: false, tools: false },
		{ id: "flash", name: "Flash", context: 1_048_576, reasoning: ["low", "high", "max"] },
	]);
	const models = editor.get(PROVIDER_ID)!.models;
	assert.equal(models.size, 3);
	assert.equal(models.get(shared)?.name, "My Large");
	assert.deepEqual(models.get(shared)?.limit, { context: 1_048_576, output: 64_000 });
	assert.deepEqual(models.get(shared)?.capabilities, { input: ["text", "pdf"], tools: false });
	assert.equal(models.get("flash")?.providerID, PROVIDER_ID);
	assert.deepEqual(models.get("flash")?.variants, ["low", "high", "max"].map((id) => ({ id, settings: { reasoningEffort: id } })));
	assert.deepEqual(original.limit, { context: 128_000, output: 64_000 });
});
