/**
 * The README's end-to-end sample, kept as a test so it cannot rot. If you change this file, change
 * the matching code blocks in README.md.
 */
import { expect, test } from "bun:test"
import { expose } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"
import { WebSocketServer, type WebSocket } from "ws"
import { createSubscription, LatestValueMailbox, ReconnectingClient } from "../src/index.ts"
import { waitFor } from "./helpers.ts"

// ---- shared contract (type only) ----
type Frame = { t: "ready" } | { t: "price"; value: number }
interface TickerAPI {
	hello(input: { protocol: number }): Promise<{ ok: true }>
	watch(): AsyncIterable<Frame>
}

// ---- server: one mailbox per subscriber, latest value only ----
function startTickerServer() {
	const subscribers = new Set<LatestValueMailbox<number>>()
	let last = 100
	const publish = (value: number) => {
		last = value
		for (const mailbox of subscribers) mailbox.push(value)
	}

	const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" })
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
				const mailbox = new LatestValueMailbox<number>({ value: last }, (m) =>
					subscribers.delete(m)
				)
				subscribers.add(mailbox)
				return createSubscription<number, Frame>({
					mailbox,
					signal: abort.signal,
					first: { t: "ready" as const },
					map: (value) => ({ t: "price" as const, value })
				})
			}
		}
		expose(api, webSocketTransport(ws as unknown as Parameters<typeof webSocketTransport>[0]))
	})
	return { wss, publish, subscribers }
}

test("README sample: ReconnectingClient + createSubscription + LatestValueMailbox", async () => {
	const server = startTickerServer()
	await new Promise<void>((resolve) => server.wss.once("listening", () => resolve()))
	const address = server.wss.address()
	if (!address || typeof address === "string") throw new Error("no address")

	// ---- client ----
	const prices: number[] = []
	const client = new ReconnectingClient<TickerAPI>({
		url: `ws://127.0.0.1:${address.port}`,
		backoffMs: [20, 40],
		isFatal: (error) => String(error).includes("unsupported protocol"),
		async run(ctx) {
			await ctx.api.hello({ protocol: 1 })
			for await (const frame of ctx.api.watch()) {
				if (!ctx.isCurrent()) return
				if (frame.t === "ready") ctx.setStatus("online")
				else prices.push(frame.value)
			}
		}
	})
	client.connect()
	await waitFor(() => client.currentStatus === "online" && prices.at(-1) === 100, "first price")

	server.publish(101)
	await waitFor(() => prices.at(-1) === 101, "live update")

	// A network drop: the client reconnects by itself and receives the current value again.
	for (const ws of server.wss.clients) ws.terminate()
	await waitFor(() => client.reconnects === 1 && client.currentStatus === "online", "reconnected")
	server.publish(102)
	await waitFor(() => prices.at(-1) === 102, "update after reconnect")

	client.dispose()
	await waitFor(() => server.subscribers.size === 0, "server released the subscription")
	expect(client.currentStatus).toBe("disposed")
	for (const ws of server.wss.clients) ws.terminate()
	await new Promise<void>((resolve) => server.wss.close(() => resolve()))
})
