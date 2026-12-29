# pi-mcp-events

When an MCP server sends an event, this [pi](https://pi.dev) extension wakes the session so the agent can act on it. It uses the servers already in pi's `mcp.json`.

![A pi session receives a small deploy event, expands the colored mcp-event, then previews a large CI report and reads the failures path](https://raw.githubusercontent.com/pratikgajjar/pi-mcp-events/main/assets/demo.gif)

## Install

```bash
pi install npm:@pratikgajjar/pi-mcp-events
```

Requires Node 22.19 or later. The MCP server must implement [SEP-3415](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3415) events. Push and poll are supported.

## Configure

Configure the server in pi's `mcp.json`. To subscribe in every session, add `~/.pi/agent/mcp-events.json`:

```json
{
  "subscriptions": [
    { "server": "letagents", "event": "message.received" }
  ]
}
```

Each entry needs `server` and `event`. Optional fields: `arguments`, `delivery` (`push` or `poll`), and `maxAgeMs`.

## Use

Ask the agent, for example: *"Subscribe to message.received on letagents."*

You can also call `mcp_events_list`, `mcp_events_subscribe`, `mcp_events_unsubscribe`, and `mcp_events_get`. `/mcp-events` shows the current subscriptions, their state, and skipped servers.

Each event arrives as an `<mcp-event>` element with the server, event name, id, and JSON payload. Events up to 24 KiB arrive whole. A larger payload is stored locally, the wake message is a short incomplete preview with `complete="false"` and the total size, and `mcp_events_get` reads the stored payload by `eventId`. A path read is not the full payload.

## Troubleshooting

- `/mcp-events` and `mcp_events_list` show status, skipped servers, and errors.
- Details are in `~/.pi/agent/mcp-events.log`.
- `needs sign-in`: run `/mcp` in pi, or `pi mcp login <name>`. OAuth servers use pi's own MCP token.
- SSE transport and `"auth"` provider tokens are not supported.
- Disk state, quotas, and recovery: [docs/durability.md](./docs/durability.md).

## Related projects

- pi's built-in MCP has tools, resources, and tool-list changes, and no events. This extension adds events on the same `mcp.json` servers and sign-ins, in every project, with no adapter.
- [@sanity-labs/pi-mcp-events](https://github.com/sanity-labs/pi-mcp-events) adds signed webhooks and reads servers from a per-project `.pi/mcp-events.json`.
- [@realmikekelly/pi-mcp-events](https://github.com/mikekelly/pi-mcp-events) needs `pi-mcp-adapter` 5.1.0+, which replaces pi's built-in MCP.
- [richardanaya/pi-mcp-extensions](https://github.com/richardanaya/pi-mcp-extensions) is five separate packages: skills, tasks, apps, events, and elicitations.

## License

MIT
