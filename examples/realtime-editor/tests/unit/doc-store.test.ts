import { describe, expect, test } from "bun:test"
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

	test("more than maxDocs documents throws too_many_docs", () => {
		const store = new DocStore()
		for (let i = 0; i < LIMITS.maxDocs; i++) store.text(`d${i}`)
		expect(store.docCount).toBe(LIMITS.maxDocs)
		expect(codeOf(() => store.text("one-too-many"))).toBe("too_many_docs")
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
})
