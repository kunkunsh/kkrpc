import { expect, test } from "bun:test"
import { RemoteReferenceRPCChannel } from "../src/core/remote-ref-channel.ts"
import { StreamingRPCChannel } from "../src/core/streaming-channel.ts"
import { proxy } from "../src/core/remote-ref.ts"
import type { RPCMessage } from "../src/core/protocol.ts"
import type { Transport } from "../src/core/transport.ts"
class Harness implements Transport<RPCMessage> {
 readonly capabilities = { remoteRefs: true }
 readonly sent: RPCMessage[] = []
 private listener?: (message: RPCMessage) => void
 send(message: RPCMessage) { this.sent.push(message) }
 subscribe(listener: (message: RPCMessage) => void) { this.listener = listener; return () => {} }
 deliver(message: RPCMessage) { this.listener?.(message) }
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10))
test("remote reference requests and retained values respect the closed policy", async () => {
 const transport = new Harness()
 const state = { value: 1 }
 new RemoteReferenceRPCChannel(transport, { expose: { ref: () => proxy(state) }, policy: { allowedOperations: ["call"], allowCallbacks: false } })
 transport.deliver({ t: "q", id: "ref", op: "ref", p: ["unknown", "set", "value"], v: 2 })
 transport.deliver({ t: "q", id: "call", op: "call", p: ["ref"], a: [] })
 await flush()
 const ref = transport.sent.find(m => m.t === "r" && m.id === "ref")
 const call = transport.sent.find(m => m.t === "r" && m.id === "call")
 expect(ref?.t === "r" ? ref.e?.n : undefined).toBe("PolicyViolation")
 expect(call?.t === "r" ? call.e : undefined).toBeDefined()
 expect(state.value).toBe(1)
})
test("closed streaming channel ignores stream requests and responses", async () => {
 const transport = new Harness()
 new StreamingRPCChannel(transport, { policy: { allowCallbacks: false } })
 transport.deliver({ t: "sq", id: "unknown", sid: "unknown", op: "return" })
 transport.deliver({ t: "sr", id: "unknown", sid: "unknown", d: true })
 await flush()
 expect(transport.sent).toHaveLength(0)
})

test("closed stream policy preserves live producer, consumer, and pending control", async () => {
 const transport = new Harness()
 const channel = new StreamingRPCChannel(transport, { policy: { allowCallbacks: false } })
 let pulls = 0, closed = 0, settled = 0
 const local = { iterator: { next: async () => { pulls++; return { done: false, value: 1 } }, return: async () => { closed++; return { done: true, value: undefined } } }, credit: 0, pumping: false, closed: false }
 const remote = { buffer: [], consumedSincePull: 0, done: false, started: true, waiters: [] }
 const localStreams: Map<string, typeof local> = Reflect.get(channel, "localStreams")
 const remoteStreams: Map<string, typeof remote> = Reflect.get(channel, "remoteStreams")
 const pending: Map<string, { resolve: () => void; reject: () => void }> = Reflect.get(channel, "pendingStreams")
 localStreams.set("local", local)
 remoteStreams.set("remote", remote)
 pending.set("pending", { resolve: () => { settled++ }, reject: () => { settled++ } })
 transport.deliver({ t: "sq", id: "pull", sid: "local", op: "pull", n: 1 })
 transport.deliver({ t: "sq", id: "return", sid: "local", op: "return" })
 transport.deliver({ t: "sr", id: "pending", sid: "remote", d: true })
 transport.deliver({ t: "sr", id: "other", sid: "remote", d: true })
 await flush()
 expect([pulls, closed, settled]).toEqual([0, 0, 0])
 expect(localStreams.has("local")).toBe(true)
 expect(remoteStreams.has("remote")).toBe(true)
 expect(pending.has("pending")).toBe(true)
 expect(transport.sent).toHaveLength(0)
})

test("reference requests respect path and frame limits", async () => {
 const transport = new Harness()
 new RemoteReferenceRPCChannel(transport, { policy: { allowedPaths: [["allowed"]], maxFrameBytes: 120 } })
 transport.deliver({ t: "q", id: "path", op: "ref", p: ["forbidden"], a: [] })
 transport.deliver({ t: "q", id: "large", op: "ref", p: ["x".repeat(200)], a: [] })
 await flush()
 const path = transport.sent.find(m => m.t === "r" && m.id === "path")
 expect(path?.t === "r" ? path.e?.n : undefined).toBe("PolicyViolation")
 expect(transport.sent.find(m => m.t === "r" && m.id === "large")).toBeUndefined()
})

test("closed reference policy refuses incoming reference envelopes", async () => {
 const transport = new Harness()
 let calls = 0
 new RemoteReferenceRPCChannel(transport, { expose: { accept: () => { calls++; return "ok" } }, policy: { allowCallbacks: false } })
 transport.deliver({ t: "q", id: "envelope", op: "call", p: ["accept"], a: [{ __kkrpc_ref__: true, id: "foreign", kind: "object" }] })
 await flush()
 const response = transport.sent.find(m => m.t === "r" && m.id === "envelope")
 expect(response?.t === "r" ? response.e : undefined).toBeDefined()
 expect(calls).toBe(0)
})
