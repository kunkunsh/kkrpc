/**
 * One browser tab's live connection to one shared document.
 *
 * The Y.Doc is the local replica: the editor reads and writes it directly, so typing never waits
 * for the network. This class moves updates between that replica and the server:
 *
 *   connect -> watch(docId) ... first frame "ready" -> sync(stateVector) -> apply diff
 *           -> push what the server lacks -> online: push each local change, apply each remote one
 *
 * Because CRDT updates are idempotent and commute, the order of these steps does not affect the
 * result; `watch` before `sync` only guarantees nothing falls in a gap. After a drop, the same steps
 * run again and exchange only what each side is missing.
 *
 * The connection lifecycle (sockets, generations, backoff, handshake timeout) is in
 * `kkrpc-realtime-kit`. This class only supplies the steps above.
 *
 * Failed pushes. A permanent rejection (`too_large`, `doc_full`, `invalid_update`, or a schema
 * rejection) can never succeed by retrying, and every later local edit would depend on the refused
 * one, so the tab is marked `blocked`: it stops pushing, says so, and keeps receiving remote edits.
 * Any other failure (timeout, dropped socket, rate limit) restarts the connection, whose sync
 * step pushes everything the server lacks, so nothing is lost.
 */
import { ReconnectingClient, type AttemptContext, type ClientStatus } from "kkrpc-realtime-kit"
import {
	applyAwarenessUpdate,
	Awareness,
	encodeAwarenessUpdate,
	removeAwarenessStates
} from "y-protocols/awareness"
import * as Y from "yjs"
import type { EditorAPI } from "../../shared/api.ts"
import {
	fromBase64,
	isEmptyUpdate,
	PROTOCOL_VERSION,
	TEXT_KEY,
	toBase64
} from "../../shared/model.ts"

/** Updates applied with this origin came from the server and must not be pushed back. */
export const REMOTE_ORIGIN = Symbol("kkrpc-remote")

export type ConnectionStatus = ClientStatus

export interface SessionMetrics {
	/** Raw CRDT update bytes sent / received (before base64). */
	bytesOut: number
	bytesIn: number
	lastOut: number
	lastIn: number
	pushes: number
	frames: number
	reconnects: number
}

export interface SessionSnapshot {
	status: ConnectionStatus
	detail: string
	/** Open connections on the server (this tab included). */
	clients: number
	/** True once the first sync finished. The editor stays read-only until then. */
	hasSynced: boolean
	/**
	 * Set when the server permanently refused this tab's changes (the message says why). Local edits
	 * still apply and remote edits still arrive, but nothing more is pushed from this tab.
	 */
	blocked: string | null
	metrics: SessionMetrics
}

export interface DocSessionOptions {
	url: string
	docId: string
	sessionId: string
	label?: string
	handshakeTimeoutMs?: number
	backoffMs?: number[]
	random?: () => number
	/** Inject a socket factory for tests. Defaults to the global WebSocket. */
	createSocket?: (url: string) => WebSocket
	/** Delay that merges rapid keystrokes into one push. */
	pushDelayMs?: number
}

/** Statuses after which other tabs' cursors are stale and are removed locally. */
const STALE_AWARENESS: ReadonlySet<ConnectionStatus> = new Set([
	"connecting",
	"reconnecting",
	"offline",
	"incompatible",
	"disposed"
])

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error)

/** Rejections that retrying cannot fix. kkrpc carries only the message, so match its code prefix. */
export function isPermanentPushFailure(error: unknown): boolean {
	const message = messageOf(error)
	return (
		/^(too_large|doc_full|invalid_update):/.test(message) ||
		message.includes("RPC input validation failed")
	)
}

export class DocSession {
	readonly ydoc = new Y.Doc()
	readonly ytext = this.ydoc.getText(TEXT_KEY)
	/** Remote cursors and names. The editor reads it; the session relays it. */
	readonly awareness = new Awareness(this.ydoc)
	private awarenessTimer: ReturnType<typeof setTimeout> | undefined

	private snapshot: SessionSnapshot = {
		status: "idle",
		detail: "",
		clients: 0,
		hasSynced: false,
		blocked: null,
		metrics: { bytesOut: 0, bytesIn: 0, lastOut: 0, lastIn: 0, pushes: 0, frames: 0, reconnects: 0 }
	}
	private readonly listeners = new Set<() => void>()
	private readonly client: ReconnectingClient<EditorAPI>
	private flushTimer: ReturnType<typeof setTimeout> | undefined
	private outbox: Uint8Array[] = []
	private flushing = false
	private disposed = false

	constructor(private readonly options: DocSessionOptions) {
		this.client = new ReconnectingClient<EditorAPI>({
			url: options.url,
			handshakeTimeoutMs: options.handshakeTimeoutMs,
			backoffMs: options.backoffMs,
			random: options.random,
			createSocket: options.createSocket,
			run: (ctx) => this.run(ctx),
			isFatal: (error) => messageOf(error).includes("unsupported protocol"),
			onStatus: (status, detail) => this.onStatus(status, detail)
		})
		this.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
			if (origin === REMOTE_ORIGIN) return
			// Blocked: the server refused an earlier change this one depends on. Keep it local.
			if (this.snapshot.blocked !== null) return
			// Local change (typing, paste, undo). Queue it; offline it is covered by the next sync.
			this.outbox.push(update)
			this.scheduleFlush()
		})
		this.awareness.on(
			"update",
			(
				{ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
				origin: unknown
			) => {
				if (origin === REMOTE_ORIGIN) return
				// Our own cursor or name changed (or was renewed). Coalesce bursts such as a selection drag.
				if ([...added, ...updated, ...removed].includes(this.ydoc.clientID))
					this.scheduleAwarenessPush()
			}
		)
	}

	// ---- external-store API for React's useSyncExternalStore ----

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	getSnapshot = (): SessionSnapshot => this.snapshot

	/** The live API of the current connection, or undefined unless the status is `online`. */
	get api(): EditorAPI | undefined {
		return this.client.liveApi
	}

	// ---- lifecycle ----

	connect(): void {
		if (this.disposed) return
		this.client.connect()
	}

	/** Intentional offline: closes this tab's socket and never reconnects by itself. Edits still apply locally. */
	disconnect(): void {
		if (this.disposed) return
		this.client.disconnect()
	}

	dispose(): void {
		if (this.disposed) return
		this.client.dispose()
		this.disposed = true
		if (this.flushTimer) clearTimeout(this.flushTimer)
		if (this.awarenessTimer) clearTimeout(this.awarenessTimer)
		this.awareness.destroy()
		this.ydoc.destroy()
	}

	/** Server counters through the live connection. Rejects when offline. */
	async serverMetrics() {
		const api = this.client.liveApi
		if (!api) throw new Error("offline")
		return api.system.metrics()
	}

	async ping(): Promise<number> {
		const api = this.client.liveApi
		if (!api) throw new Error("offline")
		const started = performance.now()
		await api.system.ping()
		return performance.now() - started
	}

	// ---- connection steps (run by ReconnectingClient on every attempt) ----

	private onStatus(status: ConnectionStatus, detail: string): void {
		const m = this.snapshot.metrics
		const patch: Partial<SessionSnapshot> = {
			status,
			detail,
			metrics: { ...m, reconnects: this.client.reconnects }
		}
		if (status === "online") patch.hasSynced = true
		if (status !== "online") patch.clients = 0
		this.set(patch)
		if (STALE_AWARENESS.has(status)) this.forgetRemoteAwareness()
	}

	private async run(ctx: AttemptContext<EditorAPI>): Promise<void> {
		const { api } = ctx
		await api.system.hello({
			protocol: PROTOCOL_VERSION,
			sessionId: this.options.sessionId,
			label: this.options.label
		})
		if (!ctx.isCurrent()) return

		void this.watchPresence(ctx)

		// 1. Subscribe first. The server answers with a "ready" frame once it is registered.
		const frames = api.docs.watch({ docId: this.options.docId })[Symbol.asyncIterator]()
		const first = await frames.next()
		if (!ctx.isCurrent()) return
		if (first.done || first.value.t !== "ready") throw new Error("watch did not start")

		// 2. Exchange state vectors: receive what we lack...
		const sync = await api.docs.sync({
			docId: this.options.docId,
			sv: toBase64(Y.encodeStateVector(this.ydoc))
		})
		if (!ctx.isCurrent()) return
		this.applyRemote(fromBase64(sync.update))

		// 3. ...and send what the server lacks (offline edits, or a whole pasted document).
		// A blocked tab sends nothing: the server already refused part of it for good.
		this.outbox = []
		if (this.snapshot.blocked === null) {
			const missing = Y.encodeStateAsUpdate(this.ydoc, fromBase64(sync.sv))
			if (!isEmptyUpdate(missing)) {
				try {
					await this.push(api, missing)
				} catch (error) {
					// Permanent: mark blocked and go online anyway (receiving still works). Retrying the
					// same diff on every reconnect would be a hot loop. Anything else is a drop.
					if (!isPermanentPushFailure(error)) throw error
					if (ctx.isCurrent()) this.block(error)
				}
			}
		}
		if (!ctx.isCurrent()) return

		ctx.setStatus("online")
		void this.watchAwareness(ctx)
		// Re-announce with a higher clock: after a drop the server removed this tab's state and
		// remembers that clock, so an unchanged clock would be ignored as stale.
		const local = this.awareness.getLocalState()
		if (local !== null) this.awareness.setLocalState(local)
		this.scheduleAwarenessPush()
		if (this.outbox.length > 0) this.scheduleFlush()

		// 4. Steady state: apply each merged remote update. The stream ending is a drop.
		for (;;) {
			const next = await frames.next()
			if (!ctx.isCurrent()) return
			if (next.done) throw new Error("update stream ended")
			if (next.value.t === "u") this.applyRemote(fromBase64(next.value.u))
		}
	}

	private async watchPresence(ctx: AttemptContext<EditorAPI>): Promise<void> {
		try {
			for await (const frame of ctx.api.system.watchPresence({ docId: this.options.docId })) {
				if (!ctx.isCurrent()) break
				this.set({ clients: frame.clients })
			}
		} catch {
			// Ends with the channel; reconnect is driven by the update stream.
		}
	}

	/** Remote cursors: apply the server's latest-value frames. Ends with the channel. */
	private async watchAwareness(ctx: AttemptContext<EditorAPI>): Promise<void> {
		try {
			for await (const frame of ctx.api.awareness.watch({ docId: this.options.docId })) {
				if (!ctx.isCurrent()) break
				applyAwarenessUpdate(this.awareness, fromBase64(frame.u), REMOTE_ORIGIN)
			}
		} catch {
			// Cursors are best effort; the document stream drives reconnects.
		}
	}

	private scheduleAwarenessPush(): void {
		if (this.awarenessTimer || this.snapshot.status !== "online") return
		this.awarenessTimer = setTimeout(() => {
			this.awarenessTimer = undefined
			const api = this.client.liveApi
			if (!api || this.snapshot.status !== "online" || this.awareness.getLocalState() === null)
				return
			const update = encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID])
			api.awareness.push({ docId: this.options.docId, update: toBase64(update) }).catch(() => {
				// Dropped or rejected: the next change or the 15 s renewal sends it again.
			})
		}, 40)
	}

	/** When the connection is gone, other tabs' cursors are stale: remove them locally. */
	private forgetRemoteAwareness(): void {
		const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.ydoc.clientID)
		if (others.length === 0) return
		removeAwarenessStates(this.awareness, others, REMOTE_ORIGIN)
		// removeAwarenessStates bumps each clock. Forget the clocks too, or the server's next frame
		// for a returning tab (with its older clock) would be ignored as stale.
		for (const id of others) this.awareness.meta.delete(id)
	}

	private applyRemote(update: Uint8Array): void {
		Y.applyUpdate(this.ydoc, update, REMOTE_ORIGIN)
		const m = this.snapshot.metrics
		this.set({
			metrics: {
				...m,
				bytesIn: m.bytesIn + update.length,
				lastIn: update.length,
				frames: m.frames + 1
			}
		})
	}

	private async push(api: EditorAPI, update: Uint8Array): Promise<void> {
		await api.docs.push({ docId: this.options.docId, update: toBase64(update) })
		const m = this.snapshot.metrics
		this.set({
			metrics: {
				...m,
				bytesOut: m.bytesOut + update.length,
				lastOut: update.length,
				pushes: m.pushes + 1
			}
		})
	}

	private scheduleFlush(): void {
		if (this.flushTimer || this.snapshot.status !== "online") return
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined
			void this.flush()
		}, this.options.pushDelayMs ?? 5)
	}

	private async flush(): Promise<void> {
		if (this.flushing) return
		this.flushing = true
		try {
			while (
				this.outbox.length > 0 &&
				this.snapshot.status === "online" &&
				this.snapshot.blocked === null
			) {
				const api = this.client.liveApi
				if (!api) return
				const batch = this.outbox
				this.outbox = []
				const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch)
				try {
					await this.push(api, merged)
				} catch (error) {
					if (isPermanentPushFailure(error)) {
						this.block(error)
						return
					}
					// Transient. Keep the batch (the sync of the next attempt covers it too).
					this.outbox = [...batch, ...this.outbox]
					// The connection moved on (dropped or superseded): its next sync resends everything.
					if (this.client.liveApi !== api) return
					// Still connected (timeout, rate limit, server error): restart, which resyncs.
					this.set({ detail: `push failed, resyncing: ${messageOf(error)}` })
					this.client.connect()
					return
				}
			}
		} finally {
			this.flushing = false
		}
	}

	/** Stop pushing for good in this tab and say why. Local and remote edits keep working. */
	private block(error: unknown): void {
		this.outbox = []
		if (this.flushTimer) clearTimeout(this.flushTimer)
		this.flushTimer = undefined
		this.set({ blocked: messageOf(error), detail: "changes from this tab are not synced" })
	}

	private set(patch: Partial<SessionSnapshot>): void {
		this.snapshot = { ...this.snapshot, ...patch }
		for (const listener of [...this.listeners]) listener()
	}
}
