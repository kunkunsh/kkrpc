# kkrpc Realtime Workbench

One server, several independent clients, one consistent view of agent work. Every read, write and live update goes through typed kkrpc RPC (`kkrpc/streaming` over `kkrpc/ws`). There is no REST, polling, BroadcastChannel or localStorage sync for domain data.

The demo is a scripted "agent workbench": Alpha waits for a database choice, Beta makes progress and asks a release question. You can answer from one window and watch the other windows update.

## Run it

From the repository root (the example uses the workspace copy of `kkrpc`):

```bash
pnpm install
pnpm --filter kkrpc build

cd examples/realtime-workbench
pnpm dev            # RPC server on :8787 + Vite on :5173 (Ctrl-C stops both)
```

Open `http://localhost:5173` in one browser window, then open it again in a second window or another browser profile. Each page load is a separate client with its own session.

Production-like run (single process, serves `dist/` and `/rpc`):

```bash
pnpm build
pnpm start         # http://127.0.0.1:8787
```

State is in memory. Restarting the server starts a new epoch.

## Verify it yourself

Follow the guide card at the top of the left column. It completes itself from real state.

1. **One client.** The header shows `1 connected`. The guide is at step 2 ("Open a second client").
2. **Second client.** Press **Open another client**, or open the URL again. Both windows show `2 connected`, and step 2 completes.
3. **Answer once, see it twice.** In window A, pick _SQLite_ and press **Submit answer**. Window B's inbox loses the question and shows "SQLite by …" without a reload. Both show the same `rev` in the header.
4. **Simulator.** Press **Advance simulator** in either window. Beta moves to 60% and asks "Ship the frontend build to staging?". Answer it in both windows at the same time. Only one answer wins, and the other window is told it was already answered.
5. **Disconnect and catch up.** In window B press **Disconnect this client**. B shows "Offline (intentional)" and cannot submit. In A add a comment. B stays offline and does not reconnect by itself. Press **Reconnect** in B. The comment appears.
6. **Phone (not tested here).** A phone on the same Wi-Fi needs the server bound to the LAN (`KKRPC_WORKBENCH_HOST=0.0.0.0`) and its page origin added to `KKRPC_WORKBENCH_ORIGINS`. That is plain HTTP and insecure on untrusted networks; see Limitations. The layout is single-column and 44px touch targets are checked by the phone e2e project in a Chrome phone emulation.

The inspector (right column) shows connection status, generation, accepted and ignored frames, measured RTT, wire message counts by type, and server metrics (subscriptions, coalesced snapshots, receipt hits, conflicts).

## Tests

```bash
pnpm test          # unit + real-socket integration (bun test), 43 tests
pnpm check-types   # tsc --noEmit
pnpm test:e2e      # vite build, then Playwright against real Google Chrome
```

`test:e2e` uses your installed Google Chrome (`channel: "chrome"`), so it does not download a browser. Each client in a test is its own browser context. The concurrent-answer test holds one client's incoming stream frames, so it answers from stale state, which is the real race. Screenshots from the run are in `test-results/` (not committed).

## Code samples on the page

The code blocks in "About this demo" are rendered at build time by `scripts/build-code-samples.ts` (Shiki + `@shikijs/twoslash`). The type errors shown under the lines are real TypeScript compiler output, so a sample that stops compiling fails the build. Edit `scripts/code-samples.ts`, then run `pnpm codegen` (also run by `pnpm dev` and `pnpm build`). Commit the regenerated `src/client/generated/code-samples.ts`.

## Architecture

```
src/shared/     domain model and typed API contract (browser-safe, type-only imports)
src/server/     store (atomic transitions, receipts, revisions), snapshot hub
                (one latest-value mailbox per subscriber), presence hub,
                per-socket API facade, HTTP+WS server with origin checks
src/client/     connection controller (generations, handshake timeout, backoff),
                snapshot acceptance rules (pure), client store for
                useSyncExternalStore, React UI (shadcn/ui on Tailwind)
tests/unit/        store, hub, acceptance rules
tests/integration/ real TCP WebSocket: convergence, races, reconnect, drops, origin, limits
tests/e2e/         Playwright, real Chrome, isolated contexts
```

kkrpc is used as shipped; no core change was needed. The example relies on `expose`/`wrap`/`dispose` (`kkrpc/streaming`) and `webSocketTransport` (`kkrpc/ws`).

One guard is needed on top: kkrpc core currently dispatches `get`, `set` and `new` requests, and calls, on any path of the exposed object (including `__proto__` and `constructor`), and the validation plugin only checks calls. The server therefore puts `callOnlyPlugin(api)` from `kkrpc-realtime-kit` first in the plugin list of `expose()`, so only calls to the API's own functions get through (`tests/integration/hostile-wire.test.ts`). A request target that cannot be parsed gets HTTP 400 instead of crashing the process.

## Limitations (read before sharing)

- **Demo only.** No authentication or RBAC. The session id is a per-page-load token that scopes idempotency receipts. The label is display text, not identity.
- **Localhost by default.** The server binds `127.0.0.1`. Browser WebSocket upgrades must come from an allowed origin (localhost, or `KKRPC_WORKBENCH_ORIGINS`). Non-browser clients with no `Origin` header are accepted.
- **No TLS in this example.** For a phone on another network, put a trusted HTTPS/WSS reverse proxy in front of it. This is not tested here.
- **Scripted agents only.** No shell, no real code, no external API calls, no LLM key.
- **Not tested here:** physical phone over Wi-Fi, WSS through a proxy, server restart while clients are connected, Bun/Node runtime portability beyond the Bun run.
- Latency numbers shown in the inspector are measured pings on loopback, not a benchmark.
