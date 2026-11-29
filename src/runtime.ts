/**
 * What a request needs to know about the session and turn it belongs to.
 *
 * Vibe puts its launch context and call attribution in every request's
 * `metadata`, and numbers the calls within a turn. OpenCode reports the pieces
 * through its plugin hooks: the launch mode from the process, the user message
 * from the prompt hook, and the request purpose from each model request.
 */

/** Vibe's `AgentEntrypoint`; `unknown` is never sent. */
export type AgentEntrypoint = "cli" | "acp" | "desktop" | "programmatic";

/** One request's place in a turn, as Vibe's metadata records it. */
export interface RequestAttribution {
	callType: "main_call" | "secondary_call" | "title_generation" | "smart_approve" | "worktree_title";
	/** Zero-based iteration within the turn, used in `message_id`. */
	iteration: number;
}

/** The launch identity Vibe's equivalent entrypoint reports. */
export interface LaunchIdentity {
	entrypoint: AgentEntrypoint;
	/** The `client_name` Vibe's own client of that kind reports. */
	clientName: string;
}

/** The OpenCode request kinds that can reach a provider. */
export type RequestKind = "primary" | "compaction" | "title" | "generate" | (string & {});

/**
 * pi's run modes do not exist in OpenCode's plugin API, so the launch identity
 * is inferred from the command line and can be pinned with
 * `MISTRAL_VIBE_ENTRYPOINT`.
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
	if (configured && configured in LAUNCH_IDENTITIES) return LAUNCH_IDENTITIES[configured as AgentEntrypoint];
	const command = argv.slice(1).join(" ");
	if (/(?:^|\s)acp(?:\s|$)/u.test(command)) return LAUNCH_IDENTITIES.acp;
	if (/(?:^|\s)(?:run|--print)(?:\s|$)/u.test(command)) return LAUNCH_IDENTITIES.programmatic;
	return LAUNCH_IDENTITIES.cli;
}

/** Per-session turn state shared by the request hooks. */
export interface VibeRuntime {
	readonly launch: LaunchIdentity;
	/** Record a user prompt: it starts a new turn. */
	notePrompt(sessionId: string): void;
	/** Claim the attribution of a model request before its body is built. */
	noteModelRequest(sessionId: string, kind: RequestKind): RequestAttribution;
	/** Read and forget the attribution for the next HTTP request of this kind. */
	takeRequest(sessionId: string, kind: RequestKind): RequestAttribution;
}

/** A tracker with one counter per session, reset by each new prompt. */
export function createRuntime(options: { launch?: LaunchIdentity } = {}): VibeRuntime {
	const launch = options.launch ?? detectLaunchIdentity();
	const primaryIterations = new Map<string, number>();
	const pending = new Map<string, Map<RequestKind, RequestAttribution[]>>();

	return {
		launch,
		notePrompt(sessionId) {
			primaryIterations.set(sessionId, 0);
			// A prompt starts a new turn, so a body the previous turn announced but
			// never sent (an interrupted step, a request that failed before its HTTP
			// call) must not be handed to this turn's first request.
			pending.delete(sessionId);
		},
		noteModelRequest(sessionId, kind) {
			const attribution = attributionFor(sessionId, kind);
			const byKind = pending.get(sessionId) ?? new Map<RequestKind, RequestAttribution[]>();
			const queue = byKind.get(kind) ?? [];
			queue.push(attribution);
			byKind.set(kind, queue);
			pending.set(sessionId, byKind);
			return attribution;
		},
		takeRequest(sessionId, kind) {
			const byKind = pending.get(sessionId);
			const queue = byKind?.get(kind);
			const attribution = queue?.shift() ?? attributionFor(sessionId, kind);
			if (queue?.length === 0) byKind?.delete(kind);
			if (byKind?.size === 0) pending.delete(sessionId);
			return attribution;
		},
	};

	/** Allocate the next call type for one model request. */
	function attributionFor(sessionId: string, kind: RequestKind): RequestAttribution {
		if (kind === "title") return { callType: "title_generation", iteration: 0 };
		if (kind === "compaction" || kind === "generate") return { callType: "secondary_call", iteration: 0 };
		const iteration = primaryIterations.get(sessionId) ?? 0;
		primaryIterations.set(sessionId, iteration + 1);
		return { callType: iteration === 0 ? "main_call" : "secondary_call", iteration };
	}
}
