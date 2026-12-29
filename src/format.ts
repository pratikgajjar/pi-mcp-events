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

export function formatSize(chars: number): string {
	if (chars < 1024) return `${chars} B`;
	const kb = chars / 1024;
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
			else if (typeof value === "string") shape[key] = value.length <= 80 ? value : `… (${formatSize(value.length)})`;
			else if (Array.isArray(value)) shape[key] = `[${value.length} items]`;
			else {
				const size = (JSON.stringify(value) ?? "").length;
				shape[key] = size <= 80 ? value : `… (${formatSize(size)})`;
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
	if (full.length <= limit) return { content: full };
	return {
		content: `${openTag(server, event, e, ` complete="false" size="${payload.length}"`)}\n${shapePreview(e.data)}\n${previewHint}\n</mcp-event>`,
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
	let value: unknown = JSON.parse(json);
	if (path) {
		const parts = path.startsWith("/") ? path.slice(1).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~")) : path.split(".").filter(Boolean);
		for (const part of parts) {
			if (value == null || typeof value !== "object") throw new Error(`path ${path} is not in this payload`);
			value = (value as Record<string, unknown>)[part];
		}
		if (value === undefined) throw new Error(`path ${path} is not in this payload`);
	}
	const start = Math.max(0, offset);
	const cap = Math.min(getChars, Math.max(0, limit));
	const sliced = start > 0 || (typeof value === "string" ? value.length : safeJson(value).length) > cap;
	if (!sliced) return path ? { scope: "path", value } : { value };
	const text = typeof value === "string" && path ? value : safeJson(value);
	const slice = text.slice(start, start + cap);
	const next = start + slice.length;
	return {
		...(path ? { scope: "path" as const } : {}),
		text: slice,
		...(next < text.length ? { more: true as const, offset: next } : start > 0 ? { offset: start } : {}),
	};
}
