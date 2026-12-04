import { describe, expect, test } from "bun:test"
import { iframeChildTransportReady, type WindowLike } from "../src/entries/iframe.ts"
import { RPCChannel } from "../src/entries/mod.ts"
import type { RPCMessage, Transport } from "../src/entries/mod.ts"
import { RPCChannel as RemoteReferenceRPCChannel } from "../src/entries/remote-refs.ts"

class MemoryTransport implements Transport<RPCMessage> {
	capabilities = { objectMode: true, transfer: true, remoteRefs: true }
	peer?: MemoryTransport
	private listeners = new Set<(message: RPCMessage) => void>()

	send(message: RPCMessage): void {
		const peer = this.peer
		queueMicrotask(() => {
			for (const listener of peer?.listeners ?? []) listener(message)
		})
	}
	subscribe(listener: (message: RPCMessage) => void): () => void {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}
	close(): void {}
}

function createPair(): [MemoryTransport, MemoryTransport] {
	const a = new MemoryTransport()
	const b = new MemoryTransport()
	a.peer = b
	b.peer = a
	return [a, b]
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

describe("onUncaughtError", () => {
	test("reports a failed set on a remote proxy", async () => {
		const [clientT, serverT] = createPair()
		const target = {} as { locked: number }
		Object.defineProperty(target, "locked", {
			get: () => 0,
			set: () => {
				throw new Error("cannot set locked")
			},
			enumerable: true
		})
		const errors: Array<{ kind: string; path?: string[] }> = []
		const client = new RPCChannel<object, { locked: number }>(clientT, {
			onUncaughtError: (_error, context) => errors.push(context)
		})
		new RPCChannel(serverT, { expose: target })
		;(client.getAPI() as { locked: number }).locked = 5
		await flush()
		expect(errors).toHaveLength(1)
		expect(errors[0].kind).toBe("set")
		expect(errors[0].path).toEqual(["locked"])
	})

	test("reports a throwing callback invocation", async () => {
		const [clientT, serverT] = createPair()
		const errors: Array<{ kind: string }> = []
		interface API {
			run(cb: () => void): Promise<void>
		}
		const client = new RPCChannel<object, API>(clientT, {
			onUncaughtError: (_error, context) => errors.push(context)
		})
		new RPCChannel(serverT, { expose: { run: (cb: () => void) => cb() } })

		await client.getAPI().run(() => {
			throw new Error("callback boom")
		})
		await flush()
		expect(errors.some((e) => e.kind === "callback")).toBe(true)
	})
})

describe("recursion depth cap", () => {
	test("remote-ref encoding rejects pathologically deep objects", async () => {
		const [clientT, serverT] = createPair()
		interface API {
			take(value: unknown): Promise<void>
		}
		const client = new RemoteReferenceRPCChannel<object, API>(clientT, {})
		new RemoteReferenceRPCChannel(serverT, { expose: { take: () => {} } })

		let deep: Record<string, unknown> = {}
		const root = deep
		for (let i = 0; i < 400; i++) {
			const next: Record<string, unknown> = {}
			deep.child = next
			deep = next
		}

		await expect(client.getAPI().take(root)).rejects.toThrow(/nesting exceeds/)
	})

	test("normal shallow objects still pass through remote-ref encoding", async () => {
		const [clientT, serverT] = createPair()
		interface API {
			echo(value: unknown): Promise<unknown>
		}
		const client = new RemoteReferenceRPCChannel<object, API>(clientT, {})
		new RemoteReferenceRPCChannel(serverT, { expose: { echo: (value: unknown) => value } })

		const value = { a: 1, nested: { b: [1, 2, { c: 3 }] } }
		expect(await client.getAPI().echo(value)).toEqual(value)
	})
})

describe("iframe handshake timeout", () => {
	test("iframeChildTransportReady rejects when the parent never acks", async () => {
		const parent: WindowLike = {
			postMessage: () => {},
			addEventListener: () => {},
			removeEventListener: () => {}
		}
		const sourceWindow: WindowLike = {
			parent,
			postMessage: () => {},
			addEventListener: () => {},
			removeEventListener: () => {}
		}

		await expect(
			iframeChildTransportReady({ sourceWindow, handshakeTimeoutMs: 40 })
		).rejects.toThrow(/handshake timed out/)
	})
})

describe("path hardening", () => {
	const frame = (op: string, p: string[], extra: object = {}) =>
		({ t: "q", id: "x", op, p, ...extra }) as unknown as RPCMessage

	async function probe(
		message: RPCMessage,
		options: { operations?: ("call" | "get" | "set" | "new")[] } = {},
		channelCtor: typeof RPCChannel = RPCChannel
	) {
		const [attackerT, serverT] = createPair()
		const responses: any[] = []
		attackerT.subscribe((m) => responses.push(m))
		const channel = new channelCtor(serverT, {
			expose: { greet: () => "hi", data: { n: 1 } },
			...options
		})
		attackerT.send(message)
		await flush()
		channel.destroy?.()
		return responses[0]
	}

	for (const ctor of [RPCChannel, RemoteReferenceRPCChannel] as const) {
		test(`set __proto__ cannot pollute Object.prototype (${ctor === RPCChannel ? "core" : "remote-refs"})`, async () => {
			const res = await probe(
				frame("set", ["__proto__", "pwnedByRpc"], { v: "yes" }),
				{},
				ctor as typeof RPCChannel
			)
			expect(({} as any).pwnedByRpc).toBeUndefined()
			expect(res.e).toBeDefined()
		})
	}

	test("nested constructor.prototype set is rejected", async () => {
		const res = await probe(frame("set", ["greet", "constructor", "prototype", "pwned2"], { v: 1 }))
		expect(({} as any).pwned2).toBeUndefined()
		expect(res.e).toBeDefined()
	})

	test("get constructor.name and call constructor.constructor are rejected", async () => {
		expect((await probe(frame("get", ["constructor", "name"]))).e).toBeDefined()
		expect(
			(await probe(frame("call", ["constructor", "constructor"], { a: ["return 1"] }))).e
		).toBeDefined()
	})

	test("built-in Object.prototype members are not reachable", async () => {
		expect((await probe(frame("call", ["hasOwnProperty"], { a: ["greet"] }))).e).toBeDefined()
		expect((await probe(frame("call", ["__defineGetter__"], { a: ["x", 1] }))).e).toBeDefined()
	})

	test("normal calls and property access still work", async () => {
		expect((await probe(frame("call", ["greet"]))).v).toBe("hi")
		expect((await probe(frame("get", ["data", "n"]))).v).toBe(1)
	})

	test("operations allow-list restricts to call", async () => {
		const opts = { operations: ["call" as const] }
		expect((await probe(frame("call", ["greet"]), opts)).v).toBe("hi")
		expect((await probe(frame("get", ["data"]), opts)).e).toBeDefined()
		expect((await probe(frame("set", ["data", "n"], { v: 2 }), opts)).e).toBeDefined()
		expect((await probe(frame("new", ["greet"]), opts)).e).toBeDefined()
	})
})
