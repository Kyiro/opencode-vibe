/**
 * The account read: the requests Vibe sends for `/usage`, header for header,
 * and how their answers become the usage Vibe reports.
 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { AccountReader, activeApiKey } from "../src/account.ts";
import { readCatalog } from "../src/catalog.ts";
import type { PlatformGet } from "../src/platform-request.ts";

interface Seen {
	path: string;
	rawHeaders: string[];
}

type Route = (request: IncomingMessage, response: ServerResponse) => void;

const servers: Array<{ close(): void }> = [];
after(() => {
	for (const server of servers) server.close();
});
afterEach(() => {
	delete process.env.MISTRAL_VIBE_API_BASE;
	delete process.env.MISTRAL_VIBE_CONSOLE_BASE;
});

/** One server for both hosts, recording each request's raw header list. */
async function platform(routes: Record<string, Route>): Promise<{ base: string; seen: Seen[] }> {
	const seen: Seen[] = [];
	const server = createServer((request, response) => {
		const path = request.url ?? "";
		seen.push({ path, rawHeaders: request.rawHeaders });
		const route = routes[path];
		if (route) route(request, response);
		else response.writeHead(404).end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	process.env.MISTRAL_VIBE_API_BASE = base;
	process.env.MISTRAL_VIBE_CONSOLE_BASE = base;
	return { base, seen };
}

function json(body: unknown, status = 200): Route {
	return (_request, response) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

const CHAT_WHOAMI = { plan_type: "CHAT", plan_name: "INDIVIDUAL", primitive_access_scope: "personal_and_shared" };
const SUBSCRIPTION = { plan_name: "INDIVIDUAL", vibe_payg_enabled: false };
const BUDGET = { vibe_budget: { usage_percentage: 27.4, initial_budget: 255, reset_at: "2027-01-01T00:00:00Z", payg_enabled: false } };

const vibeRoutes = (): Record<string, Route> => ({
	"/api/vibe/whoami": json(CHAT_WHOAMI),
	"/v1/billing/subscription": json(SUBSCRIPTION),
	"/v1/billing/budget": json(BUDGET),
});

function platformHeaders(base: string): string[] {
	const host = new URL(base).host;
	return [
		"Host", host,
		"Accept", "*/*",
		"Accept-Encoding", "gzip, deflate, br",
		"Connection", "keep-alive",
		"User-Agent", "python-httpx2/2.16.0",
		"Authorization", "Bearer KEY",
	];
}

test("every account request carries exactly the headers Vibe sends, in its order", async () => {
	const { base, seen } = await platform(vibeRoutes());
	await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true });

	const expected = platformHeaders(base);
	assert.deepEqual(seen.map((request) => request.path).toSorted(), ["/api/vibe/whoami", "/v1/billing/budget", "/v1/billing/subscription"]);
	for (const request of seen) assert.deepEqual(request.rawHeaders, expected, request.path);
});

test("a Vibe key on a Vibe model reports the budget the way Vibe's /usage does", async () => {
	await platform(vibeRoutes());
	const account = await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true });
	assert.deepEqual(account, {
		status: "ready",
		plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
		budget: { usagePercentage: 27.4, resetAt: "2027-01-01T00:00:00Z", paygEnabled: false },
	});
});

test("compressed answers are decoded", async () => {
	const gzipped = (body: unknown): Route => (_request, response) =>
		response.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(gzipSync(JSON.stringify(body)));
	await platform({ ...vibeRoutes(), "/v1/billing/budget": gzipped(BUDGET) });
	const account = await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true });
	assert.equal(account.budget?.usagePercentage, 27.4);
});

test("without a Vibe model the budget is not requested and the plan reads as unavailable", async () => {
	const { seen } = await platform(vibeRoutes());
	const account = await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: false });
	assert.equal(account.status, "unavailable");
	assert.equal(account.plan?.kind, "chat");
	assert.equal(account.budget, null);
	assert.ok(!seen.some((request) => request.path === "/v1/billing/budget"));
});

test("without a key nothing is sent", async () => {
	const { seen } = await platform(vibeRoutes());
	assert.deepEqual(await new AccountReader().read({ apiKey: undefined, activeModelIsVibe: true }), {
		status: "missing_key",
		plan: null,
		budget: null,
	});
	assert.equal((await new AccountReader().read({ apiKey: undefined, activeModelIsVibe: false })).status, "unavailable");
	assert.equal(seen.length, 0);
});

test("a rejected key reads as unauthorized, and a refused lookup as unavailable", async () => {
	await platform({ ...vibeRoutes(), "/api/vibe/whoami": json({}, 401) });
	assert.equal((await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true })).status, "unauthorized");
	await platform({ ...vibeRoutes(), "/api/vibe/whoami": json({}, 403) });
	assert.equal((await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true })).status, "unavailable");
});

test("an API key's plan does not wait for billing", async () => {
	await platform({ ...vibeRoutes(), "/api/vibe/whoami": json({ plan_type: "API", plan_name: "SCALE" }) });
	const account = await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true });
	assert.deepEqual(account, { status: "ready", plan: { kind: "api", name: "SCALE", title: "[API] Scale plan" }, budget: null });
});

test("billing still pending after the grace is cancelled, and the plan is reported without it", async () => {
	const aborted: string[] = [];
	const get: PlatformGet = (url, _key, options) => {
		if (url.pathname === "/api/vibe/whoami") return Promise.resolve({ status: 200, json: CHAT_WHOAMI, location: undefined });
		return new Promise((_resolve, reject) => {
			options.signal?.addEventListener("abort", () => {
				aborted.push(url.pathname);
				reject(new Error("aborted"));
			});
		});
	};
	const started = Date.now();
	const account = await new AccountReader({ get }).read({ apiKey: "KEY", activeModelIsVibe: true });
	assert.ok(Date.now() - started >= 1_900, "waited for the grace");
	assert.equal(account.status, "ready");
	assert.equal(account.budget, null);
	assert.deepEqual(aborted.toSorted(), ["/v1/billing/budget", "/v1/billing/subscription"]);
});

test("a /whoami answer is reused for ten seconds; billing is read every time", async () => {
	const { seen } = await platform(vibeRoutes());
	let now = 1_000_000;
	const reader = new AccountReader({ now: () => now });
	await reader.read({ apiKey: "KEY", activeModelIsVibe: true });
	now += 9_000;
	await reader.read({ apiKey: "KEY", activeModelIsVibe: true });
	const count = (path: string) => seen.filter((request) => request.path === path).length;
	assert.equal(count("/api/vibe/whoami"), 1);
	assert.equal(count("/v1/billing/budget"), 2);
	now += 2_000;
	await reader.read({ apiKey: "KEY", activeModelIsVibe: true });
	assert.equal(count("/api/vibe/whoami"), 2);
});

test("/whoami follows a redirect and drops the key when it leaves the origin", async () => {
	const other = await platform({ "/api/vibe/whoami": json(CHAT_WHOAMI) });
	const { seen } = await platform({
		...vibeRoutes(),
		"/api/vibe/whoami": (_request, response) => response.writeHead(302, { location: `${other.base}/api/vibe/whoami` }).end(),
	});
	const account = await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: false });
	assert.equal(account.plan?.kind, "chat");
	assert.ok(seen.find((request) => request.path === "/api/vibe/whoami")!.rawHeaders.includes("Bearer KEY"));
	assert.ok(!other.seen[0]!.rawHeaders.some((value) => value.startsWith("Bearer")));
});

test("the budget needs a positive allowance, and pay-as-you-go falls back to the subscription", async () => {
	await platform({
		...vibeRoutes(),
		"/v1/billing/subscription": json({ plan_name: "INDIVIDUAL", vibe_payg_enabled: true }),
		"/v1/billing/budget": json({ vibe_budget: { usage_percentage: -3, initial_budget: 255 } }),
	});
	const account = await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true });
	assert.deepEqual(account.budget, { usagePercentage: 0, resetAt: null, paygEnabled: true });

	await platform({ ...vibeRoutes(), "/v1/billing/budget": json({ vibe_budget: { usage_percentage: 10, initial_budget: 0 } }) });
	assert.equal((await new AccountReader().read({ apiKey: "KEY", activeModelIsVibe: true })).budget, null);
});

test("the active key comes from the environment, a stored key, or a console sign-in", async () => {
	const host = (connection: unknown, credential?: unknown) => ({
		integration: { connection: { active: async () => connection, resolve: async () => credential } },
	});
	process.env.VIBE_TEST_KEY = "from-env";
	try {
		assert.equal(await activeApiKey(host({ type: "env", name: "VIBE_TEST_KEY" })), "from-env");
	} finally {
		delete process.env.VIBE_TEST_KEY;
	}
	assert.equal(await activeApiKey(host({ type: "credential" }, { type: "key", key: "stored" })), "stored");
	assert.equal(await activeApiKey(host({ type: "credential" }, { type: "oauth", access: "minted" })), "minted");
	assert.equal(await activeApiKey(host(undefined)), undefined);
});

const catalogHost = {
	integration: { connection: {
		active: async () => ({ type: "stored" }),
		resolve: async () => ({ type: "oauth", access: "KEY" }),
	} },
};

test("catalog discovery sends Vibe's platform headers and skips unsupported entries independently", async () => {
	const path = "/v1/model-catalog?surface=vibe-code";
	const { base, seen } = await platform({ [path]: json({ models: [
		null, { id: "missing-label" }, { id: "paid", label: "Paid", requires: { plan: "enterprise" } },
		{ id: "other", label: "Other", provider: "external" },
		{ id: "embed", label: "Embed", capabilities: { completion_chat: false } },
		{
			id: "mistral-5-0-flash", label: "Flash", max_context_length: 1_048_576,
			capabilities: { function_calling: true, vision: true },
			parameters: { reasoning: ["low", "high", "max", null, ""] },
		},
	] }) });
	assert.deepEqual(await readCatalog(catalogHost), [{
		id: "mistral-5-0-flash", name: "Flash", context: 1_048_576, tools: true, vision: true, reasoning: ["low", "high", "max"],
	}]);
	assert.deepEqual(seen, [{ path, rawHeaders: platformHeaders(base) }]);
});

test("catalog discovery tolerates missing credentials, network errors and unusable responses", async () => {
	const { seen } = await platform({});
	const disconnected = { integration: { connection: { ...catalogHost.integration.connection, active: async () => undefined } } };
	assert.deepEqual(await readCatalog(disconnected), []);
	assert.equal(seen.length, 0);
	assert.deepEqual(await readCatalog(catalogHost), []);
	assert.deepEqual(await readCatalog(catalogHost, async () => { throw new Error("offline"); }), []);
	assert.deepEqual(await readCatalog(catalogHost, async () => ({ status: 200, json: { models: {} }, location: undefined })), []);
});
