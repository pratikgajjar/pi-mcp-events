import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadServers, loadSubscriptions, resolveValue, skipReason, skippedServers, stableStringify, subscriptionKey, unsupportedReason } from "../src/config.ts";

function setup() {
	const root = mkdtempSync(join(tmpdir(), "pme-config-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				inbox: { command: "inbox-mcp", args: ["--as", "me"] },
				docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
			},
		}),
	);
	writeFileSync(
		join(cwd, ".pi", "mcp.json"),
		JSON.stringify({ mcpServers: { inbox: { enabled: false }, local: { command: "local-mcp" } } }),
	);
	return { agentDir, cwd };
}

test("loadServers reads the user file and a trusted project file", () => {
	const { agentDir, cwd } = setup();
	const { servers } = loadServers({ agentDir, cwd, trusted: true, registered: [{ name: "ext", config: { command: "x" } }] });
	assert.deepEqual([...servers.keys()].sort(), ["docs", "ext", "inbox", "local"]);
	// A project entry without command/url only overrides enabled and keeps the rest.
	assert.equal(servers.get("inbox")?.config.enabled, false);
	assert.equal(servers.get("inbox")?.config.command, "inbox-mcp");
});

test("loadServers ignores the project file when the project is not trusted", () => {
	const { agentDir, cwd } = setup();
	const { servers } = loadServers({ agentDir, cwd, trusted: false });
	assert.deepEqual([...servers.keys()].sort(), ["docs", "inbox"]);
	assert.equal(servers.get("inbox")?.config.enabled, undefined);
});

test("mcp.json replaces a registered server with the same name, also across - and _", () => {
	const { agentDir, cwd } = setup();
	writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { my_srv: { command: "file" } } }));
	const { servers } = loadServers({ agentDir, cwd, trusted: false, registered: [{ name: "my-srv", config: { command: "ext" } }] });
	assert.deepEqual([...servers.keys()], ["my_srv"]);
	assert.equal(servers.get("my_srv")?.config.command, "file");
});

test("unsupportedReason skips provider auth, disabled and SSE servers; OAuth uses pi's sign-in", () => {
	assert.equal(unsupportedReason({ command: "x" }), undefined);
	assert.equal(unsupportedReason({ url: "https://x", headers: { Authorization: "Bearer y" } }), undefined);
	assert.equal(unsupportedReason({ url: "https://x", oauth: { clientId: "c" } }), undefined);
	assert.match(unsupportedReason({ url: "https://x", auth: { provider: "github" } }) ?? "", /provider auth/);
	assert.equal(unsupportedReason({ command: "x", enabled: false }), "disabled");
	assert.match(unsupportedReason({ url: "https://x", type: "sse" }) ?? "", /SSE/);
});

test("skippedServers lists mcp.json servers that cannot be used, with reasons", () => {
	const servers = new Map([
		["inbox", { name: "inbox", config: { command: "inbox-mcp" }, source: "user" }],
		["off", { name: "off", config: { command: "x", enabled: false }, source: "user" }],
		["legacy", { name: "legacy", config: { url: "https://example.com/sse", type: "sse" }, source: "user" }],
	]);
	assert.deepEqual(skippedServers(servers), [
		{ name: "off", reason: "disabled" },
		{ name: "legacy", reason: "SSE transport is not supported" },
	]);
	assert.equal(skipReason("inbox", servers), undefined);
	assert.equal(skipReason("off", servers), "disabled");
	assert.match(skipReason("missing", servers) ?? "", /not configured/);
});

test("resolveValue expands env vars, escapes and commands like pi", () => {
	const env = { TOKEN: "abc", USER_NAME: "pat" };
	assert.equal(resolveValue("Bearer ${TOKEN}", env), "Bearer abc");
	assert.equal(resolveValue("$USER_NAME-x", env), "pat-x");
	assert.equal(resolveValue("cost $$5 $!", env), "cost $5 !");
	assert.equal(resolveValue("!echo hi"), "hi");
	assert.throws(() => resolveValue("${MISSING_VAR_X}", env), /MISSING_VAR_X/);
});

test("subscription keys do not depend on argument order", () => {
	assert.equal(
		stableStringify({ b: 1, a: [{ d: 2, c: 3 }, "line\nbreak", null, undefined, true, [], {}], 2: "two", 10: "ten" }),
		'{"10":"ten","2":"two","a":[{"c":3,"d":2},"line\\nbreak",null,null,true,[],{}],"b":1}',
	);
	assert.equal(stableStringify(undefined), "null");
	assert.equal(stableStringify({ a: undefined }), '{"a":null}');
	assert.equal(
		subscriptionKey({ server: "s", event: "e", arguments: { x: 1, y: 2 } }),
		subscriptionKey({ server: "s", event: "e", arguments: { y: 2, x: 1 } }),
	);
});

test("subscription keys serialize deeply nested arrays and objects", () => {
	const depth = 100_000;
	let array: unknown = null;
	let object: unknown = null;
	for (let i = 0; i < depth; i++) {
		array = [array];
		object = { next: object };
	}

	const arrayJson = "[".repeat(depth) + "null" + "]".repeat(depth);
	const objectJson = '{"next":'.repeat(depth) + "null" + "}".repeat(depth);
	assert.equal(
		subscriptionKey({ server: "s", event: "e", arguments: { object, array } }),
		`s e {"array":${arrayJson},"object":${objectJson}}`,
	);
});

test("stableStringify rejects cycles and BigInts and allows shared references", () => {
	const shared = { value: 1 };
	assert.equal(stableStringify([shared, shared]), '[{"value":1},{"value":1}]');
	assert.throws(() => stableStringify([1n]), TypeError);

	const circular: unknown[] = [];
	circular.push({ circular });
	assert.throws(() => stableStringify(circular), TypeError);
});

test("loadSubscriptions validates entries", () => {
	const { agentDir } = setup();
	writeFileSync(
		join(agentDir, "mcp-events.json"),
		JSON.stringify({
			subscriptions: [
				{ server: "inbox", event: "message.received", arguments: { include_text: true }, delivery: "poll" },
				{ server: "inbox" },
			],
		}),
	);
	const { subscriptions, errors } = loadSubscriptions(agentDir);
	assert.equal(subscriptions.length, 1);
	assert.deepEqual(subscriptions[0], {
		server: "inbox",
		event: "message.received",
		arguments: { include_text: true },
		delivery: "poll",
		maxAgeMs: undefined,
	});
	assert.equal(errors.length, 1);
});

test("loadSubscriptions warns on invalid delivery, arguments, and maxAgeMs and keeps the fallback", () => {
	const { agentDir } = setup();
	const secretLikeValue = "sk-test-malformed-arguments-7d9f62";
	writeFileSync(
		join(agentDir, "mcp-events.json"),
		JSON.stringify({
			subscriptions: [
				{ server: "inbox", event: "message.received", arguments: { include_text: true }, delivery: "poll", maxAgeMs: 5000 },
				{ server: "inbox", event: "bad.delivery", delivery: "sse", arguments: [secretLikeValue], maxAgeMs: "5000" },
				{ server: "docs", event: "changed" },
			],
		}),
	);
	const { subscriptions, errors, warnings } = loadSubscriptions(agentDir);
	assert.equal(errors.length, 0);
	assert.equal(subscriptions.length, 3);
	assert.deepEqual(subscriptions[0], {
		server: "inbox",
		event: "message.received",
		arguments: { include_text: true },
		delivery: "poll",
		maxAgeMs: 5000,
	});
	assert.deepEqual(subscriptions[1], {
		server: "inbox",
		event: "bad.delivery",
		arguments: {},
		delivery: undefined,
		maxAgeMs: undefined,
	});
	assert.deepEqual(subscriptions[2], {
		server: "docs",
		event: "changed",
		arguments: {},
		delivery: undefined,
		maxAgeMs: undefined,
	});
	assert.equal(warnings.length, 3);
	assert.match(warnings[0], /inbox\/bad\.delivery: invalid arguments; using \{\}/);
	assert.ok(!warnings.some((warning) => warning.includes(secretLikeValue)));
	assert.match(warnings[1], /inbox\/bad\.delivery: invalid delivery "sse"; expected "push" or "poll"; using default/);
	assert.match(warnings[2], /inbox\/bad\.delivery: invalid maxAgeMs "5000"; expected a number; ignoring/);
});

test("loadSubscriptions warns without logging deeply nested arguments", () => {
	const { agentDir } = setup();
	const depth = 3600;
	const secret = "deep-argument-value";
	const args = '{"next":['.repeat(depth) + JSON.stringify(secret) + "]}".repeat(depth);
	writeFileSync(join(agentDir, "mcp-events.json"), `{"subscriptions":[{"server":"inbox","event":"changed","arguments":${args}}]}`);
	const { subscriptions, warnings, errors } = loadSubscriptions(agentDir);
	assert.deepEqual(errors, []);
	assert.deepEqual(Object.keys(subscriptions[0].arguments), []);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /inbox\/changed: invalid arguments; using \{\}/);
	assert.ok(!warnings[0].includes(secret));
});

test("ServerPool.resolveName accepts pi's mcp__ form and - or _", async () => {
	const { ServerPool } = await import("../src/subscription.ts");
	const servers = new Map([["my-inbox", { name: "my-inbox", config: { command: "x" }, source: "user" }]]);
	const pool = new ServerPool(servers, { cwd: "/", version: "t", log: () => {} });
	assert.equal(pool.resolveName("my-inbox"), "my-inbox");
	assert.equal(pool.resolveName("mcp__my_inbox"), "my-inbox");
	assert.equal(pool.resolveName("other"), undefined);
});
