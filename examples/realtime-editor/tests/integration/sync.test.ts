import { afterEach, describe, expect, test } from "bun:test"
import type { DocSession } from "../../src/client/lib/doc-session.ts"
import type { EditorServer } from "../../src/server/create-server.ts"
import { sampleDocument } from "../../src/shared/model.ts"
import { makeSession, online, startServer, waitFor } from "./helpers.ts"

let server: EditorServer
let sessions: DocSession[] = []
afterEach(async () => {
	for (const s of sessions) s.dispose()
	sessions = []
	await server?.close()
})

async function open(docId: string, extra = {}): Promise<DocSession> {
	const s = makeSession(server, docId, extra)
	sessions.push(s)
	s.connect()
	await waitFor(() => online(s), "session online")
	return s
}

describe("realtime editor sync over a real WebSocket", () => {
	test("welcome document is seeded and reaches a new client", async () => {
		server = await startServer()
		const a = await open("welcome")
		expect(a.ytext.toString()).toContain("Welcome to the kkrpc realtime editor")
		expect(a.getSnapshot().hasSynced).toBe(true)
	})

	test("an edit in one tab appears in the other, and the author is not echoed", async () => {
		server = await startServer()
		const a = await open("doc1")
		const b = await open("doc1")
		a.ytext.insert(0, "hello")
		await waitFor(() => b.ytext.toString() === "hello", "b receives hello")
		b.ytext.insert(5, " world")
		await waitFor(() => a.ytext.toString() === "hello world", "a receives world")
		// a pushed twice at most; it never received its own update back as a frame.
		expect(a.getSnapshot().metrics.frames).toBe(2) // initial sync diff + b's edit
		expect(server.store.text("doc1")).toBe("hello world")
	})

	test("concurrent edits at the same position converge", async () => {
		server = await startServer()
		const a = await open("doc2")
		const b = await open("doc2")
		a.ytext.insert(0, "<A>")
		b.ytext.insert(0, "<B>")
		await waitFor(
			() => a.ytext.toString().length === 6 && a.ytext.toString() === b.ytext.toString(),
			"converge"
		)
		expect(a.ytext.toString()).toContain("<A>")
		expect(a.ytext.toString()).toContain("<B>")
		expect(server.store.text("doc2")).toBe(a.ytext.toString())
	})

	test("a late joiner receives the whole document", async () => {
		server = await startServer()
		const a = await open("doc3")
		a.ytext.insert(0, sampleDocument(20))
		await waitFor(
			() => server.store.text("doc3").length === sampleDocument(20).length,
			"server has doc"
		)
		const b = await open("doc3")
		expect(b.ytext.toString()).toBe(sampleDocument(20))
	})

	test("one keystroke in a 1 MB document sends under 1 KiB", async () => {
		server = await startServer()
		const a = await open("big")
		a.ytext.insert(0, sampleDocument(500))
		const b = await open("big")
		await waitFor(() => b.ytext.length === a.ytext.length, "b has the big doc")
		expect(b.ytext.length).toBeGreaterThan(900_000)
		const before = a.getSnapshot().metrics.bytesOut
		a.ytext.insert(500_000, "x")
		await waitFor(() => a.getSnapshot().metrics.bytesOut > before, "a pushed")
		await waitFor(
			() => b.getSnapshot().metrics.lastIn > 0 && b.ytext.toString().includes("x", 499_990),
			"b got x"
		)
		expect(a.getSnapshot().metrics.lastOut).toBeLessThan(100)
		expect(b.getSnapshot().metrics.lastIn).toBeLessThan(100)
	})

	test("after a disconnect and reconnect only the missing changes are exchanged", async () => {
		server = await startServer()
		const a = await open("doc4")
		const b = await open("doc4")
		a.ytext.insert(0, sampleDocument(500))
		await waitFor(() => b.ytext.length === a.ytext.length, "b has the big doc")
		const reconnects = b.getSnapshot().metrics.reconnects
		const inBefore = b.getSnapshot().metrics.bytesIn
		b.disconnect()
		await waitFor(() => b.getSnapshot().status === "offline", "b offline")
		a.ytext.insert(10, "abc")
		await waitFor(() => server.store.text("doc4").includes("abc"), "server has abc")
		b.connect()
		await waitFor(() => online(b) && b.ytext.toString() === a.ytext.toString(), "b caught up")
		expect(b.getSnapshot().metrics.bytesIn - inBefore).toBeLessThan(1024)
		// An intentional disconnect and connect is not counted as a reconnect (only drops are).
		expect(b.getSnapshot().metrics.reconnects).toBe(reconnects)
	})

	test("offline edits on both sides merge after reconnect", async () => {
		server = await startServer()
		const a = await open("doc5")
		const b = await open("doc5")
		a.ytext.insert(0, "base ")
		await waitFor(() => b.ytext.toString() === "base ", "b has base")
		a.disconnect()
		b.disconnect()
		await waitFor(
			() => a.getSnapshot().status === "offline" && b.getSnapshot().status === "offline",
			"both offline"
		)
		a.ytext.insert(5, "from-a ")
		b.ytext.insert(5, "from-b ")
		a.connect()
		b.connect()
		await waitFor(
			() => online(a) && online(b) && a.ytext.toString() === b.ytext.toString(),
			"merged"
		)
		expect(a.ytext.toString()).toContain("from-a")
		expect(a.ytext.toString()).toContain("from-b")
		expect(server.store.text("doc5")).toBe(a.ytext.toString())
	})

	test("a server-side connection drop reconnects by itself and keeps editing", async () => {
		server = await startServer()
		const a = await open("doc6")
		const b = await open("doc6")
		a.ytext.insert(0, "one")
		await waitFor(() => b.ytext.toString() === "one", "b has one")
		server.dropConnections()
		a.ytext.insert(3, "+two") // typed while the connection is down
		await waitFor(() => online(a) && online(b), "both back online", 8000)
		await waitFor(
			() => b.ytext.toString() === "one+two" && a.ytext.toString() === "one+two",
			"caught up"
		)
		expect(a.getSnapshot().metrics.reconnects).toBeGreaterThan(0)
	})

	test("the connection count is shared and drops when a tab leaves", async () => {
		server = await startServer()
		const a = await open("doc7")
		await waitFor(() => a.getSnapshot().clients === 1, "one client")
		const b = await open("doc7")
		await waitFor(
			() => a.getSnapshot().clients === 2 && b.getSnapshot().clients === 2,
			"two clients"
		)
		b.dispose()
		await waitFor(() => a.getSnapshot().clients === 1, "one client again")
	})

	test("the client count is per document, not per server", async () => {
		server = await startServer()
		const a = await open("room-a")
		const b = await open("room-b")
		const c = await open("room-a")
		await waitFor(
			() => a.getSnapshot().clients === 2 && c.getSnapshot().clients === 2,
			"room-a has two"
		)
		expect(b.getSnapshot().clients).toBe(1)
		c.dispose()
		await waitFor(() => a.getSnapshot().clients === 1, "room-a back to one")
		expect(b.getSnapshot().clients).toBe(1)
	})

	test("malformed and oversize input is rejected and the document survives", async () => {
		server = await startServer()
		const a = await open("doc8")
		a.ytext.insert(0, "safe")
		await waitFor(() => server.store.text("doc8") === "safe", "server has safe")
		const api = a.api!
		await expect(api.docs.push({ docId: "doc8", update: "!!!not base64" })).rejects.toThrow()
		await expect(api.docs.push({ docId: "bad id with spaces", update: "AAA=" })).rejects.toThrow()
		await expect(api.docs.push({ docId: "doc8", update: "/////w==" })).rejects.toThrow() // valid base64, not a Yjs update
		expect(server.store.text("doc8")).toBe("safe")
		expect((await api.system.metrics()).rejectedPushes).toBeGreaterThanOrEqual(1)
	})

	test("a hostile browser origin cannot open the socket", async () => {
		server = await startServer()
		const ws = new WebSocket(server.url, { headers: { Origin: "http://evil.example" } } as never)
		const outcome = await new Promise<string>((resolve) => {
			ws.addEventListener("open", () => resolve("open"))
			ws.addEventListener("error", () => resolve("error"))
			ws.addEventListener("close", () => resolve("close"))
		})
		expect(outcome).not.toBe("open")
	})
})
