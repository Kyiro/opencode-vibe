/**
 * The account read the TUI asks the server for. The server holds the
 * credential and sends the requests; the TUI only renders the answer.
 */

import { Rpc } from "@opencode/plugin/rpc";

const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] } as const;

const plan = {
	type: "object",
	properties: {
		kind: { enum: ["api", "chat", "mistral_code"] },
		name: { type: "string" },
		title: nullableString,
	},
	required: ["kind", "name", "title"],
	additionalProperties: false,
} as const;

const budget = {
	type: "object",
	properties: {
		usagePercentage: { type: "number" },
		resetAt: nullableString,
		paygEnabled: { type: "boolean" },
	},
	required: ["usagePercentage", "resetAt", "paygEnabled"],
	additionalProperties: false,
} as const;

export const VibeAccountRpc = Rpc.define({
	id: "mistral-vibe-account",
	methods: {
		read: {
			input: {
				type: "object",
				properties: { activeModelIsVibe: { type: "boolean" } },
				required: ["activeModelIsVibe"],
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: {
					status: { enum: ["ready", "unavailable", "unauthorized", "missing_key"] },
					plan: { anyOf: [plan, { type: "null" }] },
					budget: { anyOf: [budget, { type: "null" }] },
				},
				required: ["status", "plan", "budget"],
				additionalProperties: false,
			},
		},
	},
	events: {},
});
