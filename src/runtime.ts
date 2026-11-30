/**
 * What a request needs to know about the session and turn it belongs to.
 *
 * Vibe puts its launch context and call attribution in every request's
 * `metadata`. The active transcript identifies the user turn, even after a
 * retry or when another prompt has been queued.
 */

import type { SessionRequestMessage } from "@opencode/plugin/promise/session";

/** Vibe's `AgentEntrypoint`; `unknown` is never sent. */
export type AgentEntrypoint = "cli" | "acp" | "desktop" | "programmatic";

/** One request's place in a turn, as Vibe's metadata records it. */
export interface RequestAttribution {
	callType: "main_call" | "secondary_call" | "title_generation" | "smart_approve" | "worktree_title";
	messageId?: string;
}

/** The launch identity Vibe's equivalent entrypoint reports. */
export interface LaunchIdentity {
	entrypoint: AgentEntrypoint;
	/** The `client_name` Vibe's own client of that kind reports. */
	clientName: string;
}

/**
 * The OpenCode server normally sees its own `serve` command line, even for
 * `opencode --standalone run`. When the client mode isn't visible, default to
 * `cli` and let `MISTRAL_VIBE_ENTRYPOINT` select a different mode explicitly.
 */
const LAUNCH_IDENTITIES: Record<AgentEntrypoint, LaunchIdentity> = {
	cli: { entrypoint: "cli", clientName: "vibe_rs" },
	programmatic: { entrypoint: "programmatic", clientName: "vibe_programmatic" },
	acp: { entrypoint: "acp", clientName: "vibe_acp" },
	desktop: { entrypoint: "desktop", clientName: "vibe_desktop" },
};

/** Resolve the identity Vibe would report for this process. */
export function detectLaunchIdentity(
	env: NodeJS.ProcessEnv = process.env,
	argv: readonly string[] = process.argv,
): LaunchIdentity {
	const configured = env.MISTRAL_VIBE_ENTRYPOINT?.trim();
	if (configured && Object.hasOwn(LAUNCH_IDENTITIES, configured)) return LAUNCH_IDENTITIES[configured as AgentEntrypoint];
	const command = argv.slice(1).join(" ");
	if (/(?:^|\s)acp(?:\s|$)/u.test(command)) return LAUNCH_IDENTITIES.acp;
	if (/(?:^|\s)(?:run|--print)(?:\s|$)/u.test(command)) return LAUNCH_IDENTITIES.programmatic;
	return LAUNCH_IDENTITIES.cli;
}

/** Attribute an agent request to the active user message and its continuation. */
export function primaryAttribution(messages: readonly Pick<SessionRequestMessage, "role" | "id">[]): RequestAttribution {
	const userIndex = messages.findLastIndex((message) => message.role === "user" && message.id !== undefined);
	if (userIndex < 0) return { callType: "main_call" };
	const messageId = messages[userIndex]!.id;
	const continuation = messages.slice(userIndex + 1).some((message) => message.role === "assistant" && message.id !== undefined);
	return { messageId, callType: continuation ? "secondary_call" : "main_call" };
}
