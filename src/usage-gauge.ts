/**
 * The footer's monthly usage gauge and when it re-reads the account.
 *
 * Mirrors Vibe's terminal UI (`vibe/cli-rust/src/usage_gauge.rs`,
 * `ui/footer_gauge.rs` and `WhoamiCache` in `app.rs`): the account is read
 * once a model is known, again when the active model changes to one not read
 * yet, and after each turn on a Vibe key at most once a minute, or right away
 * after a rate limit.
 */

import type { AccountView } from "./account-view.ts";

/** `REFRESH_EVERY`: turns closer together than this share one account read. */
const REFRESH_EVERY_MS = 60_000;
/** `RETRY_AFTER`: a failed read for a new model is asked again after this long. */
export const RETRY_AFTER_MS = 5_000;

/** The last account read, keyed on the model it was asked under (`WhoamiCache`). */
export class AccountCache {
	#model: string | undefined;
	#account: AccountView | undefined;
	#readAt: number | undefined;
	#asked: string | undefined;
	#failedAt: number | undefined;

	/** The read for `model`, if the last stored read was for it. */
	hit(model: string): AccountView | undefined {
		return this.#model === model ? this.#account : undefined;
	}

	hasAsked(): boolean {
		return this.#asked !== undefined;
	}

	/** Record the first read, before any model switch can ask. */
	ask(model: string): void {
		this.#asked = model;
	}

	markRead(model: string, at: number): void {
		this.#readAt = at;
		this.#asked = model;
	}

	/** `apply`: keep a read unless a later ask superseded it; a read without a budget keeps the last one. */
	store(model: string, account: AccountView, at: number): void {
		if (this.#asked !== undefined && this.#asked !== model) return;
		const previous = this.hit(model)?.budget;
		this.#asked = model;
		this.#model = model;
		this.#account = account.budget || !previous ? account : { ...account, budget: previous };
		this.#failedAt = undefined;
		this.#readAt ??= at;
	}

	/** Forget a failed ask, so a later model check asks again once the retry delay passes. */
	failed(model: string, at: number): void {
		if (this.#asked !== model || this.#model === model) return;
		this.#asked = this.#model;
		this.#failedAt = at;
	}

	/** `refresh`: after a turn, re-read a Vibe key's account unless it was read in the last minute. */
	shouldRefreshAfterTurn(model: string, now: number, force: boolean): boolean {
		const recent = this.#readAt !== undefined && now - this.#readAt < REFRESH_EVERY_MS;
		return this.hit(model)?.plan?.kind === "chat" && (force || !recent);
	}

	/** `follow_model`: re-read once the active model differs from the one last asked for. */
	shouldFollowModel(model: string, now: number): boolean {
		if (!model || !this.hasAsked() || this.#asked === model) return false;
		return !(this.#failedAt !== undefined && now - this.#failedAt < RETRY_AFTER_MS);
	}
}

/** `Tone`: how a part of the footer is colored. */
export type GaugeTone = "muted" | "gauge" | "warn" | "alarm";

export interface GaugeSegment {
	text: string;
	tone: GaugeTone;
}

/** Cells of the gauge's track; each holds eight steps. */
const BAR_CELLS = 6;
const EIGHTHS = ["▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"];
/** Without pay-as-you-go the fill warns, then alarms, as the allowance runs out. */
const WARN_AT = 75;
const ALARM_AT = 90;

/** `usage_forms`, widest form: `usage ██▍    40%`, then `· PAYG` when usage past 100% is billed. */
export function usageGauge(account: AccountView | undefined): GaugeSegment[] {
	const budget = account?.budget;
	if (!budget) return [];
	const percent = budget.usagePercentage;
	const tone: GaugeTone = budget.paygEnabled ? "gauge" : percent >= ALARM_AT ? "alarm" : percent >= WARN_AT ? "warn" : "gauge";
	// Rounded down, so 100% always means the allowance is spent.
	const tail = [`${Math.floor(Math.max(0, percent))}%`, ...(budget.paygEnabled ? ["PAYG"] : [])].join(" · ");
	return [
		{ text: "usage ", tone: "muted" },
		{ text: bar(percent), tone },
		{ text: ` ${tail}`, tone: "muted" },
	];
}

/** An eighth-cell precise fill; any use lights a step and only 100% fills the track. */
function bar(percent: number): string {
	const steps = BAR_CELLS * 8;
	const clamped = Math.min(100, Math.max(0, percent));
	const rounded = Math.round((clamped / 100) * steps);
	const step = clamped >= 100 ? steps : clamped > 0 ? Math.min(Math.max(rounded, 1), steps - 1) : 0;
	const full = Math.floor(step / 8);
	const part = step % 8;
	const text = EIGHTHS[7]!.repeat(full) + (part > 0 ? EIGHTHS[part - 1]! : "");
	return text.padEnd(BAR_CELLS, " ");
}
