import { createServer, type Socket } from "node:net"
import { afterEach, describe, expect, test } from "bun:test"
import {
	ReconnectingClient,
	type AttemptContext,
	type ClientStatus
} from "../src/reconnecting-client.ts"
import { pause, startServer, waitFor, type TestAPI, type TestServer } from "./helpers.ts"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn()
})

function track<T extends { dispose(): void }>(client: T): T {
	cleanups.push(() => client.dispose())
	return client
}
async function server(port?: number): Promise<TestServer> {
	const s = await startServer(port)
	cleanups.push(() => s.close())
	return s
}

describe("ReconnectingClient", () => {
	test("connects, runs with a working typed api, and goes connecting -> syncing -> online", async () => {
		const s = await server()
		const statuses: ClientStatus[] = []
		const replies: string[] = []
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				onStatus: (status) => statuses.push(status),
				run: async (ctx) => {
					replies.push(await ctx.api.echo("hi"))
					ctx.setStatus("online")
					await new Promise(() => {}) // keep the stream open
				}
			})
		)
		client.connect()
		await waitFor(() => client.currentStatus === "online", "online")
		expect(statuses).toEqual(["connecting", "syncing", "online"])
		expect(replies).toEqual(["hi"])
		expect(client.liveApi).toBeDefined()
	})

	test("a server-side drop is retried by itself with a new generation and run is called again", async () => {
		const s = await server()
		let runs = 0
		const statuses: ClientStatus[] = []
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				backoffMs: [20],
				onStatus: (status) => statuses.push(status),
				run: async (ctx) => {
					runs++
					await ctx.api.echo("hello")
					ctx.setStatus("online")
					await new Promise(() => {})
				}
			})
		)
		client.connect()
		await waitFor(() => client.currentStatus === "online", "first online")
		const firstGeneration = client.currentGeneration
		s.terminateAll()
		await waitFor(() => runs === 2 && client.currentStatus === "online", "second online")
		expect(statuses).toContain("reconnecting")
		expect(client.currentGeneration).toBeGreaterThan(firstGeneration)
		expect(client.reconnects).toBe(1)
	})

	test("disconnect closes the socket and never reconnects; connect works afterwards", async () => {
		const s = await server()
		let runs = 0
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				backoffMs: [20],
				run: async (ctx) => {
					runs++
					await ctx.api.echo("x")
					ctx.setStatus("online")
					await new Promise(() => {})
				}
			})
		)
		client.connect()
		await waitFor(() => client.currentStatus === "online", "online")
		client.disconnect()
		expect(client.currentStatus).toBe("offline")
		await pause(200) // ten times the backoff: a retry would have happened by now
		expect(runs).toBe(1)
		expect(client.currentStatus).toBe("offline")
		client.connect()
		await waitFor(() => runs === 2 && client.currentStatus === "online", "online after connect")
	})

	test("an isFatal error stops retrying and reports incompatible", async () => {
		const s = await server()
		let runs = 0
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				backoffMs: [20],
				isFatal: (error) =>
					error instanceof Error && error.message.includes("unsupported protocol"),
				run: async () => {
					runs++
					throw new Error("unsupported protocol 999")
				}
			})
		)
		client.connect()
		await waitFor(() => client.currentStatus === "incompatible", "incompatible")
		await pause(150)
		expect(runs).toBe(1)
		expect(client.currentStatus).toBe("incompatible")
	})

	test("a superseded attempt cannot change the status any more", async () => {
		const s = await server()
		const contexts: AttemptContext<TestAPI>[] = []
		const statuses: Array<[ClientStatus, string]> = []
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				backoffMs: [20],
				onStatus: (status, detail) => statuses.push([status, detail]),
				run: async (ctx) => {
					contexts.push(ctx)
					await ctx.api.echo("x")
					ctx.setStatus("online")
					await new Promise(() => {})
				}
			})
		)
		client.connect()
		await waitFor(() => client.currentStatus === "online", "online")
		const old = contexts[0]!
		s.terminateAll()
		await waitFor(() => client.currentStatus === "reconnecting", "dropped")
		expect(old.isCurrent()).toBe(false)
		const before = statuses.length
		old.setStatus("online", "stale attempt")
		expect(client.currentStatus).toBe("reconnecting")
		expect(statuses.length).toBe(before)
	})

	test("run returning (stream ended) is treated as a drop and retried", async () => {
		const s = await server()
		let runs = 0
		const statuses: Array<[ClientStatus, string]> = []
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				backoffMs: [20],
				onStatus: (status, detail) => statuses.push([status, detail]),
				run: async (ctx) => {
					runs++
					await ctx.api.echo("once")
					// returns: the stream "ended"
				}
			})
		)
		client.connect()
		await waitFor(() => runs >= 2, "run called again")
		expect(
			statuses.some(
				([status, detail]) => status === "reconnecting" && detail.includes("stream ended")
			)
		).toBe(true)
	})

	test("backoff grows 20, 40, 80, 80 ms while the server is down, and resets after online", async () => {
		const first = await server()
		const port = first.port
		await first.close()
		cleanups.splice(0) // the server is closed; keep the cleanup list for what we open below
		const details: string[] = []
		let runs = 0
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: `ws://127.0.0.1:${port}`,
				backoffMs: [20, 40, 80],
				random: () => 0.5, // factor 1.0: delays are exactly the backoff values
				onStatus: (status, detail) => {
					if (status === "reconnecting" && detail.includes("retrying in")) details.push(detail)
				},
				run: async (ctx) => {
					runs++
					await ctx.api.echo("up")
					ctx.setStatus("online")
					await new Promise(() => {})
				}
			})
		)
		client.connect()
		await waitFor(() => details.length >= 4, "four failed connects")
		const delays = details.slice(0, 4).map((d) => Number(/retrying in (\d+)ms/.exec(d)![1]))
		expect(delays).toEqual([20, 40, 80, 80])

		// The server comes back on the same port: the next attempt goes online and resets the backoff.
		const back = await server(port)
		await waitFor(() => client.currentStatus === "online", "online after the server returns")
		back.terminateAll()
		await waitFor(() => details.length >= 5, "retry after the reset")
		expect(details[4]).toContain("retrying in 20ms")
		await waitFor(() => runs >= 2, "run called again after the reset")
	})

	test("a server that accepts TCP but never upgrades triggers the handshake timeout", async () => {
		// Accept the TCP connection and say nothing. Accepted sockets are destroyed in cleanup, because
		// Bun does not close a TCP socket whose WebSocket was closed while still connecting.
		const accepted: Socket[] = []
		const tcp = createServer((socket) => {
			accepted.push(socket)
		})
		await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", () => resolve()))
		cleanups.push(() => {
			for (const socket of accepted) socket.destroy()
			return new Promise<void>((resolve) => tcp.close(() => resolve()))
		})
		const port = (tcp.address() as { port: number }).port
		const details: string[] = []
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: `ws://127.0.0.1:${port}`,
				handshakeTimeoutMs: 100,
				backoffMs: [1000],
				onStatus: (status, detail) => {
					if (status === "reconnecting") details.push(detail)
				},
				run: async () => {}
			})
		)
		client.connect()
		await waitFor(() => details.length >= 1, "handshake timeout reported")
		expect(details[0]).toContain("handshake timeout")
	})

	test("wrapTransport sees the traffic and does not change the results", async () => {
		const s = await server()
		let sent = 0
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				wrapTransport: (t) => ({
					capabilities: t.capabilities,
					send: (message, transfers) => {
						sent++
						return t.send(message, transfers)
					},
					subscribe: (listener) => t.subscribe(listener),
					close: () => t.close?.(),
					onClose: (listener) => t.onClose?.(listener) ?? (() => {})
				}),
				run: async (ctx) => {
					expect(await ctx.api.echo("through the wrapper")).toBe("through the wrapper")
					ctx.setStatus("online")
					await new Promise(() => {})
				}
			})
		)
		client.connect()
		await waitFor(() => client.currentStatus === "online", "online")
		expect(sent).toBeGreaterThan(0)
	})

	test("an onStatus listener that throws on reconnecting does not stop the retry", async () => {
		const s = await server()
		let runs = 0
		let thrown = 0
		const errors: unknown[] = []
		const originalError = console.error
		console.error = (...args: unknown[]) => errors.push(args)
		cleanups.push(() => {
			console.error = originalError
		})
		const client = track(
			new ReconnectingClient<TestAPI>({
				url: s.url,
				backoffMs: [20],
				onStatus: (status) => {
					if (status === "reconnecting") {
						thrown++
						throw new Error("listener bug")
					}
				},
				run: async (ctx) => {
					runs++
					await ctx.api.echo("x")
					ctx.setStatus("online")
					await new Promise(() => {})
				}
			})
		)
		client.connect()
		await waitFor(() => client.currentStatus === "online", "first online")
		s.terminateAll()
		await waitFor(() => runs === 2 && client.currentStatus === "online", "online after the drop")
		expect(thrown).toBeGreaterThan(0)
		expect(errors).toHaveLength(1) // reported once, not per throw
	})

	test("dispose is idempotent and final", async () => {
		const s = await server()
		const statuses: ClientStatus[] = []
		let runs = 0
		const client = new ReconnectingClient<TestAPI>({
			url: s.url,
			onStatus: (status) => statuses.push(status),
			run: async (ctx) => {
				runs++
				await ctx.api.echo("x")
				ctx.setStatus("online")
				await new Promise(() => {})
			}
		})
		client.connect()
		await waitFor(() => client.currentStatus === "online", "online")
		client.dispose()
		client.dispose()
		client.connect()
		await pause(50)
		expect(client.currentStatus).toBe("disposed")
		expect(statuses.filter((s) => s === "disposed")).toHaveLength(1)
		expect(runs).toBe(1)
	})
})
