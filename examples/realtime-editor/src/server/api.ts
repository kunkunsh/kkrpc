/**
 * Per-connection API facade. Each socket gets its own facade; all facades share one DocStore.
 * The facade is the only way a client reaches documents: there is no generic dispatch.
 */
import type {
	AwarenessFrame,
	EditorAPI,
	PresenceFrame,
	ServerMetrics,
	WatchFrame
} from "../shared/api.ts"
import { fromBase64, PROTOCOL_VERSION, toBase64 } from "../shared/model.ts"
import { AwarenessError, type AwarenessMailbox } from "./awareness.ts"
import type { CountHub } from "./count-hub.ts"
import { DocError, type DocStore } from "./doc-store.ts"
import type { UpdateMailbox } from "./update-mailbox.ts"

export interface ConnectionContext {
	connectionId: string
	abort: AbortController
	ready: boolean
}

export interface ApiDeps {
	store: DocStore
	context: ConnectionContext
	connections: () => number
}

export function makeApi({ store, context, connections }: ApiDeps): EditorAPI {
	const requireHello = () => {
		if (!context.ready) throw new Error("hello is required before business calls")
	}

	return {
		system: {
			hello(input) {
				if (input.protocol !== PROTOCOL_VERSION) {
					return Promise.reject(new Error(`unsupported protocol ${String(input.protocol)}`))
				}
				context.ready = true
				return Promise.resolve({ protocol: PROTOCOL_VERSION, connectionId: context.connectionId })
			},
			ping: () => Promise.resolve({ serverTime: new Date().toISOString() }),
			watchPresence({ docId }) {
				requireHello()
				return presenceFrames(store.presence(docId), context)
			},
			metrics(): Promise<ServerMetrics> {
				const m = store.metrics
				return Promise.resolve({
					connections: connections(),
					docs: store.docCount,
					pushes: m.pushes,
					pushedBytes: m.pushedBytes,
					fanOutFrames: m.frames,
					fanOutBytes: m.bytes,
					mergedFrames: m.merged,
					rejectedPushes: m.rejectedPushes
				})
			}
		},
		awareness: {
			watch({ docId }) {
				requireHello()
				const mailbox = store.subscribeAwareness(docId, context.connectionId)
				if (context.abort.signal.aborted) mailbox.close()
				else context.abort.signal.addEventListener("abort", () => mailbox.close(), { once: true })
				return awarenessFrames(mailbox)
			},
			push({ docId, update }) {
				requireHello()
				try {
					store.pushAwareness(docId, fromBase64(update), context.connectionId)
					return Promise.resolve({ ok: true as const })
				} catch (error) {
					if (error instanceof AwarenessError)
						return Promise.reject(new Error(`${error.code}: ${error.message}`))
					throw error
				}
			}
		},
		docs: {
			watch({ docId }) {
				requireHello()
				// Register synchronously, in the same step as the call: no gap before the first frame.
				const mailbox = store.subscribe(docId, context.connectionId)
				if (context.abort.signal.aborted) mailbox.close()
				else context.abort.signal.addEventListener("abort", () => mailbox.close(), { once: true })
				return watchFrames(mailbox)
			},
			sync({ docId, sv }) {
				requireHello()
				const result = store.sync(docId, fromBase64(sv))
				return Promise.resolve({ update: toBase64(result.update), sv: toBase64(result.sv) })
			},
			push({ docId, update }) {
				requireHello()
				try {
					return Promise.resolve({
						bytes: store.push(docId, fromBase64(update), context.connectionId)
					})
				} catch (error) {
					if (error instanceof DocError)
						return Promise.reject(new Error(`${error.code}: ${error.message}`))
					throw error
				}
			}
		}
	}
}

/** Frames: one `ready`, then merged remote updates. `return()` closes the mailbox. */
function watchFrames(mailbox: UpdateMailbox): AsyncIterable<WatchFrame> {
	return {
		[Symbol.asyncIterator]() {
			let sentReady = false
			return {
				async next(): Promise<IteratorResult<WatchFrame>> {
					if (!sentReady) {
						sentReady = true
						return { done: false, value: { t: "ready" } }
					}
					const result = await mailbox.next()
					if (result.done) return { done: true, value: undefined }
					return { done: false, value: { t: "u", u: toBase64(result.value) } }
				},
				async return(): Promise<IteratorResult<WatchFrame>> {
					mailbox.close()
					return { done: true, value: undefined }
				}
			}
		}
	}
}

function presenceFrames(count: CountHub, context: ConnectionContext): AsyncIterable<PresenceFrame> {
	let pending: number | undefined = count.current
	let wake: ((result: IteratorResult<PresenceFrame>) => void) | undefined
	let done = false
	const unsubscribe = count.subscribe((value) => {
		if (done) return
		if (wake) {
			const resolve = wake
			wake = undefined
			resolve({ done: false, value: { clients: value } })
		} else {
			pending = value
		}
	})
	const close = () => {
		if (done) return
		done = true
		pending = undefined
		unsubscribe()
		const resolve = wake
		wake = undefined
		resolve?.({ done: true, value: undefined })
	}
	if (context.abort.signal.aborted) close()
	else context.abort.signal.addEventListener("abort", close, { once: true })
	return {
		[Symbol.asyncIterator]() {
			return {
				next(): Promise<IteratorResult<PresenceFrame>> {
					if (done) return Promise.resolve({ done: true, value: undefined })
					if (pending !== undefined) {
						const value = { clients: pending }
						pending = undefined
						return Promise.resolve({ done: false, value })
					}
					return new Promise((resolve) => {
						wake = resolve
					})
				},
				return(): Promise<IteratorResult<PresenceFrame>> {
					close()
					return Promise.resolve({ done: true, value: undefined })
				}
			}
		}
	}
}

function awarenessFrames(mailbox: AwarenessMailbox): AsyncIterable<AwarenessFrame> {
	return {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<AwarenessFrame>> {
					const result = await mailbox.next()
					if (result.done) return { done: true, value: undefined }
					return { done: false, value: { t: "a", u: toBase64(result.value) } }
				},
				async return(): Promise<IteratorResult<AwarenessFrame>> {
					mailbox.close()
					return { done: true, value: undefined }
				}
			}
		}
	}
}
