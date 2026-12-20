import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PiOAuth } from "../src/auth.ts";
import type { ServerEntry } from "../src/config.ts";
import { HttpTransport, McpClient, OAuthRequiredError } from "../src/rpc.ts";
import { StateStore } from "../src/state.ts";
import { ServerPool, Subscription, timing } from "../src/subscription.ts";
import { waitFor } from "./memory-transport.ts";

timing.retryBaseMs = 10;
timing.heartbeatMs = 200;

const TOKEN = (c: string) => c.repeat(32);

/** A fake OAuth-protected MCP server and its token endpoint on one port. */
async function fakeServer(accept: () => string) {
	const refreshes: URLSearchParams[] = [];
	let next = "";
	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		let text = "";
		for await (const chunk of req) text += chunk;
		if (req.url === "/token") {
			const form = new URLSearchParams(text);
			refreshes.push(form);
			res.writeHead(200, { "content-type": "application/json" });
			return res.end(JSON.stringify({ access_token: next, token_type: "Bearer", expires_in: 3600 }));
		}
		if (req.method === "DELETE") return res.writeHead(200).end();
		if (req.headers.authorization !== `Bearer ${accept()}`) return res.writeHead(401, { "www-authenticate": "Bearer" }).end();
		const msg = JSON.parse(text);
		if (msg.method === "initialize") {
			res.writeHead(200, { "content-type": "application/json" });
			return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } } }));
		}
		if (msg.method === "events/list") {
			res.writeHead(200, { "content-type": "application/json" });
			return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { events: [{ name: "ev", delivery: ["poll"] }] } }));
		}
		if (msg.method === "events/poll") {
			res.writeHead(200, { "content-type": "application/json" });
			return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { events: [], cursor: "c1", nextPollMs: 60000 } }));
		}
		res.writeHead(202).end();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { server, origin, url: `${origin}/mcp`, refreshes, issue: (token: string) => { next = token; } };
}

/** pi's mcp-auth.json entry for server "my-srv" at url, as pi's MCP sign-in writes it. */
function piEntry(url: string, origin: string, tokens: Record<string, unknown>, expiresAt?: number) {
	return {
		serverUrl: url,
		discovery: {
			authorizationServerUrl: origin,
			authorizationServerMetadata: { issuer: origin, token_endpoint: `${origin}/token`, token_endpoint_auth_methods_supported: ["none"] },
			resourceMetadata: { resource: url },
		},
		tokens: { token_type: "Bearer", ...tokens },
		...(expiresAt === undefined ? {} : { tokensExpireAt: expiresAt }),
	};
}

function agentDir(content?: unknown): string {
	const dir = mkdtempSync(join(tmpdir(), "pme-auth-"));
	if (content !== undefined) writeFileSync(join(dir, "mcp-auth.json"), JSON.stringify(content));
	return dir;
}

test("pi's stored token reaches the server; a configured Authorization header wins", async () => {
	const fake = await fakeServer(() => TOKEN("a"));
	try {
		const dir = agentDir({ [`mcp__my_srv|${fake.url}`]: piEntry(fake.url, fake.origin, { access_token: TOKEN("a") }, Date.now() + 3600_000) });
		const client = new McpClient(new HttpTransport(fake.url, {}, new PiOAuth(dir, "my-srv", fake.url)));
		await client.connect("test");
		assert.ok(client.eventsCapability);
		await client.close();
		const own = new McpClient(new HttpTransport(fake.url, { Authorization: "Bearer mine" }, new PiOAuth(dir, "my-srv", fake.url)));
		await assert.rejects(own.connect("test"), OAuthRequiredError);
		assert.equal(fake.refreshes.length, 0);
	} finally {
		fake.server.close();
	}
});

test("an expiring token is refreshed like pi does and saved in pi's format, other entries untouched", async () => {
	const fake = await fakeServer(() => TOKEN("b"));
	try {
		const other = { serverUrl: "https://other/mcp", tokens: { access_token: "keep", token_type: "Bearer" } };
		const dir = agentDir({
			"mcp__other|https://other/mcp": other,
			[`mcp__my_srv|${fake.url}`]: piEntry(fake.url, fake.origin, { access_token: TOKEN("a"), refresh_token: "r1" }, Date.now() + 5_000),
		});
		fake.issue(TOKEN("b"));
		const client = new McpClient(new HttpTransport(fake.url, {}, new PiOAuth(dir, "my-srv", fake.url)));
		await client.connect("test");
		await client.close();
		assert.equal(fake.refreshes.length, 1);
		const form = fake.refreshes[0];
		assert.equal(form.get("grant_type"), "refresh_token");
		assert.equal(form.get("refresh_token"), "r1");
		assert.equal(form.get("client_id"), "https://pi.dev/oauth/client.json");
		assert.equal(form.get("resource"), fake.url);
		const saved = JSON.parse(readFileSync(join(dir, "mcp-auth.json"), "utf8"));
		const entry = saved[`mcp__my_srv|${fake.url}`];
		assert.equal(entry.tokens.access_token, TOKEN("b"));
		assert.equal(entry.tokens.refresh_token, "r1", "a server that does not rotate keeps the old refresh token");
		assert.ok(entry.tokensExpireAt > Date.now() + 3000_000);
		assert.deepEqual(entry.discovery, piEntry(fake.url, fake.origin, {}).discovery);
		assert.deepEqual(saved["mcp__other|https://other/mcp"], other);
	} finally {
		fake.server.close();
	}
});

test("a token another process refreshed meanwhile is used without spending the refresh token", async () => {
	const fake = await fakeServer(() => TOKEN("c"));
	try {
		const dir = agentDir({ [`mcp__my_srv|${fake.url}`]: piEntry(fake.url, fake.origin, { access_token: TOKEN("c"), refresh_token: "r2" }, Date.now() + 3600_000) });
		// This process sent the old token and got a 401; pi had stored a newer one.
		const fresh = await new PiOAuth(dir, "my-srv", fake.url).unauthorized(TOKEN("a"));
		assert.equal(fresh, TOKEN("c"));
		assert.equal(fake.refreshes.length, 0);
	} finally {
		fake.server.close();
	}
});

test("no sign-in: the subscription keeps retrying and resumes once pi signs in", async () => {
	const fake = await fakeServer(() => TOKEN("d"));
	try {
		const dir = agentDir();
		const servers = new Map<string, ServerEntry>([["my-srv", { name: "my-srv", config: { url: fake.url }, source: "user" }]]);
		const pool = new ServerPool(servers, { cwd: "/", agentDir: dir, version: "test", log: () => {} });
		const state = new StateStore(join(mkdtempSync(join(tmpdir(), "pme-auth-state-")), "state.json"));
		const sub = new Subscription({ spec: { server: "my-srv", event: "ev", arguments: {} }, source: "runtime", pool, state, deliver: () => {}, log: () => {} });
		sub.start();
		await waitFor(() => sub.status === "retrying");
		assert.match(sub.lastError ?? "", /needs sign-in: run \/mcp in pi \(or pi mcp login my-srv\)/);
		writeFileSync(join(dir, "mcp-auth.json"), JSON.stringify({ [`mcp__my_srv|${fake.url}`]: piEntry(fake.url, fake.origin, { access_token: TOKEN("d") }) }));
		await waitFor(() => sub.status === "active", 5000);
		sub.stop();
		await pool.closeAll();
	} finally {
		fake.server.close();
	}
});
