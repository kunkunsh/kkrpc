/**
 * Per-connection API facade. Each socket gets its own facade; all facades share one DocStore.
 * The facade is the only way a client reaches documents. kkrpc core itself would also serve
 * `get`/`set`/`new` on any path of this object; `callOnlyPlugin` in create-server.ts refuses those.
 *
 * Per-connection limits: one `docs.watch`, one `awareness.watch` and one `watchPresence` per
 * document, at most `CONNECTION_LIMITS.maxSubscriptions` in total, and a token bucket for
 * `docs.push` / `docs.sync`.
 *
 * Streaming methods register their subscriber when called and wrap the mailbox with
 * `createSubscription` (kkrpc-realtime-kit): the abort signal closes the mailbox when the socket closes.
 */
import { createSubscription, LatestValueMailbox, type Closable } from "kkrpc-realtime-kit"
import type {
	AwarenessFrame,
	EditorAPI,
	PresenceFrame,
	ServerMetrics,
	WatchFrame
} from "../shared/api.ts"
import { fromBase64, PROTOCOL_VERSION, toBase64 } from "../shared/model.ts"
import { AwarenessError } from "./awareness.ts"
import { DocError, type DocStore } from "./doc-store.ts"

export const CONNECTION_LIMITS = {
	/** Live subscriptions (any kind, any document) per connection. A tab needs 3 per document. */
	maxSubscriptions: 8,
	/** Token bucket for docs.push and docs.sync, per connection. */
	callsPerSecond: 200,
	callBurst: 400
} as const

export interface ConnectionContext {
	connectionId: string
	abort: AbortController
	ready: boolean
	/** Live subscription keys, `${kind}:${docId}`. */
	subscriptions: Set<string>
	bucket: { tokens: number; at: number }
}

export function newConnectionContext(connectionId: string): ConnectionContext {
	return {
		connectionId,
		abort: new AbortController(),
		ready: false,
		subscriptions: new Set(),
		bucket: { tokens: CONNECTION_LIMITS.callBurst, at: Date.now() }
	}
}

/** Take one token for docs.push / docs.sync, or throw `rate_limited`. */
function spendToken(context: ConnectionContext): void {
	const now = Date.now()
	const bucket = context.bucket
	bucket.tokens = Math.min(
		CONNECTION_LIMITS.callBurst,
		bucket.tokens + ((now - bucket.at) / 1000) * CONNECTION_LIMITS.callsPerSecond
	)
	bucket.at = now
	if (bucket.tokens < 1) throw new Error("rate_limited: too many document calls")
	bucket.tokens -= 1
}

/**
 * Reserve a subscription slot before anything is created, and give it back when the mailbox
 * closes (by `return()`, by the stream ending, or by the connection closing).
 */
function reserve<T>(context: ConnectionContext, key: string, open: () => Closable<T>): Closable<T> {
	if (context.subscriptions.has(key))
		throw new Error(`too_many_subscriptions: already subscribed to ${key}`)
	if (context.subscriptions.size >= CONNECTION_LIMITS.maxSubscriptions)
		throw new Error("too_many_subscriptions: subscription limit per connection reached")
	const mailbox = open()
	context.subscriptions.add(key)
	return {
		next: () => mailbox.next(),
		close: () => {
			context.subscriptions.delete(key)
			mailbox.close()
		}
	}
}

const docErrors = <T>(fn: () => T): T => {
	try {
		return fn()
	} catch (error) {
		if (error instanceof DocError) throw new Error(`${error.code}: ${error.message}`)
		throw error
	}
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
				return createSubscription<number, PresenceFrame>({
					mailbox: reserve(context, `presence:${docId}`, () => presenceMailbox(store, docId)),
					signal: context.abort.signal,
					map: (clients: number) => ({ clients })
				})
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
				return createSubscription<Uint8Array, AwarenessFrame>({
					// Registered here, in the same step as the call.
					mailbox: reserve(context, `awareness:${docId}`, () =>
						docErrors(() => store.subscribeAwareness(docId, context.connectionId))
					),
					signal: context.abort.signal,
					map: (update) => ({ t: "a" as const, u: toBase64(update) })
				})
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
				return createSubscription<Uint8Array, WatchFrame>({
					// Registered synchronously, in the same step as the call: no gap before the first frame.
					mailbox: reserve(context, `docs:${docId}`, () =>
						docErrors(() => store.subscribe(docId, context.connectionId))
					),
					signal: context.abort.signal,
					first: { t: "ready" as const },
					map: (update) => ({ t: "u" as const, u: toBase64(update) })
				})
			},
			sync({ docId, sv }) {
				requireHello()
				spendToken(context)
				const result = docErrors(() => store.sync(docId, fromBase64(sv)))
				return Promise.resolve({ update: toBase64(result.update), sv: toBase64(result.sv) })
			},
			push({ docId, update }) {
				requireHello()
				spendToken(context)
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

/**
 * Presence: the latest connection count of the document. The mailbox starts at the current count
 * (0 for a document nobody has opened, without creating it), and a slow reader only ever sees the
 * newest one. Unsubscribes when the mailbox closes.
 */
function presenceMailbox(store: DocStore, docId: string): LatestValueMailbox<number> {
	let unsubscribe = () => {}
	const mailbox = new LatestValueMailbox<number>(undefined, () => unsubscribe())
	unsubscribe = docErrors(() => store.watchPresence(docId, (value) => mailbox.push(value)))
	return mailbox
}
