import { describe, expect, test } from "bun:test"
import { SnapshotHub } from "../../src/server/snapshot-hub.ts"
import { WorkbenchStore } from "../../src/server/store.ts"

function snap(revision: number) {
	return { ...new WorkbenchStore("epoch-hub").snapshot(), revision }
}

describe("SnapshotHub mailbox", () => {
	test("first next() yields the snapshot captured at registration", async () => {
		const hub = new SnapshotHub()
		const box = hub.subscribe(snap(1))
		const first = await box.next()
		expect(first.done).toBe(false)
		if (!first.done) expect(first.value.revision).toBe(1)
		box.close()
	})

	test("slow consumer keeps only the latest pending snapshot (coalescing)", async () => {
		const hub = new SnapshotHub()
		const box = hub.subscribe(snap(1))
		hub.publish(snap(2))
		hub.publish(snap(3))
		hub.publish(snap(4))
		const r = await box.next()
		if (r.done) throw new Error("unexpected done")
		expect(r.value.revision).toBe(4)
		expect(hub.metrics().coalesced).toBeGreaterThanOrEqual(2)
		box.close()
	})

	test("a blocked next() resolves done when the mailbox closes, without another commit", async () => {
		const hub = new SnapshotHub()
		const box = hub.subscribe(snap(1))
		await box.next()
		const blocked = box.next()
		box.close()
		const r = await blocked
		expect(r.done).toBe(true)
		expect(hub.metrics().subscriptions).toBe(0)
	})

	test("close is idempotent and a closed mailbox ignores later publishes", async () => {
		const hub = new SnapshotHub()
		const box = hub.subscribe(snap(1))
		box.close()
		box.close()
		hub.publish(snap(2))
		expect((await box.next()).done).toBe(true)
		expect(hub.metrics().subscriptions).toBe(0)
	})

	test("subscriber limit is enforced", () => {
		const hub = new SnapshotHub(2)
		hub.subscribe(snap(1))
		hub.subscribe(snap(1))
		expect(() => hub.subscribe(snap(1))).toThrow("subscriber limit")
	})

	test("independent subscribers each see the latest state", async () => {
		const hub = new SnapshotHub()
		const a = hub.subscribe(snap(1))
		const b = hub.subscribe(snap(1))
		await a.next()
		await b.next()
		hub.publish(snap(7))
		const ra = await a.next()
		const rb = await b.next()
		if (ra.done || rb.done) throw new Error("unexpected done")
		expect(ra.value.revision).toBe(7)
		expect(rb.value.revision).toBe(7)
		a.close()
		b.close()
	})
})
