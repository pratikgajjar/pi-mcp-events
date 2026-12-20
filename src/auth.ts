// Pi's own MCP OAuth sign-in, reused: the token pi stored for a server in
// <agentDir>/mcp-auth.json, refreshed the way pi refreshes it, under pi's
// locks, so this extension and pi never spend one refresh token twice.
// It never starts a browser flow: signing in stays pi's (/mcp, pi mcp login).
//
// Pi exports none of this to extensions, so the formats below follow
// pi-coding-agent's extensions/mcp/oauth.ts and pi-mcp's oauth/ module.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Access tokens this close to expiry are refreshed before they are sent (pi's REFRESH_SKEW_MS). */
const REFRESH_SKEW_MS = 30_000;
/** Pi's first-party Client ID Metadata Document, its client id when no client was registered. */
const PI_CLIENT_ID = "https://pi.dev/oauth/client.json";

export const timing = { lockStaleMs: 20_000, lockWaitMs: 25_000, lockRetryMs: 100, fileStaleMs: 10_000, requestMs: 10_000 };

interface Tokens {
	access_token: string;
	token_type?: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
}

interface State {
	tokens?: Tokens;
	tokensExpireAt?: number;
	clientInformation?: { client_id?: string; client_secret?: string };
	discovery?: {
		authorizationServerUrl?: string;
		authorizationServerMetadata?: { token_endpoint?: string; token_endpoint_auth_methods_supported?: string[] };
		resourceMetadata?: { resource?: string };
	};
}

/** Pi's MCP namespace for a server name (pi-mcp's mcpNamespace). */
export const mcpNamespace = (name: string) => `mcp__${name.replace(/-/g, "_")}`;

export const signInHint = (name: string) => `needs sign-in: run /mcp in pi (or pi mcp login ${name})`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * proper-lockfile's layout, which pi uses: a `<file>.lock` directory whose
 * mtime its holder renews; one older than `staleMs` was left by a dead holder.
 */
async function withDirLock<T>(file: string, staleMs: number, waitMs: number, fn: () => Promise<T> | T): Promise<T> {
	const dir = `${file}.lock`;
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			mkdirSync(dir);
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			try {
				if (Date.now() - statSync(dir).mtimeMs > staleMs) {
					rmdirSync(dir);
					continue;
				}
			} catch {
				continue; // released meanwhile
			}
			if (Date.now() >= deadline) throw new Error(`${dir} is held by another process`);
			await sleep(timing.lockRetryMs);
		}
	}
	const renew = setInterval(() => { try { utimesSync(dir, new Date(), new Date()); } catch { /* lost: at worst two writers overlap */ } }, staleMs / 2);
	renew.unref();
	try {
		return await fn();
	} finally {
		clearInterval(renew);
		try { rmdirSync(dir); } catch { /* already gone */ }
	}
}

/** Pi's credential store, read-mostly: one server's entry. */
export class PiOAuth {
	readonly name: string;
	readonly url: string;
	private readonly file: string;
	private readonly lockDir: string;
	private readonly key: string;
	private readonly legacyKey: string;
	private readonly fetchImpl: typeof fetch;
	private refreshing?: Promise<string | undefined>;

	constructor(agentDir: string, name: string, url: string, fetchImpl: typeof fetch = fetch) {
		this.name = name;
		this.url = url;
		this.file = join(agentDir, "mcp-auth.json");
		this.lockDir = agentDir;
		this.legacyKey = String(new URL(url));
		this.key = `${mcpNamespace(name)}|${this.legacyKey}`;
		this.fetchImpl = fetchImpl;
	}

	private states(): Record<string, State> {
		try {
			const value = JSON.parse(readFileSync(this.file, "utf8"));
			return value && typeof value === "object" && !Array.isArray(value) ? value : {};
		} catch {
			return {};
		}
	}

	/** The entry pi uses for this server; the legacy URL-only entry when pi has not taken it over yet. */
	private load(): State | undefined {
		const states = this.states();
		return states[this.key] ?? states[this.legacyKey];
	}

	/** The access token to send, refreshed first when it is about to expire. */
	async token(): Promise<string | undefined> {
		await this.refreshing?.catch(() => undefined);
		const state = this.load();
		const token = state?.tokens?.access_token;
		const expired = state?.tokensExpireAt !== undefined && state.tokensExpireAt - REFRESH_SKEW_MS <= Date.now();
		if (!expired || !state?.tokens?.refresh_token) return token;
		// A failed refresh sends the old token: the server's 401 decides.
		return (await this.refresh(token).catch(() => undefined)) ?? token;
	}

	/** After a 401 on `stale`: a newer token pi stored, or a refreshed one; undefined when pi must sign in again. */
	unauthorized(stale: string | undefined): Promise<string | undefined> {
		return this.refresh(stale).catch(() => undefined);
	}

	private refresh(stale: string | undefined): Promise<string | undefined> {
		this.refreshing ??= this.refreshLocked(stale).finally(() => { this.refreshing = undefined; });
		return this.refreshing;
	}

	private refreshLocked(stale: string | undefined): Promise<string | undefined> {
		mkdirSync(this.lockDir, { recursive: true, mode: 0o700 });
		const hash = createHash("sha256").update(this.key).digest("hex").slice(0, 16);
		return withDirLock(join(this.lockDir, `mcp-auth-refresh-${hash}`), timing.lockStaleMs, timing.lockWaitMs, async () => {
			const state = this.load();
			const current = state?.tokens?.access_token;
			// Pi refreshed or signed in meanwhile: use its token, keep the refresh token unspent.
			if (current && current !== stale) return current;
			const refreshToken = state?.tokens?.refresh_token;
			const discovery = state?.discovery;
			if (!refreshToken || !discovery?.authorizationServerUrl && !discovery?.authorizationServerMetadata?.token_endpoint) return undefined;
			const endpoint = new URL(discovery.authorizationServerMetadata?.token_endpoint ?? new URL("/token", discovery.authorizationServerUrl));
			if (endpoint.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) return undefined;
			const params = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken });
			const resource = discovery.resourceMetadata?.resource;
			if (resource) params.set("resource", resource);
			const headers = new Headers({ Accept: "application/json", "content-type": "application/x-www-form-urlencoded" });
			const client = state?.clientInformation;
			const methods = discovery.authorizationServerMetadata?.token_endpoint_auth_methods_supported ?? [];
			if (client?.client_secret && (methods.length === 0 || methods.includes("client_secret_basic"))) {
				headers.set("authorization", `Basic ${Buffer.from(`${encodeURIComponent(client.client_id ?? "")}:${encodeURIComponent(client.client_secret)}`).toString("base64")}`);
			} else {
				params.set("client_id", client?.client_id ?? PI_CLIENT_ID);
				if (client?.client_secret) params.set("client_secret", client.client_secret);
			}
			// Not cancelled once sent: the server may rotate the refresh token, so its answer must be saved.
			const res = await this.fetchImpl(endpoint, { method: "POST", headers, body: params, signal: AbortSignal.timeout(timing.requestMs) });
			const value = await res.json().catch(() => undefined) as Partial<Tokens> & { error?: string } | undefined;
			if (!res.ok || !value || value.error || typeof value.access_token !== "string") return undefined;
			const tokens: Tokens = { refresh_token: refreshToken, ...value } as Tokens;
			this.save(tokens);
			return tokens.access_token;
		});
	}

	/** Write the refreshed tokens into pi's entry, under pi's file lock, touching nothing else. */
	private save(tokens: Tokens): void {
		let path = this.file;
		try { path = realpathSync(this.file); } catch { /* not there yet */ }
		const write = () => {
			const states = this.states();
			const key = states[this.key] || !states[this.legacyKey] ? this.key : this.legacyKey;
			const next: State = { ...states[key], tokens };
			if (tokens.expires_in === undefined) delete next.tokensExpireAt;
			else next.tokensExpireAt = Date.now() + tokens.expires_in * 1000;
			states[key] = next;
			writeFileSync(this.file, `${JSON.stringify(states, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		};
		// Pi's lock on this file is held for a synchronous read-modify-write: wait briefly, as pi does.
		const dir = `${path}.lock`;
		const deadline = Date.now() + 2000;
		for (;;) {
			try {
				mkdirSync(dir);
				break;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				try {
					if (Date.now() - statSync(dir).mtimeMs > timing.fileStaleMs) { rmdirSync(dir); continue; }
				} catch { continue; }
				if (Date.now() >= deadline) throw new Error(`${dir} is held by another process`);
				const until = Date.now() + 20;
				while (Date.now() < until) { /* pi's own synchronous retry */ }
			}
		}
		try { write(); } finally { try { rmdirSync(dir); } catch { /* gone */ } }
	}
}
