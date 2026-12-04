/**
 * Server-side helpers for streaming methods.
 *
 * Two rules these encode (both learned the hard way, see skills/kkrpc/SKILL.md):
 *  1. Register the subscriber when the method is CALLED, not inside an async generator body, so
 *     nothing published between the call and the first `next()` is missed.
 *  2. Never let a subscriber's queue grow without bound: coalesce per subscriber (latest value,
 *     or merged updates in your own mailbox). kkrpc's pull window does not bound memory for you.
 */

export interface Closable<T> {
	next(): Promise<IteratorResult<T>>
	close(): void
}

export interface SubscriptionOptions<T, F> {
	/** Pull side of the subscription. Must already be registered with its source. */
	mailbox: Closable<T>
	/** Aborting (usually: the connection closed) closes the mailbox, waking a blocked `next()`. */
	signal: AbortSignal
	/** Turn a mailbox value into the frame sent to the client. */
	map(value: T): F
	/** Sent before any mailbox value, once the subscription exists (the "ready" frame). */
	first?: F
}

/** Wrap a registered mailbox as an `AsyncIterable` for a kkrpc streaming method. */
export function createSubscription<T, F>(options: SubscriptionOptions<T, F>): AsyncIterable<F> {
	const { mailbox, signal, map, first } = options
	if (signal.aborted) mailbox.close()
	else signal.addEventListener("abort", () => mailbox.close(), { once: true })
	return {
		[Symbol.asyncIterator]() {
			let sentFirst = first === undefined
			return {
				async next(): Promise<IteratorResult<F>> {
					if (!sentFirst) {
						sentFirst = true
						return { done: false, value: first as F }
					}
					const result = await mailbox.next()
					if (result.done) return { done: true, value: undefined }
					return { done: false, value: map(result.value) }
				},
				async return(): Promise<IteratorResult<F>> {
					mailbox.close()
					return { done: true, value: undefined }
				}
			}
		}
	}
}

/**
 * A mailbox that holds at most ONE pending value: a newer value replaces an unread one. Right for
 * state where only the latest matters (a snapshot, a count). Not for updates that must all arrive.
 */
export class LatestValueMailbox<T> implements Closable<T> {
	private pending: { value: T } | undefined
	private waiter: ((result: IteratorResult<T>) => void) | undefined
	private isClosed = false

	constructor(
		initial?: { value: T },
		private readonly onClose?: (mailbox: LatestValueMailbox<T>) => void
	) {
		this.pending = initial
	}

	get closed(): boolean {
		return this.isClosed
	}

	/** Returns true when an unread value was replaced (coalesced). */
	push(value: T): boolean {
		if (this.isClosed) return false
		if (this.waiter) {
			const resolve = this.waiter
			this.waiter = undefined
			resolve({ done: false, value })
			return false
		}
		const replaced = this.pending !== undefined
		this.pending = { value }
		return replaced
	}

	next(): Promise<IteratorResult<T>> {
		if (this.isClosed) return Promise.resolve({ done: true, value: undefined })
		if (this.pending) {
			const { value } = this.pending
			this.pending = undefined
			return Promise.resolve({ done: false, value })
		}
		return new Promise((resolve) => {
			this.waiter = resolve
		})
	}

	/** Idempotent. Wakes a blocked `next()`. */
	close(): void {
		if (this.isClosed) return
		this.isClosed = true
		this.pending = undefined
		this.onClose?.(this)
		const resolve = this.waiter
		this.waiter = undefined
		resolve?.({ done: true, value: undefined })
	}
}
