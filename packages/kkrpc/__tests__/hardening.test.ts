import { describe, expect, test } from "bun:test"
import { iframeChildTransportReady, type WindowLike } from "../src/entries/iframe.ts"
import { RPCChannel, setProperty } from "../src/entries/mod.ts"
import type { RPCMessage, Transport } from "../src/entries/mod.ts"
import { proxy, RPCChannel as RemoteReferenceRPCChannel } from "../src/entries/remote-refs.ts"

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
		;(client.getAPI() as unknown as { locked: number }).locked = 5
		await flush()
		expect(errors).toHaveLength(1)
		expect(errors[0].kind).toBe("set")
		expect(errors[0].path).toEqual(["locked"])
	})

	test("setProperty rejects when remote set fails", async () => {
		const [clientT, serverT] = createPair()
		const target = {} as { locked: number }
		Object.defineProperty(target, "locked", {
			get: () => 0,
			set: () => {
				throw new Error("cannot set locked")
			},
			enumerable: true
		})
		const client = new RPCChannel<object, { locked: number }>(clientT)
		new RPCChannel(serverT, { expose: target })
		await expect(setProperty(client.getAPI().locked, 5)).rejects.toThrow("cannot set locked")
	})

	test("setProperty rejects on frozen properties for both core and remote-refs", async () => {
		for (const ChannelCtor of [RPCChannel, RemoteReferenceRPCChannel] as const) {
			const [clientT, serverT] = createPair()
			const target = { count: 1, frozen: Object.freeze({ count: 1 }) }
			const client = new (ChannelCtor as typeof RPCChannel)<object, typeof target>(clientT)
			const server = new (ChannelCtor as typeof RPCChannel)<typeof target, object>(serverT, {
				expose: target
			})
			const remote = client.getAPI()

			expect(await setProperty(remote.count, 42)).toBeUndefined()
			expect(target.count).toBe(42)
			await expect(setProperty(remote.frozen.count, 2)).rejects.toThrow(/Cannot set frozen\.count/)

			client.destroy()
			server.destroy()
		}
	})

	test("setProperty updates writable properties and rejects on frozen properties for kkrpc/streaming", async () => {
		const {
			dispose,
			expose,
			setProperty: streamingSetProperty,
			wrap
		} = await import("../src/entries/streaming.ts")
		const [clientT, serverT] = createPair()
		const target = { count: 1, frozen: Object.freeze({ count: 1 }) }
		const server = expose(target, serverT)
		const remote = wrap<typeof target>(clientT)

		expect(await remote.count).toBe(1)
		expect(await streamingSetProperty(remote.count, 42)).toBeUndefined()
		expect(target.count).toBe(42)
		expect(await remote.count).toBe(42)
		await expect(streamingSetProperty(remote.frozen.count, 2)).rejects.toThrow(
			/Cannot set frozen\.count/
		)

		dispose(remote)
		server.dispose()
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

	class Widget {
		constructor(readonly n = 1) {}
	}
	const makeApi = () => ({
		greet: () => "hi",
		data: { n: 1, constructor: "factory-v2" },
		Widget,
		frozen: Object.freeze({ count: 1 })
	})

	type Options = { operations?: ("call" | "get" | "set" | "new")[]; plugins?: any[] }

	/** Send one raw frame and wait for its matching response (never a fixed sleep). */
	async function probe(
		message: RPCMessage,
		options: Options = {},
		channelCtor: any = RPCChannel,
		expose: object = makeApi()
	): Promise<{ v?: unknown; e?: { n: string; m: string } }> {
		const [attackerT, serverT] = createPair()
		let resolve!: (m: any) => void
		const reply = new Promise<any>((r) => (resolve = r))
		attackerT.subscribe((m: any) => {
			if (m.t === "r" && m.id === (message as any).id) resolve(m)
		})
		const channel = new channelCtor(serverT, { expose, ...options })
		attackerT.send(message)
		const timeout = new Promise<never>((_, reject) =>
			setTimeout(() => reject(new Error("no response within 2 s")), 2000)
		)
		try {
			return await Promise.race([reply, timeout])
		} finally {
			channel.destroy?.()
		}
	}

	const denied = /not allowed/

	for (const [name, ctor] of [
		["core", RPCChannel],
		["remote-refs", RemoteReferenceRPCChannel]
	] as const) {
		test(`set __proto__ cannot pollute Object.prototype (${name})`, async () => {
			const res = await probe(frame("set", ["__proto__", "pwnedByRpc"], { v: "yes" }), {}, ctor)
			expect(({} as any).pwnedByRpc).toBeUndefined()
			expect(res.e?.m).toMatch(denied)
		})
	}

	test("nested constructor.prototype set is rejected and no shared prototype changes", async () => {
		const res = await probe(frame("set", ["greet", "constructor", "prototype", "pwned2"], { v: 1 }))
		expect(res.e?.m).toMatch(denied)
		expect((Function.prototype as any).pwned2).toBeUndefined()
		expect(({} as any).pwned2).toBeUndefined()
	})

	test("a forbidden name late in the path is rejected before any earlier getter runs", async () => {
		let reads = 0
		const api = {
			get service() {
				reads++
				return {}
			}
		}
		const res = await probe(frame("get", ["service", "constructor"]), {}, RPCChannel, api)
		expect(res.e?.m).toMatch(denied)
		expect(reads).toBe(0)
	})

	test("get constructor.name and call constructor.constructor are rejected", async () => {
		expect((await probe(frame("get", ["constructor", "name"]))).e?.m).toMatch(denied)
		expect(
			(await probe(frame("call", ["constructor", "constructor"], { a: ["return 1"] }))).e?.m
		).toMatch(denied)
	})

	test("built-in Object.prototype members are not reachable", async () => {
		expect((await probe(frame("call", ["hasOwnProperty"], { a: ["greet"] }))).e?.m).toMatch(denied)
		expect((await probe(frame("call", ["__defineGetter__"], { a: ["x", () => 1] }))).e?.m).toMatch(
			denied
		)
	})

	test("normal calls, property access and construction still work (negative controls)", async () => {
		expect((await probe(frame("call", ["greet"]))).v).toBe("hi")
		expect((await probe(frame("get", ["data", "n"]))).v).toBe(1)
		const made = await probe(frame("new", ["Widget"], { a: [3] }))
		expect(made.e).toBeUndefined()
		expect((made.v as { n: number }).n).toBe(3)
	})

	test("a path call uses the parent as receiver and resolves a getter once", async () => {
		let reads = 0
		const api = {
			get service() {
				reads++
				return {
					name: "svc",
					ping() {
						return (this as { name: string }).name
					}
				}
			}
		}
		const res = await probe(frame("call", ["service", "ping"]), {}, RPCChannel, api)
		expect(res.v).toBe("svc")
		expect(reads).toBe(1)
	})

	test("a failed assignment is an error, not success", async () => {
		const res = await probe(frame("set", ["frozen", "count"], { v: 2 }))
		expect(res.e?.m).toMatch(/Cannot set frozen\.count/)
	})

	for (const [name, ctor] of [
		["core", RPCChannel],
		["remote-refs", RemoteReferenceRPCChannel]
	] as const) {
		test(`operations allow-list restricts to call (${name})`, async () => {
			const opts = { operations: ["call" as const] }
			expect((await probe(frame("call", ["greet"]), opts, ctor)).v).toBe("hi")
			expect((await probe(frame("get", ["data"]), opts, ctor)).e?.m).toMatch(denied)
			expect((await probe(frame("set", ["data", "n"], { v: 2 }), opts, ctor)).e?.m).toMatch(denied)
			expect((await probe(frame("new", ["Widget"]), opts, ctor)).e?.m).toMatch(denied)
		})
	}

	test("the allow-list runs before plugins, so a plugin cannot answer for a denied op", async () => {
		let ran = 0
		const plugin = {
			onRequest() {
				ran++
			},
			wrapHandler() {
				ran++
				return "plugin-answer"
			}
		}
		const res = await probe(frame("get", ["data"]), { operations: ["call"], plugins: [plugin] })
		expect(res.e?.m).toMatch(denied)
		expect(res.v).toBeUndefined()
		expect(ran).toBe(0)
	})

	test("remote reference get and set follow the allow-list; call is allowed (real client)", async () => {
		const [clientT, serverT] = createPair()
		const target = { n: 1, bump: () => 2 }
		new RemoteReferenceRPCChannel(serverT, {
			expose: { make: () => proxy(target) },
			operations: ["call"]
		})
		const client = new RemoteReferenceRPCChannel<object, any>(clientT)
		const ref = await client.getAPI().make()
		expect(await ref.bump()).toBe(2)
		await expect((async () => await ref.n)()).rejects.toThrow(denied)
		ref.n = 5
		await flush()
		expect(target.n).toBe(1)
	})
})

describe("refused requests with stream refs", () => {
	test("the refusal reply does not wait for each stream release round trip", async () => {
		const { RPCChannel: StreamingChannel } = await import("../src/entries/streaming.ts")
		const [attackerT, serverT] = createPair()
		const responses: any[] = []
		attackerT.subscribe((m) => responses.push(m))
		const channel = new StreamingChannel(serverT, {
			expose: {
				boom: () => {
					throw new Error("refused")
				}
			}
		})
		const args = Array.from({ length: 300 }, (_, i) => ({
			__kkrpc_next_stream__: "async-iterable",
			id: `s${i}`
		}))
		attackerT.send({
			t: "q",
			id: "x",
			op: "call",
			p: ["boom"],
			a: args
		} as unknown as RPCMessage)
		const started = Date.now()
		while (!responses.some((m) => m.t === "r" && m.id === "x") && Date.now() - started < 1500) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		expect(responses.find((m) => m.t === "r" && m.id === "x")?.e).toBeDefined()
		expect(Date.now() - started).toBeLessThan(1000)
		channel.destroy?.()
	})
})
