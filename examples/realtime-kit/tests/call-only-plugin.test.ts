import { describe, expect, test } from "bun:test"
import type { RPCRequestContext } from "kkrpc/plugins"
import { callablePaths, callOnlyPlugin } from "../src/call-only-plugin.ts"

function request(operation: RPCRequestContext["operation"], path: string[]): RPCRequestContext {
	return { id: "1", operation, path, method: path.join("."), args: [], state: {} }
}

function makeApi() {
	let getterRuns = 0
	const nested = {
		ping: async () => "pong",
		count: 3,
		label: "not a function"
	}
	const api = Object.create({ inherited: async () => "from the prototype" }) as Record<
		string,
		unknown
	>
	api.system = { hello: async () => "hi", nested }
	api.docs = { push: async () => 1, sync: async () => 2 }
	Object.defineProperty(api, "secret", {
		enumerable: true,
		get() {
			getterRuns++
			return { leak: async () => "leaked" }
		}
	})
	return { api, getterRuns: () => getterRuns }
}

describe("callOnlyPlugin", () => {
	test("collects exactly the function-valued own paths, without invoking getters", () => {
		const { api, getterRuns } = makeApi()
		const paths = callablePaths(api).map((p) => p.join("."))
		expect(paths.sort()).toEqual(["docs.push", "docs.sync", "system.hello", "system.nested.ping"])
		expect(getterRuns()).toBe(0)
	})

	test("allowed calls pass", () => {
		const { api } = makeApi()
		const plugin = callOnlyPlugin(api)
		for (const path of [
			["system", "hello"],
			["docs", "push"],
			["system", "nested", "ping"]
		]) {
			expect(() => plugin.onRequest!(request("call", path))).not.toThrow()
		}
	})

	test("get, set and new are rejected even on allowed paths", () => {
		const plugin = callOnlyPlugin(makeApi().api)
		for (const op of ["get", "set", "new", "ref"] as const) {
			expect(() => plugin.onRequest!(request(op, ["system", "hello"]))).toThrow(/not allowed/)
		}
	})

	test("prototype paths, inherited and non-function paths are rejected", () => {
		const { api, getterRuns } = makeApi()
		const plugin = callOnlyPlugin(api)
		const bad: string[][] = [
			["__proto__"],
			["__proto__", "toString"],
			["constructor"],
			["constructor", "constructor"],
			["prototype"],
			["system", "constructor"],
			["system", "hello", "constructor"],
			["inherited"],
			["toString"],
			["hasOwnProperty"],
			["system"],
			["system", "nested", "count"],
			["system", "nested", "label"],
			["secret", "leak"],
			["system.hello"],
			[]
		]
		for (const path of bad) {
			expect(() => plugin.onRequest!(request("call", path))).toThrow(/not allowed/)
		}
		expect(getterRuns()).toBe(0)
	})

	test("own properties named __proto__, constructor or prototype are never allowed", () => {
		const api = {
			system: {
				constructor: async () => "own constructor",
				prototype: async () => "own prototype",
				ok: async () => "ok"
			},
			// JSON.parse creates an OWN property called __proto__.
			odd: JSON.parse('{"__proto__": {"x": 1}}') as Record<string, unknown>
		}
		Object.defineProperty(api.odd, "__proto__", {
			value: { run: async () => "hidden" },
			enumerable: true
		})
		expect(callablePaths(api).map((p) => p.join("."))).toEqual(["system.ok"])
		const plugin = callOnlyPlugin(api)
		for (const path of [
			["system", "constructor"],
			["system", "prototype"],
			["odd", "__proto__", "run"]
		]) {
			expect(() => plugin.onRequest!(request("call", path))).toThrow(/not allowed/)
		}
	})

	test("an accessor whose value is a function is not collected and not invoked", () => {
		let runs = 0
		const api = {}
		Object.defineProperty(api, "lazy", {
			enumerable: true,
			get() {
				runs++
				return async () => "from a getter"
			}
		})
		expect(callablePaths(api)).toEqual([])
		expect(runs).toBe(0)
	})
})
