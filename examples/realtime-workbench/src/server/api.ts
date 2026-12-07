/**
 * Per-connection API facade. Every socket gets its own facade, but all facades
 * share one WorkbenchStore and one SnapshotHub. The facade is the only place a
 * client can reach domain state; there is no generic dispatch.
 */
import { createSubscription, LatestValueMailbox } from "kkrpc-realtime-kit"
import type { ServerMetrics, SessionInfo, WorkbenchAPI } from "../shared/api.ts"
import {
	DOMAIN_VERSION,
	type PresenceFrame,
	type SnapshotFrame,
	type WorkbenchSnapshot
} from "../shared/model.ts"
import type { PresenceHub } from "./presence-hub.ts"
import type { SnapshotHub } from "./snapshot-hub.ts"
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
				return createSubscription<WorkbenchSnapshot, SnapshotFrame>({
					mailbox: hub.subscribe(store.snapshot()),
					signal: context.abort.signal,
					map: (snapshot) => ({ type: "snapshot", snapshot })
				})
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
	let unsubscribe = () => {}
	const mailbox = new LatestValueMailbox<PresenceFrame>({ value: presence.frame() }, () =>
		unsubscribe()
	)
	unsubscribe = presence.subscribe((frame) => {
		mailbox.push(frame)
	})
	return createSubscription<PresenceFrame, PresenceFrame>({
		mailbox,
		signal: context.abort.signal,
		map: (frame) => frame
	})
}
