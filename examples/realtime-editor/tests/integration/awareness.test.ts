import { afterEach, describe, expect, test } from "bun:test"
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from "lib0/encoding"
import { encodeAwarenessUpdate } from "y-protocols/awareness"
import * as Y from "yjs"
import type { DocSession } from "../../src/client/lib/doc-session.ts"
import type { EditorServer } from "../../src/server/create-server.ts"
import type { EditorAPI } from "../../src/shared/api.ts"
import { toBase64 } from "../../src/shared/model.ts"
import { makeSession, online, startServer, waitFor } from "./helpers.ts"

let server: EditorServer
let sessions: DocSession[] = []
afterEach(async () => {
	for (const s of sessions) s.dispose()
	sessions = []
	await server?.close()
})

async function open(docId: string, name: string, color = "#3e63dd"): Promise<DocSession> {
	const s = makeSession(server, docId)
	s.awareness.setLocalStateField("user", { name, color, colorLight: `${color}33` })
	sessions.push(s)
	s.connect()
	await waitFor(() => online(s), "online")
	return s
}
const apiOf = (s: DocSession) => (s as unknown as { attempt: { api: EditorAPI } }).attempt.api
const peers = (s: DocSession) =>
	[...s.awareness.getStates().entries()]
		.filter(([id]) => id !== s.ydoc.clientID)
		.map(([, st]) => (st as { user?: { name: string } }).user?.name)

/** A hand-built awareness update, the same bytes y-protocols would produce, for any state. */
function rawAwareness(clientID: number, clock: number, state: unknown): string {
	const e = createEncoder()
	writeVarUint(e, 1)
	writeVarUint(e, clientID)
	writeVarUint(e, clock)
	writeVarString(e, JSON.stringify(state))
	return toBase64(toUint8Array(e))
}

describe("remote cursors (awareness) over kkrpc", () => {
	test("a tab sees the other tab's name, and a late joiner sees existing tabs", async () => {
		server = await startServer()
		const a = await open("aw1", "Fox 11")
		const b = await open("aw1", "Otter 22")
		await waitFor(
			() => peers(a).includes("Otter 22") && peers(b).includes("Fox 11"),
			"both see each other"
		)
		const c = await open("aw1", "Heron 33")
		await waitFor(() => peers(c).length === 2, "late joiner sees both")
	})

	test("awareness is per document", async () => {
		server = await startServer()
		const a = await open("aw-x", "Fox 11")
		const b = await open("aw-y", "Otter 22")
		await new Promise((r) => setTimeout(r, 300))
		expect(peers(a)).toEqual([])
		expect(peers(b)).toEqual([])
	})

	test("a tab that leaves disappears from the others immediately", async () => {
		server = await startServer()
		const a = await open("aw2", "Fox 11")
		const b = await open("aw2", "Otter 22")
		await waitFor(() => peers(a).includes("Otter 22"), "a sees b")
		b.dispose()
		await waitFor(() => peers(a).length === 0, "a no longer sees b")
	})

	test("going offline clears other tabs' cursors locally; reconnecting restores them", async () => {
		server = await startServer()
		const a = await open("aw3", "Fox 11")
		const b = await open("aw3", "Otter 22")
		await waitFor(() => peers(a).length === 1 && peers(b).length === 1, "see each other")
		b.disconnect()
		await waitFor(() => peers(b).length === 0 && peers(a).length === 0, "cleared on both sides")
		b.connect()
		await waitFor(() => peers(a).includes("Otter 22") && peers(b).includes("Fox 11"), "restored")
	})

	test("the cursor position travels as a relative position and survives remote edits", async () => {
		server = await startServer()
		const a = await open("aw4", "Fox 11")
		const b = await open("aw4", "Otter 22")
		a.ytext.insert(0, "hello world")
		await waitFor(() => b.ytext.toString() === "hello world", "synced")
		const rel = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(a.ytext, 5))
		a.awareness.setLocalStateField("cursor", { anchor: rel, head: rel })
		await waitFor(
			() =>
				[...b.awareness.getStates().values()].some(
					(st) => (st as { cursor?: unknown }).cursor !== undefined
				),
			"cursor arrived"
		)
		b.ytext.insert(0, ">>> ")
		await waitFor(() => a.ytext.toString() === ">>> hello world", "edit arrived")
		const state = [...b.awareness.getStates().entries()].find(
			([id]) => id === a.ydoc.clientID
		)![1] as { cursor: { anchor: unknown } }
		const abs = Y.createAbsolutePositionFromRelativePosition(
			Y.createRelativePositionFromJSON(state.cursor.anchor),
			b.ydoc
		)
		expect(abs?.index).toBe(9) // moved right by the 4 inserted characters
	})

	describe("hostile awareness is rejected and never reaches other tabs", () => {
		const bad: Array<[string, (id: number) => unknown]> = [
			[
				"CSS injection in color",
				() => ({ user: { name: "x", color: "red; background: url(http://evil.example/p.png)" } })
			],
			["color without #", () => ({ user: { name: "x", color: "ff0000" } })],
			[
				"html in colorLight",
				() => ({ user: { name: "x", color: "#ff0000", colorLight: '"><img src=x>' } })
			],
			["name too long", () => ({ user: { name: "x".repeat(33), color: "#ff0000" } })],
			["control characters in name", () => ({ user: { name: "a\u0000b", color: "#ff0000" } })],
			["unknown field", () => ({ user: { name: "x", color: "#ff0000" }, evil: 1 })],
			[
				"unknown user field",
				() => ({ user: { name: "x", color: "#ff0000", href: "javascript:1" } })
			],
			["malformed cursor", () => ({ cursor: { anchor: { type: "nope" }, head: {} } })],
			["cursor not an object", () => ({ cursor: "end" })]
		]
		for (const [label, make] of bad) {
			test(label, async () => {
				server = await startServer()
				const victim = await open("aw5", "Fox 11")
				const attacker = await open("aw5", "Otter 22")
				await waitFor(() => peers(victim).includes("Otter 22"), "victim sees attacker")
				const before = server.store.metrics.rejectedPushes
				await expect(
					apiOf(attacker).awareness.push({
						docId: "aw5",
						update: rawAwareness(attacker.ydoc.clientID, 100, make(attacker.ydoc.clientID))
					})
				).rejects.toThrow(/invalid_awareness/)
				expect(server.store.metrics.rejectedPushes).toBe(before + 1)
				await new Promise((r) => setTimeout(r, 150))
				expect(peers(victim)).toEqual(["Otter 22"]) // unchanged
			})
		}
	})

	test("a connection cannot speak for another tab's client id", async () => {
		server = await startServer()
		const a = await open("aw6", "Fox 11")
		const b = await open("aw6", "Otter 22")
		await waitFor(() => peers(a).includes("Otter 22"), "a sees b")
		await expect(
			apiOf(b).awareness.push({
				docId: "aw6",
				update: rawAwareness(a.ydoc.clientID, 9999, {
					user: { name: "Impostor", color: "#ff0000" }
				})
			})
		).rejects.toThrow(/awareness_spoof/)
		expect((a.awareness.getLocalState() as { user: { name: string } }).user.name).toBe("Fox 11")
	})

	test("oversize and malformed bytes are rejected", async () => {
		server = await startServer()
		const a = await open("aw7", "Fox 11")
		await expect(
			apiOf(a).awareness.push({ docId: "aw7", update: toBase64(new Uint8Array(3000).fill(1)) })
		).rejects.toThrow()
		await expect(
			apiOf(a).awareness.push({ docId: "aw7", update: toBase64(new Uint8Array([255, 255, 255])) })
		).rejects.toThrow(/invalid_awareness/)
		// A well-formed update still works afterwards.
		const ok = encodeAwarenessUpdate(a.awareness, [a.ydoc.clientID])
		await expect(apiOf(a).awareness.push({ docId: "aw7", update: toBase64(ok) })).resolves.toEqual({
			ok: true
		})
	})

	test("pushing awareness before hello is rejected", async () => {
		server = await startServer()
		const { wrap } = await import("kkrpc/streaming")
		const { webSocketTransport } = await import("kkrpc/ws")
		const socket = new WebSocket(server.url)
		await new Promise((r) => socket.addEventListener("open", r, { once: true }))
		const api = wrap<EditorAPI>(webSocketTransport(socket))
		await expect(
			api.awareness.push({ docId: "aw8", update: rawAwareness(1, 1, null) })
		).rejects.toThrow(/hello/)
		socket.close()
	})
})
