// Complete model-visible data. The TUI may summarize; model content must not omit tails.
import type { EventOccurrence } from "./subscription.ts";

/**
 * Inline a whole event up to 24 KiB. Typical SEP-3415 payloads (ids, sender, subject)
 * stay whole; a burst of larger events cannot fill the context as fast as a 64-100 KiB cap.
 * limits.inlineChars can raise or lower this.
 */
export const inlineChars = 24 * 1024;
export const previewChars = 400;
export const getChars = 8 * 1024;
export const previewHint = "… mcp_events_get for more";

function safeJson(value: unknown): string { return (JSON.stringify(value ?? null) ?? "null").replace(/</g, "\\u003c"); }
function attr(value: string): string { return value.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`); }
const openTag = (server: string, event: string, e: EventOccurrence, extra = "") =>
	`<mcp-event server="${attr(server)}" name="${attr(e.name ?? event)}" eventId="${attr(e.eventId)}" timestamp="${attr(e.timestamp ?? "")}"${extra}>`;

export function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const kb = bytes / 1024;
	return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
}

/** Top-level shape only: scalars that fit, and a count or size for large arrays and objects. */
export function shapePreview(data: unknown, budget = previewChars): string {
	if (data == null || typeof data !== "object") {
		const text = safeJson(data);
		return text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 1))}…`;
	}
	const shape: Record<string, unknown> = Array.isArray(data) ? { items: `[${data.length} items]` } : {};
	if (!Array.isArray(data)) {
		for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
			if (value == null || typeof value === "number" || typeof value === "boolean") shape[key] = value;
			else if (typeof value === "string") shape[key] = value.length <= 80 ? value : `… (${formatSize(Buffer.byteLength(value))})`;
			else if (Array.isArray(value)) shape[key] = `[${value.length} items]`;
			else {
				const json = JSON.stringify(value) ?? "";
				shape[key] = json.length <= 80 ? value : `… (${formatSize(Buffer.byteLength(json))})`;
			}
			if (safeJson(shape).length > budget) { delete shape[key]; break; }
		}
	}
	const text = safeJson(shape);
	return text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 1))}…`;
}

export function formatEvents(server: string, event: string, events: EventOccurrence[], gap: boolean): string {
	return [
		...(gap ? [`<mcp-event server="${attr(server)}" name="${attr(event)}" gap="true">\nnull\n</mcp-event>`] : []),
		...events.map((e) => `${openTag(server, event, e)}\n${safeJson(e.data)}\n</mcp-event>`),
	].join("\n");
}

export interface DeliveryPage { content: string; payload?: string }

/** One durable page per event. Oversized payloads stay on disk; the page shows only the top-level shape. */
export function formatDelivery(server: string, event: string, e: EventOccurrence, limit = inlineChars): DeliveryPage {
	const payload = safeJson(e.data);
	const full = `${openTag(server, event, e)}\n${payload}\n</mcp-event>`;
	if (Buffer.byteLength(full) <= limit) return { content: full };
	return {
		content: `${openTag(server, event, e, ` complete="false" size="${Buffer.byteLength(payload)}"`)}\n${shapePreview(e.data)}\n${previewHint}\n</mcp-event>`,
		payload,
	};
}

/** Each page is independently durable. An incomplete page is finished later with mcp_events_get. */
export function formatPages(server: string, event: string, events: EventOccurrence[], gap: boolean): string[] {
	const pages: string[] = [];
	if (gap) pages.push(formatEvents(server, event, [], true));
	for (const e of events) pages.push(formatDelivery(server, event, e).content);
	return pages;
}

export interface PayloadPage {
	scope?: "path";
	value?: unknown;
	text?: string;
	more?: true;
	offset?: number;
}

export function selectedText(json: string, path?: string): string {
	let value: unknown = JSON.parse(json);
	if (path) {
		const parts = path.startsWith("/") ? path.slice(1).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~")) : path.split(".").filter(Boolean);
		for (const part of parts) {
			if (value == null || typeof value !== "object") throw new Error(`path ${path} is not in this payload`);
			value = (value as Record<string, unknown>)[part];
		}
		if (value === undefined) throw new Error(`path ${path} is not in this payload`);
	}
	return typeof value === "string" && path ? value : safeJson(value);
}

export function readPayload(json: string, path?: string, offset = 0, limit = getChars): PayloadPage {
	if (!Number.isInteger(offset) || offset < 0) throw new Error("offset must be an integer >= 0");
	if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be an integer >= 1");

	let value: unknown = JSON.parse(json);
	if (path) {
		const parts = path.startsWith("/") ? path.slice(1).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~")) : path.split(".").filter(Boolean);
		for (const part of parts) {
			if (value == null || typeof value !== "object" || !Object.hasOwn(value, part)
				|| (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(part))) {
				throw new Error(`path ${path} is not in this payload`);
			}
			value = (value as Record<string, unknown>)[part];
		}
	}

	const scope = path ? { scope: "path" as const } : {};
	const whole = { ...scope, value };
	if (offset === 0 && Buffer.byteLength(JSON.stringify(value)) <= limit
		&& Buffer.byteLength(JSON.stringify(whole)) <= getChars) return whole;

	const text = typeof value === "string" && path ? value : safeJson(value);
	// Leave room for the JSON wrapper and continuation. Offsets are UTF-16 indexes into text.
	const overhead = Buffer.byteLength(JSON.stringify({ ...scope, text: "", more: true, offset: text.length }));
	let encodedRemaining = getChars - overhead;
	let next = offset;
	for (let chars = 0; chars < limit && next < text.length; chars++) {
		const char = String.fromCodePoint(text.codePointAt(next)!);
		encodedRemaining -= Buffer.byteLength(JSON.stringify(char)) - 2; // Exclude the surrounding quotes.
		if (encodedRemaining < 0) break;
		next += char.length;
	}
	return {
		...scope,
		text: text.slice(offset, next),
		...(next < text.length ? { more: true as const, offset: next } : offset > 0 ? { offset } : {}),
	};
}
