// Complete model-visible data. The TUI may summarize; model content must not omit tails.
import type { EventOccurrence } from "./subscription.ts";
const PAGE_CHARS = 8000;
function safeJson(value: unknown): string { return (JSON.stringify(value ?? null) ?? "null").replace(/</g, "\\u003c"); }
function attr(value: string): string { return value.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`); }
const eventTag = (server: string, event: string, e: EventOccurrence) =>
	`<mcp-event server="${attr(server)}" name="${attr(e.name ?? event)}" eventId="${attr(e.eventId)}" timestamp="${attr(e.timestamp ?? "")}">\n${safeJson(e.data)}\n</mcp-event>`;

export function formatEvents(server: string, event: string, events: EventOccurrence[], gap: boolean): string {
	return [
		...(gap ? [`<mcp-event server="${attr(server)}" name="${attr(event)}" gap="true">\nnull\n</mcp-event>`] : []),
		...events.map((e) => eventTag(server, event, e)),
	].join("\n");
}
/** Each page is independently durable. Concatenating decoded fragments recovers the full event JSON. */
export function formatPages(server: string, event: string, events: EventOccurrence[], gap: boolean): string[] {
	const pages: string[] = [];
	if (gap) pages.push(formatEvents(server, event, [], true));
	for (const e of events) {
		const json = safeJson(e);
		if (json.length <= PAGE_CHARS) { pages.push(formatEvents(server, event, [e], false)); continue; }
		const count = Math.ceil(json.length / PAGE_CHARS);
		for (let i = 0; i < count; i++) {
			pages.push([
				`<mcp-event-fragment server="${attr(server)}" name="${attr(event)}" eventId="${attr(e.eventId)}" part="${i + 1}" parts="${count}">`,
				safeJson(json.slice(i * PAGE_CHARS, (i + 1) * PAGE_CHARS)),
				"</mcp-event-fragment>",
			].join("\n"));
		}
	}
	return pages;
}
