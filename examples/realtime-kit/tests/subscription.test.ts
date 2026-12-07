import { describe, expect, test } from "bun:test"
import { createSubscription, LatestValueMailbox } from "../src/subscription.ts"

describe("createSubscription", () => {
	test("sends the ready frame first, then the mapped values", async () => {
		const mailbox = new LatestValueMailbox<number>()
		const iterator = createSubscription({
			mailbox,
			signal: new AbortController().signal,
			map: (n: number) => n * 10,
			first: -1
		})[Symbol.asyncIterator]()
		expect(await iterator.next()).toEqual({ done: false, value: -1 })
		mailbox.push(1)
		expect(await iterator.next()).toEqual({ done: false, value: 10 })
		mailbox.push(2)
		expect(await iterator.next()).toEqual({ done: false, value: 20 })
	})

	test("without a first frame, the first value is a mapped mailbox value", async () => {
		const mailbox = new LatestValueMailbox<number>()
		const iterator = createSubscription({
			mailbox,
			signal: new AbortController().signal,
			map: (n: number) => n * 10
		})[Symbol.asyncIterator]()
		mailbox.push(5)
		expect(await iterator.next()).toEqual({ done: false, value: 50 })
	})

	test("aborting the signal closes the mailbox and wakes a blocked next() with done", async () => {
		const mailbox = new LatestValueMailbox<number>()
		const controller = new AbortController()
		const iterator = createSubscription({
			mailbox,
			signal: controller.signal,
			map: (n: number) => n
		})[Symbol.asyncIterator]()
		const blocked = iterator.next()
		controller.abort()
		expect((await blocked).done).toBe(true)
		expect(mailbox.closed).toBe(true)
	})

	test("return() closes the mailbox", async () => {
		const mailbox = new LatestValueMailbox<number>()
		const iterator = createSubscription({
			mailbox,
			signal: new AbortController().signal,
			map: (n: number) => n
		})[Symbol.asyncIterator]()
		expect(await iterator.return!()).toEqual({ done: true, value: undefined })
		expect(mailbox.closed).toBe(true)
	})

	test("a signal that is already aborted closes the mailbox at creation", () => {
		const mailbox = new LatestValueMailbox<number>()
		const controller = new AbortController()
		controller.abort()
		createSubscription({ mailbox, signal: controller.signal, map: (n: number) => n })
		expect(mailbox.closed).toBe(true)
	})
})

describe("LatestValueMailbox", () => {
	test("a push that replaces an unread value returns true; a first push returns false", async () => {
		const mailbox = new LatestValueMailbox<number>()
		expect(mailbox.push(1)).toBe(false)
		expect(mailbox.push(2)).toBe(true)
		expect(mailbox.push(3)).toBe(true)
		expect(await mailbox.next()).toEqual({ done: false, value: 3 })
	})

	test("a push resolves a blocked next() directly, without coalescing", async () => {
		const mailbox = new LatestValueMailbox<number>()
		const blocked = mailbox.next()
		expect(mailbox.push(7)).toBe(false)
		expect(await blocked).toEqual({ done: false, value: 7 })
		// Nothing was left behind, so the next push is a first push again.
		expect(mailbox.push(8)).toBe(false)
	})

	test("the initial value is delivered by the first next()", async () => {
		const mailbox = new LatestValueMailbox<number>({ value: 7 })
		expect(await mailbox.next()).toEqual({ done: false, value: 7 })
	})

	test("close() wakes a blocked next() with done", async () => {
		const mailbox = new LatestValueMailbox<number>()
		const blocked = mailbox.next()
		mailbox.close()
		expect((await blocked).done).toBe(true)
	})

	test("a push after close is ignored", async () => {
		const mailbox = new LatestValueMailbox<number>()
		mailbox.close()
		expect(mailbox.push(1)).toBe(false)
		expect(await mailbox.next()).toEqual({ done: true, value: undefined })
	})

	test("onClose is called once, even when close() is called twice", () => {
		const closed: LatestValueMailbox<number>[] = []
		const mailbox = new LatestValueMailbox<number>(undefined, (m) => closed.push(m))
		mailbox.close()
		mailbox.close()
		expect(closed).toEqual([mailbox])
	})
})
