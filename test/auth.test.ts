/**
 * Credentials: the console sign-in as an OpenCode OAuth method, and the two
 * non-interactive ways to provide a key.
 */

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { CONSOLE_CREDENTIAL_SOURCE, OAUTH_METHOD_ID, consoleCredential, vibeIntegrationMethods, vibeOAuthRegistration } from "../src/auth.ts";
import { type MockConsole, mockConsole } from "./mock-console.ts";

const openServer: MockConsole[] = [];
after(async () => {
	await Promise.all(openServer.map((server) => server.close()));
	delete process.env.MISTRAL_VIBE_CONSOLE_BASE;
	delete process.env.MISTRAL_VIBE_NO_BROWSER;
});

test("the integration offers environment, key, and console sign-in methods", () => {
	const methods = vibeIntegrationMethods() as Array<{ integrationID: string; method: Record<string, unknown> }>;
	assert.equal(methods.length, 3);
	assert.deepEqual(methods[0]!.method, { type: "env", names: ["MISTRAL_API_KEY"] });
	assert.equal(methods[1]!.method.type, "key");
	assert.equal(methods[2]!.method.type, "oauth");
	assert.equal(methods[2]!.method.id, OAUTH_METHOD_ID);
	for (const method of methods) assert.equal(method.integrationID, "mistral-vibe");
});

test("the OAuth method returns the console URL and a callback that stores the key", async () => {
	const server = await mockConsole({ polls: [{ status: "pending" }, { status: "completed", exchange_token: "t" }] });
	openServer.push(server);
	process.env.MISTRAL_VIBE_CONSOLE_BASE = server.base;
	process.env.MISTRAL_VIBE_NO_BROWSER = "1";

	const method = vibeOAuthRegistration();
	const authorization = await method.authorize();
	assert.match(authorization.url, /\/codestral\/cli\/authenticate\?process_id=process-1$/u);
	assert.equal(authorization.mode, "auto");

	const credential = await authorization.callback;
	assert.equal(credential.type, "oauth");
	assert.equal(credential.access, "minted-api-key");
	assert.equal(credential.methodID, OAUTH_METHOD_ID);
	assert.equal(credential.metadata?.source, CONSOLE_CREDENTIAL_SOURCE);
	assert.ok(credential.expires > Date.now());
});

test("a stored key is the whole credential; an empty one is an error", async () => {
	const method = vibeOAuthRegistration();
	const credential = consoleCredential("key-123");
	const refreshed = await method.refresh(credential);
	assert.equal(refreshed.access, "key-123");
	assert.ok(refreshed.expires > Date.now());

	await assert.rejects(method.refresh({ ...credential, access: "" }), /sign in again/u);
});
