/**
 * Single-process editor server: static files over HTTP and a kkrpc endpoint at `/rpc` over
 * WebSocket. Tests call this with port 0.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { extname, join, normalize, resolve, sep } from "node:path"
import type { Duplex } from "node:stream"
import { callOnlyPlugin } from "kkrpc-realtime-kit"
import { expose } from "kkrpc/streaming"
import { validationPlugin } from "kkrpc/validation"
import { webSocketTransport } from "kkrpc/ws"
import { WebSocketServer, type WebSocket } from "ws"
import { LIMITS } from "../shared/model.ts"
import { editorValidators } from "../shared/schemas.ts"
import { makeApi, newConnectionContext, type ConnectionContext } from "./api.ts"
import { DocStore } from "./doc-store.ts"

export interface EditorServerOptions {
	host?: string
	/** 0 = ephemeral port (tests). */
	port?: number
	/** Built frontend directory. Missing directory = API-only server. */
	staticDir?: string
	/** Extra allowed browser origins, e.g. the Vite dev server. */
	extraOrigins?: string[]
	/** Accept WebSocket upgrades that carry no Origin header (non-browser clients). Default true. */
	allowNoOrigin?: boolean
	store?: DocStore
	heartbeatMs?: number
}

export interface EditorServer {
	url: string
	port: number
	store: DocStore
	connections(): number
	/** Simulate a network drop: terminate every live socket but keep listening. */
	dropConnections(): void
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

export async function createEditorServer(options: EditorServerOptions = {}): Promise<EditorServer> {
	const host = options.host ?? "127.0.0.1"
	const store = options.store ?? new DocStore()
	const sockets = new Set<WebSocket>()
	const timers = new Set<ReturnType<typeof setInterval>>()
	const heartbeatMs = options.heartbeatMs ?? 15_000
	const allowNoOrigin = options.allowNoOrigin ?? true
	let allowedOrigins = new Set<string>(options.extraOrigins ?? [])

	const http: Server = createServer((req, res) => serveStatic(req, res, options.staticDir))
	const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxInboundPayloadBytes })

	http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		const path = pathOf(req)
		if (path === undefined) return reject(socket, 400)
		if (path !== "/rpc") return reject(socket, 404)
		const origin = req.headers.origin
		if (origin === undefined ? !allowNoOrigin : !allowedOrigins.has(origin))
			return reject(socket, 403)
		if (sockets.size >= LIMITS.maxSubscribers) return reject(socket, 503)
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req))
	})

	wss.on("connection", (ws: WebSocket) => {
		sockets.add(ws)
		const context: ConnectionContext = newConnectionContext(
			`conn-${Math.random().toString(36).slice(2, 10)}`
		)
		const api = makeApi({ store, context, connections: () => sockets.size })
		// The `ws` WebSocket matches kkrpc's WebSocketLike shape at runtime.
		const transport = webSocketTransport(ws as unknown as Parameters<typeof webSocketTransport>[0])
		// callOnlyPlugin first: kkrpc core would otherwise also serve get/set/new on any path of
		// `api`, including __proto__ (prototype pollution). Built per connection from this api object.
		const controller = expose(api, transport, {
			plugins: [callOnlyPlugin(api), validationPlugin(editorValidators)]
		})

		let alive = true
		ws.on("pong", () => {
			alive = true
		})
		const heartbeat = setInterval(() => {
			if (!alive) return ws.terminate()
			alive = false
			ws.ping()
		}, heartbeatMs)
		timers.add(heartbeat)

		let cleaned = false
		const cleanup = () => {
			if (cleaned) return
			cleaned = true
			sockets.delete(ws)
			clearInterval(heartbeat)
			timers.delete(heartbeat)
			context.abort.abort()
			store.releaseConnection(context.connectionId)
			controller.dispose()
		}
		ws.once("close", cleanup)
		ws.once("error", cleanup)
	})

	await new Promise<void>((resolveListen, rejectListen) => {
		http.once("error", rejectListen)
		http.listen(options.port ?? 0, host, () => resolveListen())
	})
	const address = http.address()
	if (!address || typeof address === "string") throw new Error("unexpected server address")
	const port = address.port
	const display = host.includes(":") ? `[${host}]` : host
	allowedOrigins = new Set([
		`http://localhost:${port}`,
		`http://${display}:${port}`,
		...allowedOrigins
	])

	let closed = false
	return {
		url: `ws://${display}:${port}/rpc`,
		port,
		store,
		connections: () => sockets.size,
		dropConnections() {
			for (const ws of sockets) ws.terminate()
		},
		async close() {
			if (closed) return
			closed = true
			for (const timer of timers) clearInterval(timer)
			timers.clear()
			for (const ws of sockets) ws.terminate()
			await new Promise<void>((done) => wss.close(() => done()))
			await new Promise<void>((done) => {
				http.close(() => done())
				http.closeAllConnections?.()
			})
			store.destroy()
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
	const text = STATUS_TEXT[status] ?? "Error"
	socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`)
	socket.destroy()
}

function serveStatic(req: IncomingMessage, res: ServerResponse, staticDir?: string): void {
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
	// Path traversal guard: the resolved file must stay under the static root.
	const inside = file === root || file.startsWith(root + sep)
	const target =
		inside && existsSync(file) && statSync(file).isFile() ? file : join(root, "index.html")
	res.writeHead(200, {
		"content-type": MIME[extname(target)] ?? "application/octet-stream",
		"x-content-type-options": "nosniff"
	})
	res.end(readFileSync(target))
}
