// Child process: mock directory fsync so the parent test runner is not patched.
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.argv[2];
const origOpen = fs.openSync;
const origClose = fs.closeSync;
const origFsync = fs.fsyncSync;
const fdFlags = new Map<number, string | number>();
let dirFsyncs = 0, fileFsyncs = 0;
const eperm = () => Object.assign(new Error("EPERM: operation not permitted, fsync"), { code: "EPERM" });
const readOnly = (flags: string | number | undefined) => flags === "r" || flags === fs.constants.O_RDONLY;
fs.openSync = ((path, flags, modeArg) => {
	const fd = origOpen(path, flags as never, modeArg as never);
	fdFlags.set(fd, flags as string | number);
	return fd;
}) as typeof fs.openSync;
fs.closeSync = ((fd) => { fdFlags.delete(fd); return origClose(fd); }) as typeof fs.closeSync;
fs.fsyncSync = (fd) => {
	if (fs.fstatSync(fd).isDirectory()) {
		dirFsyncs++;
		if (mode === "win32-eperm") throw eperm();
	} else {
		fileFsyncs++;
		// Windows FlushFileBuffers requires GENERIC_WRITE; a read-only file handle raises EPERM.
		if (mode === "win32-eperm" && readOnly(fdFlags.get(fd))) throw eperm();
	}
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
