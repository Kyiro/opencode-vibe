/**
 * How the usage is shown: Vibe's `/usage` wording, its footer gauge, and when
 * the gauge reads the account again.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { type AccountView, resetDate, roundHalfEven, usageMessage } from "../src/account-view.ts";
import { AccountCache, usageGauge } from "../src/usage-gauge.ts";

const vibeAccount = (usagePercentage: number, paygEnabled = false): AccountView => ({
	status: "ready",
	plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
	budget: { usagePercentage, resetAt: "2027-01-01T00:00:00Z", paygEnabled },
});

test("the /usage reply is Vibe's", () => {
	assert.equal(usageMessage(vibeAccount(27.4)), "Vibe plan: 27% used, resets on 1 Jan 2027.");
	assert.equal(usageMessage(vibeAccount(100)), "Vibe plan: 100% used, resets on 1 Jan 2027. Vibe Code is paused until it resets.");
	assert.equal(
		usageMessage(vibeAccount(120, true)),
		"Vibe plan: 120% used, resets on 1 Jan 2027. Pay-as-you-go is on: usage past 100% is billed.",
	);
	assert.equal(usageMessage({ status: "missing_key", plan: null, budget: null }), "Sign in to Mistral to see your Vibe plan usage.");
	assert.equal(usageMessage({ status: "unauthorized", plan: null, budget: null }), "Sign in to Mistral to see your Vibe plan usage.");
	assert.equal(
		usageMessage({ status: "unavailable", plan: null, budget: null }),
		"No Vibe plan usage to show. It needs a Vibe plan and a Mistral model.",
	);
	assert.equal(
		usageMessage({ status: "ready", plan: { kind: "api", name: "SCALE", title: null }, budget: null }),
		"Your API key is billed per use, so there is no Vibe plan usage to show.",
	);
	assert.equal(
		usageMessage({ status: "ready", plan: { kind: "mistral_code", name: "F", title: null }, budget: null }),
		"Codestral keys have no Vibe plan usage to show.",
	);
	assert.match(usageMessage({ status: "unavailable", plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" }, budget: null }), /Switch to a Mistral Vibe model/u);
	assert.equal(
		usageMessage({ status: "ready", plan: { kind: "chat", name: "TEAM", title: "Team" }, budget: null }),
		"Couldn't read your Team plan usage. Your admin can see it.",
	);
	assert.equal(
		usageMessage({ status: "ready", plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" }, budget: null }),
		"Couldn't read your Vibe plan usage. Try again in a moment.",
	);
});

test("percentages round like Python's round, and reset dates read like Vibe's", () => {
	assert.deepEqual([0.5, 1.5, 2.5, 26.5, 27.4, 27.6].map(roundHalfEven), [0, 2, 2, 26, 27, 28]);
	assert.equal(resetDate("2027-01-01T00:00:00Z"), "1 Jan 2027");
	assert.equal(resetDate("2026-12-31T23:00:00-05:00"), "31 Dec 2026");
	assert.equal(resetDate("2027-02-09"), "9 Feb 2027");
	assert.equal(resetDate("soon"), null);
	assert.equal(resetDate(null), null);
});

test("the footer gauge is Vibe's: eighth cells, a floored percentage, warning tones, PAYG", () => {
	const gauge = (percent: number, payg = false) => usageGauge(vibeAccount(percent, payg));
	const text = (percent: number, payg = false) => gauge(percent, payg).map((segment) => segment.text).join("");
	assert.equal(text(0), "usage        0%");
	assert.equal(text(0.1), "usage ▏      0%");
	assert.equal(text(40), "usage ██▍    40%");
	assert.equal(text(99.9), "usage █████▉ 99%");
	assert.equal(text(100), "usage ██████ 100%");
	assert.equal(text(40, true), "usage ██▍    40% · PAYG");
	assert.equal(gauge(74)[1]!.tone, "gauge");
	assert.equal(gauge(75)[1]!.tone, "warn");
	assert.equal(gauge(90)[1]!.tone, "alarm");
	assert.equal(gauge(95, true)[1]!.tone, "gauge");
	assert.deepEqual(usageGauge({ status: "ready", plan: null, budget: null }), []);
	assert.deepEqual(usageGauge(undefined), []);
});

test("after a turn a Vibe key is read again at most once a minute, unless rate limited", () => {
	const cache = new AccountCache();
	cache.ask("mistral-vibe/large");
	cache.store("mistral-vibe/large", vibeAccount(10), 0);
	assert.equal(cache.shouldRefreshAfterTurn("mistral-vibe/large", 30_000, false), false);
	assert.equal(cache.shouldRefreshAfterTurn("mistral-vibe/large", 30_000, true), true);
	assert.equal(cache.shouldRefreshAfterTurn("mistral-vibe/large", 60_000, false), true);

	const apiKey = new AccountCache();
	apiKey.ask("mistral-vibe/large");
	apiKey.store("mistral-vibe/large", { status: "ready", plan: { kind: "api", name: "SCALE", title: null }, budget: null }, 0);
	assert.equal(apiKey.shouldRefreshAfterTurn("mistral-vibe/large", 120_000, true), false);
});

test("a model switch asks once, and a failed ask waits before asking again", () => {
	const cache = new AccountCache();
	assert.equal(cache.shouldFollowModel("mistral-vibe/large", 0), false, "the first read owns the account");
	cache.ask("mistral-vibe/large");
	cache.store("mistral-vibe/large", vibeAccount(10), 0);
	assert.equal(cache.shouldFollowModel("mistral-vibe/large", 1_000), false);
	assert.equal(cache.shouldFollowModel("anthropic/sonnet", 1_000), true);

	cache.markRead("anthropic/sonnet", 1_000);
	cache.failed("anthropic/sonnet", 1_500);
	assert.equal(cache.shouldFollowModel("anthropic/sonnet", 3_000), false);
	assert.equal(cache.shouldFollowModel("anthropic/sonnet", 6_500), true);
	assert.equal(cache.hit("mistral-vibe/large")?.budget?.usagePercentage, 10, "a failed ask keeps the last read");
});

test("a read without a budget keeps the last one, and an answer for a superseded ask is dropped", () => {
	const cache = new AccountCache();
	cache.ask("mistral-vibe/large");
	cache.store("mistral-vibe/large", vibeAccount(10), 0);
	cache.store("mistral-vibe/large", { ...vibeAccount(0), budget: null }, 1);
	assert.equal(cache.hit("mistral-vibe/large")?.budget?.usagePercentage, 10);

	cache.markRead("mistral-vibe/small", 2);
	cache.store("mistral-vibe/large", vibeAccount(50), 3);
	assert.equal(cache.hit("mistral-vibe/large")?.budget?.usagePercentage, 10);
});
