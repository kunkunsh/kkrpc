# kkrpc realtime editor

A Google-Docs-style collaborative markdown editor. Type in one browser tab, see the change in another tab, with a live
preview next to the source. It is built on [kkrpc](https://github.com/kunkunsh/kkrpc) typed RPC and streaming over a
single WebSocket, with [Yjs](https://yjs.dev) as the conflict-free replicated data type (CRDT) and
[CodeMirror 6](https://codemirror.net) as the editor.

It is the simpler of the two realtime examples in this repository. Open the same document in two tabs, and it shows
what the sync costs and what the preview has to redraw. The older `examples/realtime-workbench/` stays as the advanced
example.

## What it demonstrates

- **Typed RPC with streaming.** `EditorAPI` (`src/shared/api.ts`) is one TypeScript interface. Methods are
  `system.hello`, `docs.watch` (a stream), `docs.sync` and `docs.push`, plus `awareness.*` for cursors. Inputs are
  validated on the server with Zod through kkrpc's Standard Schema plugin (`src/shared/schemas.ts`).
- **Only method calls reach the server API.** kkrpc core currently dispatches `get`, `set` and `new` requests, and calls,
  on any path of the exposed object (including `__proto__` and `constructor`), and the validation plugin only checks
  calls. This example therefore puts `callOnlyPlugin` from `kkrpc-realtime-kit` first in the plugin list: it refuses
  everything that is not a `call` to one of the API's own functions (`tests/integration/hostile-wire.test.ts`).
- **Small updates.** A keystroke is a CRDT update of about 30 raw bytes (about 170 to 270 bytes on the wire with kkrpc's JSON framing, see "Wire bytes" below), not the whole document.
- **Offline edits merge.** Disconnect a tab, edit in both tabs, reconnect. Both edits survive and both tabs converge.
- **Fast preview on big documents.** The markdown is split into blocks. Only the blocks an edit touched are re-rendered,
  and blocks far from the viewport are not turned into markdown until they scroll near.

## Run it

```bash
pnpm install                                   # from the repository root
pnpm --filter kkrpc-realtime-editor dev        # RPC server on :8788 and Vite on http://localhost:5174
```

Open http://localhost:5174 in two windows. Documents are named with `?doc=<name>` and live in memory: restarting the
server empties them, except the `welcome` document, which is seeded.

Tests, from `examples/realtime-editor`:

```bash
pnpm test                 # unit and integration tests (bun test)
pnpm test:e2e             # vite build, then Playwright in real Google Chrome (needs Chrome installed)
pnpm check-types          # tsc --noEmit
```

## Architecture

```
 +-----------+     +-----------+     +--------------+    kkrpc over WebSocket (/rpc)    +-----------+     +----------+
 | CodeMirror| <-> |  Y.Text   | <-> |  DocSession  | <============================== ==> | kkrpc     | <-> | DocStore |
 | (editor)  |     | (Y.Doc)   |     | (client, WS) |   watch (stream)  sync  push       | expose()  |     | (Y.Doc   |
 +-----------+     +-----------+     +--------------+                                    +-----------+     | per doc) |
       |                 |                                                                                  +----------+
       |                 v
       |          PreviewModel -> BlockIndex (incremental split) -> Preview (one memoized block per markdown block)
```

- **Editor** (`components/editor.tsx`) binds CodeMirror to the shared `Y.Text` with `y-codemirror.next`. Typing changes
  the local `Y.Doc` immediately and never waits for the network.
- **DocSession** (`lib/doc-session.ts`) owns one tab's connection. It pushes local updates, applies remote ones,
  reconnects with backoff, and exposes a status and metrics snapshot to React.
- **kkrpc** carries the calls. The server exposes `EditorAPI` per connection through `expose()`, with the validation
  plugin.
- **DocStore** (`server/doc-store.ts`) holds one `Y.Doc` per document. It applies pushes, answers `sync` with the
  missing part, and fans each update out to the other subscribers. The author's own connection is skipped.

The connection and subscription helpers live in `examples/realtime-kit` (`kkrpc-realtime-kit`, not published).
`ReconnectingClient` owns the socket lifecycle for `DocSession`: generations, backoff with jitter, the handshake timeout,
intentional disconnects and fatal errors. `createSubscription` and `LatestValueMailbox` are the server side of the
streams: they register a subscriber when the method is called and close it when the connection ends.

## The protocol in five steps

1. The client calls `system.hello({ protocol, sessionId })`. The server refuses an unknown protocol version.
2. The client calls `docs.watch({ docId })`. The first frame is `ready`, which means the server is subscribed.
3. The client calls `docs.sync({ docId, sv })` with its state vector. The server answers with what the client is missing
   and its own state vector.
4. The client pushes what the server lacks (for example edits made offline). Each local change after that is pushed as a
   small update, merged within a few milliseconds.
5. The server streams the other clients' updates as `u` frames. The server keeps a mailbox per subscriber and merges its pending updates instead of dropping them. The stream credit window is 32 frames (`STREAM_CREDIT_WINDOW` in kkrpc): once a reader has pulled, the server may send up to 32 frames before it pauses, and those go out unmerged. A reader that never pulls gets none. Merging bounds what is queued behind that window (`tests/integration/limits.test.ts`: 300 updates arrive as 31 single frames plus one merged frame).

Because CRDT updates are idempotent and commute, the order of these steps does not change the result. After a dropped
connection the same steps run again and exchange only the difference.

## Performance

Measured once on a 1 MB document with 20,000 edits, in a prototype that is not in this repository; not re-verified here.
Yjs was chosen on these numbers.

| Metric               | Yjs 13.6 | Loro    | Automerge |
| -------------------- | -------- | ------- | --------- |
| One keystroke sent   | 26 B     | 98 B    | 110 B     |
| Load plus one update | 2 ms     | 3 ms    | 581 ms    |
| Memory added         | +53 MB   | +259 MB | +480 MB   |

The e2e tests in `tests/e2e/large.spec.ts` check the same claim in a real browser on a 500-page sample (1,058,730 characters in 3,500 preview blocks):

- In tab A, one keystroke at the top sends fewer than 200 raw CRDT bytes (`metric-last-out`).
- In tab B, the same update arrives as fewer than 200 raw CRDT bytes, changes at most 3 blocks, renders at most 3 markdown blocks,
  and keeps fewer than half of the blocks mounted (`metric-last-in`, `metric-blocks-changed`, `metric-rendered`,
  `metric-mounted`).
- A late third tab receives the whole document in one transfer. Its received bytes are between 1x and 2x the document
  size (`metric-total-in`), not repeated.

## Wire bytes (measured)

`bun run scripts/measure-wire.ts` counts the UTF-8 bytes of every WebSocket message in both directions (Bun 1.4.5, localhost,
three runs on 2026-12-04; WebSocket frame headers excluded, no compression). The keystroke rows vary by a few bytes
between runs with the length of the request ids. The y-websocket column is computed, not measured: its binary
message is `[0][2][length][update]`, so raw + 3 bytes for small updates.

| Operation                          | Raw CRDT bytes | kkrpc wire bytes |  Wire / raw | y-websocket (computed) |
| ---------------------------------- | -------------: | ---------------: | ----------: | ---------------------: |
| Paste 1 MB, client to server       |      1,058,747 |        1,411,819 |       1.33x |              1,058,752 |
| Paste 1 MB, server to other tab    |      1,058,747 |        1,411,794 |       1.33x |              1,058,752 |
| One keystroke, sender incl. reply  |             30 |       265 to 273 | 8.8 to 9.1x |                     33 |
| One keystroke, other tab receives  |             30 |       170 to 174 | 5.7 to 5.8x |                     33 |
| Late joiner downloads the document |      1,058,827 |        1,413,948 |       1.34x |                    n/a |
| Reconnect after 3 missed chars     |             28 |            2,212 |         79x |                    n/a |

What this means: large transfers cost the expected +33% from base64. Small updates cost 5 to 9 times more than a binary
protocol because each one carries a JSON envelope (request id, method path, field names). A keystroke is still only
170 to 273 bytes, so for typing this is not a bottleneck, but it is a real overhead. The reconnect figure is mostly fixed
handshake cost (hello, subscribe, sync, presence), not the 28 bytes of missing data.

The metrics panel shows these numbers live. "Last update" is the byte size of the last CRDT update sent or received.
The preview counters describe the most recent preview update: the first update after a load also counts the initial
blocks that mount in the viewport, so the e2e test warms up with one edit at the end before it measures a keystroke.

## Security

- **Only calls, only to the API's functions.** kkrpc core currently dispatches `get`, `set` and `new` on any path of the
  exposed object, so a raw frame such as `{"op":"set","p":["__proto__","x"]}` would pollute `Object.prototype` in the
  server process. `callOnlyPlugin` (from `kkrpc-realtime-kit`) runs first and refuses every request that is not a
  `call` to one of the API's own function paths (`tests/integration/hostile-wire.test.ts`).
- **Input validation.** Every method call's input is checked with a Zod schema on the server: document id pattern,
  session id pattern, base64 with a length bound, and strict objects with no extra keys. Malformed or oversize input is
  rejected and the document survives (covered by `tests/integration/sync.test.ts`).
- **Malformed HTTP.** A request target that cannot be parsed gets HTTP 400; it cannot crash the process
  (`tests/integration/hostile-wire.test.ts`).
- **Origin check.** The WebSocket upgrade accepts only the server's own origins and the origins listed in
  `KKRPC_EDITOR_ORIGINS`. Other browser origins get HTTP 403 (`tests/integration/limits.test.ts`). Requests with no
  `Origin` header, which are non-browser clients, are accepted by default (`allowNoOrigin` in `create-server.ts`).
- **No raw HTML.** The preview renders markdown with `react-markdown` and no raw-HTML plugin. Typed `<script>` and
  `<img onerror>` show as text. `javascript:` links are dropped. The e2e test types these into one tab and checks that
  nothing executes in the other (`tests/e2e/markdown.spec.ts`).
- **No remote images.** A markdown image is shown as a text placeholder. The browser never requests its URL, so a
  reader's IP address is not sent to a third party (also checked by e2e).
- **Size caps.** One update is at most 8 MiB raw (`LIMITS.maxUpdateBytes`), and one WebSocket frame at most 16 MiB.
  What bounds a document's memory is the total of accepted push bytes, at most 64 MiB per document for the life of
  the server (`LIMITS.maxRoomBytes`, deleted text and repeated pushes included); after that the document refuses
  pushes with `doc_full`, even if its text is deleted, until the server restarts. The 20-million-character limit (`LIMITS.maxDocChars`) is only a soft cap on the visible text.
- **Documents in memory.** The server holds at most 50 documents (`LIMITS.maxDocs`) and 200 connections. Read-only calls
  (`docs.sync`, `system.watchPresence`) on an unknown id create nothing. A document is freed when nobody is subscribed,
  no cursor state is left and its text is empty. A document with text stays in memory; when the 50-document limit is
  reached, the idle one (nobody subscribed, no cursor) that was used longest ago is evicted to make room, and its text
  is lost. Documents in use and the seeded `welcome` document are never evicted, so `too_many_docs` only happens when
  50 documents are open at once. This is a demo trade-off: a real server would persist documents instead of dropping them.
- **Per-connection limits.** One `docs.watch`, one `awareness.watch` and one `system.watchPresence` per document, at
  most 8 subscriptions per connection, and at most 200 `docs.push`/`docs.sync` calls per second (burst 400). Beyond
  that, calls fail with `too_many_subscriptions` or `rate_limited`.
- **Only plain text edits.** Every push is decoded and checked before it is applied: only string inserts into the
  document text (and deletions) are accepted. Another shared type, embeds, formatting, nested types or attributes are
  refused with `invalid_update` and never reach the document, so a hostile push cannot affect other tabs
  (`tests/integration/hostile-wire.test.ts`, `tests/unit/doc-store.test.ts`).
- **Refused pushes.** When the server permanently refuses a tab's change (`too_large`, `doc_full`, `invalid_update`, or
  a schema error), that tab shows a "Not synced" banner and stops pushing (later edits would depend on the refused
  one); it keeps receiving the other tabs' edits. Any other push failure restarts the connection, and its sync step
  resends what the server lacks (`tests/integration/push-failure.test.ts`).
- **Storage.** Documents are in memory only. Nothing is written to disk, and browser storage holds only the onboarding
  "dismissed" flag, inside `try`/`catch`.

## Remote cursors

Names, colors and cursor positions are shared through awareness, a second kkrpc stream next to document sync.

- Each tab pushes its own state with `awareness.push`. A connection is bound to one client id, on its first push, and
  a client id is owned by the first live connection that pushed it: while that connection is live, no other connection
  can push for it, and only the owner leaving removes its cursor. A clock more than 100,000 above the stored one, or
  above 10,000,000 for a new id, is refused. An id can still be claimed while its owner is between connections (for example reconnecting after a drop); the claimant's clock then can make the owner's next updates look stale until it catches up. Known limit; client ids are random numbers, not identities.
- The server decodes and validates every update, then relays it through `awareness.watch`, latest value only, one entry per client id.
- Cursors are Yjs relative positions, so they stay on their text when other tabs edit around them.
- A closed connection removes its cursor at once. A connection that stops without closing times out after 30 s (y-protocols default).
- Awareness is not part of the document and is never saved.

Security notes:

- `user.color` must be `#rrggbb`, and `colorLight` `#rrggbb` or `#rrggbbaa`. It lands in an inline style attribute, so anything else would allow CSS injection.
- The name is 1 to 32 characters with no control characters. It is rendered as text.
- A cursor must be a strict Yjs relative position. A malformed one is rejected before the editor plugin sees it.
- An update is at most 2048 bytes, and a connection may send 60 per second.

Not covered: customizing cursor labels, and per-user permissions. Anyone who knows a document id can see its names and cursors.

## Limits

- A list item with several paragraphs renders as a list, followed by separate paragraphs. Blocks are split at blank
  lines, and each block is rendered on its own.
- Reference-style links and footnotes resolve only inside the block that defines them.
- Version history, persistence and authentication are out of scope. Presence is only the connection count and the "Here now" strip.
- The preview is a demonstration of incremental rendering, not a full markdown engine for publishing.

## Why these choices

- **Why Yjs.** It has the smallest keystroke updates and the lowest added memory in the measurements above, and it is
  stable. The wire carries opaque update bytes, so the transport code does not depend on Yjs.
- **Why CodeMirror.** It keeps the markdown source as plain text, which is what a Markdown editor needs. A WYSIWYG editor
  such as ProseMirror or Tiptap keeps the whole document in the DOM, which is the cost this demo avoids. WYSIWYG is a
  different demo.
- **What Loro would change.** In the same one-off prototype measurement (not in this repository, not re-verified),
  Loro's snapshots were about ten times smaller, so it is the candidate for a later version that persists documents, and
  its keystroke updates were larger (98 B). Its CodeMirror binding looked out of date in the project READMEs at the time;
  that was not re-verified either. Swapping the CRDT changes only the client and server document code, not the RPC
  contract.
