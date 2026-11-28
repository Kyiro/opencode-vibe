/**
 * The differential test: run `vibe` and `opencode` against one capture proxy,
 * then compare the requests they send.
 *
 * Both CLIs are pointed at the proxy through their own configuration, given the
 * same API key and the same prompt, and answered from a canned stream. The test
 * compares the first chat-completions request each one sends for the agent turn
 * (the second one in the tool scenario, after the tool result), using the
 * protocol-level comparison in `shape.mjs`.
 *
 * Usage:
 *   node test/differential/run.mjs             # both CLIs, compare, exit code
 *   node test/differential/run.mjs --only=vibe # capture one side and stop
 *   VIBE_BIN=/path/to/vibe node test/differential/run.mjs
 *   OPENCODE_BIN=/path/to/opencode node test/differential/run.mjs
 *
 * Raw captures are written to `test/differential/.capture/` on failure.
 */

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
	return chosen === "tool"
		? "Run the shell command echo vibe-differential, then report the output."
		: "Reply with the single word ok.";
}

/**
 * The model both CLIs ask for. It is deliberately a small one: the proxy answers
 * from a canned stream, so no tokens are spent, and a cheap id keeps a run that
 * ever does reach the real API from costing anything.
 */
const MODEL = "deepseek-v4-1-flash-1017";

const API_KEY = "differential-test-key";
const TIMEOUT_MS = 180_000;

const only = process.argv.find((argument) => argument.startsWith("--only="))?.split("=")[1];

/**
 * `text` is one plain turn: headers, endpoint, and the top-level body fields.
 * `tool` is a tool round-trip: the second request carries an assistant tool
 * call and a tool result, which is where the two wire formats differ most.
 */
const scenario = process.argv.find((argument) => argument.startsWith("--scenario="))?.split("=")[1] ?? "text";
/** In a tool scenario the request to compare is the one after the tool ran. */
const requestIndex = scenario === "tool" ? 1 : 0;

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
}

if (only) {
	dumpCaptures(proxy);
	process.exit(0);
}

const vibe = describeRequest("vibe");
const opencode = describeRequest("opencode");
const differences = diff(vibe, opencode);

if (differences.length === 0) {
	console.log(`\nthe two requests are identical: same ${vibe.method} ${vibe.path}, same headers, same body shape,`);
	console.log("same values wherever the two CLIs do not carry different content.");
	console.log(`transport headers excluded: ${transportHeaders(vibe, opencode)}`);
	process.exit(0);
}

console.log(`\n${differences.length} difference(s):`);
for (const line of differences) console.log(`  ${line}`);
console.log(`\ntransport headers excluded: ${transportHeaders(vibe, opencode)}`);
dumpCaptures(proxy);
process.exit(1);

function describeRequest(name) {
	const requests = runs[name]?.chatRequests ?? [];
	const request = requests[requestIndex];
	if (!request) {
		dumpCaptures(proxy);
		throw new Error(
			`${name} sent ${requests.length} primary chat request(s), expected at least ${requestIndex + 1}; see test/differential/.capture`,
		);
	}
	return describeCapture(request);
}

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
		["-p", probePrompt(scenario), "--output", "text", "--max-turns", "4", ...(scenario === "tool" ? ["--auto-approve"] : [])],
		{ cwd: join(cwd, "work-vibe"), env: { VIBE_HOME: home, MISTRAL_API_KEY: API_KEY } },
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
	const configDir = join(root, "config", "opencode");
	const pluginDir = join(configDir, "plugins");
	mkdirSync(pluginDir, { recursive: true });
	const pluginLink = join(pluginDir, "opencode-vibe");
	rmSync(pluginLink, { recursive: true, force: true });
	symlinkSync(pluginRoot, pluginLink, "dir");
	writeFileSync(
		join(configDir, "opencode.jsonc"),
		`${JSON.stringify({ $schema: "https://opencode.ai/config.json", model: `mistral-vibe/${MODEL}` }, null, "\t")}\n`,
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
			probePrompt(scenario),
		],
		{
			cwd: join(cwd, "work-opencode"),
			env: {
				HOME: join(root, "home"),
				XDG_CONFIG_HOME: join(root, "config"),
				XDG_DATA_HOME: join(root, "data"),
				XDG_CACHE_HOME: join(root, "cache"),
				XDG_STATE_HOME: join(root, "state"),
				MISTRAL_API_KEY: API_KEY,
				MISTRAL_VIBE_API_BASE: baseUrl,
				// Vibe is run with `-p`, so the metadata must say programmatic.
				MISTRAL_VIBE_ENTRYPOINT: "programmatic",
				OPENCODE_DISABLE_AUTOUPDATE: "1",
			},
		},
	);
	return { code, stdout, stderr, chatRequests: primaryRequests(proxy.since(mark)) };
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
	return await new Promise((resolve) => {
		// stdin is closed on purpose: a CLI that drains it would otherwise wait
		// forever on a pipe this test never writes to.
		const child = spawn(file, args, {
			cwd,
			env: { ...process.env, ...env },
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
