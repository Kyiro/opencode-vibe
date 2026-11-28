/**
 * Turning two captured requests into a verdict.
 *
 * The two CLIs send different conversations — different system prompts,
 * different tools — so comparing bytes would only ever say "different". What
 * must match is the *protocol*: the endpoint, the header set, the JSON shape,
 * and the literal values of the fields that are not conversation content.
 *
 * So a capture is reduced to:
 * - the header map (minus transport-level headers, with a few masked values),
 * - the set of body paths with the kind of value each holds, where a short
 *   enum-like string keeps its literal (`role: "system"`) and free text does
 *   not (a prompt, a tool description),
 * - the literal values of a curated list of structural fields.
 *
 * Content paths are listed in `CONTENT_PATHS`: they must be present in both,
 * but their text is expected to differ.
 */

/**
 * Headers that describe the HTTP stack rather than the integration.
 *
 * `host`, `connection`, `content-length`, `keep-alive`, and `accept-encoding`
 * are chosen by the client library. `sec-fetch-mode` and `accept-language` are
 * added by Node's own `fetch` (undici) on every request, below anything a
 * provider can influence, and Vibe's Python HTTP client sends neither. `b3`,
 * `traceparent`, `tracestate`, and `baggage` are OpenCode's OpenTelemetry
 * propagation, injected by its HTTP transport after the plugin's
 * `http.request` hook; Vibe's Python stack sends none of them.
 */
const TRANSPORT_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"accept-encoding",
	"accept-language",
	"sec-fetch-mode",
	"keep-alive",
	"transfer-encoding",
	"te",
	"upgrade",
	"proxy-connection",
	"b3",
	"traceparent",
	"tracestate",
	"baggage",
]);

/**
 * Headers whose presence matters but whose value is per-run: the session
 * affinity is derived from the session, which is a different id each run.
 */
const MASKED_HEADERS = new Map([
	["x-affinity", "<session>"],
	["authorization", "<credential>"],
]);

/**
 * Body paths whose value is free text: present in both, equal in neither. A
 * string leaf at one of these is compared as `<string>`.
 */
const LEAF_CONTENT_PATHS = [
	"messages[].content",
	"messages[].content[].text",
	"messages[].content[].thinking[].text",
	"messages[].name",
	"tools[].function.name",
	"tools[].function.description",
	"messages[].tool_calls[].id",
	"messages[].tool_calls[].function.name",
	"messages[].tool_calls[].function.arguments",
];

/**
 * Subtrees that are whole tool schemas. The two CLIs ship different tools, so
 * only the wrapper is compared: that a tool has `parameters` at all, and of
 * what kind.
 */
const SUBTREE_CONTENT_PATHS = ["tools[].function.parameters"];

/**
 * Structural fields compared by exact value. Content lives elsewhere; these are
 * the fields a request-shape bug would change.
 */
const EXACT_PATHS = [
	"model",
	"stream",
	"temperature",
	"top_p",
	"max_tokens",
	"parallel_tool_calls",
	"reasoning_effort",
	"prompt_cache_key",
	"tool_choice",
	"response_format",
	"safe_prompt",
	"random_seed",
	"presence_penalty",
	"frequency_penalty",
	"metadata.agent_entrypoint",
	"metadata.agent_version",
	"metadata.client_name",
	"metadata.client_version",
	"metadata.os",
	"metadata.arch",
	"metadata.os_version",
	"metadata.version",
	"metadata.terminal_emulator",
	"metadata.call_type",
	"metadata.call_source",
	"metadata.host_kind",
	"messages[].prefix",
	"messages[].tool_calls[].index",
	"messages[].tool_calls[].type",
];

/**
 * Fields that must be present in both but cannot match across runs: both are
 * derived from the session's own identifier.
 */
const MASKED_PATHS = new Map([
	["metadata.session_id", "<session>"],
	["metadata.message_id", "<session>"],
]);

/**
 * Reduce one capture to the comparable parts.
 *
 * Returns the method, the path, the masked header map, and a `Map` from body
 * path to the set of kinds seen there.
 */
export function describeCapture(capture) {
	const headers = {};
	const ignored = [];
	for (const [name, value] of Object.entries(capture.headers)) {
		if (TRANSPORT_HEADERS.has(name)) {
			ignored.push(name);
			continue;
		}
		headers[name] = MASKED_HEADERS.get(name) ?? value;
	}
	const paths = new Map();
	let body;
	try {
		body = JSON.parse(capture.body);
	} catch {
		body = undefined;
	}
	if (body !== undefined) walk(body, "", paths);
	return {
		method: capture.method,
		path: capture.path,
		headers,
		/** Transport headers, excluded from the comparison and reported. */
		ignoredHeaders: ignored.sort(),
		comparables: comparables(headers, paths, body),
	};
}

/**
 * The values the comparison is made of: exact fields with their values, and
 * every other path with its value kinds.
 */
function comparables(headers, paths, body) {
	const values = {};
	for (const path of EXACT_PATHS) {
		values[path] = formatValues(resolveValues(body, path));
	}
	for (const [path, masked] of MASKED_PATHS) {
		const found = resolveValues(body, path);
		values[path] = found.length > 0 ? masked : "<absent>";
	}
	for (const [name, value] of Object.entries(headers)) {
		values[`header:${name}`] = value;
	}
	const shapes = {};
	for (const [path, kinds] of paths) {
		if (path in values) continue;
		if (MASKED_PATHS.has(path)) continue;
		shapes[path] = [...kinds].sort().join("|");
	}
	return { values, shapes };
}

/**
 * Collect `path -> set of kinds` for one JSON value.
 *
 * Array indices collapse to `[]`, so a path describes every element of an
 * array. A short enum-like string keeps its literal; anything that looks like
 * prose, and every content path, becomes `<string>`.
 */
function walk(value, path, paths) {
	if (path && isSubtreeContentPath(path)) {
		// A tool schema: recorded as present, not compared inside.
		add(paths, path, Array.isArray(value) ? "array" : isRecord(value) ? "object" : `<${typeof value}>`);
		return;
	}
	if (Array.isArray(value)) {
		add(paths, path, "array");
		for (const element of value) walk(element, `${path}[]`, paths);
		return;
	}
	if (value === null) {
		add(paths, path, "null");
		return;
	}
	if (typeof value === "object") {
		add(paths, path, "object");
		for (const [key, child] of Object.entries(value)) {
			walk(child, path ? `${path}.${key}` : key, paths);
		}
		return;
	}
	if (typeof value === "string") {
		add(paths, path, isLeafContentPath(path) ? "<string>" : enumLiteral(value));
		return;
	}
	if (typeof value === "number") {
		add(paths, path, "<number>");
		return;
	}
	add(paths, path, `<${typeof value}>`);
}

function add(paths, path, kind) {
	if (!path) return;
	const kinds = paths.get(path) ?? new Set();
	kinds.add(kind);
	paths.set(path, kinds);
}

/**
 * Every value at `path`, with `[]` matching each element of an array. An empty
 * result means the path is absent.
 */
function resolveValues(value, path) {
	const found = [];
	collect(value, path.split("."), 0, found);
	return found;
}

function collect(value, segments, index, found) {
	if (index === segments.length) {
		found.push(value);
		return;
	}
	const segment = segments[index];
	const arrayMatch = /^([A-Za-z0-9_]+)\[\]$/u.exec(segment);
	if (arrayMatch) {
		if (!isRecord(value)) return;
		const array = value[arrayMatch[1]];
		if (!Array.isArray(array)) return;
		for (const element of array) collect(element, segments, index + 1, found);
		return;
	}
	if (!isRecord(value) || !(segment in value)) return;
	collect(value[segment], segments, index + 1, found);
}

function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Distinct values, sorted, so array order does not decide the comparison. */
function formatValues(values) {
	if (values.length === 0) return "<absent>";
	return [...new Set(values.map((value) => JSON.stringify(value)))].sort().join(" | ");
}

function isLeafContentPath(path) {
	return LEAF_CONTENT_PATHS.includes(path);
}

function isSubtreeContentPath(path) {
	return SUBTREE_CONTENT_PATHS.includes(path);
}

/** A short, enum-shaped string is compared literally; prose is not. */
function enumLiteral(value) {
	return value.length <= 24 && /^[A-Za-z0-9_.:+/-]+$/u.test(value) ? `"${value}"` : "<string>";
}

/**
 * Differences between two described captures, as readable lines. An empty array
 * means the request shapes match.
 */
export function diff(left, right) {
	const differences = [];
	if (left.method !== right.method) differences.push(`method: ${left.method} vs ${right.method}`);
	if (left.path !== right.path) differences.push(`path: ${left.path} vs ${right.path}`);

	for (const [path, value] of Object.entries(left.comparables.values)) {
		const other = right.comparables.values[path];
		if (value === other) continue;
		differences.push(`value ${path}: ${value} vs ${other}`);
	}
	for (const path of Object.keys(right.comparables.values)) {
		if (path in left.comparables.values) continue;
		differences.push(`value ${path}: <absent> vs ${right.comparables.values[path]}`);
	}

	const leftShapes = left.comparables.shapes;
	const rightShapes = right.comparables.shapes;
	for (const [path, kind] of Object.entries(leftShapes)) {
		const other = rightShapes[path];
		if (other === undefined) {
			differences.push(`shape only in vibe: ${path} (${kind})`);
			continue;
		}
		if (other !== kind) differences.push(`shape ${path}: ${kind} vs ${other}`);
	}
	for (const path of Object.keys(rightShapes)) {
		if (!(path in leftShapes)) differences.push(`shape only in opencode: ${path} (${rightShapes[path]})`);
	}

	return differences.sort();
}
