import { describe, expect, test } from "bun:test"
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness"
import * as Y from "yjs"
import { DocError, DocStore } from "../../src/server/doc-store.ts"
import { LIMITS, SEED_WELCOME } from "../../src/shared/model.ts"

function update(text: string): Uint8Array {
	const doc = new Y.Doc()
	doc.getText("md").insert(0, text)
	return Y.encodeStateAsUpdate(doc)
}

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn()
	} catch (error) {
		return error instanceof DocError ? error.code : `not a DocError: ${String(error)}`
	}
	return undefined
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("DocStore", () => {
	test("fan-out skips the author's connection", async () => {
		const store = new DocStore()
		const a = store.subscribe("room1", "A")
		const b = store.subscribe("room1", "B")
		const aNext = a.next()
		let aSettled = false
		void aNext.then(() => (aSettled = true))
		store.push("room1", update("from a"), "A")
		const bFrame = await b.next()
		expect(bFrame.done).toBe(false)
		expect(store.text("room1")).toBe("from a")
		await tick(20)
		// The author's own update was never queued for it: its waiter is still pending.
		expect(aSettled).toBe(false)
		a.close()
		expect((await aNext).done).toBe(true)
		store.destroy()
	})

	test("invalid document id throws invalid_doc", () => {
		const store = new DocStore()
		expect(codeOf(() => store.push("bad id with spaces", update("x"), "A"))).toBe("invalid_doc")
		expect(codeOf(() => store.text(""))).toBe("invalid_doc")
		store.destroy()
	})

	test("at maxDocs, the least recently used idle room is evicted for a new document", () => {
		const store = new DocStore()
		for (let i = 0; i < LIMITS.maxDocs; i++) store.push(`d${i}`, update("x"), "A")
		expect(store.docCount).toBe(LIMITS.maxDocs)
		// Touch d0 so d1 is the oldest idle room.
		store.push("d0", update("y"), "A")
		store.push("fresh", update("z"), "A")
		expect(store.docCount).toBe(LIMITS.maxDocs)
		expect(store.metrics.evictedRooms).toBe(1)
		expect(store.text("fresh")).toBe("z")
		expect(store.text("d0")).not.toBe("")
		expect(store.text("d1")).toBe("")
		store.destroy()
	})

	test("rooms in use and the seeded welcome room are never evicted: too_many_docs", () => {
		const store = new DocStore()
		store.subscribe("welcome", "A")
		const mailboxes = []
		for (let i = 0; i < LIMITS.maxDocs - 1; i++) mailboxes.push(store.subscribe(`d${i}`, "A"))
		expect(store.docCount).toBe(LIMITS.maxDocs)
		expect(codeOf(() => store.push("one-too-many", update("x"), "A"))).toBe("too_many_docs")
		expect(codeOf(() => store.subscribe("one-too-many", "A"))).toBe("too_many_docs")
		expect(store.metrics.evictedRooms).toBe(0)
		expect(store.text("welcome")).toBe(SEED_WELCOME)
		store.destroy()
	})

	test("an update larger than maxUpdateBytes throws too_large and counts a rejection", () => {
		const store = new DocStore()
		const before = store.metrics.rejectedPushes
		const oversize = new Uint8Array(LIMITS.maxUpdateBytes + 1)
		expect(codeOf(() => store.push("big", oversize, "A"))).toBe("too_large")
		expect(store.metrics.rejectedPushes).toBe(before + 1)
		expect(store.text("big")).toBe("")
		store.destroy()
	})

	test("garbage bytes throw invalid_update and leave the text unchanged", () => {
		const store = new DocStore()
		store.push("clean", update("safe"), "A")
		const garbage = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x7f, 0x01, 0x02, 0x03])
		expect(codeOf(() => store.push("clean", garbage, "A"))).toBe("invalid_update")
		expect(store.text("clean")).toBe("safe")
		store.destroy()
	})

	test("the welcome document is seeded", () => {
		const store = new DocStore()
		expect(store.text("welcome")).toBe(SEED_WELCOME)
		expect(store.text("other")).toBe("")
		store.destroy()
	})

	test("read-only calls on an unknown document create nothing", async () => {
		const store = new DocStore()
		const empty = new Y.Doc()
		const result = store.sync("ghost", Y.encodeStateVector(empty))
		expect([...result.update]).toEqual([...Y.encodeStateAsUpdate(empty)])
		expect([...result.sv]).toEqual([...Y.encodeStateVector(empty)])
		expect(codeOf(() => store.sync("ghost", new Uint8Array([0xff])))).toBe("invalid_update")
		const counts: number[] = []
		const stop = store.watchPresence("ghost", (n) => counts.push(n))
		expect(counts).toEqual([0])
		expect(store.text("ghost")).toBe("")
		expect(store.docCount).toBe(0)
		// docs.watch creates the room, and the presence listener follows it.
		const mailbox = store.subscribe("ghost", "A")
		expect(store.docCount).toBe(1)
		expect(counts).toEqual([0, 1])
		mailbox.close()
		expect(counts).toEqual([0, 1, 0])
		expect(store.docCount).toBe(0)
		stop()
		store.destroy()
	})

	test("an empty room is freed when its last subscriber leaves; a room with text stays", () => {
		const store = new DocStore()
		const a = store.subscribe("empty", "A")
		const b = store.subscribeAwareness("empty", "A")
		expect(store.docCount).toBe(1)
		a.close()
		expect(store.docCount).toBe(1) // awareness mailbox still open
		b.close()
		expect(store.docCount).toBe(0)

		const c = store.subscribe("kept", "A")
		store.push("kept", update("content"), "A")
		c.close()
		expect(store.docCount).toBe(1)
		expect(store.text("kept")).toBe("content")
		store.destroy()
	})

	test("a room held only by awareness state is freed when its owner leaves", () => {
		const store = new DocStore()
		const doc = new Y.Doc()
		const awareness = new Awareness(doc)
		awareness.setLocalState({ user: { name: "A", color: "#112233" } })
		store.pushAwareness("aw-only", encodeAwarenessUpdate(awareness, [doc.clientID]), "A")
		expect(store.docCount).toBe(1)
		store.releaseConnection("A")
		expect(store.docCount).toBe(0)
		awareness.destroy()
		store.destroy()
	})

	test("accepted bytes per room are capped at maxRoomBytes, even when the text stays short", () => {
		const store = new DocStore()
		const doc = new Y.Doc()
		const text = doc.getText("md")
		const chunk = "a".repeat(1024 * 1024 - 64)
		// Someone is in the room (an empty room with nobody in it is freed, counter and all).
		const watcher = store.subscribeAwareness("bytes", "B")
		let accepted = 0
		let code: string | undefined
		for (let i = 0; i < 70 && code === undefined; i++) {
			const sv = Y.encodeStateVector(doc)
			text.insert(0, chunk)
			const insert = Y.encodeStateAsUpdate(doc, sv)
			code = codeOf(() => store.push("bytes", insert, "A"))
			if (code !== undefined) break
			accepted++
			const before = Y.encodeStateVector(doc)
			text.delete(0, text.length)
			store.push("bytes", Y.encodeStateAsUpdate(doc, before), "A")
		}
		expect(accepted).toBe(64)
		expect(code).toBe("doc_full")
		expect(store.text("bytes")).toBe("")
		watcher.close()
		store.destroy()
	})

	test("an update for any root type other than the text is refused before it is applied", () => {
		const store = new DocStore()
		store.push("junk", update("safe"), "A")
		const before = Y.encodeStateVector(new Y.Doc())
		const evil = new Y.Doc()
		evil.getMap("j").set("a", 1) // the reviewer's 18-byte push
		const evilUpdate = Y.encodeStateAsUpdate(evil, before)
		expect(evilUpdate.length).toBeLessThan(32)
		expect(codeOf(() => store.push("junk", evilUpdate, "X"))).toBe("invalid_update")
		const big = new Y.Doc()
		big.getMap("junk0").set("blob", "x".repeat(1000))
		expect(codeOf(() => store.push("junk", Y.encodeStateAsUpdate(big), "X"))).toBe("invalid_update")
		// Nothing was applied, and honest pushes keep working for everyone.
		const honest = new Y.Doc()
		honest.getText("md").insert(0, "normal")
		expect(codeOf(() => store.push("junk", Y.encodeStateAsUpdate(honest), "B"))).toBeUndefined()
		expect(store.text("junk")).toContain("normal")
		store.destroy()
	})

	test("non-string content in the text is refused: embeds, formats, nested types, map keys", () => {
		const store = new DocStore()
		const cases: Array<[string, (t: Y.Text, d: Y.Doc) => void]> = [
			["embed", (t) => t.insertEmbed(0, { x: 1 })],
			["format", (t) => t.insert(0, "bold", { bold: true })],
			["nested type", (t) => t.insertEmbed(0, new Y.Map())],
			["attribute on the text (parentSub)", (t) => t.setAttribute("k", "v")],
			["map inside an unknown root", (_t, d) => d.getArray("arr").insert(0, [1, 2, 3])],
			["plain string into another root text", (_t, d) => d.getText("other").insert(0, "hi")],
			[
				"string after an existing item of another root text",
				(_t, d) => {
					d.getText("other").insert(0, "a")
					d.getText("other").insert(1, "b")
				}
			]
		]
		for (const [label, edit] of cases) {
			const doc = new Y.Doc()
			edit(doc.getText("md"), doc)
			expect(
				codeOf(() => store.push("content", Y.encodeStateAsUpdate(doc), "X")),
				label
			).toBe("invalid_update")
		}
		expect(store.text("content")).toBe("")
		store.destroy()
	})

	test("300 random honest edit sequences between 3 replicas are never refused", () => {
		let seed = 42
		const rand = (n: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff
			return seed % n
		}
		// No astral characters: a random index can split a surrogate pair, which no editor does.
		const alphabet = "ab c\n#*`-[]()>|é中"
		for (let run = 0; run < 300; run++) {
			const store = new DocStore()
			const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()]
			const undo = docs.map((d) => new Y.UndoManager(d.getText("md"), { captureTimeout: 0 }))
			const svs = docs.map((d) => Y.encodeStateVector(d))
			const ops = 5 + rand(20)
			for (let k = 0; k < ops; k++) {
				const i = rand(3)
				const text = docs[i]!.getText("md")
				const op = rand(10)
				if (op < 5 || text.length === 0) {
					const chunk = Array.from(
						{ length: 1 + rand(8) },
						() => alphabet[rand(alphabet.length)]
					).join("")
					text.insert(rand(text.length + 1), chunk)
				} else if (op < 7) {
					const at = rand(text.length)
					text.delete(at, Math.min(text.length - at, 1 + rand(5)))
				} else if (op < 8) {
					undo[i]!.undo()
				} else if (op < 9) {
					undo[i]!.redo()
				} else {
					// Sync step: push what the server lacks (offline edits), pull what it has.
					const diff = Y.encodeStateAsUpdate(docs[i]!, svs[i])
					expect(codeOf(() => store.push("fuzz", diff, `c${i}`))).toBeUndefined()
					Y.applyUpdate(docs[i]!, store.sync("fuzz", Y.encodeStateVector(docs[i]!)).update)
					svs[i] = Y.encodeStateVector(docs[i]!)
				}
			}
			for (let i = 0; i < 3; i++) {
				expect(
					codeOf(() => store.push("fuzz", Y.encodeStateAsUpdate(docs[i]!), `c${i}`)),
					`run ${run} replica ${i}`
				).toBeUndefined()
			}
			for (const d of docs) Y.applyUpdate(d, store.sync("fuzz", Y.encodeStateVector(d)).update)
			expect(docs[1]!.getText("md").toString()).toBe(docs[0]!.getText("md").toString())
			expect(store.text("fuzz")).toBe(docs[0]!.getText("md").toString())
			store.destroy()
		}
	})
})
