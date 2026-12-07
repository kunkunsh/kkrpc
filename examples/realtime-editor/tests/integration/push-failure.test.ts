/**
 * What a tab does when a push fails. A permanent rejection (too large, document full, invalid,
 * schema) blocks pushing for this tab and says so; a transient failure resyncs and loses nothing.
 */
import { afterEach, describe, expect, test } from "bun:test"
import type { DocSession } from "../../src/client/lib/doc-session.ts"
import type { EditorServer } from "../../src/server/create-server.ts"
import { makeSession, online, startServer, waitFor } from "./helpers.ts"

let server: EditorServer
const sessions: DocSession[] = []
afterEach(async () => {
	for (const s of sessions.splice(0)) s.dispose()
	await server?.close()
})

/** Fixed pause, only for "nothing happens" assertions (for example: no reconnect loop). */
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function open(docId: string, extra = {}): Promise<DocSession> {
	const s = makeSession(server, docId, extra)
	sessions.push(s)
	s.connect()
	await waitFor(() => online(s), "online")
	return s
}

/**
 * A socket factory whose FIRST socket intercepts the first outgoing `docs.push` frame and either
 * closes the socket instead of sending it (a drop with the push in flight) or rewrites the method
 * so the server rejects it with a non-permanent error on a live connection.
 */
function faultySockets(url: string, mode: "drop" | "reject") {
	let armed = true
	return (socketUrl: string) => {
		const real = new WebSocket(socketUrl ?? url)
		if (!armed) return real
		return new Proxy(real, {
			get(target, prop) {
				if (prop === "send") {
					return (data: string) => {
						if (armed && typeof data === "string" && data.includes('"push"')) {
							armed = false
							if (mode === "drop") return target.close()
							return target.send(data.replace('"push"', '"pushNowhere"'))
						}
						return target.send(data)
					}
				}
				const value = Reflect.get(target, prop, target)
				return typeof value === "function" ? value.bind(target) : value
			}
		}) as unknown as WebSocket
	}
}

describe("push failures", () => {
	test("a permanently rejected push blocks this tab, stays online, and does not loop", async () => {
		server = await startServer()
		const a = await open("stuck")
		const b = await open("stuck")
		const c = await open("stuck")
		expect(a.getSnapshot().blocked).toBeNull()

		a.ytext.insert(0, "x".repeat(9 * 1024 * 1024)) // above the 8 MiB cap: the schema rejects it
		await waitFor(() => a.getSnapshot().blocked !== null, "a is blocked", 10_000)
		expect(a.getSnapshot().blocked).toContain("RPC input validation failed")
		expect(a.getSnapshot().status).toBe("online")
		await pause(1000)
		expect(a.getSnapshot().metrics.reconnects).toBe(0)
		expect(a.getSnapshot().status).toBe("online")

		// Later small edits stay local: never pushed (they would depend on the refused update).
		const pushes = a.getSnapshot().metrics.pushes
		a.ytext.insert(0, "small later edit ")
		expect(a.ytext.toString().startsWith("small later edit ")).toBe(true)
		await pause(200)
		expect(a.getSnapshot().metrics.pushes).toBe(pushes)
		expect(server.store.text("stuck")).not.toContain("small later edit")

		// Other tabs keep working with each other, and A still receives their edits.
		c.ytext.insert(0, "from c ")
		await waitFor(() => b.ytext.toString().startsWith("from c "), "b receives c's edit")
		await waitFor(() => a.ytext.toString().includes("from c "), "a receives c's edit")

		// A drop does not turn the block into a reconnect loop.
		server.dropConnections()
		await waitFor(
			() => a.getSnapshot().metrics.reconnects >= 1 && online(a) && online(b),
			"a dropped and came back online",
			8000
		)
		const after = a.getSnapshot().metrics.reconnects
		await pause(1000)
		expect(a.getSnapshot().metrics.reconnects).toBe(after)
		expect(a.getSnapshot().status).toBe("online")
		expect(a.getSnapshot().blocked).not.toBeNull()
	})

	test("a push lost to a socket drop is resent by the resync", async () => {
		server = await startServer()
		const a = await open("transient-drop", { createSocket: faultySockets("", "drop") })
		const b = await open("transient-drop")
		a.ytext.insert(0, "survives the drop")
		await waitFor(
			() => b.ytext.toString() === "survives the drop" && online(a),
			"b converges with a",
			8000
		)
		expect(a.getSnapshot().blocked).toBeNull()
		expect(server.store.text("transient-drop")).toBe("survives the drop")
	})

	test("a non-permanent rejection on a live connection resyncs instead of dropping the edit", async () => {
		server = await startServer()
		const a = await open("transient-reject", { createSocket: faultySockets("", "reject") })
		const b = await open("transient-reject")
		a.ytext.insert(0, "not lost")
		await waitFor(() => b.ytext.toString() === "not lost", "b converges with a", 8000)
		a.ytext.insert(8, " and later")
		await waitFor(() => b.ytext.toString() === "not lost and later", "later edits flow", 8000)
		expect(a.getSnapshot().blocked).toBeNull()
		expect(server.store.text("transient-reject")).toBe("not lost and later")
	})
})
