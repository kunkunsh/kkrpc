/**
 * Typed RPC contract. Type-only: safe to import from the browser bundle.
 *
 * The document body travels as opaque CRDT updates (base64 text, because the WebSocket
 * transport is JSON-only). Neither side of kkrpc knows what a CRDT is.
 */

export interface HelloInput {
	protocol: number
	sessionId: string
	label?: string
}

export interface HelloResult {
	protocol: number
	connectionId: string
}

export type WatchFrame =
	/** Sent once, after the server has registered this subscriber. `sync()` after this cannot miss an update. */
	| { t: "ready" }
	/** One or more merged remote updates. Never includes this connection's own pushes. */
	| { t: "u"; u: string }

export interface SyncInput {
	docId: string
	/** The caller's Yjs state vector, base64. */
	sv: string
}

export interface SyncResult {
	/** Everything the caller is missing, as one update, base64. */
	update: string
	/** The server's state vector, base64. The caller uses it to compute what the server is missing. */
	sv: string
}

export interface PushInput {
	docId: string
	update: string
}

export interface PushResult {
	/** Raw size of the accepted update. */
	bytes: number
}

export type AwarenessFrame = { t: "a"; u: string }

export interface PresenceFrame {
	/** Tabs subscribed to the document, including this one. */
	clients: number
}

export interface ServerMetrics {
	connections: number
	docs: number
	pushes: number
	pushedBytes: number
	fanOutFrames: number
	fanOutBytes: number
	mergedFrames: number
	rejectedPushes: number
}

export interface EditorAPI {
	system: {
		hello(input: HelloInput): Promise<HelloResult>
		ping(): Promise<{ serverTime: string }>
		/** Tabs subscribed to this document, including the caller once it has called `docs.watch`. */
		watchPresence(input: { docId: string }): AsyncIterable<PresenceFrame>
		metrics(): Promise<ServerMetrics>
	}
	/** Remote cursors and names. Short-lived, validated state; not part of the document. */
	awareness: {
		/** Current states first, then changes. Latest value only: a slow reader never builds a backlog. */
		watch(input: { docId: string }): AsyncIterable<AwarenessFrame>
		/** This tab's own state, as a y-protocols awareness update (base64). */
		push(input: PushInput): Promise<{ ok: true }>
	}
	docs: {
		watch(input: { docId: string }): AsyncIterable<WatchFrame>
		sync(input: SyncInput): Promise<SyncResult>
		push(input: PushInput): Promise<PushResult>
	}
}
