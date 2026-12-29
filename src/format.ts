// Complete model-visible data. The TUI may summarize; model content must not omit tails.
import type { EventOccurrence } from "./subscription.ts";

/**
 * Inline a whole event up to 24 KiB. Typical SEP-3415 payloads (ids, sender, subject)
 * stay whole; a burst of larger events cannot fill the context as fast as a 64-100 KiB cap.
 * limits.inlineChars can raise or lower this.
 */
export const inlineChars = 24 * 1024;
export const previewChars = 512;
export const getChars = 8 * 1024;

function safeJson(value: unknown): string { return (JSON.stringify(value ?? null) ?? "null").replace(/</g, "\\u003c"); }
function attr(value: string): string { return value.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`); }
const openTag = (server: string, event: string, e: EventOccurrence, extra = "") =>
	`<mcp-event server="${attr(server)}" name="${attr(e.name ?? event)}" eventId="${attr(e.eventId)}" timestamp="${attr(e.timestamp ?? "")}"${extra}>`;

export function formatEvents(server: string, event: string, events: EventOccurrence[], gap: boolean): string {
	return [
		...(gap ? [`<mcp-event server="${attr(server)}" name="${attr(event)}" gap="true">\nnull\n</mcp-event>`] : []),
		...events.map((e) => `${openTag(server, event, e)}\n${safeJson(e.data)}\n</mcp-event>`),
	].join("\n");
}

export interface DeliveryPage { content: string; payload?: string }

/** One durable page per event. Oversized payloads stay on disk; the page says the body is incomplete. */
export function formatDelivery(server: string, event: string, e: EventOccurrence, limit = inlineChars): DeliveryPage {
	const payload = safeJson(e.data);
	const full = `${openTag(server, event, e)}\n${payload}\n</mcp-event>`;
	if (full.length <= limit) return { content: full };
	const preview = payload.slice(0, previewChars);
	return {
		content: `${openTag(server, event, e, ` complete="false" size="${payload.length}"`)}\n${safeJson({ complete: false, size: payload.length, notice: "Incomplete preview. Call mcp_events_get with this eventId until more is false.", preview })}\n</mcp-event>`,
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
	eventId: string; scope: "full" | "path"; path?: string; payloadSize: number; size: number;
	offset: number; limit: number; remaining: number; more: boolean; complete: boolean; text: string; notice?: string;
}

export function readPayload(eventId: string, json: string, path?: string, offset = 0, limit = getChars): PayloadPage {
	let value: unknown = JSON.parse(json);
	if (path) {
		const parts = path.startsWith("/") ? path.slice(1).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~")) : path.split(".").filter(Boolean);
		for (const part of parts) {
			if (value == null || typeof value !== "object") throw new Error(`path ${path} is not in this payload`);
			value = (value as Record<string, unknown>)[part];
		}
		if (value === undefined) throw new Error(`path ${path} is not in this payload`);
	}
	const text = typeof value === "string" && path ? value : (JSON.stringify(value) ?? "null");
	const start = Math.max(0, offset);
	const cap = Math.min(getChars, Math.max(0, limit));
	const slice = text.slice(start, start + cap);
	const remaining = Math.max(0, text.length - start - slice.length);
	const more = remaining > 0;
	const scope = path ? "path" : "full";
	const complete = scope === "full" && !more && start === 0;
	const notice = path
		? `Path read, not the full payload.${more ? ` ${remaining} characters remain.` : ""}`
		: more ? `Incomplete page. ${remaining} characters remain. Call mcp_events_get again with offset ${start + slice.length}.`
		: start > 0 ? "Slice read, not the full payload." : undefined;
	return {
		eventId, scope, ...(path ? { path } : {}), payloadSize: json.length, size: text.length,
		offset: start, limit: cap, remaining, more, complete, text: slice, ...(notice ? { notice } : {}),
	};
}
