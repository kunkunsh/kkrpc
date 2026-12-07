/**
 * Measures real WebSocket traffic (UTF-8 bytes of every frame, both directions) for the main
 * operations, next to the raw CRDT update size. Run: `bun run scripts/measure-wire.ts`.
 *
 * The y-websocket column is COMPUTED, not measured: a binary frame is
 * [messageSync=0][messageYjsUpdate=2][varuint length][update], so raw + 3 or 4 bytes. It excludes
 * WebSocket framing, which both protocols pay equally.
 */
import { DocSession } from "../src/client/lib/doc-session.ts"
import { createEditorServer } from "../src/server/create-server.ts"
import { sampleDocument } from "../src/shared/model.ts"

interface Counter {
	sent: number
	received: number
}

function countingSocketFactory(counter: Counter) {
	return (url: string): WebSocket => {
		const socket = new WebSocket(url)
		const send = socket.send.bind(socket)
		socket.send = (data: string | ArrayBufferLike | Blob | ArrayBufferView) => {
			counter.sent +=
				typeof data === "string"
					? new TextEncoder().encode(data).byteLength
					: (data as ArrayBuffer).byteLength
			send(data as string)
		}
		socket.addEventListener("message", (event) => {
			const data = event.data
			counter.received +=
				typeof data === "string"
					? new TextEncoder().encode(data).byteLength
					: (data as ArrayBuffer).byteLength
		})
		return socket
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, label: string) {
	const end = Date.now() + 8000
	while (Date.now() < end) {
		if (check()) return
		await sleep(5)
	}
	throw new Error(`timeout: ${label}`)
}

const varuintLength = (n: number) => (n < 128 ? 1 : n < 16384 ? 2 : n < 2097152 ? 3 : 4)
const yWebsocketFrame = (raw: number) => 2 + varuintLength(raw) + raw

const server = await createEditorServer({ port: 0, heartbeatMs: 60_000 })
const countA: Counter = { sent: 0, received: 0 }
const countB: Counter = { sent: 0, received: 0 }
let n = 0
const make = (counter: Counter) =>
	new DocSession({
		url: server.url,
		docId: "wire",
		sessionId: `wire-session-${++n}-abcdefgh`,
		createSocket: countingSocketFactory(counter),
		pushDelayMs: 0
	})
const a = make(countA)
const b = make(countB)
a.connect()
b.connect()
await until(
	() => a.getSnapshot().status === "online" && b.getSnapshot().status === "online",
	"online"
)

const rows: Array<[string, number, number, string]> = []
const snapshot = () => ({
	a: { ...countA },
	b: { ...countB },
	aMetrics: { ...a.getSnapshot().metrics },
	bMetrics: { ...b.getSnapshot().metrics }
})

// 1. Paste a 1 MB document in A.
let before = snapshot()
const doc = sampleDocument(500)
a.ytext.insert(0, doc)
await until(() => b.ytext.length === a.ytext.length, "b has the pasted doc")
let after = snapshot()
rows.push([
	"paste 1 MB (A sends)",
	after.aMetrics.bytesOut - before.aMetrics.bytesOut,
	after.a.sent - before.a.sent,
	"client -> server"
])
rows.push([
	"paste 1 MB (B receives)",
	after.bMetrics.bytesIn - before.bMetrics.bytesIn,
	after.b.received - before.b.received,
	"server -> other tab"
])

// 2. One keystroke in the middle, sent alone (averaged over 50 keystrokes, each awaited).
before = snapshot()
const KEYS = 50
for (let i = 0; i < KEYS; i++) {
	const target = b.getSnapshot().metrics.frames + 1
	a.ytext.insert(500_000 + i, "x")
	await until(() => b.getSnapshot().metrics.frames >= target, `keystroke ${i}`)
}
after = snapshot()
rows.push([
	"one keystroke (A sends, incl. reply)",
	Math.round((after.aMetrics.bytesOut - before.aMetrics.bytesOut) / KEYS),
	Math.round((after.a.sent + after.a.received - (before.a.sent + before.a.received)) / KEYS),
	"client <-> server"
])
rows.push([
	"one keystroke (B receives)",
	Math.round((after.bMetrics.bytesIn - before.bMetrics.bytesIn) / KEYS),
	Math.round((after.b.received - before.b.received) / KEYS),
	"server -> other tab"
])

// 3. Late joiner downloads the whole document.
const countC: Counter = { sent: 0, received: 0 }
const c = make(countC)
c.connect()
await until(
	() => c.getSnapshot().status === "online" && c.ytext.length === a.ytext.length,
	"c joined"
)
rows.push([
	"late joiner (whole doc)",
	c.getSnapshot().metrics.bytesIn,
	countC.sent + countC.received,
	"both directions, incl. handshake"
])
c.dispose()

// 4. Reconnect after missing three characters.
b.disconnect()
await until(() => b.getSnapshot().status === "offline", "b offline")
a.ytext.insert(10, "abc")
await sleep(50)
const countB2Before = { ...countB }
const inBefore = b.getSnapshot().metrics.bytesIn
b.connect()
await until(
	() => b.getSnapshot().status === "online" && b.ytext.toString() === a.ytext.toString(),
	"b caught up"
)
rows.push([
	"reconnect, 3 chars missed",
	b.getSnapshot().metrics.bytesIn - inBefore,
	countB.sent + countB.received - countB2Before.sent - countB2Before.received,
	"both directions, incl. handshake"
])

console.log(
	"| operation | raw CRDT bytes | wire bytes (kkrpc, measured) | wire / raw | y-websocket frame (computed) | direction |"
)
console.log("| --- | ---: | ---: | ---: | ---: | --- |")
for (const [name, raw, wire, dir] of rows) {
	const yws =
		raw > 0 && !name.includes("late") && !name.includes("reconnect")
			? String(yWebsocketFrame(raw))
			: "n/a"
	console.log(
		`| ${name} | ${raw} | ${wire} | ${(wire / Math.max(raw, 1)).toFixed(2)}x | ${yws} | ${dir} |`
	)
}

a.dispose()
b.dispose()
await server.close()
process.exit(0)
