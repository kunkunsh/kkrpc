/**
 * Room lifetime: read-only calls never create documents, empty documents are freed when their
 * last user leaves, so fresh ids never exhaust LIMITS.maxDocs.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { dispose, wrap } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"
import * as Y from "yjs"
import type { DocSession } from "../../src/client/lib/doc-session.ts"
import type { EditorServer } from "../../src/server/create-server.ts"
import type { EditorAPI } from "../../src/shared/api.ts"
import { LIMITS, PROTOCOL_VERSION, toBase64 } from "../../src/shared/model.ts"
import { makeSession, online, startServer, waitFor } from "./helpers.ts"

let server: EditorServer
const sessions: DocSession[] = []
afterEach(async () => {
	for (const s of sessions.splice(0)) s.dispose()
	await server?.close()
})

async function rawConnection(sessionId: string) {
	const socket = new WebSocket(server.url)
	await new Promise((r) => socket.addEventListener("open", r, { once: true }))
	const api = wrap<EditorAPI>(webSocketTransport(socket))
	await api.system.hello({ protocol: PROTOCOL_VERSION, sessionId })
	return {
		api,
		close: () => {
			dispose(api)
			socket.close()
		}
	}
}

const emptySv = toBase64(Y.encodeStateVector(new Y.Doc()))

describe("document rooms", () => {
	test("sync, watchPresence and watch on 48 new ids leave no rooms behind after disconnect", async () => {
		server = await startServer()
		const start = server.store.docCount
		const c = await rawConnection("rooms-probe-0001")
		const watches: Array<AsyncIterator<unknown>> = []
		for (let i = 0; i < 48; i++) {
			const docId = `fresh-${i}`
			const synced = await c.api.docs.sync({ docId, sv: emptySv })
			expect(synced.update).toBe(toBase64(Y.encodeStateAsUpdate(new Y.Doc())))
			const presence = c.api.system.watchPresence({ docId })[Symbol.asyncIterator]()
			expect((await presence.next()).value).toEqual({ clients: 0 })
			await presence.return?.()
		}
		// Read-only calls created nothing.
		expect(server.store.docCount).toBe(start)
		// A few live watches do create rooms (the per-connection subscription cap allows these).
		for (let i = 0; i < 4; i++) {
			const it = c.api.docs.watch({ docId: `fresh-${i}` })[Symbol.asyncIterator]()
			expect((await it.next()).value).toEqual({ t: "ready" })
			watches.push(it)
		}
		expect(server.store.docCount).toBe(start + 4)
		c.close()
		await waitFor(() => server.store.docCount === start, "rooms freed after disconnect")

		// The ids are reusable: two tabs on one of them still sync.
		const a = makeSession(server, "fresh-0")
		const b = makeSession(server, "fresh-0")
		sessions.push(a, b)
		a.connect()
		b.connect()
		await waitFor(() => online(a) && online(b), "both online")
		a.ytext.insert(0, "reused")
		await waitFor(() => b.ytext.toString() === "reused", "b sees the edit")
	})

	test("opening and closing 200 fresh document ids one after another never hits maxDocs", async () => {
		server = await startServer()
		const start = server.store.docCount
		for (let i = 0; i < 200; i++) {
			const s = makeSession(server, `seq-${i}`)
			s.connect()
			await waitFor(() => online(s), `session ${i} online`)
			s.dispose()
			await waitFor(() => server.store.docCount === start, `room ${i} freed`)
		}
		expect(200).toBeGreaterThan(LIMITS.maxDocs)
	})

	test("a document with text stays after everyone leaves", async () => {
		server = await startServer()
		const a = makeSession(server, "keeps-text")
		sessions.push(a)
		a.connect()
		await waitFor(() => online(a), "online")
		a.ytext.insert(0, "kept")
		await waitFor(() => server.store.text("keeps-text") === "kept", "server has text")
		a.dispose()
		await waitFor(() => server.connections() === 0, "socket closed")
		expect(server.store.docCount).toBe(1)
		expect(server.store.text("keeps-text")).toBe("kept")
	})
})
