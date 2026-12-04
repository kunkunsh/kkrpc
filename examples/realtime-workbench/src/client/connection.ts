/**
 * Connection lifecycle for one browser tab.
 *
 * Each attempt creates a fresh WebSocket, transport and streaming channel under
 * a new generation number. Callbacks, delayed results and stream frames from an
 * older generation are ignored. A dropped connection schedules one retry with
 * exponential backoff and jitter. Intentional disconnect never reconnects.
 */
import { dispose, wrap } from "kkrpc/streaming"
import type { RPCMessage, Transport } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"
import type { ResolveInput, ServerMetrics, SessionInfo, WorkbenchAPI } from "../shared/api.ts"
import { DOMAIN_VERSION, type PresenceClient, type WorkbenchSnapshot } from "../shared/model.ts"

export type ConnectionStatus =
	| "idle"
	| "connecting"
	| "syncing"
	| "online"
	| "reconnecting"
	| "offline"
	| "incompatible"
	| "error"
	| "disposed"

export interface WireEvent {
	direction: "out" | "in"
	type: string
	/** Estimated size: UTF-16 length of the JSON-encoded message. Not wire bytes. */
	size: number
}

export interface ConnectionEvents {
	onStatus(status: ConnectionStatus, detail?: string): void
	onSession(info: SessionInfo, generation: number): void
	onFrame(snapshot: WorkbenchSnapshot, generation: number): void
	onPresence(clients: PresenceClient[], generation: number): void
	onWire(event: WireEvent): void
}

export interface ConnectionOptions {
	url: string
	sessionId: string
	label: string
	events: ConnectionEvents
	handshakeTimeoutMs?: number
	backoffMs?: number[]
	random?: () => number
	/** Inject a socket factory for tests. Defaults to the global WebSocket. */
	createSocket?: (url: string) => WebSocket
}

interface Attempt {
	generation: number
	socket: WebSocket
	transport: Transport<RPCMessage>
	api?: WorkbenchAPI
	closed: boolean
}

const DEFAULT_BACKOFF = [250, 500, 1000, 2000, 5000]

export class WorkbenchConnection {
	private generation = 0
	private status: ConnectionStatus = "idle"
	private attempt: Attempt | undefined
	private retryTimer: ReturnType<typeof setTimeout> | undefined
	private retryCount = 0
	private intentional = false
	private disposed = false
	private pingTimer: ReturnType<typeof setInterval> | undefined
	private readonly backoff: number[]
	private readonly random: () => number

	constructor(private readonly options: ConnectionOptions) {
		this.backoff = options.backoffMs ?? DEFAULT_BACKOFF
		this.random = options.random ?? Math.random
	}

	/** Current generation. Frames tagged with an older value must be dropped by the caller. */
	get currentGeneration(): number {
		return this.generation
	}

	get currentStatus(): ConnectionStatus {
		return this.status
	}

	connect(): void {
		if (this.disposed) return
		this.intentional = false
		this.clearRetry()
		this.start()
	}

	/** Intentional offline: closes this tab's socket and never reconnects by itself. */
	disconnect(): void {
		if (this.disposed) return
		this.intentional = true
		this.clearRetry()
		this.teardown()
		this.setStatus("offline", "disconnected by this client")
	}

	dispose(): void {
		if (this.disposed) return
		this.disconnect()
		this.disposed = true
		this.setStatus("disposed")
	}

	/** The API of the live attempt, only while online. */
	get liveApi(): WorkbenchAPI | undefined {
		if (this.status !== "online") return undefined
		return this.attempt?.api
	}

	private start(): void {
		this.teardown()
		const generation = ++this.generation
		const socket = this.options.createSocket?.(this.options.url) ?? new WebSocket(this.options.url)
		const base = webSocketTransport(socket)
		const transport = countingTransport(base, this.options.events.onWire)
		const attempt: Attempt = { generation, socket, transport, closed: false }
		this.attempt = attempt
		this.setStatus(this.retryCount > 0 ? "reconnecting" : "connecting")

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
			const api = wrap<WorkbenchAPI>(attempt.transport)
			attempt.api = api
			this.setStatus("syncing")

			const session = await api.system.hello({
				domainVersion: DOMAIN_VERSION,
				label: this.options.label,
				sessionId: this.options.sessionId
			})
			if (!current()) return
			this.retryCount = 0
			this.options.events.onSession(session, attempt.generation)
			this.startPings(attempt)
			// Presence is a second stream on the same channel; it never touches the domain revision.
			void (async () => {
				try {
					for await (const frame of api.system.watchPresence()) {
						if (!current()) break
						this.options.events.onPresence(frame.clients, attempt.generation)
					}
				} catch {
					// Ends with the channel; reconnect logic lives in the watch loop.
				}
			})()

			for await (const frame of api.workbench.watch()) {
				if (!current()) break
				if (frame.type === "snapshot") {
					if (this.status !== "online") this.setStatus("online")
					this.options.events.onFrame(frame.snapshot, attempt.generation)
				}
			}
			if (current() && !this.intentional) this.onDrop(attempt, "snapshot stream ended")
		} catch (error) {
			if (!current() || this.intentional) return
			const message = error instanceof Error ? error.message : String(error)
			if (message.includes("unsupported domain version")) {
				this.teardown()
				this.setStatus("incompatible", message)
				return
			}
			this.onDrop(attempt, message)
		}
	}

	private onDrop(attempt: Attempt, reason: string): void {
		if (attempt.closed) return
		if (attempt.generation !== this.generation) return
		this.teardown()
		if (this.intentional || this.disposed) return
		const base = this.backoff[Math.min(this.retryCount, this.backoff.length - 1)] ?? 5000
		const delay = Math.round(base * (0.8 + this.random() * 0.4))
		this.retryCount++
		this.setStatus("reconnecting", `${reason}; retrying in ${delay}ms`)
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined
			if (!this.intentional && !this.disposed) this.start()
		}, delay)
	}

	/** Close the live attempt. Idempotent. Local close never triggers onDrop. */
	private teardown(): void {
		this.stopPings()
		const attempt = this.attempt
		if (!attempt || attempt.closed) return
		attempt.closed = true
		if (attempt.api) dispose(attempt.api)
		attempt.transport.close?.()
		this.attempt = undefined
	}

	private clearRetry(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer)
		this.retryTimer = undefined
	}

	private startPings(attempt: Attempt): void {
		this.stopPings()
		this.pingTimer = setInterval(() => {
			const api = attempt.api
			if (!api || attempt.closed || attempt.generation !== this.generation) return
			// Explicit RTT probe only; no business state is polled.
			api.system.ping().catch(() => {})
		}, 10_000)
	}

	private stopPings(): void {
		if (this.pingTimer) clearInterval(this.pingTimer)
		this.pingTimer = undefined
	}

	private setStatus(status: ConnectionStatus, detail?: string): void {
		this.status = status
		this.options.events.onStatus(status, detail)
	}

	// ---- RPC helpers used by the client store. They refuse to run unless online. ----

	async resolve(input: ResolveInput) {
		const api = this.requireApi()
		return api.questions.resolve(input)
	}

	async addComment(input: { itemId: string; text: string; requestId: string }) {
		return this.requireApi().items.addComment(input)
	}

	async runScenario(requestId: string) {
		return this.requireApi().demo.runScenario({ requestId })
	}

	async reset(requestId: string) {
		return this.requireApi().demo.reset({ requestId })
	}

	async snapshot(): Promise<WorkbenchSnapshot> {
		return this.requireApi().workbench.getSnapshot()
	}

	async metrics(): Promise<ServerMetrics> {
		return this.requireApi().system.metrics()
	}

	async measureRtt(): Promise<number> {
		const api = this.requireApi()
		const started = performance.now()
		await api.system.ping()
		return performance.now() - started
	}

	private requireApi(): WorkbenchAPI {
		const api = this.liveApi
		if (!api) throw new Error("offline: this client is not connected")
		return api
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

/** Transparent wrapper that reports message direction and type without changing traffic. */
function countingTransport(
	inner: Transport<RPCMessage>,
	onWire: (event: WireEvent) => void
): Transport<RPCMessage> {
	return {
		capabilities: inner.capabilities,
		send(message, transfers) {
			onWire({ direction: "out", type: describe(message), size: estimateSize(message) })
			return inner.send(message, transfers)
		},
		subscribe(listener) {
			return inner.subscribe((message) => {
				onWire({ direction: "in", type: describe(message), size: estimateSize(message) })
				listener(message)
			})
		},
		close: () => inner.close?.(),
		onClose: inner.onClose ? (listener) => inner.onClose!(listener) : undefined
	}
}

function describe(message: RPCMessage): string {
	const t = (message as { t?: string }).t
	switch (t) {
		case "q":
			return `request ${(message as { op?: string }).op ?? ""}`.trim()
		case "r":
			return "response"
		case "cb":
			return "callback"
		case "sq":
			return `stream ${(message as { op?: string }).op ?? "request"}`
		case "sr":
			return "stream value"
		default:
			return "other"
	}
}

function estimateSize(message: RPCMessage): number {
	try {
		return JSON.stringify(message).length
	} catch {
		return 0
	}
}
