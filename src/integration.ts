/**
 * The `mistral-vibe` integration: its display name and its three ways to get a
 * Mistral credential.
 *
 * OpenCode calls integrations what Vibe calls providers. The integration owns
 * the credential; the provider transformation in `provider.ts` points its
 * requests at this integration and lets OpenCode resolve the active key.
 */

import { vibeIntegrationMethods } from "./auth.ts";
import { PROVIDER_ID, PROVIDER_NAME } from "./config.ts";

/** The part of OpenCode's integration editor this plugin uses. */
export interface IntegrationEditorLike {
	get(id: string): { id: string; name: string } | undefined;
	update(id: string, update: (integration: { name: string }) => void): void;
	readonly method: {
		update(input: unknown): void;
	};
}

/** The part of the plugin context needed to register the integration. */
export interface IntegrationHostLike {
	integration: {
		transform(callback: (editor: IntegrationEditorLike) => void): Promise<unknown>;
		reload?(): Promise<void>;
	};
}

/** Register the integration and its methods. */
export async function registerVibeIntegration(ctx: IntegrationHostLike): Promise<void> {
	await ctx.integration.transform((editor) => {
		editor.update(PROVIDER_ID, (integration) => {
			integration.name = PROVIDER_NAME;
		});
		for (const method of vibeIntegrationMethods()) editor.method.update(method);
	});
	// Make the integration readable for the rest of the setup, in particular the
	// import of Vibe's `.env` key, instead of waiting for the next registry read.
	await ctx.integration.reload?.();
}
