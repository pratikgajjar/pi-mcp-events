#!/usr/bin/env node
// Demo fixture for assets/demo.tape: a local MCP server named "ci" that offers the
// SEP-3415 events deploy.finished and run.finished, plus a local OpenAI-compatible
// model endpoint whose replies are scripted. Nothing here talks to the network
// beyond 127.0.0.1.
//
//   node assets/demo-fixture.mjs serve <dir>   model endpoint + event scheduler (background)
//   node assets/demo-fixture.mjs mcp <dir>     stdio MCP server (started by pi via mcp.json)
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [mode, dir] = process.argv.slice(2);
if (!dir || (mode !== "serve" && mode !== "mcp")) {
	console.error("usage: demo-fixture.mjs serve|mcp <dir>");
	process.exit(2);
}
mkdirSync(dir, { recursive: true });
const log = (line) => appendFileSync(join(dir, "fixture.log"), `${new Date().toISOString()} [${mode}] ${line}\n`);
const streamsFile = join(dir, "streams.jsonl");

const deployEvent = {
	eventId: "evt_deploy_418",
	name: "deploy.finished",
	timestamp: "2026-12-29T08:41:07Z",
	cursor: "c-deploy-418",
	data: { deploy: "deploy-418", service: "checkout-api", environment: "production", status: "succeeded", duration: "2m 14s", commit: "9f3c1ab" },
};

const failures = [
	{ test: "auth.login rejects expired tokens", error: "expected 401, got 200" },
	{ test: "billing.invoice rounds tax to cents", error: "expected 19.99, got 19.98" },
	{ test: "search.index updates after delete", error: "stale document doc_8821 still returned" },
];
const logLines = Array.from({ length: 900 }, (_, i) => {
	const n = String(i + 1).padStart(3, "0");
	const fail = failures.find((_, k) => i === 57 + k * 131);
	return fail
		? `[${n}] FAIL ${fail.test}: ${fail.error}`
		: `[${n}] PASS suite-${(i % 17) + 1}.case-${(i % 23) + 1} (${12 + ((i * 37) % 240)} ms)`;
});
const runEvent = {
	eventId: "evt_run_418",
	name: "run.finished",
	timestamp: "2026-12-29T08:42:31Z",
	cursor: "c-run-418",
	data: {
		run: "run-418",
		workflow: "ci",
		branch: "main",
		commit: "9f3c1ab",
		status: "failed",
		summary: "3 of 412 tests failed",
		total: 412,
		failed: 3,
		failures,
		log: logLines.join("\n"),
	},
};

if (mode === "mcp") {
	const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
	const streams = new Map(); // subscription request id -> event name
	createInterface({ input: process.stdin }).on("line", (line) => {
		if (!line.trim()) return;
		let msg;
		try { msg = JSON.parse(line); } catch { return; }
		log(`<- ${msg.method ?? "response"} ${msg.id ?? ""}`);
		if (msg.id === undefined) return; // notification
		const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
		switch (msg.method) {
			case "initialize":
				return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-11-25", capabilities: { extensions: { "io.modelcontextprotocol/events": {} } }, serverInfo: { name: "ci", version: "1.0.0" } });
			case "ping":
				return reply({});
			case "tools/list":
				return reply({ tools: [] });
			case "events/list":
				return reply({ events: [
					{ name: "deploy.finished", description: "A deploy finished", delivery: ["push"] },
					{ name: "run.finished", description: "A CI run finished", delivery: ["push"] },
				] });
			case "events/stream": {
				const name = msg.params?.name;
				streams.set(msg.id, name);
				appendFileSync(streamsFile, JSON.stringify({ id: msg.id, name, at: Date.now() }) + "\n");
				send({ jsonrpc: "2.0", method: "notifications/events/active", params: { _meta: { "io.modelcontextprotocol/subscriptionId": msg.id } } });
				return;
			}
			default:
				return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
		}
	});
	// Deliver events the scheduler asks for.
	const delivered = new Set();
	setInterval(() => {
		for (const [file, event] of [["emit-deploy", deployEvent], ["emit-run", runEvent]]) {
			if (delivered.has(file) || !existsSync(join(dir, file))) continue;
			for (const [id, name] of streams) {
				if (name !== event.name) continue;
				delivered.add(file);
				log(`-> event ${event.name} to ${id}`);
				send({ jsonrpc: "2.0", method: "notifications/events/event", params: { ...event, _meta: { "io.modelcontextprotocol/subscriptionId": id } } });
			}
		}
	}, 100).unref();
} else {
	const port = Number(process.env.DEMO_MODEL_PORT || 18765);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		console.error("demo-fixture: DEMO_MODEL_PORT must be a port from 1 to 65535");
		process.exit(2);
	}
	const text = (s) => (typeof s === "string" ? s : Array.isArray(s) ? s.map((p) => p.text ?? "").join("") : JSON.stringify(s ?? ""));
	const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", created: 1, model: "demo-fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	let calls = 0;
	const server = createServer(async (req, res) => {
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		let raw = "";
		for await (const c of req) raw += c;
		let body;
		try {
			body = JSON.parse(raw);
		} catch {
			res.writeHead(400).end("Expected a JSON request body");
			return;
		}
		const messages = body.messages ?? [];
		const last = messages[messages.length - 1] ?? {};
		const lastText = text(last.content);
		appendFileSync(join(dir, "model-requests.jsonl"), JSON.stringify({
			at: Date.now(),
			roles: messages.map((m) => m.role),
			last: lastText.slice(0, 300),
			tools: (body.tools ?? []).map((t) => t.function?.name),
		}) + "\n");
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const toolCall = async (name, args) => {
			const id = `call_${++calls}`;
			res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] }));
			await sleep(150);
			res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }));
			res.write(chunk({}, "tool_calls"));
		};
		const say = async (s) => {
			res.write(chunk({ role: "assistant", content: "" }));
			for (const word of s.split(/(?<= )/)) {
				res.write(chunk({ content: word }));
				await sleep(35);
			}
			res.write(chunk({}, "stop"));
		};
		if (last.role === "user" && /subscribe/i.test(lastText)) {
			await toolCall("mcp_events_subscribe", { server: "ci", event: "deploy.finished" });
		} else if (last.role === "tool" && /Subscribed to ci\/deploy\.finished/.test(lastText)) {
			await toolCall("mcp_events_subscribe", { server: "ci", event: "run.finished" });
		} else if (last.role === "tool" && /Subscribed to ci\/run\.finished/.test(lastText)) {
			await say("Subscribed to deploy.finished and run.finished on ci. I'll report each result in one line.");
		} else if (/name="deploy\.finished"/.test(lastText)) {
			// Leave the collapsed event on screen long enough to expand it with ctrl+o.
			await sleep(Number(process.env.DEMO_DEPLOY_REPLY_DELAY_MS ?? 4500));
			await say("deploy-418 of checkout-api to production succeeded in 2m 14s (commit 9f3c1ab).");
			setTimeout(() => writeFileSync(join(dir, "emit-run"), ""), 1200);
		} else if (/name="run\.finished"/.test(lastText) && /complete="false"/.test(lastText)) {
			const eventId = /eventId="([^"]+)"/.exec(lastText)?.[1] ?? "evt_run_418";
			await sleep(800);
			await toolCall("mcp_events_get", { eventId, path: "failures" });
		} else if (last.role === "tool" && /"scope":"path"/.test(lastText)) {
			const { value } = JSON.parse(lastText);
			const tests = new Intl.ListFormat("en").format(value.map(({ test }) => test));
			await say(`CI run-418 failed on ${tests}.`);
		} else {
			log(`unscripted request, last role ${last.role}: ${lastText.slice(0, 200)}`);
			await say("(fixture: unscripted request)");
		}
		res.end("data: [DONE]\n\n");
	});
	server.on("error", (error) => {
		console.error(`demo-fixture: cannot listen on 127.0.0.1:${port}: ${error.message}`);
		process.exit(1);
	});
	server.listen(port, "127.0.0.1", () => {
		log(`model listening on ${port}`);
		writeFileSync(join(dir, "model-ready"), "");
	});
	// Stop polling once both subscriptions are streaming and the deploy is scheduled.
	const waitForSubscriptions = setInterval(() => {
		if (existsSync(join(dir, "emit-deploy")) || !existsSync(streamsFile)) return;
		const names = new Set(readFileSync(streamsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).name));
		if (names.has("deploy.finished") && names.has("run.finished")) {
			clearInterval(waitForSubscriptions);
			setTimeout(() => writeFileSync(join(dir, "emit-deploy"), ""), 1500);
			log("scheduled deploy event");
		}
	}, 100).unref();
}
