/**
 * Fan-out of immutable snapshots to independent subscribers.
 *
 * Each subscriber owns a mailbox holding at most ONE pending snapshot. A newer
 * commit replaces an unconsumed pending snapshot (coalescing), so a slow client
 * never grows memory and never blocks a fast one. Closing a mailbox resolves a
 * blocked `next()` as done, so server-side cancellation does not depend on the
 * consumer ever calling `next()` again.
 */
import { LatestValueMailbox } from "kkrpc-realtime-kit"
import { LIMITS, type WorkbenchSnapshot } from "../shared/model.ts"

export interface HubMetrics {
	subscriptions: number
	publishes: number
	coalesced: number
}

export class SnapshotHub {
	private readonly mailboxes = new Set<LatestValueMailbox<WorkbenchSnapshot>>()
	private publishes = 0
	private coalesced = 0

	constructor(private readonly maxSubscribers: number = LIMITS.maxSubscribers) {}

	/**
	 * Register a subscriber. The caller passes the snapshot captured in the same
	 * synchronous step, so the subscriber never misses a commit between capture
	 * and registration.
	 */
	subscribe(current: WorkbenchSnapshot): LatestValueMailbox<WorkbenchSnapshot> {
		if (this.mailboxes.size >= this.maxSubscribers) throw new Error("subscriber limit reached")
		const mailbox = new LatestValueMailbox<WorkbenchSnapshot>({ value: current }, (m) =>
			this.mailboxes.delete(m)
		)
		this.mailboxes.add(mailbox)
		return mailbox
	}

	publish(snapshot: WorkbenchSnapshot): void {
		this.publishes++
		for (const mailbox of [...this.mailboxes]) {
			if (mailbox.push(snapshot)) this.coalesced++
		}
	}

	metrics(): HubMetrics {
		return {
			subscriptions: this.mailboxes.size,
			publishes: this.publishes,
			coalesced: this.coalesced
		}
	}
}
