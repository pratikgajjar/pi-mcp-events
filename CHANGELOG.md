# Changelog

## [0.4.1]

- `mcp_events_get` shows a compact call row, a one-line collapsed size summary with item count or pagination when applicable, and highlighted JSON when expanded.
- `mcp_events_subscribe` shows a compact server/event call row and a one-line push or poll confirmation.
- `pi.video` uses the jsDelivr npm URL, which serves `demo.mp4` as `video/mp4`.
- The `poll: honors cursor and hasMore` test checks requested delays directly, avoiding flaky wall-clock checks on Windows.
- Warnings for invalid `arguments` in `mcp-events.json` omit the raw value.
- Subscription keys handle deeply nested arguments without overflowing the stack.

## [0.4.0]

- Events up to 24 KiB are delivered whole as one `<mcp-event>` with compact JSON. Larger payloads stay stored locally; the session gets a short incomplete preview (`complete="false"` and the total size) and can read the rest with `mcp_events_get`. A path read reports `scope: "path"`.
- Removed `<mcp-event-fragment>` pages.
- The TUI shows one collapsed summary line per event. Expanded view shows the raw `<mcp-event>` with colored tags and JSON.
- `/mcp-events` lists skipped MCP servers and the skip reasons, matching `mcp_events_list`.
- `mcp-events.json` entries with an invalid `delivery`, `arguments`, or `maxAgeMs` keep the previous fallback and now warn with the server, event, field, and value.
- Includes the 0.3.1 Windows fixes.
- Receipt checks open the Pi transcript read-only on POSIX (write access only on Windows), so a readable but unwritable transcript no longer stalls delivery.

## [0.3.1]

- Receipt checks open the Pi transcript with write access before `fsync`, so Windows `FlushFileBuffers` no longer raises `EPERM` on a read-only handle. POSIX still fsyncs the transcript before pending pages are cleaned up.
- Session lock files are closed before they are removed, so Windows can delete them. Unlinking an open SQLite lock file raised `EBUSY` and blocked cleanup.
- Windows CI waits longer for Pi lifecycle delivery and closes live stores before temp-dir cleanup.
- Outbox commits retry the atomic rename on Windows when another process still has the snapshot open.

## [0.3.0]

- MCP event messages now contain only the `<mcp-event>` or `<mcp-event-fragment>` elements. The header line and untrusted-input paragraph are gone.

## [0.2.2]

- Fixed startup on Windows. Directory `fsync` raised `EPERM`; durable writes now skip that directory flush and still fsync the file.

## [0.2.1]

- A page kept from before a restart waits until pi has asked extensions for their skills. It could start a turn before that, and the model got a prompt without those skills.

## [0.2.0]

- OAuth-protected MCP servers work: pi-mcp-events sends the token pi's own MCP sign-in stored in `mcp-auth.json`, refreshes it the way pi does under pi's refresh and file locks, and uses a token pi refreshed meanwhile instead of spending the refresh token twice. It never starts a sign-in.
- Without a usable token, a subscription shows `needs sign-in: run /mcp in pi (or pi mcp login <name>)` and keeps retrying, so signing in through pi resumes it without a restart.
- Servers with an `oauth` config are no longer skipped; `auth` (a `/login` provider token) still is.

## [0.1.2]

- Fixed Pi startup failing with `session slots full` after many sessions. State, lock files and slots are now created only on the first subscription or when the session has saved state. Close removes its lock file and empty state.
- State, slot, quota, lock and corrupt-state errors no longer break startup. They show a warning and fail the affected subscriptions.
- Slots count only live owners, pending pages and runtime subscriptions. Stale lock files, including 0.1.1 leftovers, are removed when no owner holds them. When slots fill, the oldest cursor-only state of closed sessions is evicted; pending pages never are.
- Added a TLA+ model of the lock-file lifecycle with code-mutation replays.

## [0.1.1]

- Added per-session durable outboxes. Cleanup requires exact, fsynced Pi transcript receipts; crashes may replay duplicates.
- Delivered every event and complete payload tails in bounded pages. Added disk quotas and visible backpressure without pending eviction.
- Fixed startup unsubscribe races, retry after failed writes, and stale connections after server config changes. Restored runtime subscriptions on reload/resume.
- Added real Pi crash/restart and push/poll tests, plus a bounded TLA+ model with code-mutation replays. Requires Node 22.19+.

## [0.1.0]

- First release. MCP Events (SEP-3415) for the MCP servers in pi's `mcp.json`.
- Push (`events/stream`) and poll (`events/poll`) delivery over stdio and Streamable HTTP.
- Cursors and event-id deduplication persist in `~/.pi/agent/mcp-events-state.json`.
- Tools: `mcp_events_list`, `mcp_events_subscribe`, `mcp_events_unsubscribe`. Command: `/mcp-events`.
