import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences } from "@earendil-works/pi-tui";
import { loadServers, subscriptionKey } from "../src/config.ts";
import extension from "../src/index.ts";
import { EVENTS_EXTENSION } from "../src/rpc.ts";
import { identity, StateStore } from "../src/state.ts";
import { ServerPool, Subscription } from "../src/subscription.ts";
import { waitFor } from "./memory-transport.ts";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

function setup() {
	const agentDir = mkdtempSync(join(tmpdir(), "pme-command-"));
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				inbox: { command: "inbox-mcp" },
				off: { command: "off-mcp", enabled: false },
				legacy: { url: "https://example.com/sse", type: "sse" },
			},
		}),
	);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return agentDir;
}

type ToolResult = { content: { type: "text"; text: string }[]; details?: unknown };
type Tool = {
	name: string;
	execute: (id: string, params: unknown) => Promise<ToolResult>;
	renderCall?: (args: Record<string, unknown>, theme: Theme) => Component;
	renderResult?: (result: ToolResult, options: ToolRenderResultOptions, theme: Theme) => Component;
};

const theme = {
	fg: (_token: string, text: string) => `\x1b[31m${text}\x1b[0m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as Theme;
const collapsed = { expanded: false, isPartial: false };
const expanded = { expanded: true, isPartial: false };
const visible = (component: Component, width = 200) => component.render(width).map((line) => stripTerminalSequences(line).trimEnd());
const textResult = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

async function startSession(cwd = mkdtempSync(join(tmpdir(), "pme-cwd-"))) {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const tools = new Map<string, Tool>();
	const notes: { text: string; level?: string }[] = [];
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(event, handler);
			return () => {};
		},
		registerTool(tool: Tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, options);
		},
		registerMessageRenderer() {},
		getMcpServers() {
			return [];
		},
		sendMessage() {},
	} as unknown as ExtensionAPI;
	extension(pi);
	const ctx = {
		hasUI: true,
		cwd,
		isProjectTrusted: () => false,
		ui: {
			notify(text: string, level?: string) {
				notes.push({ text, level });
			},
			setStatus() {},
		},
		sessionManager: {
			getSessionId: () => "session-1",
			getSessionFile: () => undefined,
		},
	} as unknown as ExtensionContext;
	await handlers.get("session_start")?.({}, ctx);
	return { commands, tools, notes, ctx, shutdown: () => handlers.get("session_shutdown")?.({}, ctx) };
}

test("/mcp-events lists skipped servers and reasons, matching mcp_events_list", { concurrency: 1 }, async () => {
	setup();
	const session = await startSession();
	try {
		await session.commands.get("mcp-events")!.handler("", session.ctx);
		const commandText = session.notes.filter((n) => n.level === "info").at(-1)?.text ?? "";
		assert.match(commandText, /skipped off: disabled/);
		assert.match(commandText, /skipped legacy: SSE transport is not supported/);
		assert.doesNotMatch(commandText, /skipped inbox:/);

		const off = JSON.parse((await session.tools.get("mcp_events_list")!.execute("t1", { server: "off" })).content[0].text);
		const legacy = JSON.parse((await session.tools.get("mcp_events_list")!.execute("t2", { server: "legacy" })).content[0].text);
		assert.equal(off.servers.off.skipped, "disabled");
		assert.equal(legacy.servers.legacy.skipped, "SSE transport is not supported");
	} finally {
		await session.shutdown();
	}
});

test("invalid subscription fields warn in mcp-events.log and the session UI", { concurrency: 1 }, async () => {
	const agentDir = setup();
	writeFileSync(
		join(agentDir, "mcp-events.json"),
		JSON.stringify({
			subscriptions: [{ server: "off", event: "message.received", delivery: "sse", arguments: "nope", maxAgeMs: "9" }],
		}),
	);
	const session = await startSession();
	try {
		const warnings = session.notes.filter((n) => n.level === "warning").map((n) => n.text).join("\n");
		assert.match(warnings, /off\/message\.received: invalid arguments; using \{\}/);
		assert.match(warnings, /off\/message.received: invalid delivery "sse"/);
		assert.match(warnings, /off\/message.received: invalid maxAgeMs "9"/);
		const log = readFileSync(join(agentDir, "mcp-events.log"), "utf8");
		assert.match(log, /off\/message\.received: invalid arguments; using \{\}/);
		assert.match(log, /off\/message.received: invalid delivery "sse"/);
		assert.match(log, /off\/message.received: invalid maxAgeMs "9"/);
	} finally {
		await session.shutdown();
	}
});

test("a deeply nested saved subscription can poll, appear in listings, and stop", async (t) => {
	const agentDir = setup();
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const cwd = join(agentDir, "project");
	mkdirSync(cwd);
	writeFileSync(join(agentDir, "mcp.json"), '{"mcpServers":{"inbox":{"url":"https://fixture.invalid/mcp"}}}');
	const { servers } = loadServers({ agentDir, cwd, trusted: false });
	const pool = new ServerPool(servers, { cwd, version: "test", log() {} });
	const depth = 20_000;
	const args = '{"filter":' + "[".repeat(depth) + '"leaf"' + "]".repeat(depth) + "}";
	const spec = { server: "inbox", event: "changed", arguments: JSON.parse(args) };
	const key = identity({ cwd, server: pool.connectionConfig("inbox"), spec: subscriptionKey(spec) });
	const dir = join(agentDir, "mcp-events");
	mkdirSync(dir);
	const path = join(dir, `${identity({ session: "session-1", file: null })}.json`);
	writeFileSync(path, `{"version":2,"subscriptions":{"${key}":{"cursor":"before","seen":[],"active":true,"spec":{"server":"inbox","event":"changed","arguments":${args}}}},"pending":[]}`);

	let pollBody: string | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const body = init.body as string;
		const request = JSON.parse(body);
		let result: object;
		switch (request.method) {
			case "initialize": result = { capabilities: { extensions: { [EVENTS_EXTENSION]: {} } } }; break;
			case "notifications/initialized": return new Response(null, { status: 202 });
			case "events/list": result = { events: [{ name: "changed" }] }; break;
			case "events/poll":
				pollBody = body;
				result = { events: [{ eventId: "next", name: "changed" }], cursor: "after" };
				break;
			default: throw new Error(`unexpected method ${request.method}`);
		}
		return Response.json({ jsonrpc: "2.0", id: request.id, result });
	});

	const session = await startSession(cwd);
	try {
		await waitFor(() => JSON.parse(readFileSync(path, "utf8")).subscriptions[key].cursor === "after");
		assert.ok(pollBody?.includes(`"arguments":${args},"cursor":"before"`));
		const list = await session.tools.get("mcp_events_list")!.execute("list", { server: "inbox" });
		const [listed] = JSON.parse(list.content[0].text).subscriptions;
		assert.equal(listed.status, "active");
		assert.equal(listed.accepted, 1);
		assert.equal(subscriptionKey(listed), subscriptionKey(spec));
		const stopped = await session.tools.get("mcp_events_unsubscribe")!.execute("stop", spec);
		assert.equal(stopped.content[0].text, "Unsubscribed from inbox/changed.");
	} finally { await session.shutdown(); }
});

test("mcp_events_get paginates identical stored events with UTF-8 totals and UTF-16 offsets", async (t) => {
	const agentDir = setup();
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const path = join(agentDir, "mcp-events", `${identity({ session: "session-1", file: null })}.json`);
	const store = new StateStore(path);
	const data = { text: "😀界".repeat(4000), list: ["😀", "界"] };
	const event = { eventId: "shared", name: "changed", data };
	try {
		for (const filter of ["a", "b"]) store.accept(filter, { server: "inbox", event: "changed", arguments: { filter } }, [event], false);
	} finally { store.close(); }
	const session = await startSession();
	try {
		const get = session.tools.get("mcp_events_get")!;
		const root = await get.execute("root", { eventId: "shared", limit: 4 });
		assert.deepEqual(JSON.parse(root.content[0].text), { text: '{"te', more: true, offset: 4 });
		assert.deepEqual(root.details, { total: Buffer.byteLength(JSON.stringify(data)) });
		const args = { eventId: "shared", server: "inbox", path: "/text", limit: 1 };
		const page = await get.execute("first", args);
		assert.deepEqual(JSON.parse(page.content[0].text), { scope: "path", text: "😀", more: true, offset: 2 });
		assert.deepEqual(page.details, { total: 28_000 });
		assert.deepEqual(visible(get.renderResult!(page, collapsed, theme)), ["↳ 4 B of 27 KB · more"]);
		const next = await get.execute("next", { ...args, offset: 2 });
		assert.deepEqual(JSON.parse(next.content[0].text), { scope: "path", text: "界", more: true, offset: 3 });
		const whole = await get.execute("whole", { eventId: "shared", path: "/list" });
		assert.deepEqual(visible(get.renderResult!(whole, collapsed, theme)), ["↳ 2 items · 14 B"]);
		assert.deepEqual(visible(get.renderResult!(textResult('{"value":"界"}'), collapsed, theme)), ["↳ 5 B"]);
		assert.deepEqual(visible(get.renderResult!(textResult('{"text":"😀"}'), collapsed, theme)), ["↳ 4 B"]);
	} finally { await session.shutdown(); }
});

test("tool renderers escape dynamic text and keep compact rows to one line", async (t) => {
	const agentDir = setup();
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const session = await startSession();
	try {
		const get = session.tools.get("mcp_events_get")!;
		const subscribe = session.tools.get("mcp_events_subscribe")!;
		const getCall = get.renderCall!({ eventId: "id\n\x1b[2J", path: "/p\x9b", offset: 2 }, theme);
		assert.deepEqual(visible(getCall), ["mcp_events_get id\\u000a\\u001b[2J · /p\\u009b · offset 2"]);
		assert.equal(visible(getCall, 18).length, 1);
		const subscribeCall = subscribe.renderCall!({ server: "inbox\x07", event: "changed\r\n" }, theme);
		assert.deepEqual(visible(subscribeCall), ["mcp_events_subscribe inbox\\u0007 · changed\\u000d\\u000a"]);
		assert.equal(visible(subscribeCall, 18).length, 1);
		const fallback = textResult("failed\x1b[2J\nsecond line");
		assert.deepEqual(visible(get.renderResult!(fallback, collapsed, theme)), ["failed\\u001b[2J\\u000asecond line"]);
		assert.deepEqual(visible(get.renderResult!(fallback, expanded, theme)), ["failed\\u001b[2J\\u000asecond line"]);
		assert.deepEqual(visible(subscribe.renderResult!(fallback, collapsed, theme)), ["↳ failed\\u001b[2J"]);
		assert.equal(visible(subscribe.renderResult!(fallback, collapsed, theme), 9).length, 1);
	} finally { await session.shutdown(); }
});

test("mcp_events_get expands ordinary JSON and keeps large formatting expansions compact", async (t) => {
	const agentDir = setup();
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const session = await startSession();
	try {
		const get = session.tools.get("mcp_events_get")!;
		const deep = `{"value":${"[".repeat(1500)}0${"]".repeat(1500)}}`;
		const wide = `{"value":${"[".repeat(17)}${"0,".repeat(1399)}0${"]".repeat(17)}}`;
		for (const raw of [deep, wide]) {
			assert.ok(Buffer.byteLength(raw) < 8192);
			const lines = visible(get.renderResult!(textResult(raw), expanded, theme), 4096);
			assert.equal(lines.length, 1);
			assert.equal(lines[0], raw);
		}
		const ordinary = JSON.stringify({ value: { text: '[{"{['.repeat(10) + "\x9b" } });
		const lines = visible(get.renderResult!(textResult(ordinary), expanded, theme));
		assert.ok(lines.length > 1);
		assert.match(lines.join("\n"), /\\u009b/);
		assert.deepEqual(JSON.parse(lines.join("\n")), JSON.parse(ordinary));
	} finally { await session.shutdown(); }
});

test("mcp_events_subscribe renders only successful subscriptions as confirmations", async (t) => {
	const agentDir = setup();
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(Subscription.prototype, "start", function (this: Subscription) {
		this.mode = "poll";
		if (this.spec.event === "ready (push)") this["setStatus"]("active");
	});
	const session = await startSession();
	try {
		const subscribe = session.tools.get("mcp_events_subscribe")!;
		const unsubscribe = session.tools.get("mcp_events_unsubscribe")!;
		const subscribed = await subscribe.execute("ready", { server: "inbox", event: "ready (push)" });
		assert.deepEqual(visible(subscribe.renderResult!(subscribed, collapsed, theme)), ["↳ Subscribed (poll)"]);
		assert.deepEqual(subscribed.details, { outcome: "subscribed", mode: "poll" });
		assert.equal(subscribed.content[0].text, "Subscribed to inbox/ready (push) (poll). Events will arrive as messages for the rest of this session.");

		const args = { server: "inbox", event: "stopped", arguments: { label: "(push)" } };
		const waiting = subscribe.execute("waiting", args);
		await unsubscribe.execute("stop", args);
		const stopped = await waiting;
		assert.deepEqual(stopped.details, { outcome: "stopped", mode: "poll" });
		assert.equal(stopped.content[0].text, 'Subscription inbox/stopped {"label":"(push)"} stopped during startup.');
		assert.deepEqual(visible(subscribe.renderResult!(stopped, collapsed, theme)), [`↳ ${stopped.content[0].text}`]);

		const timingOut = subscribe.execute("starting", { server: "inbox", event: "starting (poll)\x07" });
		t.mock.timers.tick(20_000);
		const starting = await timingOut;
		assert.deepEqual(starting.details, { outcome: "starting", mode: "poll" });
		assert.equal(starting.content[0].text, "Subscription inbox/starting (poll)\x07 is still starting (starting).");
		assert.deepEqual(visible(subscribe.renderResult!(starting, collapsed, theme)), ["↳ Subscription inbox/starting (poll)\\u0007 is still starting (starting)."]);
	} finally { await session.shutdown(); }
});
