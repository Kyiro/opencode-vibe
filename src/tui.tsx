/** @jsxImportSource @opentui/solid */
/**
 * The Vibe plan usage in the TUI: Vibe's footer gauge, and `/vibe-usage` for
 * Vibe's `/usage` reply. OpenCode's own `/usage` shows OpenCode Console limits
 * and takes no provider entries, hence the separate name.
 *
 * Both render locally, so checking usage never starts a model turn. The
 * server part sends the requests (`account.ts`).
 */

import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createRoot, createSignal, For, Show, untrack } from "solid-js";
import { VibeAccountRpc } from "./account-rpc.ts";
import { type AccountView, USAGE_READ_FAILED_MESSAGE, usageMessage } from "./account-view.ts";
import { PROVIDER_ID } from "./config.ts";
import { AccountCache, type GaugeTone, RETRY_AFTER_MS, usageGauge } from "./usage-gauge.ts";

/** Vibe's `rate_limit` turn error, which re-reads the usage right away. */
const RATE_LIMITED = 429;

interface ActiveModel {
	/** The model the account read is keyed on, without its variant. */
	key: string;
	isVibe: boolean;
}

export default Plugin.define({
	id: "mistral-vibe.usage",
	setup(context) {
		const accounts = context.client.rpc(VibeAccountRpc);
		const cache = new AccountCache();
		const [revision, setRevision] = createSignal(0);
		let retry: NodeJS.Timeout | undefined;

		const activeModel = (): ActiveModel | undefined => {
			const model = context.ui.model.current();
			return model && { key: `${model.providerID}/${model.modelID}`, isVibe: model.providerID === PROVIDER_ID };
		};

		const read = async (model: ActiveModel): Promise<void> => {
			let account: AccountView | undefined;
			try {
				account = (await accounts.read({ activeModelIsVibe: model.isVibe })) as AccountView;
			} catch {
				account = undefined;
			}
			if (account) {
				cache.store(model.key, account, Date.now());
			} else {
				cache.failed(model.key, Date.now());
				clearTimeout(retry);
				retry = setTimeout(followActiveModel, RETRY_AFTER_MS);
			}
			setRevision((value) => value + 1);
		};

		/** The first read once a model is known, then one per model switch. */
		const followActiveModel = (): void => {
			const model = activeModel();
			if (!model) return;
			if (!cache.hasAsked()) {
				cache.ask(model.key);
				void read(model);
			} else if (cache.shouldFollowModel(model.key, Date.now())) {
				cache.markRead(model.key, Date.now());
				void read(model);
			}
		};

		const turnEnded = (sessionID: string, rateLimited: boolean): void => {
			const route = context.ui.router.current();
			const model = activeModel();
			if (route.type !== "session" || route.sessionID !== sessionID || !model) return;
			const now = Date.now();
			if (!cache.shouldRefreshAfterTurn(model.key, now, rateLimited)) return;
			cache.markRead(model.key, now);
			void read(model);
		};

		const stopFollowing = createRoot((dispose) => {
			createEffect(() => {
				activeModel();
				untrack(followActiveModel);
			});
			return dispose;
		});
		const stopListening = [
			context.data.on("session.execution.succeeded", (event) => turnEnded(event.data.sessionID, false)),
			context.data.on("session.execution.interrupted", (event) => turnEnded(event.data.sessionID, false)),
			context.data.on("session.execution.failed", (event) => turnEnded(event.data.sessionID, event.data.error.status === RATE_LIMITED)),
		];

		const color = (tone: GaugeTone) => {
			const text = context.theme.text;
			if (tone === "alarm") return text.feedback.error.base;
			if (tone === "warn") return text.feedback.warning.base;
			return tone === "muted" ? text.muted : text.base;
		};
		const removeGauge = context.ui.slot({
			append: "prompt.footer.status",
			render: () => {
				const segments = createMemo(() => {
					revision();
					const model = activeModel();
					return model ? usageGauge(cache.hit(model.key)) : [];
				});
				return (
					<Show when={segments().length > 0}>
						<box flexDirection="row">
							<For each={segments()}>{(segment) => <text fg={color(segment.tone)}>{segment.text}</text>}</For>
						</box>
					</Show>
				);
			},
		});

		context.keymap.layer(() => ({
			mode: "global",
			commands: [
				{
					id: "mistral-vibe.usage.show",
					title: "Vibe plan usage",
					description: "Show Vibe plan usage and when it resets",
					group: "Mistral Vibe",
					palette: true,
					slash: { name: "vibe-usage" },
					run: async () => {
						let message: string;
						try {
							const account = await accounts.read({ activeModelIsVibe: activeModel()?.isVibe ?? false });
							message = usageMessage(account as AccountView);
						} catch {
							message = USAGE_READ_FAILED_MESSAGE;
						}
						await context.ui.dialog.alert({ title: "Vibe plan usage", message });
					},
				},
			],
		}));

		return () => {
			clearTimeout(retry);
			stopFollowing();
			for (const stop of stopListening) stop();
			removeGauge();
		};
	},
});
