/**
 * Fan-out of immutable snapshots to independent subscribers.
 *
 * Each subscriber owns a mailbox holding at most ONE pending snapshot. A newer
 * commit replaces an unconsumed pending snapshot (coalescing), so a slow client
 * never grows memory and never blocks a fast one. Closing a mailbox resolves a
 * blocked `next()` as done, so server-side cancellation does not depend on the
 * consumer ever calling `next()` again.
 */
import { LIMITS, type WorkbenchSnapshot } from "../shared/model.ts"

export interface HubMetrics {
	subscriptions: number
	publishes: number
	coalesced: number
}

export class SnapshotMailbox {
	private pending: WorkbenchSnapshot | undefined
	private waiter: ((result: IteratorResult<WorkbenchSnapshot>) => void) | undefined
	private isClosed = false

	constructor(
		private readonly hub: SnapshotHub,
		initial: WorkbenchSnapshot
	) {
		this.pending = initial
	}

	get closed(): boolean {
		return this.isClosed
	}

	/** Returns true when an unconsumed pending snapshot was replaced. */
	push(snapshot: WorkbenchSnapshot): boolean {
		if (this.isClosed) return false
		if (this.waiter) {
			const resolve = this.waiter
			this.waiter = undefined
			resolve({ done: false, value: snapshot })
			return false
		}
		const replaced = this.pending !== undefined
		this.pending = snapshot
		return replaced
	}

	next(): Promise<IteratorResult<WorkbenchSnapshot>> {
		if (this.isClosed) return Promise.resolve({ done: true, value: undefined })
		if (this.pending !== undefined) {
			const value = this.pending
			this.pending = undefined
			return Promise.resolve({ done: false, value })
		}
		return new Promise((resolve) => {
			this.waiter = resolve
		})
	}

	/** Idempotent. Unregisters from the hub and wakes a blocked `next()`. */
	close(): void {
		if (this.isClosed) return
		this.isClosed = true
		this.pending = undefined
		this.hub.remove(this)
		const resolve = this.waiter
		this.waiter = undefined
		resolve?.({ done: true, value: undefined })
	}
}

export class SnapshotHub {
	private readonly mailboxes = new Set<SnapshotMailbox>()
	private publishes = 0
	private coalesced = 0

	constructor(private readonly maxSubscribers: number = LIMITS.maxSubscribers) {}

	/**
	 * Register a subscriber. The caller passes the snapshot captured in the same
	 * synchronous step, so the subscriber never misses a commit between capture
	 * and registration.
	 */
	subscribe(current: WorkbenchSnapshot): SnapshotMailbox {
		if (this.mailboxes.size >= this.maxSubscribers) throw new Error("subscriber limit reached")
		const mailbox = new SnapshotMailbox(this, current)
		this.mailboxes.add(mailbox)
		return mailbox
	}

	publish(snapshot: WorkbenchSnapshot): void {
		this.publishes++
		for (const mailbox of [...this.mailboxes]) {
			if (mailbox.push(snapshot)) this.coalesced++
		}
	}

	remove(mailbox: SnapshotMailbox): void {
		this.mailboxes.delete(mailbox)
	}

	metrics(): HubMetrics {
		return {
			subscriptions: this.mailboxes.size,
			publishes: this.publishes,
			coalesced: this.coalesced
		}
	}
}
