/**
 * Creates the single-process workbench server: static files over HTTP and a
 * kkrpc RPC endpoint at `/rpc` over WebSocket. Tests call this with port 0.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer, type IncomingMessage, type Server } from "node:http"
import { extname, join, normalize, resolve, sep } from "node:path"
import type { Duplex } from "node:stream"
import { callOnlyPlugin } from "kkrpc-realtime-kit"
import { expose } from "kkrpc/streaming"
import { validationPlugin } from "kkrpc/validation"
import { webSocketTransport } from "kkrpc/ws"
import { WebSocketServer, type WebSocket } from "ws"
import type { WorkbenchAPI } from "../shared/api.ts"
import { LIMITS } from "../shared/model.ts"
import { workbenchValidators } from "../shared/schemas.ts"
import { makeApi, type ConnectionContext, type ServerStats } from "./api.ts"
import { PresenceHub } from "./presence-hub.ts"
import { SnapshotHub } from "./snapshot-hub.ts"
import { WorkbenchStore } from "./store.ts"

export interface WorkbenchServerOptions {
	host?: string
	/** 0 = ephemeral port (tests). */
	port?: number
	/** Built frontend directory. Missing directory = API-only server. */
	staticDir?: string
	/** Extra allowed browser origins, e.g. the Vite dev server. */
	extraOrigins?: string[]
	/** Allow WebSocket upgrades that carry no Origin header (non-browser clients). Default true on loopback. */
	allowNoOrigin?: boolean
	store?: WorkbenchStore
	heartbeatMs?: number
}

export interface WorkbenchServer {
	url: string
	port: number
	store: WorkbenchStore
	hub: SnapshotHub
	presence: PresenceHub
	stats: ServerStats
	/** Simulate a network drop: terminate every live socket but keep listening. */
	dropConnections(): void
	/** Close listeners, sockets, timers and subscriptions. Idempotent. */
	close(): Promise<void>
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".json": "application/json",
	".png": "image/png",
	".ico": "image/x-icon"
}

export async function createWorkbenchServer(
	options: WorkbenchServerOptions = {}
): Promise<WorkbenchServer> {
	const host = options.host ?? "127.0.0.1"
	const store = options.store ?? new WorkbenchStore()
	const hub = new SnapshotHub(LIMITS.maxSubscribers)
	const presence = new PresenceHub()
	const stats: ServerStats = { connections: 0, closeReasons: {}, conflictsSeen: 0 }
	const sockets = new Set<WebSocket>()
	const timers = new Set<ReturnType<typeof setInterval>>()
	const heartbeatMs = options.heartbeatMs ?? 15_000

	const unsubscribeCommits = store.onCommit((snapshot) => hub.publish(snapshot))

	const http = createServer((req, res) => serveStatic(req, res, options.staticDir))
	const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxInboundPayloadBytes })

	let allowedOrigins = new Set<string>(options.extraOrigins ?? [])
	const allowNoOrigin = options.allowNoOrigin ?? true

	http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		const path = pathOf(req)
		if (path === undefined) return reject(socket, 400)
		if (path !== "/rpc") return reject(socket, 404)
		const origin = req.headers.origin
		if (origin === undefined ? !allowNoOrigin : !allowedOrigins.has(origin))
			return reject(socket, 403)
		if (stats.connections >= LIMITS.maxSubscribers) return reject(socket, 503)
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req))
	})

	wss.on("connection", (ws: WebSocket) => {
		stats.connections++
		sockets.add(ws)
		const context: ConnectionContext = {
			connectionId: `conn-${Math.random().toString(36).slice(2, 10)}`,
			abort: new AbortController()
		}
		const api: WorkbenchAPI = makeApi({ store, hub, presence, stats, context })
		// The `ws` WebSocket matches kkrpc's WebSocketLike shape at runtime.
		const transport = webSocketTransport(ws as unknown as Parameters<typeof webSocketTransport>[0])
		// callOnlyPlugin first: kkrpc core would otherwise also serve get/set/new on any path of
		// `api`, including __proto__ (prototype pollution). Built per connection from this api object.
		// Then bad input is rejected before any method runs (kkrpc validation plugin, Standard Schema).
		const controller = expose(api, transport, {
			plugins: [callOnlyPlugin(api), validationPlugin(workbenchValidators)]
		})

		let alive = true
		ws.on("pong", () => {
			alive = true
		})
		const heartbeat = setInterval(() => {
			if (!alive) {
				ws.terminate()
				return
			}
			alive = false
			ws.ping()
		}, heartbeatMs)
		timers.add(heartbeat)

		let cleaned = false
		const cleanup = (reason: string) => {
			if (cleaned) return
			cleaned = true
			stats.connections--
			sockets.delete(ws)
			clearInterval(heartbeat)
			timers.delete(heartbeat)
			stats.closeReasons[reason] = (stats.closeReasons[reason] ?? 0) + 1
			presence.remove(context.connectionId)
			context.abort.abort()
			controller.dispose()
		}
		ws.once("close", () => cleanup("socket-close"))
		ws.once("error", () => cleanup("socket-error"))
	})

	await new Promise<void>((resolveListen, rejectListen) => {
		http.once("error", rejectListen)
		http.listen(options.port ?? 0, host, () => resolveListen())
	})
	const address = http.address()
	if (!address || typeof address === "string") throw new Error("unexpected server address")
	const port = address.port
	const display = host.includes(":") ? `[${host}]` : host
	const selfOrigins = [`http://localhost:${port}`, `http://${display}:${port}`]
	allowedOrigins = new Set([...selfOrigins, ...allowedOrigins])

	let closed = false
	return {
		url: `ws://${display}:${port}/rpc`,
		port,
		store,
		hub,
		presence,
		stats,
		dropConnections() {
			for (const ws of sockets) ws.terminate()
		},
		async close() {
			if (closed) return
			closed = true
			unsubscribeCommits()
			for (const timer of timers) clearInterval(timer)
			timers.clear()
			for (const ws of sockets) ws.terminate()
			sockets.clear()
			await new Promise<void>((resolveClose) => {
				wss.close(() => resolveClose())
			})
			await new Promise<void>((resolveClose) => {
				http.close(() => resolveClose())
				http.closeAllConnections?.()
			})
		}
	}
}

const STATUS_TEXT: Record<number, string> = {
	400: "Bad Request",
	403: "Forbidden",
	404: "Not Found",
	503: "Service Unavailable"
}

/** The request path, or undefined when the request target cannot be parsed (answer 400). */
function pathOf(req: IncomingMessage): string | undefined {
	try {
		return new URL(req.url ?? "/", "http://placeholder").pathname
	} catch {
		return undefined
	}
}

function reject(socket: Duplex, status: number): void {
	socket.write(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\nConnection: close\r\n\r\n`)
	socket.destroy()
}

function serveStatic(
	req: IncomingMessage,
	res: import("node:http").ServerResponse,
	staticDir?: string
): void {
	const path = pathOf(req)
	if (path === undefined) {
		res.writeHead(400, { "content-type": "text/plain" })
		res.end("bad request")
		return
	}
	if (path === "/healthz") {
		res.writeHead(200, { "content-type": "application/json" })
		res.end(JSON.stringify({ ok: true }))
		return
	}
	if (!staticDir || !existsSync(staticDir)) {
		res.writeHead(404, { "content-type": "text/plain" })
		res.end("frontend not built; run `pnpm build` or use `pnpm dev`")
		return
	}
	const root = resolve(staticDir)
	const requested = path === "/" ? "/index.html" : path
	const file = normalize(join(root, requested))
	// Path traversal guard: the resolved file must remain under the static root.
	const inside = file === root || file.startsWith(root + sep)
	const target =
		inside && existsSync(file) && statSync(file).isFile() ? file : join(root, "index.html")
	const type = MIME[extname(target)] ?? "application/octet-stream"
	res.writeHead(200, { "content-type": type, "x-content-type-options": "nosniff" })
	res.end(readFileSync(target))
}
