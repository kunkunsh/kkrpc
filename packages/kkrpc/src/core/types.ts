/**
 * Public type transformation and validation primitives for kkrpc.
 * @module
 */

import type { PROXY_MARKER } from "./remote-ref.ts"

/**
 * Supported RPC channel capability modes for type transformation.
 */
export type RemoteMode = "core" | "streaming" | "remote-refs"

/**
 * Standard built-in object and buffer types whose prototype methods should not be traversed as RPC callbacks.
 */
export type Builtin =
	| Date
	| Error
	| RegExp
	| ArrayBuffer
	| SharedArrayBuffer
	| ArrayBufferView
	| Map<any, any>
	| Set<any>
	| WeakMap<any, any>
	| WeakSet<object>
	| Promise<any>
	| Generator<any, any, any>
	| AsyncGenerator<any, any, any>
	| AsyncIterable<any>
	| AsyncIterator<any>
	| URL
	| URLSearchParams
	| Blob
	| ReadableStream<any>
	| Headers
	| FormData
	| AbortSignal

/**
 * Any generic function signature.
 */
export type AnyFunction = (...args: any[]) => any

/**
 * Any generic constructor signature.
 */
export type AnyConstructor = new (...args: any[]) => any

/**
 * Type-level brand distinguishing a `RemoteProperty<T>` proxy from plain `Promise<T>` / `PromiseLike<T>`.
 */
export declare const REMOTE_PROPERTY_BRAND: unique symbol

/**
 * A remote property proxy handle.
 *
 * - Awaiting the property directly (`await api.property`) sends an RPC `get` request to fetch its remote value.
 * - Use `setProperty(api.property, newValue)` to send an explicit RPC `set` request and await completion.
 * - Intentionally modeled as `PromiseLike<T>` (not `Promise<T>`) because the underlying proxy implements
 *   `.then()` lazily and does not expose `.catch()` or `.finally()`.
 */
export type RemoteProperty<T> = PromiseLike<T> & {
	readonly [REMOTE_PROPERTY_BRAND]: T
}

type IsAny<T> = boolean extends (T extends never ? true : false) ? true : false

type RemoteObject<T, Mode extends RemoteMode = "core"> = {
	readonly [K in Exclude<keyof T, typeof PROXY_MARKER>]: RemoteMember<T[K], Mode>
}

/**
 * Recursively transforms a value crossing the RPC boundary (such as method return values or closure values).
 *
 * - Plain primitives (string, number, boolean, etc.) and built-in objects (Date, ArrayBuffer) cross by value and are preserved as-is.
 * - Explicit `proxy(value)` handles (`PROXY_MARKER`) are unwrapped to remote proxies in `"remote-refs"` mode.
 * - `AsyncIterable<T>` values are preserved in `"streaming"` mode.
 * - Function leaves (whether at root or nested inside returned objects/arrays) are typed as async remote functions
 *   returning a `Promise` in `"remote-refs"` mode (and `never` in `"core"` / `"streaming"` modes).
 */
export type RemoteValue<T, Mode extends RemoteMode = "core"> =
	IsAny<T> extends true
		? T
		: T extends RemoteProperty<any>
			? T
			: T extends { readonly [PROXY_MARKER]: true }
				? Mode extends "remote-refs"
					? T extends AnyFunction
						? Remote<T, Mode>
						: T extends object
							? RemoteObject<T, Mode>
							: T
					: never
				: Mode extends "streaming"
					? T extends AsyncIterable<infer U>
						? AsyncIterable<RemoteValue<U, Mode>>
						: T extends Builtin
							? T
							: T extends AnyFunction
								? never
								: T extends readonly unknown[]
									? { [K in keyof T]: RemoteValue<T[K], Mode> }
									: T extends object
										? { [K in keyof T]: RemoteValue<T[K], Mode> }
										: T
					: T extends Builtin
						? T
						: T extends AnyFunction
							? Mode extends "remote-refs"
								? (...args: Parameters<T>) => PromisifyReturn<ReturnType<T>, Mode>
								: never
							: T extends readonly unknown[]
								? { [K in keyof T]: RemoteValue<T[K], Mode> }
								: T extends object
									? { [K in keyof T]: RemoteValue<T[K], Mode> }
									: T

/**
 * Transform a function return type to a Promise (non-distributive over unions),
 * preserving `AsyncIterable<T>` in `"streaming"` mode and recursively transforming
 * values crossing the RPC boundary.
 */
export type PromisifyReturn<R, Mode extends RemoteMode = "core"> =
	IsAny<R> extends true
		? Promise<any>
		: [R] extends [never]
			? Promise<never>
			: Mode extends "streaming"
				? [R] extends [AsyncIterable<infer U>]
					? AsyncIterable<RemoteValue<U, Mode>>
					: Promise<RemoteValue<Awaited<R>, Mode>>
				: Promise<RemoteValue<Awaited<R>, Mode>>

type PromisifyConstructorReturn<R, Mode extends RemoteMode = "core"> =
	IsAny<R> extends true
		? Promise<any>
		: [R] extends [never]
			? Promise<never>
			: Promise<RemoteValue<Awaited<R>, Mode>>

type RemoteCallable<T, Mode extends RemoteMode = "core"> = T extends new (
	...args: infer CA
) => infer CR
	? T extends (...args: infer FA) => infer FR
		? ((...args: FA) => PromisifyReturn<FR, Mode>) &
				(new (...args: CA) => PromisifyConstructorReturn<CR, Mode>)
		: new (...args: CA) => PromisifyConstructorReturn<CR, Mode>
	: T extends (...args: infer FA) => infer FR
		? (...args: FA) => PromisifyReturn<FR, Mode>
		: never

type RemoteMember<V, Mode extends RemoteMode = "core"> =
	IsAny<V> extends true
		? V
		: [V] extends [RemoteProperty<any>]
			? V
			: [Exclude<V, undefined>] extends [never]
				? RemoteProperty<V>
				: [Exclude<V, undefined>] extends [Builtin]
					? RemoteProperty<V>
					: [Exclude<V, undefined>] extends [readonly unknown[]]
						? RemoteProperty<RemoteValue<V, Mode>>
						: [Exclude<V, undefined>] extends [AnyFunction | AnyConstructor]
							? undefined extends V
								? RemoteCallable<Exclude<V, undefined>, Mode> | undefined
								: RemoteCallable<V, Mode>
							: [Exclude<V, undefined>] extends [object]
								? undefined extends V
									? Remote<Exclude<V, undefined>, Mode> | undefined
									: Remote<V, Mode>
								: RemoteProperty<V>

/**
 * Recursively transforms a local API interface into a type-safe remote RPC proxy client interface.
 *
 * - Methods returning `T` are transformed to return `Promise<RemoteValue<T, Mode>>`.
 * - Methods returning `AsyncIterable<T>` are preserved in `"streaming"` mode.
 * - Constructors returning `Instance` (or `Promise<Instance>`) are transformed to return `Promise<RemoteValue<Instance, Mode>>`.
 * - Plain non-function leaf properties (including arrays, tuples, and built-ins) become `readonly RemoteProperty<T>`
 *   to reflect asynchronous property access (`await api.property`) and deterministic mutation via `setProperty(api.property, newValue)`.
 * - Nested objects are recursively transformed without being wrapped in `Promise`,
 *   preserving chainable dot-access syntax (e.g. `api.math.add(1, 2)`).
 */
export type Remote<T, Mode extends RemoteMode = "core"> =
	IsAny<T> extends true
		? T
		: T extends RemoteProperty<any>
			? T
			: T extends Builtin
				? RemoteProperty<T>
				: T extends readonly unknown[]
					? RemoteProperty<RemoteValue<T, Mode>>
					: T extends new (...args: infer CA) => infer CR
						? T extends (...args: infer FA) => infer FR
							? ((...args: FA) => PromisifyReturn<FR, Mode>) &
									(new (...args: CA) => PromisifyConstructorReturn<CR, Mode>)
							: new (...args: CA) => PromisifyConstructorReturn<CR, Mode>
						: T extends (...args: infer FA) => infer FR
							? (...args: FA) => PromisifyReturn<FR, Mode>
							: T extends object
								? RemoteObject<T, Mode>
								: RemoteProperty<T>

/**
 * Error branding type emitted when a callback in a one-way exposed API violates the `void` return constraint.
 */
export type OneWayCallbackError<
	Message extends
		string = "Callback in one-way exposed API must return void (fire-and-forget only, return values cannot be retrieved)"
> = {
	readonly __kkrpc_callback_error__: Message
}

/**
 * Error branding type emitted when a callback in a bidirectional exposed API violates the `Promise<any> | void` return constraint.
 */
export type BiDirectionalCallbackError<
	Message extends
		string = "Callback in bidirectional exposed API must return Promise<any> or void (synchronous return values are prohibited across RPC boundaries)"
> = {
	readonly __kkrpc_callback_error__: Message
}

/**
 * Error branding type emitted when an API exposed over HTTP includes callback arguments.
 */
export type HttpCallbackError<
	Message extends string = "HTTP transport does not support callback arguments"
> = {
	readonly __kkrpc_callback_error__: Message
}

/**
 * Recursively validate whether a nested value (inside parameter objects or arrays) contains forbidden callbacks.
 * Core one-way `RPCChannel` only encodes top-level function arguments; nested callbacks require `kkrpc/remote-refs`.
 */
export type ValidateOneWayParam<T> =
	IsAny<T> extends true
		? T
		: T extends Builtin
			? T
			: T extends AnyFunction
				? OneWayCallbackError<"Nested callbacks require kkrpc/remote-refs">
				: T extends readonly unknown[]
					? { [K in keyof T]: ValidateOneWayParam<T[K]> }
					: T extends object
						? { [K in keyof T]: ValidateOneWayParam<T[K]> }
						: T

type ValidateOneWayCallbackArgs<T extends unknown[]> = {
	[K in keyof T]: ValidateOneWayParam<T[K]>
}

type ValidateOneWayArg<T> =
	IsAny<T> extends true
		? T
		: T extends Builtin
			? T
			: T extends AnyFunction
				? ReturnType<T> extends void | undefined
					? (...args: ValidateOneWayCallbackArgs<Parameters<T>>) => ReturnType<T>
					: (...args: Parameters<T>) => OneWayCallbackError
				: ValidateOneWayParam<T>

/**
 * Recursively validate an argument tuple for one-way callbacks.
 */
export type ValidateOneWayArgs<T extends unknown[]> = {
	[K in keyof T]: ValidateOneWayArg<T[K]>
}

type ValidateOneWayMember<V> = 0 extends 1 & V
	? V
	: V extends Builtin
		? V
		: V extends ReadonlyArray<any>
			? V
			: V extends new (...args: infer CA) => infer CR
				? V extends (...args: infer FA) => infer FR
					? ((...args: ValidateOneWayArgs<FA>) => FR) &
							(new (...args: ValidateOneWayArgs<CA>) => CR)
					: new (...args: ValidateOneWayArgs<CA>) => CR
				: V extends AnyFunction
					? (...args: ValidateOneWayArgs<Parameters<V>>) => ReturnType<V>
					: V extends object
						? ValidateOneWayAPI<V>
						: V

/**
 * Constrain an exposed API object for one-way communication channels (default core `kkrpc`).
 * Top-level callbacks in method parameters must return `void`; nested callbacks inside objects/arrays are rejected.
 */
export type ValidateOneWayAPI<T> = {
	[K in keyof T]: ValidateOneWayMember<T[K]>
}

/**
 * Recursively validate whether a type (parameter, option, or nested structure) contains only valid bidirectional callbacks.
 */
export type ValidateBiDirectionalParam<T> =
	IsAny<T> extends true
		? T
		: T extends Builtin
			? T
			: T extends AnyFunction
				? ReturnType<T> extends Promise<any> | void | undefined
					? (...args: ValidateBiDirectionalArgs<Parameters<T>>) => ReturnType<T>
					: (...args: Parameters<T>) => BiDirectionalCallbackError
				: T extends readonly unknown[]
					? { [K in keyof T]: ValidateBiDirectionalParam<T[K]> }
					: T extends object
						? { [K in keyof T]: ValidateBiDirectionalParam<T[K]> }
						: T

/**
 * Recursively validate an argument tuple for bidirectional callbacks.
 */
export type ValidateBiDirectionalArgs<T extends unknown[]> = {
	[K in keyof T]: ValidateBiDirectionalParam<T[K]>
}

type ValidateBiDirectionalMember<V> = 0 extends 1 & V
	? V
	: V extends Builtin
		? V
		: V extends ReadonlyArray<any>
			? V
			: V extends new (...args: infer CA) => infer CR
				? V extends (...args: infer FA) => infer FR
					? ((...args: ValidateBiDirectionalArgs<FA>) => FR) &
							(new (...args: ValidateBiDirectionalArgs<CA>) => CR)
					: new (...args: ValidateBiDirectionalArgs<CA>) => CR
				: V extends AnyFunction
					? (...args: ValidateBiDirectionalArgs<Parameters<V>>) => ReturnType<V>
					: V extends object
						? ValidateBiDirectionalAPI<V>
						: V

/**
 * Constrain an exposed API object for bidirectional communication channels (`kkrpc/remote-refs`).
 * All callbacks in method parameters (and nested within parameter objects) must return `Promise<any>` or `void`.
 */
export type ValidateBiDirectionalAPI<T> = {
	[K in keyof T]: ValidateBiDirectionalMember<T[K]>
}

/**
 * Recursively validate whether a type contains any function/callback values (forbidden over unary HTTP).
 */
export type ValidateHttpParam<T> =
	IsAny<T> extends true
		? T
		: T extends Builtin
			? T
			: T extends AnyFunction
				? HttpCallbackError
				: T extends readonly unknown[]
					? { [K in keyof T]: ValidateHttpParam<T[K]> }
					: T extends object
						? { [K in keyof T]: ValidateHttpParam<T[K]> }
						: T

/**
 * Recursively validate an argument tuple for unary HTTP transport.
 */
export type ValidateHttpArgs<T extends unknown[]> = {
	[K in keyof T]: ValidateHttpParam<T[K]>
}

type ValidateHttpMember<V> = 0 extends 1 & V
	? V
	: V extends Builtin
		? V
		: V extends ReadonlyArray<any>
			? V
			: V extends new (...args: infer CA) => infer CR
				? V extends (...args: infer FA) => infer FR
					? ((...args: ValidateHttpArgs<FA>) => FR) & (new (...args: ValidateHttpArgs<CA>) => CR)
					: new (...args: ValidateHttpArgs<CA>) => CR
				: V extends AnyFunction
					? (...args: ValidateHttpArgs<Parameters<V>>) => ReturnType<V>
					: V extends object
						? ValidateHttpAPI<V>
						: V

/**
 * Constrain an exposed API object for unary HTTP transport (`kkrpc/http`).
 * Methods must not accept any callback or function arguments at any nesting level.
 */
export type ValidateHttpAPI<T> = {
	[K in keyof T]: ValidateHttpMember<T[K]>
}
