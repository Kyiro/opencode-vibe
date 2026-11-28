/**
 * `mistral-vibe`: Mistral's API through the requests the Vibe CLI makes.
 *
 * Install the package and add it to `plugins` in `opencode.json`, or place the
 * directory in `.opencode/plugins/`. After that the provider appears in
 * `/connect` and `/models` as "Mistral Vibe".
 */

import { Plugin } from "@opencode/plugin";
import { registerVibeIntegration, type IntegrationHostLike } from "./integration.ts";
import { applyVibeProvider, type ProviderEditorLike } from "./provider.ts";
import { createRuntime } from "./runtime.ts";
import { attachVibeRequests } from "./session.ts";
import { connectVibeEnvKey, type VibeEnvHostLike } from "./vibe-env.ts";

export default Plugin.define({
	id: "mistral-vibe",
	async setup(ctx) {
		const runtime = createRuntime();
		// Vibe stamps every request with how its client was launched, so the
		// runtime is created before the first request can be shaped.

		await registerVibeIntegration(ctx as unknown as IntegrationHostLike);
		await ctx.provider.transform((editor) => {
			applyVibeProvider(editor as unknown as ProviderEditorLike);
		});
		await attachVibeRequests(ctx, runtime);
		// An existing Vibe setup already has MISTRAL_API_KEY in ~/.vibe/.env.
		await connectVibeEnvKey(ctx as unknown as VibeEnvHostLike);
	},
});
