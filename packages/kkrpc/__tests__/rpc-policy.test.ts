import { describe, expect, test } from "bun:test"
import { RPCChannel } from "../src/entries/mod.ts"
import type { RPCMessage, Transport } from "../src/entries/mod.ts"

/**
 * A transport that hands frames to the channel by hand and records every frame
 * the channel writes back, so a policy can be observed without a peer.
 */
class Harness implements Transport<RPCMessage> {
	readonly sent: RPCMessage[] = []
	private listeners = new Set<(message: RPCMessage) => void>()

	send(message: RPCMessage): void {
		this.sent.push(message)
	}

	subscribe(listener: (message: RPCMessage) => void): () => void {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	deliver(message: RPCMessage): void {
		for (const listener of this.listeners) listener(message)
	}

	response(id: string): RPCMessage | undefined {
		return this.sent.find((message) => message.t === "r" && message.id === id)
	}

	responseCount(id: string): number {
		return this.sent.filter((message) => message.t === "r" && message.id === id).length
	}
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

const valueArg = (value: unknown) => ({ __kkrpc_next_arg__: "value", v: value })

const errorName = (message: RPCMessage | undefined) => {
	if (message?.t !== "r") return undefined
	return message.e?.n
}

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

class Widget {
	readonly kind = "constructed"
}

describe("unrestricted channel", () => {
	test("still serves call, set, get and new", async () => {
		const transport = new Harness()
		const state: { pinned: unknown } = { pinned: "original" }
		new RPCChannel(transport, { expose: { apps: { state, pinned: () => state.pinned }, Widget } })

		transport.deliver({
			t: "q",
			id: "call-1",
			op: "call",
			p: ["apps", "pinned"],
			a: [],
			v: undefined
		})
		await flush()
		const called = transport.response("call-1")
		expect(called?.t === "r" ? called.v : undefined).toBe("original")

		transport.deliver({
			t: "q",
			id: "set-1",
			op: "set",
			p: ["apps", "state", "pinned"],
			v: "changed"
		})
		await flush()
		expect(state.pinned).toBe("changed")

		transport.deliver({ t: "q", id: "get-1", op: "get", p: ["apps", "state", "pinned"] })
		await flush()
		const got = transport.response("get-1")
		expect(got?.t === "r" ? got.v : undefined).toBe("changed")

		transport.deliver({ t: "q", id: "new-1", op: "new", p: ["Widget"], a: [] })
		await flush()
		const constructed = transport.response("new-1")
		expect(constructed?.t === "r" ? (constructed.v as Widget)?.kind : undefined).toBe("constructed")
	})
})

describe("bridge policy", () => {
	test("refuses ops outside allowedOperations without touching the api", async () => {
		const transport = new Harness()
		const state = { pinned: "original" }
		const api = {
			apps: {
				pinned: () => state.pinned,
				state
			},
			Widget
		}
		new RPCChannel(transport, {
			expose: api,
			policy: {
				allowedOperations: ["call"],
				allowedPaths: [["apps", "pinned"], ["Widget"]]
			}
		})

		transport.deliver({
			t: "q",
			id: "set-1",
			op: "set",
			p: ["apps", "state", "pinned"],
			v: "changed"
		})
		await flush()
		expect(state.pinned).toBe("original")
		expect(errorName(transport.response("set-1"))).toBe("PolicyViolation")

		transport.deliver({ t: "q", id: "get-1", op: "get", p: ["apps", "state", "pinned"] })
		await flush()
		const listed = transport.response("get-1")
		expect(errorName(listed)).toBe("PolicyViolation")
		expect(listed?.t === "r" ? listed.v : undefined).toBeUndefined()

		transport.deliver({ t: "q", id: "new-1", op: "new", p: ["Widget"], a: [] })
		await flush()
		expect(errorName(transport.response("new-1"))).toBe("PolicyViolation")

		transport.deliver({ t: "q", id: "ref-1", op: "ref", p: ["apps", "pinned"], a: [] })
		await flush()
		expect(errorName(transport.response("ref-1"))).toBe("PolicyViolation")

		// The tree still answers with the original handler after the attempts.
		transport.deliver({ t: "q", id: "call-1", op: "call", p: ["apps", "pinned"], a: [] })
		await flush()
		const called = transport.response("call-1")
		expect(called?.t === "r" ? called.v : undefined).toBe("original")
	})

	test("refuses paths outside allowedPaths", async () => {
		const transport = new Harness()
		new RPCChannel(transport, {
			expose: {
				apps: {
					page: () => "page",
					invoke: () => "invoke"
				}
			},
			policy: {
				allowedOperations: ["call"],
				allowedPaths: [["apps", "page"]]
			}
		})

		transport.deliver({ t: "q", id: "page-1", op: "call", p: ["apps", "page"], a: [] })
		await flush()
		const page = transport.response("page-1")
		expect(page?.t === "r" ? page.v : undefined).toBe("page")

		transport.deliver({ t: "q", id: "invoke-1", op: "call", p: ["apps", "invoke"], a: [] })
		await flush()
		expect(errorName(transport.response("invoke-1"))).toBe("PolicyViolation")

		transport.deliver({ t: "q", id: "parent-1", op: "call", p: ["apps"], a: [] })
		await flush()
		expect(errorName(transport.response("parent-1"))).toBe("PolicyViolation")
	})

	test("refuses argument counts outside minArguments and maxArguments", async () => {
		const transport = new Harness()
		let calls = 0
		new RPCChannel(transport, {
			expose: {
				apps: {
					page: (arg: unknown) => {
						calls += 1
						return arg
					}
				}
			},
			policy: {
				allowedOperations: ["call"],
				allowedPaths: [["apps", "page"]],
				minArguments: 1,
				maxArguments: 1
			}
		})

		transport.deliver({
			t: "q",
			id: "one-1",
			op: "call",
			p: ["apps", "page"],
			a: [valueArg("one")]
		})
		await flush()
		const one = transport.response("one-1")
		expect(one?.t === "r" ? one.v : undefined).toBe("one")

		transport.deliver({ t: "q", id: "zero-1", op: "call", p: ["apps", "page"], a: [] })
		await flush()
		expect(errorName(transport.response("zero-1"))).toBe("PolicyViolation")

		transport.deliver({
			t: "q",
			id: "two-1",
			op: "call",
			p: ["apps", "page"],
			a: [valueArg("one"), valueArg("two")]
		})
		await flush()
		expect(errorName(transport.response("two-1"))).toBe("PolicyViolation")

		expect(calls).toBe(1)
	})

	test("drops request frames over maxFrameBytes and serves a frame exactly at it", async () => {
		const cap = 512
		const transport = new Harness()
		let calls = 0
		new RPCChannel(transport, {
			expose: {
				apps: {
					page: (arg: unknown) => {
						calls += 1
						return arg
					}
				}
			},
			policy: {
				allowedOperations: ["call"],
				allowedPaths: [["apps", "page"]],
				maxFrameBytes: cap
			}
		})

		const frameFor = (id: string, value: string) => ({
			t: "q" as const,
			id,
			op: "call" as const,
			p: ["apps", "page"],
			a: [valueArg(value)]
		})
		const baseFor = (id: string) => byteLength(frameFor(id, ""))
		const atBase = baseFor("at-cap-1")
		expect(atBase).toBeLessThan(cap)

		const atCap = frameFor("at-cap-1", "x".repeat(cap - atBase))
		expect(byteLength(atCap)).toBe(cap)
		transport.deliver(atCap)
		await flush()
		const served = transport.response("at-cap-1")
		expect(served?.t === "r" ? served.v : undefined).toBe("x".repeat(cap - atBase))
		expect(calls).toBe(1)

		const overBase = baseFor("over-cap-1")
		const overCap = frameFor("over-cap-1", "x".repeat(cap - overBase + 1))
		expect(byteLength(overCap)).toBe(cap + 1)
		transport.deliver(overCap)
		await flush()
		expect(transport.response("over-cap-1")).toBeUndefined()
		expect(calls).toBe(1)
	})
})

const callbackArgument = (id: string) => ({ __kkrpc_next_arg__: "callback", id })

describe("callback policy", () => {
	// Baseline: today's behaviour for a channel with no policy.
	test("without the policy a callback argument is encoded and a cb frame invokes it", async () => {
		const transport = new Harness()
		new RPCChannel(transport, {
			expose: {
				apps: {
					page: (callback: unknown) => {
						;(callback as (...args: unknown[]) => void)()
						return "ok"
					}
				}
			}
		})

		transport.deliver({
			t: "q",
			id: "callback-arg-1",
			op: "call",
			p: ["apps", "page"],
			a: [callbackArgument("callback-1")]
		})
		await flush()

		const response = transport.response("callback-arg-1")
		expect(response?.t === "r" ? response.v : undefined).toBe("ok")
		const callbacks = transport.sent.filter((message) => message.t === "cb")
		expect(callbacks).toHaveLength(1)
		expect(callbacks[0]?.t === "cb" ? callbacks[0].id : undefined).toBe("callback-1")
	})

	// Baseline: a registered callback is still reachable without the policy.
	test("without the policy a cb frame still invokes a registered callback", async () => {
		const transport = new Harness()
		const channel = new RPCChannel(transport)
		const registry = channel as unknown as {
			callbacks: Map<string, (...args: unknown[]) => unknown>
		}
		let invoked = 0
		registry.callbacks.set("callback-1", () => {
			invoked += 1
		})

		transport.deliver({ t: "cb", id: "callback-1", a: [] })
		await flush()
		expect(invoked).toBe(1)
	})

	test("refuses a callback argument envelope without creating a callback", async () => {
		const transport = new Harness()
		let calls = 0
		new RPCChannel(transport, {
			expose: {
				apps: {
					page: () => {
						calls += 1
						return "ok"
					}
				}
			},
			policy: { allowCallbacks: false }
		})

		transport.deliver({
			t: "q",
			id: "callback-arg-1",
			op: "call",
			p: ["apps", "page"],
			a: [callbackArgument("callback-1")]
		})
		await flush()

		expect(calls).toBe(0)
		expect(errorName(transport.response("callback-arg-1"))).toBe("PolicyViolation")
		expect(transport.sent.filter((message) => message.t === "cb")).toHaveLength(0)
	})

	test("refuses a function argument instead of creating a callback id", async () => {
		const transport = new Harness()
		const channel = new RPCChannel<
			object,
			{ run: (callback: () => void) => Promise<unknown> }
		>(transport, { policy: { allowCallbacks: false } })

		await expect(channel.getAPI().run(() => {})).rejects.toMatchObject({
			name: "PolicyViolation"
		})
		expect(transport.sent).toHaveLength(0)
	})

	test("ignores cb and cbr frames when callbacks are off", async () => {
		const transport = new Harness()
		const channel = new RPCChannel(transport, { policy: { allowCallbacks: false } })
		const registry = channel as unknown as {
			callbacks: Map<string, (...args: unknown[]) => unknown>
		}
		let invoked = 0
		registry.callbacks.set("callback-1", () => {
			invoked += 1
		})

		transport.deliver({ t: "cb", id: "callback-1", a: [] })
		transport.deliver({ t: "cbr", ids: ["callback-1"] })
		await flush()

		expect(invoked).toBe(0)
		expect(registry.callbacks.has("callback-1")).toBe(true)
	})

	test("ignores sq and sr frames when callbacks are off", async () => {
		const transport = new Harness()
		new RPCChannel(transport, {
			expose: { apps: { page: () => "ok" } },
			policy: { allowCallbacks: false }
		})

		transport.deliver({ t: "sq", id: "stream-1", sid: "stream-1", op: "pull", n: 1 })
		transport.deliver({ t: "sr", id: "stream-1", sid: "stream-1", d: true })
		await flush()

		expect(transport.sent).toHaveLength(0)
	})

	test("refuses a remote-reference request when callbacks are off", async () => {
		const transport = new Harness()
		new RPCChannel(transport, {
			expose: { apps: { page: () => "ok" } },
			policy: { allowCallbacks: false }
		})

		transport.deliver({ t: "q", id: "ref-1", op: "ref", p: ["apps", "page"], a: [] })
		await flush()

		expect(errorName(transport.response("ref-1"))).toBe("PolicyViolation")
		expect(transport.responseCount("ref-1")).toBe(1)
	})
})
