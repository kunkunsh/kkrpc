import { afterEach, describe, expect, test } from "bun:test"
import { dispose, wrap } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"
import WsClient from "ws"
import * as Y from "yjs"
import type { DocSession } from "../../src/client/lib/doc-session.ts"
import type { EditorServer } from "../../src/server/create-server.ts"
import type { EditorAPI } from "../../src/shared/api.ts"
import { fromBase64, LIMITS, PROTOCOL_VERSION, toBase64 } from "../../src/shared/model.ts"
import { makeSession, startServer, waitFor } from "./helpers.ts"

let server: EditorServer
const sessions: DocSession[] = []
const closers: Array<() => void> = []

afterEach(async () => {
	for (const s of sessions.splice(0)) s.dispose()
	for (const close of closers.splice(0)) close()
	await server?.close()
})

/** A raw kkrpc client over the same WebSocket transport the browser uses. */
function rawClient(url: string, socket: WebSocket = new WebSocket(url)) {
	const transport = webSocketTransport(socket)
	const api = wrap<EditorAPI>(transport)
	closers.push(() => {
		dispose(api)
		transport.close?.()
	})
	return { api, socket }
}

const openSocket = (socket: WebSocket) =>
	new Promise<void>((resolve, reject) => {
		if (socket.readyState === WebSocket.OPEN) return resolve()
		socket.addEventListener("open", () => resolve(), { once: true })
		socket.addEventListener("error", () => reject(new Error("socket error")), { once: true })
	})

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

function editsOf(text: string): Uint8Array {
	const doc = new Y.Doc()
	doc.getText("md").insert(0, text)
	return Y.encodeStateAsUpdate(doc)
}

describe("transport and protocol limits over a real WebSocket", () => {
	test("a browser Origin outside the allow-list gets HTTP 403, and no Origin connects", async () => {
		server = await startServer()
		const refused = await new Promise<number | undefined>((resolve) => {
			const ws = new WsClient(server.url, { headers: { Origin: "http://evil.example" } })
			ws.on("unexpected-response", (_req, res) => {
				resolve(res.statusCode)
				ws.terminate()
			})
			ws.on("open", () => {
				resolve(undefined)
				ws.close()
			})
			ws.on("error", () => {
				// The refusal is reported as "unexpected-response" when a listener exists.
			})
		})
		expect(refused).toBe(403)

		const connected = await new Promise<boolean>((resolve) => {
			const ws = new WsClient(server.url)
			ws.on("open", () => {
				resolve(true)
				ws.close()
			})
			ws.on("error", () => resolve(false))
		})
		expect(connected).toBe(true)
	})

	test("a push above maxUpdateBytes is refused by the server schema and the document is unchanged", async () => {
		server = await startServer()
		const { api, socket } = rawClient(server.url)
		await openSocket(socket)
		await api.system.hello({ protocol: PROTOCOL_VERSION, sessionId: "limits-oversize-1" })
		await api.docs.push({ docId: "limits2", update: toBase64(editsOf("safe")) })

		// 9 MiB of text: the raw update is above the 8 MiB cap, so its base64 form is above the schema bound.
		const oversize = editsOf("a".repeat(9 * 1024 * 1024))
		expect(oversize.length).toBeGreaterThan(LIMITS.maxUpdateBytes)
		let message = ""
		try {
			await api.docs.push({ docId: "limits2", update: toBase64(oversize) })
		} catch (error) {
			message = error instanceof Error ? error.message : String(error)
		}
		// Layer that rejected it: the kkrpc validation plugin (zod schema), before DocStore.push runs.
		expect(message).toContain('RPC input validation failed for "docs.push"')
		expect(message).toContain("Too big")
		expect(server.store.text("limits2")).toBe("safe")
	})

	test("a call to docs.push before system.hello is rejected", async () => {
		server = await startServer()
		const { api, socket } = rawClient(server.url)
		await openSocket(socket)
		await expect(api.docs.push({ docId: "prehello", update: "AAA=" })).rejects.toThrow(
			/hello is required/
		)
		expect(server.store.docCount).toBe(0)
	})

	test("system.hello with an unknown protocol makes the session incompatible", async () => {
		server = await startServer()
		// Test double: the real socket, with the protocol number rewritten on the way out.
		// DocSession always sends PROTOCOL_VERSION, so this is the only way to reach the server's check.
		let rewritten = 0
		const real = new WebSocket(server.url)
		const tampered = new Proxy(real, {
			get(target, prop) {
				if (prop === "send") {
					return (data: string | ArrayBufferLike | Blob | ArrayBufferView) => {
						if (typeof data === "string" && data.includes('"protocol":1')) {
							rewritten++
							return target.send(data.replace('"protocol":1', '"protocol":999'))
						}
						return target.send(data as string)
					}
				}
				const value = Reflect.get(target, prop, target)
				return typeof value === "function" ? value.bind(target) : value
			}
		})
		const session = makeSession(server, "proto999", {
			createSocket: () => tampered as unknown as WebSocket
		})
		sessions.push(session)
		session.connect()
		await waitFor(() => session.getSnapshot().status === "incompatible", "status incompatible")
		expect(rewritten).toBe(1)
		expect(session.getSnapshot().detail).toContain("unsupported protocol")
		// It must not reconnect by itself.
		await delay(100)
		expect(session.getSnapshot().status).toBe("incompatible")
	})

	test("a subscriber that pulls late still converges to the writer's text after 300 pushes", async () => {
		server = await startServer()
		const docId = "slow1"
		const a = rawClient(server.url)
		const b = rawClient(server.url)
		await Promise.all([openSocket(a.socket), openSocket(b.socket)])
		await a.api.system.hello({ protocol: PROTOCOL_VERSION, sessionId: "slow-reader-01" })
		await b.api.system.hello({ protocol: PROTOCOL_VERSION, sessionId: "slow-writer-01" })

		// A subscribes and receives the ready frame, then stops pulling.
		const framesA = a.api.docs.watch({ docId })[Symbol.asyncIterator]()
		const ready = await framesA.next()
		expect(ready.value).toEqual({ t: "ready" })
		const docA = new Y.Doc()
		const initial = await a.api.docs.sync({ docId, sv: toBase64(Y.encodeStateVector(docA)) })
		Y.applyUpdate(docA, fromBase64(initial.update))

		const mergedBefore = server.store.metrics.merged
		// B writes 300 single-character edits, each pushed as its own update.
		const docB = new Y.Doc()
		const textB = docB.getText("md")
		const pending: Uint8Array[] = []
		docB.on("update", (u: Uint8Array) => pending.push(u))
		for (let i = 0; i < 300; i++) {
			textB.insert(textB.length, String.fromCharCode(97 + (i % 26)))
			const u = pending.shift()!
			await b.api.docs.push({ docId, update: toBase64(u) })
		}
		await waitFor(() => server.store.text(docId).length === 300, "server has 300 chars")

		// A has not called next() since ready. kkrpc already pushed up to the credit window to A's
		// side of the stream; everything after that waits in A's server-side mailbox.

		// A pulls until it has everything. Frames are applied in order, so this must converge to B's text.
		let pulls = 0
		while (docA.getText("md").toString() !== textB.toString() && pulls < 400) {
			const frame = await framesA.next()
			expect(frame.done).toBe(false)
			pulls++
			Y.applyUpdate(docA, fromBase64((frame.value as { t: "u"; u: string }).u))
		}
		// kkrpc's stream credit window (STREAM_CREDIT_WINDOW = 32) let the server send 31 frames after
		// the ready frame before A pulled; the other 269 updates waited in A's mailbox and arrive as
		// ONE merged frame. Without merging, A would need 300 pulls.
		expect(pulls).toBe(32)
		expect(server.store.metrics.merged - mergedBefore).toBe(1)
		expect(docA.getText("md").toString()).toBe(textB.toString())
		expect(docA.getText("md").toString()).toBe(server.store.text(docId))
		await framesA.return?.()
	})

	test("one connection cannot open more than one watch per document or 8 subscriptions", async () => {
		server = await startServer()
		const frames = await rawFrames(server.url, [
			{
				t: "q",
				id: "h",
				op: "call",
				p: ["system", "hello"],
				a: [{ protocol: PROTOCOL_VERSION, sessionId: "many-watches-01" }]
			},
			...Array.from({ length: 500 }, (_, i) => ({
				t: "q",
				id: `w${i}`,
				op: "call",
				p: ["docs", "watch"],
				a: [{ docId: "grow" }]
			}))
		])
		const refused = frames.filter((f) => /too_many_subscriptions/.test(f.e?.m ?? "")).length
		expect(refused).toBe(499)
		expect(server.store.subscribers("grow")).toBe(1)

		// Total cap: 8 subscriptions across documents and kinds.
		const more = await rawFrames(server.url, [
			{
				t: "q",
				id: "h",
				op: "call",
				p: ["system", "hello"],
				a: [{ protocol: PROTOCOL_VERSION, sessionId: "many-watches-02" }]
			},
			...Array.from({ length: 12 }, (_, i) => ({
				t: "q",
				id: `w${i}`,
				op: "call",
				p: ["docs", "watch"],
				a: [{ docId: `cap-${i}` }]
			}))
		])
		const refusedTotal = more.filter((f) => /too_many_subscriptions/.test(f.e?.m ?? "")).length
		expect(refusedTotal).toBe(4)
	})

	test("a flood of pushes from one connection is rate limited", async () => {
		server = await startServer()
		const doc = new Y.Doc()
		const text = doc.getText("md")
		const updates: string[] = []
		doc.on("update", (u: Uint8Array) => updates.push(toBase64(u)))
		for (let i = 0; i < 1000; i++) text.insert(text.length, "x")
		const frames = await rawFrames(server.url, [
			{
				t: "q",
				id: "h",
				op: "call",
				p: ["system", "hello"],
				a: [{ protocol: PROTOCOL_VERSION, sessionId: "push-flood-0001" }]
			},
			...updates.map((u, i) => ({
				t: "q",
				id: `p${i}`,
				op: "call",
				p: ["docs", "push"],
				a: [{ docId: "flood", update: u }]
			}))
		])
		const limited = frames.filter((f) => /rate_limited/.test(f.e?.m ?? "")).length
		const accepted = frames.filter((f) => f.id.startsWith("p") && f.e === undefined).length
		expect(limited).toBeGreaterThan(0)
		// Burst 400, refilled at 200 per second while the flood is processed.
		expect(accepted).toBeLessThan(600)
		expect(accepted + limited).toBe(1000)
	})
})

interface RawReply {
	t: "r"
	id: string
	v?: unknown
	e?: { m: string }
}

/** Send raw kkrpc request frames over one plain WebSocket; resolve with every reply. */
async function rawFrames(url: string, frames: Array<Record<string, unknown>>): Promise<RawReply[]> {
	const ws = new WebSocket(url)
	await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve(), { once: true }))
	const replies = new Map<string, RawReply>()
	ws.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data)) as RawReply
		if (message.t === "r") replies.set(message.id, message)
	})
	// hello first, and wait for it, so the rest is not refused for a missing hello.
	ws.send(JSON.stringify(frames[0]))
	await waitFor(() => replies.has(String(frames[0]!.id)), "hello reply")
	for (const frame of frames.slice(1)) ws.send(JSON.stringify(frame))
	await waitFor(() => replies.size === frames.length, "all replies", 10_000)
	ws.close()
	return [...replies.values()]
}
