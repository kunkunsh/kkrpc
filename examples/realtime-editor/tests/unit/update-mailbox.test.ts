import { describe, expect, test } from "bun:test"
import * as Y from "yjs"
import { UpdateMailbox, type MailboxCounters } from "../../src/server/update-mailbox.ts"
import { LIMITS } from "../../src/shared/model.ts"

function counters(): MailboxCounters {
	return { frames: 0, merged: 0, bytes: 0 }
}

/** Build the real sequence of updates a writer would send: one update per edit. */
function editUpdates(edits: Array<(t: Y.Text) => void>): { updates: Uint8Array[]; text: string } {
	const doc = new Y.Doc()
	const text = doc.getText("md")
	const updates: Uint8Array[] = []
	doc.on("update", (u: Uint8Array) => updates.push(u))
	for (const edit of edits) edit(text)
	return { updates, text: text.toString() }
}

function applyAll(updates: Uint8Array[]): string {
	const doc = new Y.Doc()
	for (const u of updates) Y.applyUpdate(doc, u)
	return doc.getText("md").toString()
}

describe("UpdateMailbox", () => {
	test("pushes while nobody waits are merged into one frame with the same result", async () => {
		const c = counters()
		const mb = new UpdateMailbox("conn", c, () => {})
		const { updates, text } = editUpdates([
			(t) => t.insert(0, "hello"),
			(t) => t.insert(5, " big"),
			(t) => t.insert(0, ">> ")
		])
		for (const u of updates) mb.push(u)
		const frame = await mb.next()
		expect(frame.done).toBe(false)
		expect(applyAll([frame.value as Uint8Array])).toBe(text)
		expect(applyAll([frame.value as Uint8Array])).toBe(applyAll(updates))
		expect(c.frames).toBe(1)
		expect(c.merged).toBe(1)
	})

	test("a waiting consumer gets the next push immediately", async () => {
		const c = counters()
		const mb = new UpdateMailbox("conn", c, () => {})
		const { updates } = editUpdates([(t) => t.insert(0, "x")])
		const waiting = mb.next()
		mb.push(updates[0]!)
		const frame = await waiting
		expect(frame.done).toBe(false)
		expect(frame.value).toBe(updates[0]!)
		expect(c.frames).toBe(1)
		expect(c.merged).toBe(0)
	})

	test("close() wakes a blocked next() with done", async () => {
		const closed: UpdateMailbox[] = []
		const mb = new UpdateMailbox("conn", counters(), (m) => closed.push(m))
		const waiting = mb.next()
		mb.close()
		const frame = await waiting
		expect(frame.done).toBe(true)
		expect(mb.closed).toBe(true)
		expect(closed).toEqual([mb])
		mb.close()
		expect(closed.length).toBe(1)
	})

	test("more than mailboxCollapseAt pending updates collapse into one", async () => {
		const c = counters()
		const mb = new UpdateMailbox("conn", c, () => {})
		const edits = Array.from(
			{ length: LIMITS.mailboxCollapseAt + 1 },
			(_, i) => (t: Y.Text) => t.insert(t.length, String(i % 10))
		)
		const { updates, text } = editUpdates(edits)
		for (const u of updates) mb.push(u)
		// Collapsed in push(): the single pending value is not a merge made in next().
		expect(c.merged).toBe(0)
		const frame = await mb.next()
		expect(frame.done).toBe(false)
		expect(applyAll([frame.value as Uint8Array])).toBe(text)
		expect(c.frames).toBe(1)
		expect(c.merged).toBe(0)
	})
})
