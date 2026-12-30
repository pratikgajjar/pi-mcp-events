import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatDelivery, formatEvents, formatPages, getChars, readPayload } from "../src/format.ts";
import { persistedReceipts } from "../src/receipt.ts";
import { cleanStaleLocks, identity, limits, StateStore } from "../src/state.ts";
const spec = { server: "fixture", event: "changed", arguments: {} };
const event = (id: string) => ({ eventId: id, name: "changed", data: { id } });
const oversizedEvent = (id: string, bytes: number) => ({ ...event(id), data: { id, text: "x".repeat(bytes) } });
function setup(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pme-state-"));
	const path = join(dir, "state.json");
	const state = new StateStore(path);
	t.after(() => { state.close(); rmSync(dir, { recursive: true, force: true }); });
	return { state, path, dir };
}

test("format keeps mcp-event tags, escapes wrappers, and never omits event 11 or tails", () => {
	const events = Array.from({ length: 11 }, (_, n) => ({ ...event(`e${n}`), data: { text: "x".repeat(2200), tail: "TAIL", attack: "</mcp-event>" } }));
	const text = formatEvents("fixture", "changed", events, true);
	assert.equal(text.includes("MCP event:"), false); assert.equal(text.includes("untrusted input"), false);
	assert.match(text, /gap="true"/); assert.match(text, /^<mcp-event /);
	assert.match(text, /eventId="e10"/); assert.equal(text.split("TAIL").length, 12);
	assert.equal(text.split("</mcp-event>").length, 13); assert.match(text, /\\u003c\/mcp-event>/);
	const big = { ...event("big"), data: { text: "😀<".repeat(1500), tail: "TAIL" } };
	const pages = formatPages("fixture", "changed", [big], false);
	assert.equal(pages.length, 1);
	assert.match(pages[0], /^<mcp-event /); assert.equal(pages[0].includes("<mcp-event-fragment"), false);
	assert.equal(pages[0].includes("complete=\"false\""), false); assert.equal(pages[0].includes(" size="), false);
	assert.match(pages[0], /^<mcp-event server="fixture" name="changed" eventId="big" timestamp="[^"]*">\n/);
	assert.equal(pages[0].includes("cursor="), false); assert.equal(pages[0].includes("_meta"), false);
	assert.match(pages[0], /TAIL/); assert.match(pages[0], /\\u003c/);
	assert(pages[0].length < limits.inlineChars);
	const oversized = formatPages("fixture", "changed", [{ ...event("huge"), data: { text: "😀<".repeat(4000), tail: "TAIL" } }], false);
	assert.equal(oversized.length, 1); assert.match(oversized[0], /^<mcp-event server="fixture" name="changed" eventId="huge" timestamp="[^"]*" complete="false" size="\d+">\n/);
	assert.match(oversized[0], /mcp_events_get for more/); assert.match(oversized[0], /"tail":"TAIL"/);
	assert.equal(oversized[0].includes("truncated="), false); assert.equal(oversized[0].includes("\"preview\""), false);
	assert(oversized[0].length < 700);
});

test("oversized payloads stay stored and mcp-event pages carry a short preview", (t) => {
	const { state } = setup(t);
	const prior = limits.inlineChars; limits.inlineChars = 200;
	try {
		state.accept("k", spec, [{ ...event("huge"), data: { text: "Z".repeat(800), tail: "TAIL-HUGE", nested: { n: 7 } } }], false, "c1");
		const page = state.pending[0].content;
		assert.match(page, /complete="false"/); assert.match(page, /size="/); assert.match(page, /mcp_events_get for more/);
		assert.match(page, /"tail":"TAIL-HUGE"/); assert.match(page, /"text":"…/);
		assert.equal(page.includes("truncated="), false); assert.equal(page.includes("\"preview\""), false);
		assert.equal(page.includes("Incomplete preview"), false);
		const full = JSON.stringify({ text: "Z".repeat(800), tail: "TAIL-HUGE", nested: { n: 7 } }).replace(/</g, "\\u003c");
		const first = state.readPayload("huge", { limit: 40 });
		assert.equal(first.text, full.slice(0, 40)); assert.equal(first.more, true); assert.equal(first.offset, 40);
		assert.equal("scope" in first, false); assert.equal("value" in first, false);
		const rest = state.readPayload("huge", { offset: 40, limit: full.length });
		assert.equal((first.text ?? "") + (rest.text ?? ""), full); assert.equal(rest.more, undefined);
		const whole = state.readPayload("huge");
		assert.deepEqual(whole, { value: JSON.parse(full) });
		const nested = state.readPayload("huge", { path: "nested.n" });
		assert.deepEqual(nested, { scope: "path", value: 7 });
		assert.equal(state.readPayload("huge", { path: "/tail", offset: 0, limit: 4 }).text, "TAIL");
		assert.equal(state.readPayload("huge", { path: "/tail", offset: 0, limit: 4 }).more, true);
		state.acknowledge(new Set([state.pending[0].id]));
		assert.deepEqual(state.readPayload("huge", { path: "tail" }), { scope: "path", value: "TAIL-HUGE" });
	} finally { limits.inlineChars = prior; }
});

test("delivery uses UTF-8 byte limits for the full envelope and payload size", () => {
	const occurrence = { ...event("unicode"), data: "界".repeat(8200), cursor: "hidden", _meta: { hidden: true } };
	const inline = formatDelivery("fixture", "changed", occurrence, Infinity).content;
	const bytes = Buffer.byteLength(inline);
	assert(inline.length < limits.inlineChars);
	assert.equal(formatDelivery("fixture", "changed", occurrence, bytes).content, inline);
	const preview = formatDelivery("fixture", "changed", occurrence);
	assert.equal(formatDelivery("fixture", "changed", occurrence, bytes - 1).content, preview.content);
	assert.match(preview.content, new RegExp(`^<mcp-event server="fixture" name="changed" eventId="unicode" timestamp="" complete="false" size="${Buffer.byteLength(JSON.stringify(occurrence.data))}">\n`));
	assert.equal(preview.payload, JSON.stringify(occurrence.data));
	assert.equal(formatDelivery("fixture", "changed", oversizedEvent("ascii", 21_000)).payload, undefined);
});

test("payload pages budget serialized bytes and preserve escaped and multibyte text across offsets", () => {
	const value = '\n"\\\u0000界😀'.repeat(1050);
	assert(value.length < getChars);
	assert(Buffer.byteLength(JSON.stringify(value)) > getChars);
	const json = JSON.stringify({ value });
	for (const path of [undefined, "/value"]) {
		let offset = 0;
		let collected = "";
		for (;;) {
			const page = readPayload(json, path, offset);
			assert.equal(page.scope, path ? "path" : undefined);
			assert(Buffer.byteLength(JSON.stringify(page)) <= getChars);
			assert.equal(typeof page.text, "string");
			assert.equal(Buffer.from(page.text!).toString("utf8"), page.text);
			collected += page.text;
			if (!page.more) break;
			assert(page.offset! > offset);
			offset = page.offset!;
		}
		assert.equal(collected, path ? value : json);
	}
	const rootString = readPayload(JSON.stringify(value));
	assert.equal(rootString.more, true);
	assert(Buffer.byteLength(JSON.stringify(rootString)) <= getChars);
	assert.deepEqual(readPayload('{"value":"😀終"}', "/value", 0, 1), { scope: "path", text: "😀", more: true, offset: 2 });
	assert.deepEqual(readPayload('{"value":"😀終"}', "/value", 2, 1), { scope: "path", text: "終", offset: 2 });
});

test("payload reads validate pagination and only follow own properties and array indexes", () => {
	const json = '{"nested":{"a/b":{"~key":["zero"]}},"__proto__":{"own":true}}';
	for (const offset of [-1, 0.5, Infinity, NaN]) assert.throws(() => readPayload(json, undefined, offset), /offset must be an integer >= 0/);
	for (const limit of [0, -1, 0.5, Infinity, NaN]) assert.throws(() => readPayload(json, undefined, 0, limit), /limit must be an integer >= 1/);
	assert.deepEqual(readPayload(json, undefined, 0, 1), { text: "{", more: true, offset: 1 });
	assert.deepEqual(readPayload(json, "/nested/a~1b/~0key/0"), { scope: "path", value: "zero" });
	assert.deepEqual(readPayload(json, "/__proto__/own"), { scope: "path", value: true });
	for (const path of ["/toString", "/nested/__proto__", "nested.constructor",
		"/nested/a~1b/~0key/length", "/nested/a~1b/~0key/01", "/nested/a~1b/~0key/-1", "/nested/a~1b/~0key/1"]) {
		assert.throws(() => readPayload(json, path), /is not in this payload/);
	}
});

test("snapshot byte pressure drops oldest acknowledged payloads and preserves pending data", (t) => {
	const { state, path } = setup(t);
	const prior = { ...limits };
	limits.inlineChars = 128;
	limits.fileBytes = 24 * 1024;
	t.after(() => { Object.assign(limits, prior); });
	for (const [id, size] of [["oldest", 8], ["older", 6], ["recent", 2]] as const) {
		const [receipt] = state.accept("k", spec, [oversizedEvent(id, size * 1024)], false);
		state.acknowledge(new Set([receipt.id]));
	}
	const [pending] = state.accept("k", spec, [oversizedEvent("pending", 6 * 1024)], false, "c1");
	const [fresh] = state.accept("k", spec, [oversizedEvent("fresh", 10 * 1024)], false, "c2");
	assert.equal(state.cursor("k"), "c2");
	assert.deepEqual(state.pending, [pending, fresh]);
	assert(Buffer.byteLength(readFileSync(path)) <= limits.fileBytes);
	for (const id of ["oldest", "older"]) {
		assert(state.hasSeen("k", id));
		assert.throws(() => state.readPayload(id), /no stored payload/);
	}
	for (const id of ["recent", "pending", "fresh"]) assert.deepEqual(state.readPayload(id, { path: "id" }), { scope: "path", value: id });
	state.close();
	const reopened = new StateStore(path);
	try {
		assert.deepEqual(reopened.pending, [pending, fresh]);
		assert.deepEqual(reopened.readPayload("pending", { path: "id" }), { scope: "path", value: "pending" });
	} finally { reopened.close(); }
});

test("payload retention follows acknowledgement order even after pending IDs leave the seen window", (t) => {
	const { state } = setup(t);
	const prior = { ...limits };
	limits.inlineChars = 128;
	limits.acknowledgedPayloads = 2;
	t.after(() => { Object.assign(limits, prior); });
	const events = Array.from({ length: limits.seen + 5 }, (_, n) => oversizedEvent(`e${n}`, 300));
	const receipts = state.accept("k", spec, events, false, "c1");
	for (const n of [2, 1, 0]) state.acknowledge(new Set([receipts[n].id]));
	assert.equal(state.hasSeen("k", "e0"), false);
	state.accept("k", spec, [oversizedEvent("new", 300)], false, "c2");
	assert.throws(() => state.readPayload("e2"), /no stored payload/);
	for (const id of ["e0", "e1", "e3", "new"]) assert.deepEqual(state.readPayload(id, { path: "id" }), { scope: "path", value: id });
});

test("identical stored payloads can share an event ID while different JSON stays ambiguous", (t) => {
	const { state } = setup(t);
	const same = oversizedEvent("shared", 25 * 1024);
	state.accept("filter-a", spec, [same], false);
	state.accept("filter-b", spec, [same], false);
	assert.deepEqual(state.readPayload("shared", { path: "id" }), { scope: "path", value: "shared" });
	assert.deepEqual(state.readPayload("shared", { server: spec.server, path: "id" }), { scope: "path", value: "shared" });
	state.accept("other-server", { ...spec, server: "other" }, [oversizedEvent("shared", 26 * 1024)], false);
	assert.throws(() => state.readPayload("shared"), /pass server/);
	assert.throws(() => state.readPayloadWithTotal("shared", { limit: 20 }), /pass server/);
	assert.deepEqual(state.readPayload("shared", { server: "other", path: "id" }), { scope: "path", value: "shared" });
	state.accept("new-endpoint", spec, [oversizedEvent("shared", 27 * 1024)], false);
	assert.throws(() => state.readPayloadWithTotal("shared", { server: spec.server, limit: 20 }), /different stored payloads on server fixture/);
});

test("new deeply nested intents are rejected before they can block later writes", (t) => {
	const { state } = setup(t);
	const depth = 3600;
	const args = JSON.parse('{"next":'.repeat(depth) + '"private value"' + "}".repeat(depth));
	assert.throws(() => state.setIntent("deep", { ...spec, arguments: args }, true), { message: "invalid subscription arguments" });
	state.setIntent("normal", spec, true);
	state.accept("normal", spec, [event("next")], false, "new-cursor");
	assert.deepEqual(state.intents.map((intent) => intent.key), ["normal"]);
	assert.equal(state.cursor("normal"), "new-cursor");
});

test("previously saved deeply nested intents do not block later writes", (t) => {
	const { state, path } = setup(t);
	state.close();
	// Each pair adds two levels, keeping this beyond native stringify's recursive stack on Linux too.
	const depth = 10_000;
	const args = '{"next":['.repeat(depth) + '{"z":0,"a":"leaf\\nvalue"}' + "]}".repeat(depth);
	writeFileSync(path, `{"version":2,"subscriptions":{"deep":{"seen":[],"cursor":null,"active":true,"spec":{"server":"fixture","event":"changed","arguments":${args}}}},"pending":[]}`);
	const reopened = new StateStore(path);
	try {
		const [saved] = reopened.intents;
		reopened.setIntent(saved.key, saved.spec, true);
		reopened.setIntent("normal", spec, true);
		reopened.accept("normal", spec, [event("next")], false, "new-cursor");
		assert.equal(reopened.cursor("normal"), "new-cursor");
		assert.ok(readFileSync(path, "utf8").includes(args));
	} finally { reopened.close(); }

	const reloaded = new StateStore(path);
	try {
		const [saved] = reloaded.intents;
		assert.equal(saved.key, "deep");
		assert.equal(reloaded.cursor("normal"), "new-cursor");
		assert.equal(reloaded.pending.length, 1);
		reloaded.setIntent(saved.key, saved.spec, false);
		reloaded.acknowledge(new Set(reloaded.pending.map((receipt) => receipt.id)));
		assert.deepEqual(reloaded.intents.map((intent) => intent.key), ["normal"]);
		assert.equal(reloaded.pending.length, 0);
	} finally { reloaded.close(); }
});

test("legacy snapshots protect pending payloads and resume acknowledged payload retention", (t) => {
	const { state, path } = setup(t);
	const [acknowledged, pending] = state.accept("k", spec, [oversizedEvent("delivered", 25 * 1024), oversizedEvent("pending", 25 * 1024)], false);
	state.acknowledge(new Set([acknowledged.id]));
	state.close();
	const saved = JSON.parse(readFileSync(path, "utf8"));
	for (const payload of Object.values<{ receiptId?: string }>(saved.payloads)) delete payload.receiptId;
	writeFileSync(path, JSON.stringify(saved));
	const reopened = new StateStore(path);
	const prior = limits.acknowledgedPayloads;
	limits.acknowledgedPayloads = 1;
	try {
		assert.deepEqual(reopened.pending, [pending]);
		assert.deepEqual(reopened.readPayload("delivered", { path: "id" }), { scope: "path", value: "delivered" });
		const [later] = reopened.accept("k", spec, [oversizedEvent("later", 25 * 1024)], false);
		reopened.acknowledge(new Set([later.id]));
		assert.throws(() => reopened.readPayload("delivered"), /no stored payload/);
		assert.deepEqual(reopened.readPayload("pending", { path: "id" }), { scope: "path", value: "pending" });
		assert.deepEqual(reopened.readPayload("later", { path: "id" }), { scope: "path", value: "later" });
	} finally { limits.acknowledgedPayloads = prior; reopened.close(); }
});

test("cursor and all pending data survive restart without queue consumption", (t) => {
	const { state, path } = setup(t);
	const added = state.accept("k", spec, [event("one"), event("two")], true, "c1");
	assert.equal(added.length, 3); assert.equal(state.cursor("k"), "c1");
	state.close();
	const reopened = new StateStore(path);
	try { assert.equal(reopened.pending.length, 3); assert.equal(reopened.accept("k", spec, [event("one")], false, "c1").length, 0); }
	finally { reopened.close(); }
});

test("locks reject concurrent resumes; sessions/configurations use separate identities", (t) => {
	const { state, path, dir } = setup(t);
	assert.throws(() => new StateStore(path), /busy/);
	state.accept(identity({ session: "a", config: 1 }), spec, [event("same")], false, "a1");
	state.accept(identity({ session: "a", config: 2 }), spec, [event("same")], false, "a2");
	const b = new StateStore(join(dir, "other.json"));
	try { b.accept("k", spec, [event("same")], false, "b1"); assert.equal(b.pending.length, 1); }
	finally { b.close(); }
	assert.equal(state.pending.length, 2);
});

test("failed flush preserves retry state and does not expose an uncommitted cursor", (t) => {
	const { state, path } = setup(t);
	mkdirSync(`${path}.tmp`);
	assert.throws(() => state.accept("k", spec, [event("retry")], false, "after"));
	assert.equal(state.cursor("k"), null); assert.equal(state.pending.length, 0);
	rmSync(`${path}.tmp`, { recursive: true }); state.flush();
	assert.equal(state.cursor("k"), "after"); assert.equal(state.pending.length, 1);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).pending.length, 1);
});

test("quota backpressure never evicts accepted pages and cleanup can unblock it", (t) => {
	const { state } = setup(t);
	state.accept("k", spec, [event("accepted")], false, "c1");
	const prior = limits.pending; limits.pending = 1;
	try {
		assert.throws(() => state.accept("k", spec, [event("blocked")], false, "c2"), /quota/);
		assert.equal(state.cursor("k"), "c1"); assert.equal(state.pending[0].content.includes("accepted"), true);
		state.acknowledge(new Set([state.pending[0].id]));
		state.accept("k", spec, [event("blocked")], false, "c2");
		assert.equal(state.cursor("k"), "c2"); assert.equal(state.pending.length, 1);
	} finally { limits.pending = prior; }
});

test("aggregate disk quota admits cleanup but not new input; session slots are bounded", (t) => {
	const { state, path, dir } = setup(t);
	state.accept("k", spec, [{ ...event("large"), data: { text: "x".repeat(2000) } }], false, "c1");
	const bytes = limits.totalBytes, slots = limits.files;
	limits.files = 1;
	try { assert.throws(() => new StateStore(join(dir, "blocked.json")), /slots full/); }
	finally { limits.files = slots; }
	const other = new StateStore(join(dir, "other.json"));
	limits.totalBytes = Buffer.byteLength(readFileSync(path)) + 10;
	try {
		assert.throws(() => other.accept("k", spec, [event("small")], false, "c2"), /disk quota/);
		assert.equal(other.cursor("k"), null);
		state.acknowledge(new Set(state.pending.map((r) => r.id)));
		other.flush(); assert.equal(other.pending.length, 1); assert.equal(other.cursor("k"), "c2");
	} finally { limits.totalBytes = bytes; other.close(); }
});

test("pending dedupe survives the recent-id bound; empty gaps are durable", (t) => {
	const { state } = setup(t);
	state.accept("k", spec, Array.from({ length: 205 }, (_, n) => event(`e${n}`)), false, "c1");
	assert(state.hasSeen("k", "e0"));
	assert.equal(state.accept("k", spec, [event("e0")], false, "c2").length, 0);
	state.accept("k", spec, [], true, "gap"); assert.match(state.pending.at(-1)!.content, /gap="true"/); assert.equal(state.pending.at(-1)!.content.startsWith("<mcp-event "), true);
});

test("Windows durable writes succeed when directory fsync raises EPERM", () => {
	const run = (mode: string) => {
		const result = spawnSync(process.execPath, [join(import.meta.dirname, "directory-fsync-worker.ts"), mode], { encoding: "utf8" });
		assert.equal(result.status, 0, `${result.stderr}${result.stdout}`);
		return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
	};
	const win = run("win32-eperm");
	assert.equal(win.ok, true); assert.equal(win.dirFsyncs, 0); assert(win.fileFsyncs > 0);
	const posix = run("posix");
	assert.equal(posix.ok, true); assert(posix.fileFsyncs > 0);
	if (process.platform !== "win32") assert(posix.dirFsyncs > 0);
});

test("receipt fsync uses a writable transcript handle so Windows FlushFileBuffers can run", (t) => {
	const { state, dir } = setup(t);
	state.accept("k", spec, [event("one")], false, "c1");
	const receipt = state.pending[0], transcript = join(dir, "session.jsonl");
	writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "s" })}\n${JSON.stringify({ type: "custom_message", customType: "mcp-event", details: { receiptId: receipt.id }, content: receipt.content })}\n`);
	assert.deepEqual([...persistedReceipts(transcript, "s", state.pending)], [receipt.id]);
	if (process.platform === "win32") {
		const fd = openSync(transcript, "r");
		try { assert.throws(() => fsyncSync(fd), (err: NodeJS.ErrnoException) => err.code === "EPERM"); }
		finally { closeSync(fd); }
	}
});

test("receipt scan accepts a matching entry from a read-only POSIX transcript", { skip: process.platform === "win32" }, (t) => {
	const { state, dir } = setup(t);
	state.accept("k", spec, [event("one")], false, "c1");
	const receipt = state.pending[0], transcript = join(dir, "session.jsonl");
	const entry = { type: "custom_message", customType: "mcp-event", details: { receiptId: receipt.id }, content: receipt.content };
	writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "s" })}\n${JSON.stringify(entry)}\n`);
	chmodSync(transcript, 0o444);
	assert.deepEqual([...persistedReceipts(transcript, "s", state.pending)], [receipt.id]);
});

test("receipt requires exact complete disk entry, matching session, and not just message_end", (t) => {
	const { state, dir } = setup(t);
	state.accept("k", spec, [event("one")], false, "c1");
	const receipt = state.pending[0], transcript = join(dir, "session.jsonl");
	const entry = { type: "custom_message", customType: "mcp-event", details: { receiptId: receipt.id }, content: receipt.content };
	writeFileSync(transcript, JSON.stringify({ type: "session", id: "s" }) + "\n");
	assert.equal(persistedReceipts(transcript, "s", state.pending).size, 0);
	appendFileSync(transcript, JSON.stringify({ ...entry, content: "changed" }) + "\n");
	assert.equal(persistedReceipts(transcript, "s", state.pending).size, 0);
	appendFileSync(transcript, JSON.stringify(entry));
	assert.equal(persistedReceipts(transcript, "s", state.pending).size, 0);
	appendFileSync(transcript, "\n");
	assert.deepEqual([...persistedReceipts(transcript, "s", state.pending)], [receipt.id]);
	assert.throws(() => persistedReceipts(transcript, "other", state.pending), /identity/);
});

test("corrupt state fails closed instead of discarding replay knowledge", (t) => {
	const { state, path } = setup(t); state.close(); writeFileSync(path, "not JSON");
	assert.throws(() => new StateStore(path)); assert.equal(readFileSync(path, "utf8"), "not JSON");
});

const snapshot = (subscriptions: object, pending: object[] = []) => JSON.stringify({ version: 2, subscriptions, pending });
const lockFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".lock") || f.endsWith("-journal"));

test("close removes the lock and empty state; kept state needs pending, runtime intent or config cursor", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pme-close-"));
	t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
	const run = (name: string, fn: (s: StateStore) => void) => { const s = new StateStore(join(dir, `${name}.json`)); fn(s); s.close(); return existsSync(join(dir, `${name}.json`)); };
	assert.equal(run("untouched", () => {}), false);
	assert.equal(run("unsubscribed", (s) => { s.setIntent("k", spec, true, "runtime"); s.accept("k", spec, [], false, "c1"); s.setIntent("k", spec, false); }), false);
	assert.equal(run("config-no-cursor", (s) => s.setIntent("k", spec, true, "config")), false);
	assert.equal(run("config-cursor", (s) => { s.setIntent("k", spec, true, "config"); s.accept("k", spec, [], false, "c1"); }), true);
	assert.equal(run("runtime", (s) => s.setIntent("k", spec, true, "runtime")), true);
	assert.equal(run("pending", (s) => { s.accept("k", spec, [event("one")], false, "c1"); }), true);
	assert.deepEqual(lockFiles(dir), []);
	const reopened = new StateStore(join(dir, "runtime.json"));
	try { assert.deepEqual(reopened.intents.map((i) => i.source), ["runtime"]); reopened.setIntent("k", spec, true, "config"); assert.equal(reopened.intents[0].source, "runtime"); }
	finally { reopened.close(); }
});

test("stale lock cleanup spares a live owner", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pme-stale-"));
	const live = new StateStore(join(dir, "live.json"));
	t.after(() => { live.close(); try { rmSync(dir, { recursive: true, force: true }); } catch {} });
	for (const name of ["old-1", "old-2", "old-3"]) { const db = new DatabaseSync(join(dir, `${name}.json.lock`)); db.exec("BEGIN EXCLUSIVE"); db.close(); }
	writeFileSync(join(dir, "old-3.json.lock-journal"), ""); writeFileSync(join(dir, "gone.json.lock-journal"), "");
	assert.equal(cleanStaleLocks(dir), 3);
	assert.deepEqual(lockFiles(dir), ["live.json.lock", "live.json.lock-journal"]);
	assert.throws(() => new StateStore(join(dir, "live.json")), /busy/);
});

test("slot sweep evicts oldest cursor-only state, never pending or runtime intents", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pme-slots-"));
	t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
	const entry = (source: string, cursor: string | null) => ({ k: { cursor, seen: [], spec, active: true, source } });
	writeFileSync(join(dir, "pending.json"), snapshot({}, [{ id: "p", key: "k", server: "fixture", event: "changed", content: "page" }]));
	writeFileSync(join(dir, "runtime.json"), snapshot(entry("runtime", "c")));
	writeFileSync(join(dir, "old-cursor.json"), snapshot(entry("config", "c")));
	writeFileSync(join(dir, "new-cursor.json"), snapshot(entry("config", "c")));
	writeFileSync(join(dir, "empty.json"), snapshot({}));
	const db = new DatabaseSync(join(dir, "leftover.json.lock")); db.exec("BEGIN EXCLUSIVE"); db.close();
	utimesSync(join(dir, "old-cursor.json"), 1, 1);
	const files = limits.files, free = limits.freeAfterSweep;
	limits.files = 4; limits.freeAfterSweep = 1;
	try {
		const admitted = new StateStore(join(dir, "new.json"));
		admitted.close();
		assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".json")).sort(), ["new-cursor.json", "pending.json", "runtime.json"]);
		assert.deepEqual(admitted.evicted, ["old-cursor"]);
		assert.deepEqual(lockFiles(dir), []);
		limits.files = 2;
		assert.throws(() => new StateStore(join(dir, "refused.json")), /slots full: 2 sessions/);
		assert(existsSync(join(dir, "pending.json")) && existsSync(join(dir, "runtime.json")));
		assert.deepEqual(lockFiles(dir), []);
	} finally { limits.files = files; limits.freeAfterSweep = free; }
});

test("payload-only state survives close and reopen and is evictable when slots fill", (t) => {
	const { state, path, dir } = setup(t);
	const [receipt] = state.accept("k", spec, [oversizedEvent("delivered", 25 * 1024)], false);
	state.acknowledge(new Set([receipt.id]));
	state.close();
	assert(existsSync(path));
	const reopened = new StateStore(path);
	try {
		assert.deepEqual(reopened.pending, []);
		assert.deepEqual(reopened.intents, []);
		assert.deepEqual(reopened.readPayload("delivered", { path: "id" }), { scope: "path", value: "delivered" });
	} finally { reopened.close(); }

	const prior = limits.files;
	limits.files = 1;
	try {
		const admitted = new StateStore(join(dir, "new.json"));
		admitted.close();
		assert.deepEqual(admitted.evicted, ["state"]);
		assert.equal(existsSync(path), false);
	} finally { limits.files = prior; }
});

test("summarize shows top-level fields on one line", async () => {
	const { summarize, collapsedSummary, expandedEventText, colorExpandedLine, getCallLabel, getResultSummary } = await import("../src/index.ts");
	const { stripTerminalSequences } = await import("@earendil-works/pi-tui");
	const paint = { fg: (_token: string, text: string) => `\x1b[31m${text}\x1b[0m` };
	assert.equal(summarize({ from: "fixture/ci", text: "build\nfailed", n: 2 }, 200), "from: fixture/ci · text: build\\u000afailed · n: 2");
	assert.equal(summarize({ text: "x".repeat(50) }, 20).length, 20);
	const whole = `<mcp-event server="ci" name="run.finished" eventId="1" timestamp="">\n{"summary":"ok"}\n</mcp-event>`;
	assert.equal(collapsedSummary(whole), "summary: ok");
	const preview = `<mcp-event server="ci" name="run.finished" eventId="2" timestamp="" complete="false" size="32773">\n{"repo":"pratikgajjar/pi-mcp-events","summary":"3 of 412 tests failed","failures":"[3 items]"}\n… mcp_events_get for more\n</mcp-event>`;
	assert.match(collapsedSummary(preview), /^preview · 32 KB · incomplete · repo: pratikgajjar\/pi-mcp-events/);
	assert.equal(collapsedSummary(preview).includes("\n"), false);
	assert.equal(expandedEventText(preview), preview);
	assert.equal(expandedEventText("x".repeat(4010)), `${"x".repeat(4000)}…`);
	assert.equal(expandedEventText("x\x1by", 2), "x…");
	const open = `<mcp-event server="ci" name="run.finished" eventId="run-418" timestamp="t" complete="false" size="32773">`;
	assert.equal(stripTerminalSequences(colorExpandedLine(open, paint)), open);
	assert.equal(stripTerminalSequences(colorExpandedLine("</mcp-event>", paint)), "</mcp-event>");
	assert.equal(stripTerminalSequences(colorExpandedLine("… mcp_events_get for more", paint)), "… mcp_events_get for more");
	assert.notEqual(colorExpandedLine(open, paint), open);
	assert.equal(getCallLabel({ eventId: "run-418", path: "failures" }), "run-418 · failures");
	assert.equal(getResultSummary({ value: ["😀", "界"] }), "↳ 2 items · 14 B");
	assert.equal(getResultSummary({ text: "😀", more: true }, 7), "↳ 4 B of 7 B · more");
	assert.equal(getResultSummary({ text: "x".repeat(8192), more: true }, 32773), "↳ 8.0 KB of 32 KB · more");
});

test("message renderer escapes terminal controls before coloring collapsed and expanded events", async () => {
	const { default: extension } = await import("../src/index.ts");
	const { stripTerminalSequences } = await import("@earendil-works/pi-tui");
	type Renderer = Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
	let renderer: Renderer | undefined;
	extension({
		on() {}, registerTool() {}, registerCommand() {},
		registerMessageRenderer(_type: string, render: Renderer) { renderer = render; },
	} as unknown as ExtensionAPI);
	assert(renderer);
	const theme = {
		fg: (_token: string, text: string) => `\x1b[31m${text}\x1b[0m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	} as Parameters<Renderer>[2];
	const server = "fixture\x07";
	const name = "changed\n\r\t";
	const content = formatDelivery(server, name, {
		eventId: "id\x1b[2J",
		name,
		data: { "key\x1b[2J": "value\x00\x07\x7f\x80\x9b\x9f", tail: "x".repeat(4100) },
	}).content;
	const message = { role: "custom" as const, customType: "mcp-event", content, display: true, timestamp: 0,
		details: { server, event: name, mode: "push" } };
	const render = (expanded: boolean) => {
		const options = { expanded, outputPad: 0 } as Parameters<Renderer>[1];
		const lines = renderer!(message, options, theme)!.render(5000);
		assert(lines.some((line) => line.includes("\x1b[31m")));
		assert(lines.every((line) => !line.includes("\x1b[2J")));
		const visible = lines.map((line) => stripTerminalSequences(line).trimEnd());
		for (const line of visible) assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]/);
		assert.match(visible[0], /fixture\\u0007 · changed\\u000a\\u000d\\u0009/);
		return visible.slice(1).map((line) => line.slice(2));
	};
	const collapsed = render(false);
	assert.equal(collapsed.length, 1);
	assert.match(collapsed[0], /^key\\u001b\[2J: value\\u0000\\u0007\\u007f\\u0080\\u009b\\u009f/);
	const escaped = content
		.replace("fixture\x07", "fixture\\u0007")
		.replace("changed\n\r\t", "changed\\u000a\\u000d\\u0009")
		.replace("id\x1b", "id\\u001b")
		.replace("\x7f\x80\x9b\x9f", "\\u007f\\u0080\\u009b\\u009f");
	assert.equal(render(true).join("\n"), `${escaped.slice(0, 4000)}…`);
});
