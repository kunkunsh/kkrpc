/**
 * A kkrpc plugin that only lets a peer call the functions of the exposed API.
 *
 * kkrpc core currently dispatches `get`, `set` and `new` requests, and `call` on any path of the
 * exposed object, including `__proto__`, `constructor` and inherited properties. A server that
 * exposes an API to untrusted clients should refuse all of that. This plugin collects, once, the
 * dotted paths of the function-valued own enumerable properties of `api` (walking plain nested
 * objects only), and its `onRequest` rejects every request that is not a `call` to exactly one of
 * those paths. Put it first in the `plugins` list so nothing else runs for a refused request.
 *
 * Getters are never invoked while walking; `__proto__`, `constructor` and `prototype` are never
 * followed.
 *
 * The allow-list is built from the api object when the plugin is created, which should be at
 * `expose()` time from the same object: functions added to the api later are not callable, and
 * neither are methods of class instances (they live on the prototype) or accessor properties.
 */
import type { RPCPlugin } from "kkrpc/plugins"

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"])

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

/** Dotted paths of the callable leaves of `api`. Exported for tests and diagnostics. */
export function callablePaths(api: object): string[][] {
	const out: string[][] = []
	const seen = new Set<object>()
	const walk = (node: Record<string, unknown>, prefix: string[]) => {
		if (seen.has(node)) return
		seen.add(node)
		for (const key of Object.keys(node)) {
			if (FORBIDDEN.has(key)) continue
			const descriptor = Object.getOwnPropertyDescriptor(node, key)
			// Accessor properties are skipped: reading them could run code.
			if (!descriptor || !("value" in descriptor)) continue
			const value: unknown = descriptor.value
			if (typeof value === "function") out.push([...prefix, key])
			else if (isPlainObject(value)) walk(value, [...prefix, key])
		}
	}
	if (typeof api === "function") return out
	walk(api as Record<string, unknown>, [])
	return out
}

/** Reject everything except `call` on one of the API's own function paths. */
export function callOnlyPlugin(api: object): RPCPlugin {
	const allowed = new Set(callablePaths(api).map((path) => JSON.stringify(path)))
	return {
		name: "call-only",
		onRequest(ctx) {
			if (ctx.operation !== "call") {
				throw new Error(`operation not allowed: ${String(ctx.operation)}`)
			}
			if (!Array.isArray(ctx.path) || !allowed.has(JSON.stringify(ctx.path))) {
				throw new Error(`method not allowed: ${String(ctx.method).slice(0, 100)}`)
			}
		}
	}
}
