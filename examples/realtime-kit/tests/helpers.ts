import { expose } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"
import { WebSocketServer, type WebSocket } from "ws"

/** The tiny typed API every test server exposes. */
export interface TestAPI {
	echo(value: string): Promise<string>
}

export interface TestServer {
	port: number
	url: string
	/** Terminate every live socket on the server side (a network drop as the client sees it). */
	terminateAll(): void
	close(): Promise<void>
}

/** A real `ws` server with kkrpc `expose` on each connection. Pass a port to restart on the same port. */
export async function startServer(port = 0): Promise<TestServer> {
	const wss = new WebSocketServer({ port, host: "127.0.0.1" })
	await new Promise<void>((resolve, reject) => {
		wss.once("listening", () => resolve())
		wss.once("error", reject)
	})
	const address = wss.address()
	if (!address || typeof address === "string") throw new Error("no address")
	const api: TestAPI = { echo: async (value) => value }
	wss.on("connection", (ws: WebSocket) => {
		expose(api, webSocketTransport(ws as unknown as Parameters<typeof webSocketTransport>[0]))
	})
	return {
		port: address.port,
		url: `ws://127.0.0.1:${address.port}`,
		terminateAll() {
			for (const ws of wss.clients) ws.terminate()
		},
		close() {
			for (const ws of wss.clients) ws.terminate()
			return new Promise<void>((resolve) => wss.close(() => resolve()))
		}
	}
}

/** Wait for a condition, polling. Fails with the label when the time runs out. */
export async function waitFor(
	check: () => boolean,
	label: string,
	timeoutMs = 3000
): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (check()) return
		await new Promise((r) => setTimeout(r, 5))
	}
	if (!check()) throw new Error(`timed out waiting for: ${label}`)
}

/** A fixed pause, used only for "nothing happens" assertions (for example: no reconnect). */
export const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
