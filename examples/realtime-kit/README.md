# kkrpc-realtime-kit

Small, source-linked helpers that the two realtime examples ([`realtime-editor`](../realtime-editor) and
[`realtime-workbench`](../realtime-workbench)) share. Private and unpublished: this is where the pieces live
while they prove themselves. If they hold up, they are candidates for a kkrpc subpath. Nothing here is a stable API.

It has four small pieces:

| Piece                | Side   | What it does                                                                                       |
| -------------------- | ------ | -------------------------------------------------------------------------------------------------- |
| `ReconnectingClient` | client | One tab's connection lifecycle: connect, drop detection, backoff, reconnect, stale-callback guard. |
| `createSubscription` | server | Wraps a registered mailbox as the `AsyncIterable` a kkrpc streaming method returns.                |
| `LatestValueMailbox` | server | A queue that holds only the newest value: right for state, wrong for updates that must all arrive. |
| `callOnlyPlugin`     | server | A kkrpc plugin that refuses everything except calls to the exposed API's own functions.            |

It does not know about your API, your state or your CRDT. Your code does the handshake, the subscriptions and the
sync rules; the kit does the parts that are easy to get wrong and identical every time.

## Why these exist

Both examples had written the same things twice: reconnect with generations and backoff, and "return a stream that
cleans up when the socket closes". Extracting them removed about 600 lines from the two examples (and added about 240 there, plus the kit itself) and put each rule
in one place with its own tests (29 tests; the guards were mutation-checked once during development, by hand, with
no tooling in this repository).

## Install

Inside this workspace:

```json
{ "dependencies": { "kkrpc-realtime-kit": "workspace:*" } }
```

The package exports TypeScript source (`"exports": { ".": "./src/index.ts" }`), so Vite and Bun use it directly with no
build step. It depends on `kkrpc` (`kkrpc/streaming`, `kkrpc/ws`).

## `ReconnectingClient<TApi>`

```ts
const client = new ReconnectingClient<MyAPI>({
	url: "ws://localhost:8788/rpc",
	run: async (ctx) => {
		/* handshake + subscriptions, see below */
	},
	isFatal: (error) => String(error).includes("unsupported protocol"),
	onStatus: (status, detail) => render(status, detail)
})
client.connect()
```

On every attempt it opens a new WebSocket, wraps it with kkrpc's streaming channel and calls `run(ctx)`:

- `ctx.api` is the typed proxy for this attempt only.
- `ctx.isCurrent()` is false once the attempt was closed or replaced. **Check it after every `await`.**
- `ctx.setStatus("syncing" | "online", detail?)` reports progress. `online` also resets the backoff.
- If `run` throws or returns (the stream you depend on ended), that is a drop: retry with exponential backoff and jitter.
- If `isFatal(error)` is true (for example an incompatible protocol version), it stops with status `incompatible`.

Other behaviour, all covered by tests:

- Every attempt has a generation number. Results from an older generation are ignored.
- `disconnect()` closes the socket and never reconnects by itself; `connect()` starts again. `dispose()` is final.
- A local close does not count as a drop (kkrpc does not report one), so the client keeps its own `intentional` flag.
- An `onStatus` listener that throws cannot stop a retry: the retry is scheduled before listeners run, and listener
  errors are swallowed (the first one is reported with `console.error`).
- `handshakeTimeoutMs` (default 5000), `backoffMs` (default `[250, 500, 1000, 2000, 5000]`), `random` and `createSocket`
  can be injected for tests. `wrapTransport` lets you observe traffic (for example to count bytes) without changing it.
- Statuses: `idle`, `connecting`, `syncing`, `online`, `reconnecting`, `offline`, `incompatible`, `disposed`.
  `client.reconnects`, `client.currentGeneration` and `client.liveApi` (the api only while `online`) are readable.

## `createSubscription({ mailbox, signal, map, first? })`

Turns a mailbox into the value a streaming method returns.

- **Register the subscriber when the method is called**, not inside an async generator body. Then nothing published
  between the call and the first `next()` is lost. The helper only wraps a mailbox that already exists.
- `signal` is usually the connection's `AbortSignal`: aborting closes the mailbox and wakes a blocked `next()`, so
  server cleanup never depends on the client pulling again.
- `first` is an optional frame sent before any mailbox value, once the subscription exists. Use it as a `ready` frame:
  a client that waits for `ready` before it asks for the current state cannot miss an update.
- The client's `break` or `dispose` calls `return()`, which closes the mailbox.

Any object with `next(): Promise<IteratorResult<T>>` and `close()` works as a mailbox.

## `LatestValueMailbox<T>`

Holds at most one pending value. `push(value)` replaces an unread value (and returns `true` when it did), so a slow
reader never builds a backlog and never slows a fast one. Use it for snapshots, counts, presence. Do **not** use it
for updates that must all arrive (a CRDT update stream needs its own merging mailbox; the editor example has one).

```ts
const mailbox = new LatestValueMailbox<number>({ value: 100 }, (m) => subscribers.delete(m))
mailbox.push(101) // a reader that has not pulled yet now sees 101, not 100 and 101
```

## A complete sample

A price ticker: the server pushes the latest price to every subscriber, the client keeps up and recovers from drops by
itself. This exact code runs as a test in [`tests/readme-sample.test.ts`](./tests/readme-sample.test.ts).

```ts
import { createSubscription, LatestValueMailbox, ReconnectingClient } from "kkrpc-realtime-kit"
import { expose } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"
import { WebSocketServer, type WebSocket } from "ws"

// ---- shared contract (type only) ----
type Frame = { t: "ready" } | { t: "price"; value: number }
interface TickerAPI {
	hello(input: { protocol: number }): Promise<{ ok: true }>
	watch(): AsyncIterable<Frame>
}

// ---- server: one mailbox per subscriber, latest value only ----
const subscribers = new Set<LatestValueMailbox<number>>()
let last = 100
const publish = (value: number) => {
	last = value
	for (const mailbox of subscribers) mailbox.push(value)
}

const wss = new WebSocketServer({ port: 8788 })
wss.on("connection", (ws: WebSocket) => {
	const abort = new AbortController()
	ws.once("close", () => abort.abort()) // closing the socket closes every subscription

	const api: TickerAPI = {
		async hello({ protocol }) {
			if (protocol !== 1) throw new Error("unsupported protocol")
			return { ok: true }
		},
		watch() {
			// Registered NOW, in the same step as the call: nothing published after this is missed.
			const mailbox = new LatestValueMailbox<number>({ value: last }, (m) => subscribers.delete(m))
			subscribers.add(mailbox)
			return createSubscription<number, Frame>({
				mailbox,
				signal: abort.signal,
				first: { t: "ready" },
				map: (value) => ({ t: "price", value })
			})
		}
	}
	expose(api, webSocketTransport(ws as unknown as Parameters<typeof webSocketTransport>[0]))
})

// ---- client ----
const client = new ReconnectingClient<TickerAPI>({
	url: "ws://127.0.0.1:8788",
	isFatal: (error) => String(error).includes("unsupported protocol"),
	async run(ctx) {
		await ctx.api.hello({ protocol: 1 })
		for await (const frame of ctx.api.watch()) {
			if (!ctx.isCurrent()) return
			if (frame.t === "ready") ctx.setStatus("online")
			else console.log("price", frame.value)
		}
	}
})
client.connect()
```

After a network drop the client reconnects by itself (backoff, new generation), calls `run` again, and receives the
current price first, because the new mailbox starts from `last`.

## `callOnlyPlugin(api)`

kkrpc core currently dispatches `get`, `set` and `new` requests, and `call`, on any path of the exposed object,
including `__proto__` and `constructor`; the validation plugin only checks `call` and `new`. A raw frame such as
`{"t":"q","id":"x","op":"set","p":["__proto__","polluted"],"v":"yes"}` would set `Object.prototype.polluted` in the
server process. Both example servers therefore put this plugin first:

```ts
const api = makeApi(context) // per connection
expose(api, transport, { plugins: [callOnlyPlugin(api), validationPlugin(validators)] })
```

It walks `api` once when it is created and collects the dotted paths of function-valued own enumerable properties,
following plain nested objects only. It never follows `__proto__`, `constructor` or `prototype`, skips inherited
properties, and never invokes getters. Its `onRequest` throws unless the operation is `call` and the path is exactly
one of those collected paths. Build it from the same object you pass to `expose()`, at that time: functions added to
the api later, methods of class instances (they live on the prototype) and accessor properties are not callable.

## Real usage

- Editor client: [`realtime-editor/src/client/lib/doc-session.ts`](../realtime-editor/src/client/lib/doc-session.ts).
  Its `run` does hello, presence, `watch`, `sync`, push of what the server lacks, awareness, then the frame loop.
- Editor server: [`realtime-editor/src/server/api.ts`](../realtime-editor/src/server/api.ts): three streams
  (`docs.watch`, `awareness.watch`, presence) on `createSubscription`; presence on `LatestValueMailbox`.
- Workbench client and server: [`realtime-workbench/src/client/connection.ts`](../realtime-workbench/src/client/connection.ts),
  [`realtime-workbench/src/server/api.ts`](../realtime-workbench/src/server/api.ts).

## Known limits

- WebSocket only. Other kkrpc transports would need a different "open and wrap" step.
- The stream credit window is 32 frames (`STREAM_CREDIT_WINDOW` in kkrpc): a reader that has pulled once can be sent
  up to 32 frames before the server pauses (a reader that never pulls gets none); the mailbox bounds what queues
  behind that window.
- No heartbeat or ping in the client: a silently dead connection is detected by whatever your `run` does (the workbench
  pings every 10 s, and both example servers ping every 15 s).
- Not published, not versioned. Expect the API to change before anything is extracted.

## Develop

```bash
pnpm --filter kkrpc-realtime-kit check-types
pnpm --filter kkrpc-realtime-kit test
```
