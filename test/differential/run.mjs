/**
 * The differential test: run `vibe` and `opencode` against one capture proxy,
 * then compare the requests they send.
 *
 * Both CLIs are pointed at the proxy through their own configuration, given the
 * same API key and the same prompt, and answered from a canned stream. The test
 * compares all chat-completions requests each one sends for the agent turn,
 * including after a tool call, using the protocol-level comparison in `shape.mjs`.
 *
 * Usage:
 *   node test/differential/run.mjs             # both CLIs, compare, exit code
 *   node test/differential/run.mjs --only=vibe # capture one side and stop
 *   npm run test:stream                        # OpenCode retry and native SSE
 *   npm run test:compat                        # proxy reasoning and PDF filenames
 *   VIBE_BIN=/path/to/vibe node test/differential/run.mjs
 *   OPENCODE_BIN=/path/to/opencode node test/differential/run.mjs
 *
 * Raw captures are written to `test/differential/.capture/` on failure.
 */

import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startCaptureProxy } from "./proxy.mjs";
import { describeCapture, diff } from "./shape.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, "../..");
const captureDir = resolve(here, ".capture");

/**
 * The same prompt for both, so nothing about the task differs. Content is never
 * compared, so what it says matters only in that it makes each CLI take the same
 * number of steps.
 */
function probePrompt(chosen) {
	return chosen === "text"
		? "Reply with the single word ok."
		: "Run the shell command echo vibe-differential, then report the output.";
}

/**
 * The model both CLIs ask for. It is deliberately a small one: the proxy answers
 * from a canned stream, so no tokens are spent, and a cheap id keeps a run that
 * ever does reach the real API from costing anything.
 */
const MODEL = "deepseek-v4-1-flash-1017";

const API_KEY = "differential-test-key";
const TIMEOUT_MS = 180_000;

const captureOnly = process.argv.find((argument) => argument.startsWith("--only="))?.split("=")[1];

/**
 * `text` is one plain turn: headers, endpoint, and the top-level body fields.
 * `tool` is a tool round-trip: the second request carries an assistant tool
 * call and a tool result, which is where the two wire formats differ most.
 */
const scenario = process.argv.find((argument) => argument.startsWith("--scenario="))?.split("=")[1] ?? "text";
const retried = scenario === "object-tool";
const compat = scenario === "compat";
const only = retried || compat ? "opencode" : captureOnly;
const expectedRequests = scenario === "text" ? 1 : retried ? 3 : 2;
const pdfName = "réview.pdf";
const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");

const proxy = await startCaptureProxy({ scenario });
const workdir = mkdtempSync(join(tmpdir(), "vibe-differential-"));
const runs = {};

try {
	if (only !== "opencode") {
		runs.vibe = await runVibe(proxy.baseUrl, workdir);
		console.log(`vibe:     exit ${runs.vibe.code}, ${runs.vibe.chatRequests.length} primary chat request(s)`);
		if (runs.vibe.code !== 0) console.log(indent(runs.vibe.stderr.trim() || runs.vibe.stdout.trim()));
	}
	if (only !== "vibe") {
		runs.opencode = await runOpenCode(proxy.baseUrl, workdir);
		console.log(`opencode: exit ${runs.opencode.code}, ${runs.opencode.chatRequests.length} primary chat request(s)`);
		if (runs.opencode.code !== 0) console.log(indent(runs.opencode.stderr.trim() || runs.opencode.stdout.trim()));
	}
} finally {
	await proxy.close();
	// Vibe's bundled plugin cache sets its package directories read-only.
	for (const entry of readdirSync(workdir, { recursive: true, withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const path = join(entry.parentPath, entry.name);
		const mode = statSync(path).mode;
		if ((mode & 0o200) === 0) chmodSync(path, mode | 0o200);
	}
	rmSync(workdir, { recursive: true, force: true });
}

try {
	for (const [name, run] of Object.entries(runs)) {
		assert.equal(run.code, 0, `${name} did not complete: ${run.stderr || run.stdout}`);
		assert.equal(run.chatRequests.length, expectedRequests, `${name} sent an unexpected number of requests`);
		if (name === "opencode") assert.match(run.stdout, /"type":"text".*"text":"ok"/u, "OpenCode did not finish the turn");
		if (compat) {
			assert.match(run.stdout, /"type":"reasoning".*Review the attached PDF\./u, "OpenCode did not show proxy reasoning");
			for (const request of run.chatRequests) {
				const documents = JSON.parse(request.body).messages
					.flatMap((message) => Array.isArray(message.content) ? message.content : [])
					.filter((part) => part.type === "document_url");
				assert.deepEqual(documents, [{
					type: "document_url",
					document_url: `data:application/pdf;base64,${pdf.toString("base64")}`,
					document_name: pdfName,
				}]);
				assert.equal(request.headers["x-opencode-vibe-document-names"], undefined);
			}
		}
		if (expectedRequests === 1) continue;
		const requests = run.chatRequests.map(({ body }) => JSON.parse(body));
		const first = requests[0];
		const second = requests.at(-1);
		assert.equal(first.metadata.call_type, "main_call");
		assert.equal(second.metadata.call_type, "secondary_call");
		assert.ok(first.metadata.message_id, `${name} did not report the user message ID`);
		assert.equal(second.metadata.message_id, first.metadata.message_id, `${name} changed the user message ID during tool use`);
		if (retried) assert.deepEqual(requests[1], first, "Retry changed the model request");
		const assistant = second.messages.find((message) => message.role === "assistant");
		const tool = second.messages.find((message) => message.role === "tool");
		if (compat) assert.equal(assistant?.content, "Checking.", "Proxy reasoning must stay out of request history");
		else assert.deepEqual(assistant?.content, [{ type: "thinking", thinking: [{ type: "text", text: "Run the requested command." }] }]);
		assert.match(tool?.tool_call_id ?? "", /^[A-Za-z0-9]{9}$/u);
		assert.equal(assistant?.tool_calls?.[0]?.id, tool.tool_call_id);
		const output = name === "vibe" ? JSON.parse(tool.content).stdout : tool.content;
		assert.equal(output, "vibe-differential\n", `${name} did not replay the shell result`);
	}
} catch (error) {
	dumpCaptures(proxy);
	throw error;
}

if (only) {
	if (captureOnly) dumpCaptures(proxy);
	process.exit(0);
}

const vibe = runs.vibe.chatRequests.map(describeCapture);
const opencode = runs.opencode.chatRequests.map(describeCapture);
const differences = vibe.flatMap((request, index) =>
	diff(request, opencode[index]).map((difference) => `request ${index + 1}: ${difference}`));
const excluded = vibe.map((request, index) => transportHeaders(request, opencode[index])).join("; ");

if (differences.length === 0) {
	console.log("\nAll requests match on endpoint, compared headers, body shape, and shared values.");
	console.log(`Transport headers excluded: ${excluded}`);
	process.exit(0);
}

console.log(`\n${differences.length} difference(s):`);
for (const line of differences) console.log(`  ${line}`);
console.log(`\nTransport headers excluded: ${excluded}`);
dumpCaptures(proxy);
process.exit(1);

/** Vibe, with an isolated home whose only provider points at the proxy. */
async function runVibe(baseUrl, cwd) {
	const mark = proxy.mark();
	const home = join(cwd, "vibe-home");
	mkdirSync(home, { recursive: true });
	// `-p` reads the prompt from the argument, so the run needs no terminal, and
	// every networked feature the comparison does not cover is off.
	writeFileSync(join(home, "config.toml"), vibeConfig(baseUrl));
	const { code, stdout, stderr } = await execute(
		process.env.VIBE_BIN ?? "vibe",
		["-p", probePrompt(scenario), "--output", "text", "--max-turns", "4", ...(scenario === "text" ? [] : ["--auto-approve"])],
		{ cwd: join(cwd, "work-vibe"), env: { ...isolatedHome(home), VIBE_HOME: home, MISTRAL_API_KEY: API_KEY } },
	);
	return { code, stdout, stderr, chatRequests: primaryRequests(proxy.since(mark)) };
}

/**
 * OpenCode, with an isolated config, data, and cache directory, so the
 * comparison cannot pick up another plugin, provider, or stored credential.
 */
async function runOpenCode(baseUrl, cwd) {
	const mark = proxy.mark();
	const root = join(cwd, "opencode-home");
	const env = isolatedHome(root);
	const configDir = join(env.XDG_CONFIG_HOME, "opencode");
	mkdirSync(configDir, { recursive: true });
	const config = { $schema: "https://opencode.ai/config.json", plugins: [pluginRoot], model: `mistral-vibe/${MODEL}` };
	const attachment = join(cwd, pdfName);
	if (compat) {
		writeFileSync(attachment, pdf);
		config.provider = {
			"mistral-vibe": { models: { [MODEL]: { attachment: true, modalities: { input: ["text", "pdf"] } } } },
		};
	}
	writeFileSync(
		join(configDir, "opencode.jsonc"),
		`${JSON.stringify(config, null, "\t")}\n`,
	);

	const { code, stdout, stderr } = await execute(
		process.env.OPENCODE_BIN ?? "opencode",
		[
			"--standalone",
			"run",
			"--format",
			"json",
			"--auto",
			"--model",
			`mistral-vibe/${MODEL}#high`,
			...(compat ? ["--thinking", "--file", attachment] : []),
			probePrompt(scenario),
		],
		{
			cwd: join(cwd, "work-opencode"),
			env: {
				...env,
				MISTRAL_API_KEY: API_KEY,
				MISTRAL_VIBE_API_BASE: baseUrl,
				// The private OpenCode server only sees `serve --stdio`, while
				// Vibe can see that it was launched with `-p`.
				MISTRAL_VIBE_ENTRYPOINT: "programmatic",
				OPENCODE_DISABLE_AUTOUPDATE: "1",
			},
		},
	);
	return { code, stdout, stderr, chatRequests: primaryRequests(proxy.since(mark)) };
}

function isolatedHome(root) {
	const env = {
		HOME: join(root, "home"),
		XDG_CONFIG_HOME: join(root, "config"),
		XDG_DATA_HOME: join(root, "data"),
		XDG_CACHE_HOME: join(root, "cache"),
		XDG_STATE_HOME: join(root, "state"),
		XDG_RUNTIME_DIR: join(root, "runtime"),
	};
	for (const dir of Object.values(env)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	return env;
}

/**
 * Keep the agent-turn requests. OpenCode also names the session with a title
 * completion, and that request carries no tools; the agent turn does.
 */
function primaryRequests(requests) {
	return requests.filter((request) => {
		try {
			const body = JSON.parse(request.body);
			return Array.isArray(body.tools) && body.tools.length > 0;
		} catch {
			return false;
		}
	});
}

function vibeConfig(baseUrl) {
	const provider = [
		"[[providers]]",
		'name = "mistral"',
		`api_base = "${baseUrl}/v1"`,
		'api_key_env_var = "MISTRAL_API_KEY"',
		'backend = "mistral"',
		`browser_auth_base_url = "${baseUrl}"`,
		`browser_auth_api_base_url = "${baseUrl}/api"`,
	];
	const settings = [
		"enable_telemetry = false",
		"enable_update_checks = false",
		"enable_model_catalog = false",
		"enable_auto_update = false",
		"enable_connectors = false",
		"enable_mcp = false",
		"enable_notifications = false",
		"keep_awake = false",
		"enable_pr_monitoring = false",
		`active_model = "${MODEL}"`,
		"",
		"[[models]]",
		`name = "${MODEL}"`,
		'provider = "mistral"',
		`alias = "${MODEL}"`,
		`display_name = "${MODEL}"`,
		"temperature = 1.0",
		'thinking = "high"',
		"max_context_length = 131072",
	];
	return `${[...settings, "", ...provider].join("\n")}\n`;
}

/** Run a CLI with a deadline, returning its output rather than throwing. */
async function execute(file, args, { cwd, env }) {
	mkdirSync(cwd, { recursive: true });
	const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENCODE|MISTRAL|VIBE)(_|$)/u.test(name)));
	return await new Promise((resolve) => {
		// stdin is closed on purpose: a CLI that drains it would otherwise wait
		// forever on a pipe this test never writes to.
		const child = spawn(file, args, {
			cwd,
			env: { ...inherited, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr });
		});
	});
}

function dumpCaptures(captureProxy) {
	mkdirSync(captureDir, { recursive: true });
	captureProxy.save(join(captureDir, "captures.json"));
	console.log(`\nraw captures: ${join(captureDir, "captures.json")}`);
}

/** The transport headers either run left out, so the exclusion is visible. */
function transportHeaders(left, right) {
	return [...new Set([...left.ignoredHeaders, ...right.ignoredHeaders])].join(", ");
}

function indent(text) {
	return text
		.split("\n")
		.map((line) => `  ${line}`)
		.join("\n");
}
