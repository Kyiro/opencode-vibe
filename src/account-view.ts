/**
 * What an account read reports, and how Vibe words it.
 *
 * The shapes follow Vibe's `AccountView` (`vibe/app_server/models.py`), cut
 * down to what `/usage` and the footer gauge use. The wording is Vibe's
 * `/usage` reply (`vibe/acp/commands/controller.py`).
 */

/** `AccountPlanKind`: the key's scope, as `/whoami` reports it. */
export type PlanKind = "api" | "chat" | "mistral_code";

export type AccountStatus = "ready" | "unavailable" | "unauthorized" | "missing_key";

export interface AccountPlan {
	kind: PlanKind;
	name: string;
	title: string | null;
}

export interface AccountBudget {
	usagePercentage: number;
	resetAt: string | null;
	paygEnabled: boolean;
}

export interface AccountView {
	status: AccountStatus;
	plan: AccountPlan | null;
	budget: AccountBudget | null;
}

/** The reply when the account read itself fails. */
export const USAGE_READ_FAILED_MESSAGE = "Couldn't read your Vibe plan usage. Try again later.";

/** `_FULL_ALLOWANCE_PERCENT`. */
const FULL_ALLOWANCE_PERCENT = 100;

/** Vibe keys read the chat plan; billing names the same plans. */
const CHAT_PLAN_TITLES: Record<string, string> = { FREE: "Free", INDIVIDUAL: "Pro", EDU: "Student", TEAM: "Team" };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function isPlanKind(value: string): value is PlanKind {
	return value === "api" || value === "chat" || value === "mistral_code";
}

/** `_Plan.title`: a chat plan prefers the name billing reports. */
export function planTitle(plan: Pick<AccountPlan, "kind" | "name">, billedPlanName?: string): string | null {
	const name = plan.name.toUpperCase();
	switch (plan.kind) {
		case "chat":
			return CHAT_PLAN_TITLES[billedPlanName?.trim().toUpperCase() ?? ""] ?? CHAT_PLAN_TITLES[name] ?? null;
		case "api":
			return name.includes("FREE") ? "Free" : "[API] Scale plan";
		case "mistral_code":
			return ({ F: "Mistral Code Free", E: "Mistral Code Enterprise" } as Record<string, string>)[name] ?? null;
	}
}

/** `_usage_message`: Vibe's `/usage` reply for an account read. */
export function usageMessage(account: AccountView): string {
	if (account.budget) return budgetMessage(account.budget);
	if (account.status === "missing_key" || account.status === "unauthorized") return "Sign in to Mistral to see your Vibe plan usage.";
	const plan = account.plan;
	if (!plan) return "No Vibe plan usage to show. It needs a Vibe plan and a Mistral model.";
	if (plan.kind === "api") return "Your API key is billed per use, so there is no Vibe plan usage to show.";
	if (plan.kind === "mistral_code") return "Codestral keys have no Vibe plan usage to show.";
	// A known plan reads as unavailable only when the active model is not a Vibe one.
	if (account.status === "unavailable") return "Vibe plan usage only counts Mistral models. Switch to a Mistral Vibe model to see it.";
	if ([plan.name, plan.title].some((value) => (value ?? "").trim().toUpperCase() === "TEAM")) {
		return "Couldn't read your Team plan usage. Your admin can see it.";
	}
	return "Couldn't read your Vibe plan usage. Try again in a moment.";
}

function budgetMessage(budget: AccountBudget): string {
	const used = roundHalfEven(budget.usagePercentage);
	const reset = resetDate(budget.resetAt);
	const message = `Vibe plan: ${used}% used${reset ? `, resets on ${reset}.` : "."}`;
	if (budget.paygEnabled) return `${message} Pay-as-you-go is on: usage past 100% is billed.`;
	if (used >= FULL_ALLOWANCE_PERCENT) return `${message} Vibe Code is paused until it resets.`;
	return message;
}

/** `_reset_date`: `1 Jan 2027`, in the timestamp's own calendar date. */
export function resetDate(resetAt: string | null): string | null {
	const match = resetAt ? /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/u.exec(resetAt) : null;
	if (!match || Number.isNaN(Date.parse(resetAt!))) return null;
	const [, year, month, day] = match;
	const monthName = MONTHS[Number(month) - 1];
	if (!monthName || Number(day) < 1 || Number(day) > 31) return null;
	return `${Number(day)} ${monthName} ${year}`;
}

/** Python's `round`, which rounds halves to even. */
export function roundHalfEven(value: number): number {
	const floor = Math.floor(value);
	const fraction = value - floor;
	if (fraction > 0.5) return floor + 1;
	if (fraction < 0.5) return floor;
	return floor % 2 === 0 ? floor : floor + 1;
}
