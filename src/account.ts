/**
 * Vibe's account read: the plan behind the key and, for a Vibe key, how much
 * of the monthly Vibe Code allowance is used.
 *
 * This is `AccountController._read` (`vibe/app_server/_account.py`), call for
 * call: `/v1/billing/subscription` and `/v1/billing/budget` start first, then
 * `/api/vibe/whoami` on the console names the plan. Only a Vibe key's chat plan
 * waits for billing, and only for a short grace; any other plan, or a failed
 * `/whoami`, cancels billing still in flight. The budget is read only while a
 * Mistral Vibe model is active, as Vibe reads it only for a Mistral model.
 */

import { VibeAccountRpc } from "./account-rpc.ts";
import { apiBase, consoleBase, PROVIDER_ID } from "./config.ts";
import { type AccountBudget, type AccountPlan, type AccountView, isPlanKind, planTitle } from "./account-view.ts";
import { type PlatformGet, platformGet } from "./platform-request.ts";

/** `_TIMEOUT_SECONDS` in `_billing.py`. */
const BILLING_TIMEOUT_MS = 3_000;
/** httpx2's default timeout, which `/whoami` runs under. */
const WHOAMI_TIMEOUT_MS = 5_000;
/** `_BILLING_GRACE_SECONDS`: how long the read waits for billing once `/whoami` answered. */
const BILLING_GRACE_MS = 2_000;
/** `_SHARED_READ_REUSE_SECONDS`: a `/whoami` answer serves every read this soon after it. */
const WHOAMI_REUSE_MS = 10_000;
/** httpx's `DEFAULT_MAX_REDIRECTS`. */
const MAX_REDIRECTS = 20;

const WHOAMI_PATH = "/api/vibe/whoami";
const SUBSCRIPTION_PATH = "billing/subscription";
const BUDGET_PATH = "billing/budget";

export interface AccountReadInput {
	/** The key the provider sends; undefined when the integration has none. */
	apiKey: string | undefined;
	/** Whether a Mistral Vibe model is active, which decides whether the budget is read. */
	activeModelIsVibe: boolean;
}

export interface AccountReaderOptions {
	get?: PlatformGet;
	now?: () => number;
}

interface Subscription {
	planName: string;
	vibePaygEnabled: boolean | null;
}

interface BudgetDetail {
	usagePercentage: number;
	initialBudget: number;
	resetAt: string | null;
	paygEnabled: boolean | null;
}

interface BillingRead {
	subscription: Subscription | null;
	/** Undefined when the budget was not read or its answer was unusable. */
	budget: { vibeBudget: BudgetDetail | null } | undefined;
}

type Whoami =
	| { type: "plan"; plan: Omit<AccountPlan, "title"> }
	| { type: "unauthorized" }
	| { type: "forbidden" }
	| { type: "unavailable" };

/** Reads one account at a time, as Vibe's controller does under its lock. */
export class AccountReader {
	readonly #get: PlatformGet;
	readonly #now: () => number;
	readonly #whoami = new Map<string, { result: Promise<Whoami>; until: number }>();
	#queue: Promise<unknown> = Promise.resolve();

	constructor(options: AccountReaderOptions = {}) {
		this.#get = options.get ?? platformGet;
		this.#now = options.now ?? Date.now;
	}

	read(input: AccountReadInput): Promise<AccountView> {
		const result = this.#queue.then(() => this.#read(input));
		this.#queue = result.catch(() => undefined);
		return result;
	}

	async #read({ apiKey, activeModelIsVibe }: AccountReadInput): Promise<AccountView> {
		if (!apiKey) return { status: activeModelIsVibe ? "missing_key" : "unavailable", plan: null, budget: null };

		const cancel = new AbortController();
		const billing = this.#readBilling(apiKey, activeModelIsVibe, cancel.signal);
		try {
			const whoami = await this.#readWhoami(apiKey);
			if (whoami.type === "forbidden" || whoami.type === "unavailable") return { status: "unavailable", plan: null, budget: null };
			if (whoami.type === "unauthorized") {
				return { status: activeModelIsVibe ? "unauthorized" : "unavailable", plan: null, budget: null };
			}

			const reads = whoami.plan.kind === "chat" ? await settled(billing) : { subscription: null, budget: undefined };
			const plan: AccountPlan = { ...whoami.plan, title: planTitle(whoami.plan, reads.subscription?.planName) };
			if (!activeModelIsVibe) return { status: "unavailable", plan, budget: null };
			return { status: "ready", plan, budget: budgetView(reads) };
		} finally {
			cancel.abort();
			await billing;
		}
	}

	/** `HttpBillingGateway.read`: both reads at once, each failure read as null. */
	async #readBilling(apiKey: string, withBudget: boolean, signal: AbortSignal): Promise<BillingRead> {
		const [subscription, budget] = await Promise.all([
			this.#billingGet(SUBSCRIPTION_PATH, apiKey, signal).then(parseSubscription),
			withBudget ? this.#billingGet(BUDGET_PATH, apiKey, signal).then(parseBudget) : undefined,
		]);
		return { subscription, budget };
	}

	async #billingGet(path: string, apiKey: string, signal: AbortSignal): Promise<unknown> {
		try {
			const response = await this.#get(new URL(path, `${apiBase()}/`), apiKey, { timeoutMs: BILLING_TIMEOUT_MS, signal });
			// 403 on /budget is a member without the usage permission; 404 a
			// platform that does not serve billing. Neither is an error.
			return response.status >= 200 && response.status < 300 ? response.json : undefined;
		} catch {
			return undefined;
		}
	}

	/** `SharedAccountGateway.read`: concurrent and recent reads of one key share an answer; failures are not kept. */
	#readWhoami(apiKey: string): Promise<Whoami> {
		const base = consoleBase();
		const key = `${base}\n${apiKey}`;
		const now = this.#now();
		const cached = this.#whoami.get(key);
		if (cached && cached.until > now) return cached.result;

		const entry = { result: this.#fetchWhoami(base, apiKey), until: Number.POSITIVE_INFINITY };
		this.#whoami.set(key, entry);
		void entry.result.then((whoami) => {
			if (this.#whoami.get(key) !== entry) return;
			if (whoami.type === "plan") entry.until = this.#now() + WHOAMI_REUSE_MS;
			else this.#whoami.delete(key);
		});
		return entry.result;
	}

	/** `HttpAccountGateway.read` for an API key; an API key follows redirects, as httpx2 does. */
	async #fetchWhoami(base: string, apiKey: string): Promise<Whoami> {
		let url = new URL(`${base}${WHOAMI_PATH}`);
		const origin = url.origin;
		try {
			for (let redirects = 0; ; redirects++) {
				// httpx2 drops the credential when a redirect leaves the origin.
				const credential = url.origin === origin ? apiKey : undefined;
				const response = await this.#get(url, credential, { timeoutMs: WHOAMI_TIMEOUT_MS });
				if (isRedirect(response.status) && response.location !== undefined) {
					if (redirects >= MAX_REDIRECTS) return { type: "unavailable" };
					url = new URL(response.location, url);
					continue;
				}
				if (response.status === 401) return { type: "unauthorized" };
				if (response.status === 403) return { type: "forbidden" };
				if (response.status < 200 || response.status >= 300) return { type: "unavailable" };
				const plan = parseWhoami(response.json);
				return plan ? { type: "plan", plan } : { type: "unavailable" };
			}
		} catch {
			return { type: "unavailable" };
		}
	}
}

/** `_settled`: the billing reads, given a short grace once `/whoami` has answered. */
async function settled(billing: Promise<BillingRead>): Promise<BillingRead> {
	let timer: NodeJS.Timeout | undefined;
	const grace = new Promise<BillingRead>((resolve) => {
		timer = setTimeout(() => resolve({ subscription: null, budget: undefined }), BILLING_GRACE_MS);
	});
	try {
		return await Promise.race([billing, grace]);
	} finally {
		clearTimeout(timer);
	}
}

/** `_budget_view`: no budget without a positive allowance; the subscription fills in pay-as-you-go. */
function budgetView(reads: BillingRead): AccountBudget | null {
	const detail = reads.budget?.vibeBudget;
	if (!detail || detail.initialBudget <= 0) return null;
	return {
		usagePercentage: Math.max(0, detail.usagePercentage),
		resetAt: detail.resetAt,
		paygEnabled: Boolean(detail.paygEnabled ?? reads.subscription?.vibePaygEnabled),
	};
}

/** `WhoAmIResult.from_whoami`: the plan type, matched case-insensitively, and the plan name. */
function parseWhoami(json: unknown): Omit<AccountPlan, "title"> | undefined {
	if (!isRecord(json) || typeof json.plan_type !== "string" || typeof json.plan_name !== "string") return undefined;
	const kind = json.plan_type.trim().toLowerCase();
	return isPlanKind(kind) ? { kind, name: json.plan_name.trim() } : undefined;
}

/** `SubscriptionResult`: a plan name is required. */
function parseSubscription(json: unknown): Subscription | null {
	if (!isRecord(json) || typeof json.plan_name !== "string") return null;
	const payg = json.vibe_payg_enabled;
	return { planName: json.plan_name, vibePaygEnabled: typeof payg === "boolean" ? payg : null };
}

/** `BudgetResult`: no `vibe_budget` is a valid answer; a malformed one discards the whole read. */
function parseBudget(json: unknown): BillingRead["budget"] {
	if (!isRecord(json)) return undefined;
	const raw = json.vibe_budget;
	if (raw === undefined || raw === null) return { vibeBudget: null };
	if (!isRecord(raw) || !isFiniteNumber(raw.usage_percentage) || !isFiniteNumber(raw.initial_budget)) return undefined;
	const resetAt = raw.reset_at ?? null;
	const payg = raw.payg_enabled ?? null;
	if (resetAt !== null && typeof resetAt !== "string") return undefined;
	if (payg !== null && typeof payg !== "boolean") return undefined;
	return {
		vibeBudget: { usagePercentage: raw.usage_percentage, initialBudget: raw.initial_budget, resetAt, paygEnabled: payg },
	};
}

function isRedirect(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** The part of the plugin context the account read needs. */
export interface AccountHostLike {
	integration: {
		connection: {
			active(integrationID: string): Promise<unknown>;
			resolve(connection: unknown): Promise<unknown>;
		};
	};
}

/**
 * The key the provider sends: an environment variable, a stored key, or the
 * key a console sign-in minted, which OpenCode stores as an OAuth access token.
 */
export async function activeApiKey(ctx: AccountHostLike): Promise<string | undefined> {
	const connection = await ctx.integration.connection.active(PROVIDER_ID);
	if (!isRecord(connection)) return undefined;
	if (connection.type === "env") {
		return typeof connection.name === "string" ? process.env[connection.name]?.trim() || undefined : undefined;
	}
	const credential = await ctx.integration.connection.resolve(connection);
	if (!isRecord(credential)) return undefined;
	if (credential.type === "key" && typeof credential.key === "string") return credential.key || undefined;
	if (credential.type === "oauth" && typeof credential.access === "string") return credential.access || undefined;
	return undefined;
}

/** The part of the plugin context that serves the TUI's account reads. */
export interface AccountRpcHostLike extends AccountHostLike {
	rpc: {
		register(
			definition: typeof VibeAccountRpc,
			handlers: { read(input: { activeModelIsVibe: boolean }): Promise<AccountView> },
		): Promise<unknown>;
	};
}

/** Answer the TUI's account reads with the provider's active key. */
export async function registerVibeAccount(ctx: AccountRpcHostLike, reader: AccountReader = new AccountReader()): Promise<void> {
	await ctx.rpc.register(VibeAccountRpc, {
		read: async ({ activeModelIsVibe }) => reader.read({ apiKey: await activeApiKey(ctx), activeModelIsVibe }),
	});
}
