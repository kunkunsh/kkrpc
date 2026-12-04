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
 * Each attempt gets a new generation number. Anything from an older generation is ignored.
 */
import { dispose, wrap } from "kkrpc/streaming"
import type { RPCMessage, Transport } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"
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

export type ConnectionStatus =
	| "idle"
	| "connecting"
	| "syncing"
	| "online"
	| "reconnecting"
	| "offline"
	| "incompatible"
	| "disposed"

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

interface Attempt {
	generation: number
	socket: WebSocket
	transport: Transport<RPCMessage>
	api?: EditorAPI
	closed: boolean
}

const DEFAULT_BACKOFF = [250, 500, 1000, 2000, 5000]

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
		metrics: { bytesOut: 0, bytesIn: 0, lastOut: 0, lastIn: 0, pushes: 0, frames: 0, reconnects: 0 }
	}
	private readonly listeners = new Set<() => void>()
	private generation = 0
	private attempt: Attempt | undefined
	private retryTimer: ReturnType<typeof setTimeout> | undefined
	private flushTimer: ReturnType<typeof setTimeout> | undefined
	private retryCount = 0
	private intentional = false
	private disposed = false
	private outbox: Uint8Array[] = []
	private flushing = false
	private readonly backoff: number[]
	private readonly random: () => number

	constructor(private readonly options: DocSessionOptions) {
		this.backoff = options.backoffMs ?? DEFAULT_BACKOFF
		this.random = options.random ?? Math.random
		this.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
			if (origin === REMOTE_ORIGIN) return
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

	// ---- lifecycle ----

	connect(): void {
		if (this.disposed) return
		this.intentional = false
		this.clearRetry()
		this.start()
	}

	/** Intentional offline: closes this tab's socket and never reconnects by itself. Edits still apply locally. */
	disconnect(): void {
		if (this.disposed) return
		this.intentional = true
		this.clearRetry()
		this.teardown()
		this.set({ status: "offline", detail: "disconnected by this tab", clients: 0 })
	}

	dispose(): void {
		if (this.disposed) return
		this.disconnect()
		this.disposed = true
		if (this.flushTimer) clearTimeout(this.flushTimer)
		if (this.awarenessTimer) clearTimeout(this.awarenessTimer)
		this.set({ status: "disposed" })
		this.awareness.destroy()
		this.ydoc.destroy()
	}

	/** Server counters through the live connection. Rejects when offline. */
	async serverMetrics() {
		const api = this.attempt?.api
		if (this.snapshot.status !== "online" || !api) throw new Error("offline")
		return api.system.metrics()
	}

	async ping(): Promise<number> {
		const api = this.attempt?.api
		if (this.snapshot.status !== "online" || !api) throw new Error("offline")
		const started = performance.now()
		await api.system.ping()
		return performance.now() - started
	}

	// ---- connection ----

	private start(): void {
		this.teardown()
		const generation = ++this.generation
		const socket = this.options.createSocket?.(this.options.url) ?? new WebSocket(this.options.url)
		const transport = webSocketTransport(socket)
		const attempt: Attempt = { generation, socket, transport, closed: false }
		this.attempt = attempt
		this.set({ status: this.retryCount > 0 ? "reconnecting" : "connecting" })

		transport.onClose?.((reason) => {
			if (attempt.closed || this.intentional) return
			this.onDrop(attempt, reason?.message ?? "connection closed")
		})
		void this.run(attempt)
	}

	private async run(attempt: Attempt): Promise<void> {
		const current = () => !attempt.closed && attempt.generation === this.generation
		try {
			await waitForOpen(attempt.socket, this.options.handshakeTimeoutMs ?? 5000)
			if (!current()) return
			const api = wrap<EditorAPI>(attempt.transport)
			attempt.api = api
			this.set({ status: "syncing", detail: "" })

			await api.system.hello({
				protocol: PROTOCOL_VERSION,
				sessionId: this.options.sessionId,
				label: this.options.label
			})
			if (!current()) return

			void this.watchPresence(attempt, api)

			// 1. Subscribe first. The server answers with a "ready" frame once it is registered.
			const frames = api.docs.watch({ docId: this.options.docId })[Symbol.asyncIterator]()
			const first = await frames.next()
			if (!current()) return
			if (first.done || first.value.t !== "ready") throw new Error("watch did not start")

			// 2. Exchange state vectors: receive what we lack...
			const sync = await api.docs.sync({
				docId: this.options.docId,
				sv: toBase64(Y.encodeStateVector(this.ydoc))
			})
			if (!current()) return
			this.applyRemote(fromBase64(sync.update))

			// 3. ...and send what the server lacks (offline edits, or a whole pasted document).
			this.outbox = []
			const missing = Y.encodeStateAsUpdate(this.ydoc, fromBase64(sync.sv))
			if (!isEmptyUpdate(missing)) await this.push(api, missing)
			if (!current()) return

			this.retryCount = 0
			this.set({ status: "online", detail: "", hasSynced: true })
			void this.watchAwareness(attempt, api)
			// Re-announce with a higher clock: after a drop the server removed this tab's state and
			// remembers that clock, so an unchanged clock would be ignored as stale.
			const local = this.awareness.getLocalState()
			if (local !== null) this.awareness.setLocalState(local)
			this.scheduleAwarenessPush()
			if (this.outbox.length > 0) this.scheduleFlush()

			// 4. Steady state: apply each merged remote update.
			for (;;) {
				const next = await frames.next()
				if (!current()) return
				if (next.done) break
				if (next.value.t === "u") this.applyRemote(fromBase64(next.value.u))
			}
			if (current() && !this.intentional) this.onDrop(attempt, "update stream ended")
		} catch (error) {
			if (!current() || this.intentional) return
			const message = error instanceof Error ? error.message : String(error)
			if (message.includes("unsupported protocol")) {
				this.teardown()
				this.set({ status: "incompatible", detail: message })
				return
			}
			this.onDrop(attempt, message)
		}
	}

	private async watchPresence(attempt: Attempt, api: EditorAPI): Promise<void> {
		try {
			for await (const frame of api.system.watchPresence({ docId: this.options.docId })) {
				if (attempt.closed || attempt.generation !== this.generation) break
				this.set({ clients: frame.clients })
			}
		} catch {
			// Ends with the channel; reconnect is driven by the update stream.
		}
	}

	/** Remote cursors: apply the server's latest-value frames. Ends with the channel. */
	private async watchAwareness(attempt: Attempt, api: EditorAPI): Promise<void> {
		try {
			for await (const frame of api.awareness.watch({ docId: this.options.docId })) {
				if (attempt.closed || attempt.generation !== this.generation) break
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
			const api = this.attempt?.api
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
			while (this.outbox.length > 0 && this.snapshot.status === "online") {
				const attempt = this.attempt
				const api = attempt?.api
				if (!attempt || !api) return
				const batch = this.outbox
				this.outbox = []
				const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch)
				try {
					await this.push(api, merged)
				} catch (error) {
					if (attempt.closed || attempt.generation !== this.generation) return
					// A rejected push (for example "too_large") is not retried; a dropped socket resyncs.
					this.set({
						detail: `push failed: ${error instanceof Error ? error.message : String(error)}`
					})
				}
			}
		} finally {
			this.flushing = false
		}
	}

	private onDrop(attempt: Attempt, reason: string): void {
		if (attempt.closed || attempt.generation !== this.generation) return
		this.teardown()
		if (this.intentional || this.disposed) return
		const base = this.backoff[Math.min(this.retryCount, this.backoff.length - 1)] ?? 5000
		const delay = Math.round(base * (0.8 + this.random() * 0.4))
		this.retryCount++
		const m = this.snapshot.metrics
		this.set({
			status: "reconnecting",
			detail: `${reason}; retrying in ${delay}ms`,
			clients: 0,
			metrics: { ...m, reconnects: m.reconnects + 1 }
		})
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined
			if (!this.intentional && !this.disposed) this.start()
		}, delay)
	}

	/** Close the live attempt. Idempotent. A local close never triggers onDrop. */
	private teardown(): void {
		const attempt = this.attempt
		if (!attempt || attempt.closed) return
		attempt.closed = true
		this.forgetRemoteAwareness()
		if (attempt.api) dispose(attempt.api)
		attempt.transport.close?.()
		this.attempt = undefined
	}

	private clearRetry(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer)
		this.retryTimer = undefined
	}

	private set(patch: Partial<SessionSnapshot>): void {
		this.snapshot = { ...this.snapshot, ...patch }
		for (const listener of [...this.listeners]) listener()
	}
}

/** Resolves on `open`, rejects on close/error or after the handshake deadline. */
function waitForOpen(socket: WebSocket, timeoutMs: number): Promise<void> {
	if (socket.readyState === WebSocket.OPEN) return Promise.resolve()
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup()
			reject(new Error("handshake timeout"))
		}, timeoutMs)
		const onOpen = () => {
			cleanup()
			resolve()
		}
		const onFail = () => {
			cleanup()
			reject(new Error("socket closed before open"))
		}
		const cleanup = () => {
			clearTimeout(timer)
			socket.removeEventListener("open", onOpen)
			socket.removeEventListener("close", onFail)
			socket.removeEventListener("error", onFail)
		}
		socket.addEventListener("open", onOpen)
		socket.addEventListener("close", onFail)
		socket.addEventListener("error", onFail)
	})
}
