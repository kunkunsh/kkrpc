/**
 * Per-connection API facade. Every socket gets its own facade, but all facades
 * share one WorkbenchStore and one SnapshotHub. The facade is the only place a
 * client can reach domain state; there is no generic dispatch.
 */
import type { ServerMetrics, SessionInfo, WorkbenchAPI } from "../shared/api.ts"
import {
	DOMAIN_VERSION,
	type PresenceFrame,
	type SnapshotFrame,
	type WorkbenchSnapshot
} from "../shared/model.ts"
import type { PresenceHub } from "./presence-hub.ts"
import type { SnapshotHub, SnapshotMailbox } from "./snapshot-hub.ts"
import type { Actor, WorkbenchStore } from "./store.ts"

export const SERVER_NAME = "kkrpc realtime workbench"

export interface ServerStats {
	connections: number
	closeReasons: Record<string, number>
	conflictsSeen: number
}

export interface ConnectionContext {
	connectionId: string
	abort: AbortController
	sessionId?: string
	label?: string
}

export interface ApiDeps {
	store: WorkbenchStore
	hub: SnapshotHub
	presence: PresenceHub
	stats: ServerStats
	context: ConnectionContext
}

export function makeApi(deps: ApiDeps): WorkbenchAPI {
	const { store, hub, presence, stats, context } = deps

	const actor = (): Actor => {
		if (!context.sessionId || !context.label)
			throw new Error("hello is required before business calls")
		return { sessionId: context.sessionId, label: context.label }
	}

	return {
		system: {
			hello(input): Promise<SessionInfo> {
				if (input?.domainVersion !== DOMAIN_VERSION) {
					return Promise.reject(
						new Error(`unsupported domain version ${String(input?.domainVersion)}`)
					)
				}
				if (typeof input.sessionId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(input.sessionId)) {
					return Promise.reject(new Error("invalid sessionId"))
				}
				context.sessionId = input.sessionId
				context.label = sanitizeLabel(input.label)
				presence.upsert({ connectionId: context.connectionId, label: context.label })
				return Promise.resolve({
					epoch: store.snapshot().epoch,
					domainVersion: DOMAIN_VERSION,
					connectionId: context.connectionId,
					serverName: SERVER_NAME,
					clientLabel: context.label
				})
			},
			watchPresence(): AsyncIterable<PresenceFrame> {
				return presenceFrames(presence, context)
			},
			ping() {
				return Promise.resolve({ serverTime: new Date().toISOString() })
			},
			metrics(): Promise<ServerMetrics> {
				const hubMetrics = hub.metrics()
				return Promise.resolve({
					connections: stats.connections,
					subscriptions: hubMetrics.subscriptions,
					snapshotPublishes: hubMetrics.publishes,
					coalescedSnapshots: hubMetrics.coalesced,
					receiptHits: store.metrics.receiptHits,
					conflicts: store.metrics.conflicts,
					closeReasons: { ...stats.closeReasons }
				})
			}
		},
		workbench: {
			getSnapshot(): Promise<WorkbenchSnapshot> {
				actor()
				return Promise.resolve(store.snapshot())
			},
			watch() {
				actor()
				// Capture and register in one synchronous step: no gap between the two.
				const mailbox: SnapshotMailbox = hub.subscribe(store.snapshot())
				if (context.abort.signal.aborted) mailbox.close()
				else context.abort.signal.addEventListener("abort", () => mailbox.close(), { once: true })
				return snapshotFrames(mailbox)
			}
		},
		questions: {
			resolve(input) {
				const result = store.resolve(input, actor())
				if (!result.ok && result.code === "conflict") stats.conflictsSeen++
				return Promise.resolve(result)
			}
		},
		items: {
			addComment(input) {
				return Promise.resolve(store.addComment(input, actor()))
			}
		},
		demo: {
			runScenario(input) {
				return Promise.resolve(store.runScenario(input, actor()))
			},
			reset(input) {
				return Promise.resolve(store.reset(input, actor()))
			}
		}
	}
}

/** Wrap a mailbox as an AsyncIterable of frames. `return()` closes the mailbox. */
function snapshotFrames(mailbox: SnapshotMailbox): AsyncIterable<SnapshotFrame> {
	return {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<SnapshotFrame>> {
					const result = await mailbox.next()
					if (result.done) return { done: true, value: undefined }
					return { done: false, value: { type: "snapshot", snapshot: result.value } }
				},
				async return(): Promise<IteratorResult<SnapshotFrame>> {
					mailbox.close()
					return { done: true, value: undefined }
				}
			}
		}
	}
}

/** Display label only: printable, trimmed, bounded. It is not an identity or permission. */
export function sanitizeLabel(raw: unknown): string {
	const text = typeof raw === "string" ? raw : ""
	// eslint-disable-next-line no-control-regex
	const cleaned = text
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.trim()
		.slice(0, 32)
	return cleaned.length > 0 ? cleaned : "client"
}

/** Latest-value stream of presence frames. Closing the connection ends it. */
function presenceFrames(
	presence: PresenceHub,
	context: ConnectionContext
): AsyncIterable<PresenceFrame> {
	let pending: PresenceFrame | undefined = presence.frame()
	let wake: ((result: IteratorResult<PresenceFrame>) => void) | undefined
	let done = false
	const unsubscribe = presence.subscribe((frame) => {
		if (done) return
		if (wake) {
			const resolve = wake
			wake = undefined
			resolve({ done: false, value: frame })
		} else {
			pending = frame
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
					if (pending) {
						const value = pending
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
