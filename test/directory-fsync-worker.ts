// Child process: mock directory fsync so the parent test runner is not patched.
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2];
const origFsync = fs.fsyncSync;
let dirFsyncs = 0, fileFsyncs = 0;
fs.fsyncSync = (fd) => {
	if (fs.fstatSync(fd).isDirectory()) {
		dirFsyncs++;
		if (mode === "win32-eperm") {
			const err = Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" });
			throw err;
		}
	} else fileFsyncs++;
	return origFsync(fd);
};
syncBuiltinESMExports();
if (mode === "win32-eperm") Object.defineProperty(process, "platform", { value: "win32" });

const { StateStore, syncDirectory } = await import("../src/state.ts");
const { persistedReceipts } = await import("../src/receipt.ts");
const spec = { server: "fixture", event: "changed", arguments: {} };
const dir = mkdtempSync(join(tmpdir(), "pme-dirsync-"));
try {
	const path = join(dir, "state.json");
	const state = new StateStore(path);
	try {
		state.accept("k", spec, [{ eventId: "one", name: "changed", data: { id: "one" } }], false, "c1");
		const receipt = state.pending[0];
		const transcript = join(dir, "session.jsonl");
		writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "s" })}\n${JSON.stringify({ type: "custom_message", customType: "mcp-event", details: { receiptId: receipt.id }, content: receipt.content })}\n`);
		const found = persistedReceipts(transcript, "s", state.pending);
		if (found.size !== 1) throw new Error("receipt not persisted");
		state.acknowledge(found);
	} finally { state.close(); }
	syncDirectory(dir);
	process.stdout.write(`${JSON.stringify({ ok: true, dirFsyncs, fileFsyncs })}\n`);
} catch (err) {
	process.stdout.write(`${JSON.stringify({ ok: false, dirFsyncs, fileFsyncs, error: String(err), code: (err as NodeJS.ErrnoException).code })}\n`);
	process.exitCode = 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
