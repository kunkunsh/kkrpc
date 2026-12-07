/**
 * Hostile input on the wire, below the typed client: raw kkrpc frames and malformed HTTP.
 * The server runs in this process, so prototype pollution would be visible here.
 */
import { connect } from "node:net"
import { afterEach, describe, expect, test } from "bun:test"
import * as Y from "yjs"
import type { DocSession } from "../../src/client/lib/doc-session.ts"
import type { EditorServer } from "../../src/server/create-server.ts"
import { sampleDocument, toBase64 } from "../../src/shared/model.ts"
import { makeSession, online, startServer, waitFor } from "./helpers.ts"

let server: EditorServer
const sessions: DocSession[] = []
afterEach(async () => {
	for (const s of sessions.splice(0)) s.dispose()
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

const hello = (id: string) => ({
	t: "q",
	id: `hello-${id}`,
	op: "call",
	p: ["system", "hello"],
	a: [{ protocol: 1, sessionId: `attacker-${id}-0001` }]
})
const pushFrame = (id: string, docId: string, edit: (doc: Y.Doc) => void) => {
	const doc = new Y.Doc()
	edit(doc)
	return {
		t: "q",
		id,
		op: "call",
		p: ["docs", "push"],
		a: [{ docId, update: toBase64(Y.encodeStateAsUpdate(doc)) }]
	}
}

async function openSession(docId: string): Promise<DocSession> {
	const s = makeSession(server, docId)
	sessions.push(s)
	s.connect()
	await waitFor(() => online(s), "online")
	return s
}

describe("hostile document content", () => {
	test("a foreign root type on welcome is refused, and honest edits still reach the other tab", async () => {
		server = await startServer()
		const [, reply] = await sendRaw(server.url, [
			hello("a"),
			pushFrame("j", "welcome", (d) => d.getMap("j").set("a", 1))
		])
		expect(reply?.e?.m).toMatch(/invalid_update/)
		const a = await openSession("welcome")
		const b = await openSession("welcome")
		a.ytext.insert(0, "honest ")
		await waitFor(() => b.ytext.toString().startsWith("honest "), "b receives a's edit")
		expect(a.getSnapshot().blocked).toBeNull()
		expect(server.store.text("welcome").startsWith("honest ")).toBe(true)
	})

	test("an embed in the text is refused, so no tab's preview index can drift", async () => {
		server = await startServer()
		const a = await openSession("embeds")
		a.ytext.insert(0, "para\n\n")
		await waitFor(() => server.store.text("embeds") === "para\n\n", "server has text")
		const [, reply] = await sendRaw(server.url, [
			hello("b"),
			pushFrame("e", "embeds", (d) => {
				for (let i = 0; i < 40; i++) d.getText("md").insertEmbed(0, { x: i })
			})
		])
		expect(reply?.e?.m).toMatch(/invalid_update/)
		expect(a.ytext.length).toBe(a.ytext.toString().length)
	})

	test("real editor traffic is never refused: typing, 1 MB paste, undo/redo, offline merge", async () => {
		server = await startServer()
		const a = await openSession("honest-mix")
		const b = await openSession("honest-mix")
		const c = await openSession("honest-mix")
		const undo = new Y.UndoManager(a.ytext, { captureTimeout: 0 })
		for (const ch of "# Title\n\nSome *markdown* text.") a.ytext.insert(a.ytext.length, ch)
		b.ytext.insert(0, sampleDocument(500))
		undo.undo()
		undo.redo()
		c.disconnect()
		await waitFor(() => c.getSnapshot().status === "offline", "c offline")
		c.ytext.insert(0, "offline edit ")
		a.ytext.delete(0, 2)
		c.connect()
		await waitFor(
			() =>
				online(c) &&
				a.ytext.toString() === b.ytext.toString() &&
				b.ytext.toString() === c.ytext.toString() &&
				c.ytext.toString().includes("offline edit "),
			"all converge",
			15_000
		)
		expect(server.store.metrics.rejectedPushes).toBe(0)
		for (const s of [a, b, c]) expect(s.getSnapshot().blocked).toBeNull()
		expect(server.store.text("honest-mix")).toBe(a.ytext.toString())
	})
})
