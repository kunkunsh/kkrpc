/**
 * Hostile input on the wire, below the typed client: raw kkrpc frames and malformed HTTP.
 * The server runs in this process, so prototype pollution would be visible here.
 */
import { connect } from "node:net"
import { afterEach, describe, expect, test } from "bun:test"
import { createWorkbenchServer, type WorkbenchServer } from "../../src/server/create-server.ts"

const startServer = () => createWorkbenchServer({ port: 0, heartbeatMs: 60_000 })

let server: WorkbenchServer
afterEach(async () => {
	delete (Object.prototype as Record<string, unknown>).pwnedByRpc
	await server?.close()
})

interface Reply {
	t: "r"
	id: string
	v?: unknown
	e?: { m: string }
}

/** Send raw frames over a plain WebSocket and collect the reply to each id. */
async function sendRaw(url: string, frames: Array<Record<string, unknown>>): Promise<Reply[]> {
	const ws = new WebSocket(url)
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true })
		ws.addEventListener("error", () => reject(new Error("socket error")), { once: true })
	})
	const replies = new Map<string, Reply>()
	ws.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data)) as Reply
		if (message.t === "r") replies.set(message.id, message)
	})
	for (const frame of frames) ws.send(JSON.stringify(frame))
	const deadline = Date.now() + 3000
	while (replies.size < frames.length && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 10))
	}
	ws.close()
	return frames.map((f) => replies.get(String(f.id))!)
}

/** Write raw bytes to the HTTP port and return whatever comes back before the socket closes. */
function rawHttp(port: number, request: string): Promise<string> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1", () => socket.write(request))
		let received = ""
		socket.on("data", (chunk) => (received += chunk.toString()))
		socket.on("close", () => resolve(received))
		socket.on("error", () => resolve(received))
		socket.setTimeout(2000, () => socket.destroy())
	})
}

describe("raw kkrpc frames", () => {
	test("get/set/new and prototype paths are refused, and Object.prototype stays clean", async () => {
		server = await startServer()
		const replies = await sendRaw(server.url, [
			{ t: "q", id: "x", op: "set", p: ["__proto__", "pwnedByRpc"], v: "yes" },
			{ t: "q", id: "y", op: "get", p: ["constructor", "name"] },
			{ t: "q", id: "z", op: "call", p: ["constructor", "constructor"], a: ["return 1"] },
			{ t: "q", id: "w", op: "get", p: ["system", "hello"] },
			{ t: "q", id: "n", op: "new", p: ["system", "ping"], a: [] }
		])
		expect(({} as Record<string, unknown>).pwnedByRpc).toBeUndefined()
		for (const reply of replies) {
			expect(reply, "every frame gets a reply").toBeDefined()
			expect(reply.e?.m, `frame ${reply.id} must be refused`).toMatch(/not allowed/)
			expect(reply.v).toBeUndefined()
		}
	})

	test("a normal call still works through the same plugin chain", async () => {
		server = await startServer()
		const [reply] = await sendRaw(server.url, [
			{ t: "q", id: "p", op: "call", p: ["system", "ping"], a: [] }
		])
		expect(reply?.e).toBeUndefined()
		expect(reply?.v).toBeDefined()
	})
})

describe("malformed HTTP", () => {
	test("an upgrade with an unparsable request target gets 400 and the server stays up", async () => {
		server = await startServer()
		const reply = await rawHttp(
			server.port,
			"GET //[ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
				"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
		)
		expect(reply).toContain("400")
		const health = await fetch(`http://127.0.0.1:${server.port}/healthz`)
		expect(health.status).toBe(200)
	})

	test("a plain request with an unparsable target does not take the server down", async () => {
		server = await startServer()
		await rawHttp(server.port, "GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
		const health = await fetch(`http://127.0.0.1:${server.port}/healthz`)
		expect(health.status).toBe(200)
	})
})
