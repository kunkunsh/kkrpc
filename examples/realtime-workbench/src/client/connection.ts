/**
 * Connection for one browser tab. The lifecycle (sockets, generations, backoff, handshake timeout,
 * intentional disconnect, fatal errors) is `ReconnectingClient` from `kkrpc-realtime-kit`. This file
 * adds what the workbench does on top: the hello and session handshake, the presence stream, the
 * snapshot frame loop, keep-alive pings, wire counting and the RPC helpers.
 */
import { ReconnectingClient, type AttemptContext, type ClientStatus } from "kkrpc-realtime-kit"
import type { RPCMessage, Transport } from "kkrpc/streaming"
import type { ResolveInput, ServerMetrics, SessionInfo, WorkbenchAPI } from "../shared/api.ts"
import { DOMAIN_VERSION, type PresenceClient, type WorkbenchSnapshot } from "../shared/model.ts"

/** The kit's statuses, plus "error" which this client has always exposed. */
export type ConnectionStatus = ClientStatus | "error"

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

/** Statuses during which keep-alive pings may run (a connection exists, and it is or was being set up). */
const PINGING: ReadonlySet<ConnectionStatus> = new Set(["syncing", "online"])

export class WorkbenchConnection {
	private readonly client: ReconnectingClient<WorkbenchAPI>
	private pingTimer: ReturnType<typeof setInterval> | undefined

	constructor(private readonly options: ConnectionOptions) {
		this.client = new ReconnectingClient<WorkbenchAPI>({
			url: options.url,
			handshakeTimeoutMs: options.handshakeTimeoutMs,
			backoffMs: options.backoffMs,
			random: options.random,
			createSocket: options.createSocket,
			wrapTransport: (transport) => countingTransport(transport, options.events.onWire),
			run: (ctx) => this.run(ctx),
			isFatal: (error) => messageOf(error).includes("unsupported domain version"),
			onStatus: (status, detail) => this.emitStatus(status, detail)
		})
	}

	/** Current generation. Frames tagged with an older value must be dropped by the caller. */
	get currentGeneration(): number {
		return this.client.currentGeneration
	}

	get currentStatus(): ConnectionStatus {
		return this.client.currentStatus
	}

	connect(): void {
		this.client.connect()
	}

	/** Intentional offline: closes this tab's socket and never reconnects by itself. */
	disconnect(): void {
		this.client.disconnect()
	}

	dispose(): void {
		this.client.dispose()
	}

	/** The API of the live attempt, only while online. */
	get liveApi(): WorkbenchAPI | undefined {
		return this.client.liveApi
	}

	// ---- one attempt, run by the client after the socket opened ----

	private async run(ctx: AttemptContext<WorkbenchAPI>): Promise<void> {
		const { api } = ctx
		const session = await api.system.hello({
			domainVersion: DOMAIN_VERSION,
			label: this.options.label,
			sessionId: this.options.sessionId
		})
		if (!ctx.isCurrent()) return
		this.options.events.onSession(session, ctx.generation)
		this.startPings(ctx)

		// Presence is a second stream on the same channel; it never touches the domain revision.
		void (async () => {
			try {
				for await (const frame of api.system.watchPresence()) {
					if (!ctx.isCurrent()) break
					this.options.events.onPresence(frame.clients, ctx.generation)
				}
			} catch {
				// Ends with the channel; reconnect logic lives in the watch loop.
			}
		})()

		for await (const frame of api.workbench.watch()) {
			if (!ctx.isCurrent()) break
			if (frame.type === "snapshot") {
				if (this.client.currentStatus !== "online") ctx.setStatus("online")
				this.options.events.onFrame(frame.snapshot, ctx.generation)
			}
		}
		// Thrown (not returned) so the client reports the same drop reason as before.
		throw new Error("snapshot stream ended")
	}

	private emitStatus(status: ConnectionStatus, detail: string): void {
		if (!PINGING.has(status)) this.stopPings()
		// The workbench has always reported these details; the kit uses its own wording.
		const text = status === "offline" ? "disconnected by this client" : detail
		this.options.events.onStatus(status, text === "" ? undefined : text)
	}

	private startPings(ctx: AttemptContext<WorkbenchAPI>): void {
		this.stopPings()
		this.pingTimer = setInterval(() => {
			if (!ctx.isCurrent()) return
			// Explicit RTT probe only; no business state is polled.
			ctx.api.system.ping().catch(() => {})
		}, 10_000)
	}

	private stopPings(): void {
		if (this.pingTimer) clearInterval(this.pingTimer)
		this.pingTimer = undefined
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

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error)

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
