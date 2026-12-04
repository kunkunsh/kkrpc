/**
 * One subscriber's queue of pending CRDT updates.
 *
 * Unlike a latest-value mailbox, updates must never be dropped, but they can always be merged:
 * `Y.mergeUpdates` turns many pending updates into one equivalent update. A slow consumer
 * therefore costs one growing update, not an unbounded list, and a fast consumer gets every
 * update as it arrives.
 */
import * as Y from "yjs"
import { LIMITS } from "../shared/model.ts"

export interface MailboxCounters {
	/** Frames handed to consumers. */
	frames: number
	/** Frames that carried more than one merged update. */
	merged: number
	bytes: number
}

export class UpdateMailbox {
	private pending: Uint8Array[] = []
	private waiter: ((result: IteratorResult<Uint8Array>) => void) | undefined
	private isClosed = false

	constructor(
		readonly connectionId: string,
		private readonly counters: MailboxCounters,
		private readonly onClose: (mailbox: UpdateMailbox) => void
	) {}

	get closed(): boolean {
		return this.isClosed
	}

	push(update: Uint8Array): void {
		if (this.isClosed) return
		if (this.waiter) {
			const resolve = this.waiter
			this.waiter = undefined
			this.counters.frames++
			this.counters.bytes += update.length
			resolve({ done: false, value: update })
			return
		}
		this.pending.push(update)
		if (this.pending.length > LIMITS.mailboxCollapseAt)
			this.pending = [Y.mergeUpdates(this.pending)]
	}

	next(): Promise<IteratorResult<Uint8Array>> {
		if (this.isClosed) return Promise.resolve({ done: true, value: undefined })
		if (this.pending.length > 0) {
			const many = this.pending.length > 1
			const value = many ? Y.mergeUpdates(this.pending) : this.pending[0]!
			this.pending = []
			this.counters.frames++
			this.counters.bytes += value.length
			if (many) this.counters.merged++
			return Promise.resolve({ done: false, value })
		}
		return new Promise((resolve) => {
			this.waiter = resolve
		})
	}

	/** Idempotent. Wakes a blocked `next()` so server-side cancellation never depends on the consumer. */
	close(): void {
		if (this.isClosed) return
		this.isClosed = true
		this.pending = []
		this.onClose(this)
		const resolve = this.waiter
		this.waiter = undefined
		resolve?.({ done: true, value: undefined })
	}
}
