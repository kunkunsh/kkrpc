import { networkInterfaces } from "node:os"
import type { ServerWebSocket } from "bun"
import { RPCChannel } from "kkrpc"
import { nodeStdioTransport } from "kkrpc/stdio"
import { createDirectorAPI } from "./director"
import type { Difficulty, DirectorAPI, GodotGameAPI } from "./shared/protocol"
import { WEB_UI_HTML } from "./web-ui"

let webUrl = ""
let lanUrls: string[] = []
let webServer: ReturnType<typeof Bun.serve> | undefined
const wsClients = new Set<ServerWebSocket<unknown>>()
let stateTimer: ReturnType<typeof setInterval> | undefined

function getLocalLanIPs(): string[] {
	const ips: string[] = []
	const nets = networkInterfaces()
	for (const entries of Object.values(nets)) {
		for (const net of entries ?? []) {
			if (net.family === "IPv4" && !net.internal) ips.push(net.address)
		}
	}
	return ips
}

function shutdown(): void {
	if (stateTimer) clearInterval(stateTimer)
	try {
		webServer?.stop(true)
	} catch {
		// Ignore shutdown errors
	}
	process.exit(0)
}

const directorApi = createDirectorAPI(
	() => webUrl,
	() => lanUrls
)
const channel = new RPCChannel<DirectorAPI, GodotGameAPI>(nodeStdioTransport(), {
	expose: directorApi,
	onClose: shutdown
})
const godotGame = channel.getAPI()

process.stdin.on("end", shutdown)
process.stdin.on("close", shutdown)

async function dispatchAction(action: string, arg: unknown): Promise<unknown> {
	switch (action) {
		case "startOrRestart":
			return await godotGame.startOrRestart()
		case "spawnOrbs":
			return await godotGame.spawnOrbs(typeof arg === "number" ? arg : 3)
		case "spawnBurst":
			return await godotGame.spawnBurst(typeof arg === "number" ? arg : 6)
		case "clearHazards":
			return await godotGame.clearHazards()
		case "setPlayerSpeed":
			return await godotGame.setPlayerSpeed(typeof arg === "number" ? arg : 300)
		case "setDifficulty":
			return await godotGame.setDifficulty((arg as Difficulty) ?? "normal")
		case "setUiZoom":
			return await godotGame.setUiZoom(typeof arg === "number" ? arg : 1)
		default:
			throw new Error(`Unknown action: ${action}`)
	}
}

if (process.env.KKRPC_DISABLE_WEB_UI !== "1") {
	const startServer = (port: number) =>
		Bun.serve({
			port,
			hostname: "0.0.0.0",
			async fetch(req, server) {
				const url = new URL(req.url)
				if (url.pathname === "/ws") {
					if (server.upgrade(req)) return undefined
					return new Response("WebSocket upgrade failed", { status: 400 })
				}
				if (req.method === "GET" && url.pathname === "/") {
					const html = WEB_UI_HTML.replace("__LAN_URLS_JSON__", JSON.stringify(lanUrls))
					return new Response(html, {
						headers: { "content-type": "text/html; charset=utf-8" }
					})
				}
				if (req.method === "GET" && url.pathname === "/api/state") {
					try {
						const state = await godotGame.getState()
						return Response.json(state)
					} catch (error) {
						return Response.json(
							{ error: error instanceof Error ? error.message : String(error) },
							{ status: 502 }
						)
					}
				}
				if (req.method === "POST" && url.pathname === "/api/action") {
					try {
						const body = (await req.json()) as { action?: string; arg?: unknown }
						if (!body.action) return Response.json({ error: "Missing action" }, { status: 400 })
						const result = await dispatchAction(body.action, body.arg)
						return Response.json({ ok: true, result: result ?? null })
					} catch (error) {
						return Response.json(
							{ error: error instanceof Error ? error.message : String(error) },
							{ status: 500 }
						)
					}
				}
				return new Response("Not found", { status: 404 })
			},
			websocket: {
				open(ws) {
					wsClients.add(ws)
					void godotGame
						.getState()
						.then((state) => ws.send(JSON.stringify({ t: "state", state })))
						.catch(() => {})
				},
				close(ws) {
					wsClients.delete(ws)
					if (wsClients.size === 0) void godotGame.setRemoteInput(0, 0).catch(() => {})
				},
				async message(ws, raw) {
					try {
						const msg = JSON.parse(String(raw)) as {
							t?: string
							mx?: number
							my?: number
							action?: string
							arg?: unknown
							reqId?: number
						}
						if (msg.t === "input") {
							await godotGame.setRemoteInput(Number(msg.mx ?? 0), Number(msg.my ?? 0))
							return
						}
						if (msg.t === "action" && msg.action) {
							const t0 = performance.now()
							const result = await dispatchAction(msg.action, msg.arg)
							const ms = Number((performance.now() - t0).toFixed(1))
							ws.send(
								JSON.stringify({
									t: "ack",
									reqId: msg.reqId,
									action: msg.action,
									arg: msg.arg,
									result: result ?? null,
									ms
								})
							)
						}
					} catch (error) {
						ws.send(
							JSON.stringify({
								t: "err",
								error: error instanceof Error ? error.message : String(error)
							})
						)
					}
				}
			}
		})

	let boundServer: ReturnType<typeof Bun.serve>
	try {
		boundServer = startServer(Number(process.env.KKRPC_WEB_PORT || 4173))
	} catch {
		boundServer = startServer(0)
	}
	webServer = boundServer
	webUrl = `http://127.0.0.1:${boundServer.port}`
	lanUrls = getLocalLanIPs().map((ip) => `http://${ip}:${boundServer.port}`)

	stateTimer = setInterval(async () => {
		if (wsClients.size === 0) return
		try {
			const state = await godotGame.getState()
			const payload = JSON.stringify({ t: "state", state })
			for (const ws of wsClients) ws.send(payload)
		} catch {
			// Ignore transient poll errors during shutdown
		}
	}, 120)
}
