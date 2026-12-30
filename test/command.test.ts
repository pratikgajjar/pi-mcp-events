import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";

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

async function startSession() {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const tools = new Map<string, { execute: (id: string, params: unknown) => Promise<{ content: { text: string }[] }> }>();
	const notes: { text: string; level?: string }[] = [];
	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(event, handler);
			return () => {};
		},
		registerTool(tool: { name: string; execute: (id: string, params: unknown) => Promise<{ content: { text: string }[] }> }) {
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
		cwd: mkdtempSync(join(tmpdir(), "pme-cwd-")),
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
