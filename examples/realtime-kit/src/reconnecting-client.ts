/**
 * Connection lifecycle for one browser tab, independent of what the connection is used for.
 *
 * Each attempt opens a fresh WebSocket, wraps it with kkrpc's streaming channel and runs your
 * `run(ctx)`. Every attempt has a generation number; anything from an older generation is
 * ignored. A drop (socket closed, `run` threw, or `run` returned) schedules one retry with
 * exponential backoff and jitter. An intentional `disconnect()` never reconnects.
 *
 * What it does NOT do: it knows nothing about your API's handshake, streams or state. `run` does
 * the handshake and the subscriptions, and reports `syncing` / `online` through the context.
 */
import { dispose, wrap } from "kkrpc/streaming"
import type { Remote, RPCMessage, Transport } from "kkrpc/streaming"
import { webSocketTransport } from "kkrpc/ws"

export type ClientStatus =
	| "idle"
	| "connecting"
	| "syncing"
	| "online"
	| "reconnecting"
	| "offline"
	| "incompatible"
	| "disposed"

export interface AttemptContext<TApi extends object> {
	/** The typed proxy for this attempt. Invalid after the attempt ends. */
	api: Remote<TApi>
	generation: number
	/** False once the attempt was closed or superseded. Check after every `await`. */
	isCurrent(): boolean
	/** Report progress. `online` also resets the backoff. */
	setStatus(status: "syncing" | "online", detail?: string): void
}

export interface ReconnectingClientOptions<TApi extends object> {
	url: string
	/**
	 * Called once the socket is open and `api` is ready. Do the handshake and start subscriptions.
	 * Resolve or return when the stream you depend on ends (that is treated as a drop). Throw to
	 * report a failure. Throw an error for which `isFatal` is true to stop retrying.
	 */
	run(ctx: AttemptContext<TApi>): Promise<void>
	/** Errors for which retrying is pointless (for example an incompatible protocol version). */
	isFatal?(error: unknown): boolean
	onStatus?(status: ClientStatus, detail: string): void
	handshakeTimeoutMs?: number
	backoffMs?: number[]
	/** Injected for deterministic tests. */
	random?: () => number
	/** Inject a socket factory for tests. Defaults to the global WebSocket. */
	createSocket?: (url: string) => WebSocket
	/** Wrap the transport of each attempt, for example to count traffic. Must forward everything unchanged. */
	wrapTransport?: (transport: Transport<RPCMessage>) => Transport<RPCMessage>
}

interface Attempt<TApi extends object> {
	generation: number
	socket: WebSocket
	transport: Transport<RPCMessage>
	api?: Remote<TApi>
	closed: boolean
}

const DEFAULT_BACKOFF = [250, 500, 1000, 2000, 5000]

export class ReconnectingClient<TApi extends object> {
	private generation = 0
	private status: ClientStatus = "idle"
	private attempt: Attempt<TApi> | undefined
	private retryTimer: ReturnType<typeof setTimeout> | undefined
	private retryCount = 0
	private reconnectCount = 0
	private intentional = false
	private disposed = false
	private listenerErrorReported = false
	private readonly backoff: number[]
	private readonly random: () => number

	constructor(private readonly options: ReconnectingClientOptions<TApi>) {
		this.backoff = options.backoffMs ?? DEFAULT_BACKOFF
		this.random = options.random ?? Math.random
	}

	get currentStatus(): ClientStatus {
		return this.status
	}

	/** Number of times a live connection was lost and a retry was scheduled. */
	get reconnects(): number {
		return this.reconnectCount
	}

	/** Current generation. Results tagged with an older value must be dropped by the caller. */
	get currentGeneration(): number {
		return this.generation
	}

	/** The API of the live attempt, only while `online`. */
	get liveApi(): Remote<TApi> | undefined {
		return this.status === "online" ? this.attempt?.api : undefined
	}

	/** Start (or restart after `disconnect`). Idempotent while connecting. */
	connect(): void {
		if (this.disposed) return
		this.intentional = false
		this.clearRetry()
		this.start()
	}

	/** Close this tab's socket and never reconnect by itself. */
	disconnect(): void {
		if (this.disposed) return
		this.intentional = true
		this.clearRetry()
		this.teardown()
		this.setStatus("offline", "disconnected by this tab")
	}

	dispose(): void {
		if (this.disposed) return
		this.disconnect()
		this.disposed = true
		this.setStatus("disposed", "")
	}

	private start(): void {
		this.teardown()
		const generation = ++this.generation
		const socket = this.options.createSocket?.(this.options.url) ?? new WebSocket(this.options.url)
		const base = webSocketTransport(socket)
		const transport = this.options.wrapTransport?.(base) ?? base
		const attempt: Attempt<TApi> = { generation, socket, transport, closed: false }
		this.attempt = attempt
		this.setStatus(this.retryCount > 0 ? "reconnecting" : "connecting", "")

		transport.onClose?.((reason) => {
			if (attempt.closed || this.intentional) return
			this.onDrop(attempt, reason?.message ?? "connection closed")
		})
		void this.run(attempt)
	}

	private async run(attempt: Attempt<TApi>): Promise<void> {
		const current = () => !attempt.closed && attempt.generation === this.generation
		try {
			await waitForOpen(attempt.socket, this.options.handshakeTimeoutMs ?? 5000)
			if (!current()) return
			const api = wrap<TApi>(attempt.transport)
			attempt.api = api
			this.setStatus("syncing", "")
			await this.options.run({
				api,
				generation: attempt.generation,
				isCurrent: current,
				setStatus: (status, detail) => {
					if (!current()) return
					if (status === "online") this.retryCount = 0
					this.setStatus(status, detail ?? "")
				}
			})
			if (current() && !this.intentional) this.onDrop(attempt, "stream ended")
		} catch (error) {
			if (!current() || this.intentional) return
			if (this.options.isFatal?.(error)) {
				this.teardown()
				this.setStatus("incompatible", error instanceof Error ? error.message : String(error))
				return
			}
			this.onDrop(attempt, error instanceof Error ? error.message : String(error))
		}
	}

	private onDrop(attempt: Attempt<TApi>, reason: string): void {
		if (attempt.closed || attempt.generation !== this.generation) return
		this.teardown()
		if (this.intentional || this.disposed) return
		const base = this.backoff[Math.min(this.retryCount, this.backoff.length - 1)] ?? 5000
		const delay = Math.round(base * (0.8 + this.random() * 0.4))
		this.retryCount++
		this.reconnectCount++
		// Schedule before notifying: a listener must never be able to cancel the retry.
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined
			if (!this.intentional && !this.disposed) this.start()
		}, delay)
		this.setStatus("reconnecting", `${reason}; retrying in ${delay}ms`)
	}

	/** Close the live attempt. Idempotent. A local close never triggers `onDrop`. */
	private teardown(): void {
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

	private setStatus(status: ClientStatus, detail: string): void {
		this.status = status
		try {
			this.options.onStatus?.(status, detail)
		} catch (error) {
			// A throwing listener must not break the lifecycle. Reported once per client.
			if (!this.listenerErrorReported) {
				this.listenerErrorReported = true
				console.error("ReconnectingClient: onStatus listener threw", error)
			}
		}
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
