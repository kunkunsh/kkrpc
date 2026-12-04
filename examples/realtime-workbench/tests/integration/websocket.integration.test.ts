/**
 * Real TCP WebSocket integration. Each test starts its own server on an ephemeral
 * port and connects independent clients. No in-process shortcut touches the store
 * from the client side: every read and write goes through kkrpc.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { dispose, wrap } from "kkrpc/streaming"
import { webSocketClientTransport } from "kkrpc/ws"
import WS from "ws"
import { WorkbenchClient } from "../../src/client/workbench-client.ts"
import { createWorkbenchServer, type WorkbenchServer } from "../../src/server/create-server.ts"
import type { WorkbenchAPI } from "../../src/shared/api.ts"
import { DOMAIN_VERSION } from "../../src/shared/model.ts"

let server: WorkbenchServer
let clients: WorkbenchClient[] = []
let seq = 0
const BACKOFF = [20, 40, 80]

function newClient(label: string): WorkbenchClient {
	const c = new WorkbenchClient({
		url: server.url,
		sessionId: `itest-session-${String(++seq).padStart(4, "0")}`,
		label,
		backoffMs: BACKOFF
	})
	clients.push(c)
	c.connect()
	return c
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`)
		await new Promise((r) => setTimeout(r, 10))
	}
}

const online = (c: WorkbenchClient) =>
	c.getSnapshot().status === "online" && !!c.getSnapshot().snapshot
const revisionOf = (c: WorkbenchClient) => c.getSnapshot().snapshot?.revision

beforeEach(async () => {
	server = await createWorkbenchServer({ port: 0, heartbeatMs: 60_000 })
})

afterEach(async () => {
	for (const c of clients) c.dispose()
	clients = []
	await server.close()
})

describe("two real clients", () => {
	test("an answer on A appears on B and both converge on the same revision", async () => {
		const a = newClient("A")
		const b = newClient("B")
		await waitFor(() => online(a) && online(b), "both online")
		const q = a.getSnapshot().snapshot!.questions.find((x) => x.status === "pending")!
		await a.resolveQuestion(q, "sqlite")

		await waitFor(
			() =>
				b.getSnapshot().snapshot?.questions.some((x) => x.id === q.id && x.status === "resolved") ??
				false,
			"B sees answer"
		)
		await waitFor(
			() => revisionOf(a) === revisionOf(b) && revisionOf(b) === server.store.snapshot().revision,
			"convergence"
		)
		const answered = b.getSnapshot().snapshot!.questions.find((x) => x.id === q.id)!
		expect(answered.status === "resolved" && answered.answerId).toBe("sqlite")
	})

	test("concurrent answers: exactly one transition, loser is told, both converge", async () => {
		const a = newClient("A")
		const b = newClient("B")
		await waitFor(() => online(a) && online(b), "both online")
		await a.runScenario()
		await waitFor(
			() =>
				b
					.getSnapshot()
					.snapshot?.questions.some((x) => x.status === "pending" && x.itemId === "item-102") ??
				false,
			"B sees question"
		)
		const qA = a
			.getSnapshot()
			.snapshot!.questions.find((x) => x.status === "pending" && x.itemId === "item-102")!
		const qB = b.getSnapshot().snapshot!.questions.find((x) => x.id === qA.id)!
		const before = server.store.snapshot().revision

		await Promise.all([a.resolveQuestion(qA, "yes"), b.resolveQuestion(qB, "no")])

		const decisions = server.store
			.snapshot()
			.activity.filter((x) => x.kind === "decision" && x.itemId === "item-102")
		expect(decisions.length).toBe(1)
		expect(server.store.snapshot().revision).toBe(before + 1)
		const loserNotes = [...a.getSnapshot().notices, ...b.getSnapshot().notices]
			.map((n) => n.text)
			.join("\n")
		expect(loserNotes).toContain("Already answered by")
		await waitFor(
			() => revisionOf(a) === revisionOf(b) && revisionOf(a) === server.store.snapshot().revision,
			"converge after race"
		)
	})

	test("a late joiner receives the latest committed state in its first snapshot", async () => {
		const a = newClient("A")
		await waitFor(() => online(a), "A online")
		await a.addComment(server.store.snapshot().items[0].id, "before C joins")
		const comments = await waitForValue(() => server.store.snapshot().comments.length, 1)
		expect(comments).toBe(1)

		const c = newClient("C")
		await waitFor(() => online(c), "C online")
		expect(revisionOf(c)).toBe(server.store.snapshot().revision)
		expect(c.getSnapshot().snapshot!.comments.map((x) => x.text)).toEqual(["before C joins"])
	})

	test("intentional disconnect does not reconnect; reconnect catches up with every committed change", async () => {
		const a = newClient("A")
		const b = newClient("B")
		await waitFor(() => online(a) && online(b), "both online")
		b.disconnect()
		expect(b.getSnapshot().status).toBe("offline")
		await waitFor(() => server.hub.metrics().subscriptions === 1, "B subscription removed")

		const item = server.store.snapshot().items[0].id
		await a.addComment(item, "missed one")
		await a.addComment(item, "missed two")
		await a.runScenario()
		await new Promise((r) => setTimeout(r, 120))
		expect(b.getSnapshot().status).toBe("offline")

		b.connect()
		await waitFor(() => online(b), "B back online")
		await waitFor(() => revisionOf(b) === server.store.snapshot().revision, "B catches up")
		expect(b.getSnapshot().snapshot!.comments.map((x) => x.text)).toEqual([
			"missed one",
			"missed two"
		])
	})

	test("a real TCP drop reconnects with a new generation and a full snapshot", async () => {
		const a = newClient("A")
		await waitFor(() => online(a), "A online")
		const generation = a.getSnapshot().generation
		server.dropConnections()
		await waitFor(
			() => a.getSnapshot().status !== "online" || a.getSnapshot().generation !== generation,
			"drop observed"
		)
		await waitFor(
			() => online(a) && a.getSnapshot().generation > generation,
			"A back online after drop"
		)
		await waitFor(
			() => revisionOf(a) === server.store.snapshot().revision,
			"snapshot after reconnect"
		)
	})

	test("cleanup: after clients dispose, subscriptions and connections return to baseline", async () => {
		const a = newClient("A")
		const b = newClient("B")
		await waitFor(() => online(a) && online(b), "both online")
		expect(server.hub.metrics().subscriptions).toBe(2)
		a.dispose()
		b.dispose()
		await waitFor(
			() => server.hub.metrics().subscriptions === 0 && server.stats.connections === 0,
			"baseline"
		)
	})
})

describe("raw kkrpc channel contract", () => {
	test("breaking out of watch() unregisters the subscriber while idle (no new commits)", async () => {
		const raw = wrap<WorkbenchAPI>(webSocketClientTransport({ url: server.url }))
		await raw.system.hello({
			domainVersion: DOMAIN_VERSION,
			label: "raw",
			sessionId: "raw-session-01"
		})
		let seen = 0
		for await (const frame of raw.workbench.watch()) {
			expect(frame.type).toBe("snapshot")
			seen++
			break
		}
		expect(seen).toBe(1)
		await waitFor(
			() => server.hub.metrics().subscriptions === 0,
			"idle cancellation removes subscriber"
		)
		dispose(raw)
	})

	test("calls before hello are rejected by the server", async () => {
		const raw = wrap<WorkbenchAPI>(webSocketClientTransport({ url: server.url }))
		await expect(raw.workbench.getSnapshot()).rejects.toThrow("hello is required")
		dispose(raw)
	})

	test("invalid input is rejected by the kkrpc validation plugin before any method runs", async () => {
		const raw = wrap<WorkbenchAPI>(webSocketClientTransport({ url: server.url }))
		await raw.system.hello({
			domainVersion: DOMAIN_VERSION,
			label: "raw",
			sessionId: "raw-session-02"
		})
		const before = server.store.snapshot().revision
		const q = server.store.snapshot().questions[0]
		const valid = {
			questionId: q.id,
			answerId: "sqlite",
			expectedVersion: q.version,
			requestId: "req-valid-0001"
		}
		const bad: unknown[] = [
			{ ...valid, questionId: "../../etc" },
			{ ...valid, requestId: "short" },
			{ ...valid, expectedVersion: "1" },
			{ ...valid, expectedVersion: 0 },
			{ ...valid, extraField: true },
			{ questionId: q.id }
		]
		for (const input of bad) {
			await expect(raw.questions.resolve(input as never)).rejects.toThrow(
				'input validation failed for "questions.resolve"'
			)
		}
		expect(server.store.snapshot().revision).toBe(before)

		// The same call with valid input still goes through, so the rejections above were the schema's doing.
		const ok = await raw.questions.resolve(valid)
		expect(ok.ok).toBe(true)
		dispose(raw)
	})

	test("oversized or empty comments and a bad hello are rejected at the boundary", async () => {
		const raw = wrap<WorkbenchAPI>(webSocketClientTransport({ url: server.url }))
		await expect(
			raw.system.hello({ domainVersion: DOMAIN_VERSION, label: "raw", sessionId: "no" })
		).rejects.toThrow('input validation failed for "system.hello"')
		await raw.system.hello({
			domainVersion: DOMAIN_VERSION,
			label: "raw",
			sessionId: "raw-session-04"
		})
		const itemId = server.store.snapshot().items[0].id
		await expect(
			raw.items.addComment({ itemId, text: "x".repeat(3000), requestId: "req-comment-big" })
		).rejects.toThrow('input validation failed for "items.addComment"')
		await expect(
			raw.items.addComment({ itemId, text: "   ", requestId: "req-comment-blank" })
		).rejects.toThrow('input validation failed for "items.addComment"')
		expect(server.store.snapshot().comments.length).toBe(0)
		dispose(raw)
	})

	test("unsupported domain version is refused at hello", async () => {
		const raw = wrap<WorkbenchAPI>(webSocketClientTransport({ url: server.url }))
		await expect(
			raw.system.hello({ domainVersion: 999, label: "old", sessionId: "raw-session-03" })
		).rejects.toThrow("unsupported domain version")
		dispose(raw)
	})
})

describe("hostile or broken connections", () => {
	test("an Origin that is not on the allowlist gets HTTP 403 and no session", async () => {
		const message = await new Promise<string>((resolve) => {
			const ws = new WS(server.url, { headers: { origin: "https://evil.example" } })
			ws.on("error", (err) => resolve(err.message))
			ws.on("open", () => resolve("opened"))
		})
		expect(message).toContain("403")
		expect(server.stats.connections).toBe(0)
	})

	test("an oversized frame closes the socket (1009) and commits nothing", async () => {
		const before = server.store.snapshot().revision
		const code = await new Promise<number>((resolve, reject) => {
			const ws = new WS(server.url)
			ws.on("open", () => ws.send("x".repeat(300 * 1024)))
			ws.on("close", (c) => resolve(c))
			ws.on("error", () => {})
			setTimeout(() => reject(new Error("no close")), 5000)
		})
		expect(code).toBe(1009)
		expect(server.store.snapshot().revision).toBe(before)
	})

	test("a non-/rpc path is not upgraded", async () => {
		const message = await new Promise<string>((resolve) => {
			const ws = new WS(server.url.replace("/rpc", "/nope"))
			ws.on("error", (err) => resolve(err.message))
			ws.on("open", () => resolve("opened"))
		})
		expect(message).toContain("404")
	})
})

describe("presence", () => {
	test("connected clients are listed, and disconnects remove them without touching the domain revision", async () => {
		const a = newClient("Alpha-tab")
		const b = newClient("Beta-tab")
		await waitFor(() => online(a) && online(b), "both online")
		await waitFor(
			() => a.getSnapshot().presence.length === 2 && b.getSnapshot().presence.length === 2,
			"both see two clients"
		)
		expect(
			a
				.getSnapshot()
				.presence.map((p) => p.label)
				.sort()
		).toEqual(["Alpha-tab", "Beta-tab"])
		const rev = server.store.snapshot().revision
		b.dispose()
		await waitFor(() => a.getSnapshot().presence.length === 1, "A sees B leave")
		expect(a.getSnapshot().presence[0].label).toBe("Alpha-tab")
		expect(server.store.snapshot().revision).toBe(rev)
	})

	test("after a real TCP drop both clients reconnect and presence returns to exactly two", async () => {
		const a = newClient("Alpha-tab")
		const b = newClient("Beta-tab")
		await waitFor(
			() => a.getSnapshot().presence.length === 2 && b.getSnapshot().presence.length === 2,
			"two present"
		)
		server.dropConnections()
		await waitFor(() => online(a) && online(b) && server.presence.size === 2, "both reconnected")
		await waitFor(
			() => a.getSnapshot().presence.length === 2 && b.getSnapshot().presence.length === 2,
			"presence restored"
		)
	})
})

async function waitForValue<T>(read: () => T, expected: T, timeoutMs = 5000): Promise<T> {
	await waitFor(() => read() === expected, `value ${String(expected)}`, timeoutMs)
	return read()
}
