/**
 * Compile-time and runtime validation tests for Remote<T> and callback constraints.
 * @module
 */

import { describe, expect, test } from "bun:test"
import type {
	BiDirectionalCallbackError,
	HttpCallbackError,
	OneWayCallbackError,
	PromisifyReturn,
	Remote,
	RemoteProperty,
	RemoteValue,
	ValidateBiDirectionalAPI,
	ValidateHttpAPI,
	ValidateOneWayAPI
} from "../src/core/types.ts"

// Type assertion helpers
type Expect<T extends true> = T
type Equal<X, Y> =
	(<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false

describe("Remote<T> automatic promisification", () => {
	test("promisifies synchronous methods and leaves existing Promises unchanged", () => {
		type LocalAPI = {
			syncAdd(a: number, b: number): number
			asyncGreet(name: string): Promise<string>
			syncVoid(): void
			asyncVoid(): Promise<void>
		}

		type RemoteAPI = Remote<LocalAPI>

		type _testSyncAdd = Expect<Equal<ReturnType<RemoteAPI["syncAdd"]>, Promise<number>>>
		type _testAsyncGreet = Expect<Equal<ReturnType<RemoteAPI["asyncGreet"]>, Promise<string>>>
		type _testSyncVoid = Expect<Equal<ReturnType<RemoteAPI["syncVoid"]>, Promise<void>>>
		type _testAsyncVoid = Expect<Equal<ReturnType<RemoteAPI["asyncVoid"]>, Promise<void>>>
	})

	test("preserves AsyncIterable for streaming methods in streaming mode", () => {
		type LocalAPI = {
			numbers(count: number): AsyncIterable<number>
			asyncNumbers(count: number): Promise<AsyncIterable<number>>
		}

		type StreamingRemoteAPI = Remote<LocalAPI, "streaming">
		type CoreRemoteAPI = Remote<LocalAPI, "core">

		type _testStream = Expect<
			Equal<ReturnType<StreamingRemoteAPI["numbers"]>, AsyncIterable<number>>
		>
		type _testAsyncStream = Expect<
			Equal<ReturnType<StreamingRemoteAPI["asyncNumbers"]>, Promise<AsyncIterable<number>>>
		>
		type _testCoreStream = Expect<
			Equal<ReturnType<CoreRemoteAPI["numbers"]>, Promise<AsyncIterable<number>>>
		>
	})

	test("preserves nested object hierarchy while promisifying leaf methods and properties", () => {
		type LocalAPI = {
			math: {
				factor: number
				add(a: number, b: number): number
			}
			config: {
				nested: {
					flag: boolean
				}
			}
		}

		type RemoteAPI = Remote<LocalAPI>

		// math itself is an object, not wrapped in Promise
		type _testMathAdd = Expect<Equal<ReturnType<RemoteAPI["math"]["add"]>, Promise<number>>>
		// Leaf property is readonly RemoteProperty<T>
		type _testMathFactor = Expect<Equal<RemoteAPI["math"]["factor"], RemoteProperty<number>>>
		type _testConfigFlag = Expect<
			Equal<RemoteAPI["config"]["nested"]["flag"], RemoteProperty<boolean>>
		>
	})

	test("promisifies constructor signatures without double-wrapping existing Promise returns", () => {
		type RemoteWidget = { name: string }
		type LocalAPI = {
			Widget: new (name: string) => { name: string; run(): void }
			AsyncWidget: new (name: string) => Promise<RemoteWidget>
		}

		type RemoteAPI = Remote<LocalAPI>

		type RemoteWidgetConstructor = RemoteAPI["Widget"]
		type Instance = InstanceType<RemoteWidgetConstructor>

		type _testConstructorReturn = Expect<
			Instance extends Promise<{ name: string; run: () => Promise<void> }> ? true : false
		>

		type AsyncInstance = InstanceType<RemoteAPI["AsyncWidget"]>
		type _testAsyncConstructorReturn = Expect<Equal<AsyncInstance, Promise<RemoteWidget>>>
	})

	test("handles optional methods cleanly and keeps RemoteProperty free of .catch/.finally", () => {
		type LocalAPI = {
			count: number
			optionalMethod?: (x: string) => number
		}

		type RemoteAPI = Remote<LocalAPI>

		type _testOptionalMethod = Expect<
			Equal<RemoteAPI["optionalMethod"], ((x: string) => Promise<number>) | undefined>
		>
		type _testNoCatch = Expect<
			Equal<"catch" extends keyof RemoteProperty<number> ? true : false, false>
		>
		type _testNoFinally = Expect<
			Equal<"finally" extends keyof RemoteProperty<number> ? true : false, false>
		>
	})
})

describe("One-way expose API callback constraints", () => {
	test("accepts top-level callbacks returning void or undefined and rejects nested callbacks", () => {
		type ValidAPI = {
			run(cb: (n: number) => void): void
			runOptional(cb?: (n: number) => void): void
		}

		type Validated = ValidateOneWayAPI<ValidAPI>
		type _testValid = Expect<Equal<Validated, ValidAPI>>

		type NestedAPI = {
			process(opts: { onProgress: (percent: number) => void }): void
		}
		type ValidatedNestedOneWay = ValidateOneWayAPI<NestedAPI>
		type _testNestedRejected = Expect<
			Equal<
				Parameters<ValidatedNestedOneWay["process"]>[0]["onProgress"],
				OneWayCallbackError<"Nested callbacks require kkrpc/remote-refs">
			>
		>
		type ValidatedNestedBiDir = ValidateBiDirectionalAPI<NestedAPI>
		type _testNestedBiDirAccepted = Expect<Equal<ValidatedNestedBiDir, NestedAPI>>
	})

	test("rejects callbacks returning non-void types and nested callbacks", () => {
		type InvalidAPI = {
			run(cb: (n: number) => string): void
			process(opts: { onProgress: (percent: number) => Promise<string> }): void
		}

		type Validated = ValidateOneWayAPI<InvalidAPI>

		type Callback1Return = ReturnType<Parameters<Validated["run"]>[0]>
		type _testInvalid1 = Expect<Equal<Callback1Return, OneWayCallbackError>>

		type Callback2Param = Parameters<Validated["process"]>[0]["onProgress"]
		type _testInvalid2 = Expect<
			Equal<Callback2Param, OneWayCallbackError<"Nested callbacks require kkrpc/remote-refs">>
		>
	})
})

describe("Bidirectional expose API callback constraints", () => {
	test("accepts callbacks returning Promise<any> or void", () => {
		type ValidAPI = {
			compute(cb: (n: number) => Promise<string>): void
			notify(cb: () => void): void
			nested(opts: { onDone: (res: boolean) => Promise<void> }): void
		}

		type Validated = ValidateBiDirectionalAPI<ValidAPI>
		type _testValid = Expect<Equal<Validated, ValidAPI>>
	})

	test("rejects callbacks returning synchronous non-void types", () => {
		type InvalidAPI = {
			compute(cb: (n: number) => string): void
			nested(opts: { transform: (x: number) => number }): void
		}

		type Validated = ValidateBiDirectionalAPI<InvalidAPI>

		type Callback1Return = ReturnType<Parameters<Validated["compute"]>[0]>
		type _testInvalid1 = Expect<Equal<Callback1Return, BiDirectionalCallbackError>>

		type Callback2Return = ReturnType<Parameters<Validated["nested"]>[0]["transform"]>
		type _testInvalid2 = Expect<Equal<Callback2Return, BiDirectionalCallbackError>>
	})
})

describe("HTTP expose API constraints", () => {
	test("rejects any callbacks in parameters or options", () => {
		type InvalidAPI = {
			run(cb: () => void): void
			process(opts: { onProgress: () => void }): void
		}

		type Validated = ValidateHttpAPI<InvalidAPI>

		type Param1 = Parameters<Validated["run"]>[0]
		type _testHttp1 = Expect<Equal<Param1, HttpCallbackError>>

		type OptsCallback = Parameters<Validated["process"]>[0]["onProgress"]
		type _testHttp2 = Expect<Equal<OptsCallback, HttpCallbackError>>
	})
	test("preserves built-in/array properties and validates optional methods", () => {
		type APIWithBuiltinsAndOptional = {
			createdAt: Date
			tags: string[]
			lookup: Map<string, number>
			optionalValid?: (cb: () => void) => void
			optionalInvalid?: (cb: () => number) => void
		}

		type OneWayValidated = ValidateOneWayAPI<APIWithBuiltinsAndOptional>
		type _oneWayDate = Expect<Equal<OneWayValidated["createdAt"], Date>>
		type _oneWayArray = Expect<Equal<OneWayValidated["tags"], string[]>>
		type _oneWayMap = Expect<Equal<OneWayValidated["lookup"], Map<string, number>>>
		type _oneWayOptValid = Expect<
			Equal<OneWayValidated["optionalValid"], ((cb: () => void) => void) | undefined>
		>
		type _oneWayOptInvalid = Expect<
			Equal<
				ReturnType<Parameters<NonNullable<OneWayValidated["optionalInvalid"]>>[0]>,
				OneWayCallbackError
			>
		>

		type BiDirValidated = ValidateBiDirectionalAPI<APIWithBuiltinsAndOptional>
		type _biDirDate = Expect<Equal<BiDirValidated["createdAt"], Date>>
		type _biDirArray = Expect<Equal<BiDirValidated["tags"], string[]>>
		type _biDirMap = Expect<Equal<BiDirValidated["lookup"], Map<string, number>>>
		type _biDirOptInvalid = Expect<
			Equal<
				ReturnType<Parameters<NonNullable<BiDirValidated["optionalInvalid"]>>[0]>,
				BiDirectionalCallbackError
			>
		>

		type HttpValidated = ValidateHttpAPI<APIWithBuiltinsAndOptional>
		type _httpDate = Expect<Equal<HttpValidated["createdAt"], Date>>
		type _httpArray = Expect<Equal<HttpValidated["tags"], string[]>>
		type _httpMap = Expect<Equal<HttpValidated["lookup"], Map<string, number>>>
		type _httpOptInvalid = Expect<
			Equal<Parameters<NonNullable<HttpValidated["optionalInvalid"]>>[0], HttpCallbackError>
		>
	})
})

describe("Runtime integration with Remote<T> and expose constraints", () => {
	test("wrap automatically promisifies methods on the client proxy", async () => {
		const syncAPI = {
			add(a: number, b: number) {
				return a + b
			},
			echo(msg: string) {
				return msg
			},
			counter: 10
		}

		type SyncAPI = typeof syncAPI

		// Memory pair
		const aListeners = new Set<(m: any) => void>()
		const bListeners = new Set<(m: any) => void>()

		const transportA = {
			send: (msg: any) => queueMicrotask(() => bListeners.forEach((l) => l(msg))),
			subscribe: (l: any) => {
				aListeners.add(l)
				return () => aListeners.delete(l)
			}
		}
		const transportB = {
			send: (msg: any) => queueMicrotask(() => aListeners.forEach((l) => l(msg))),
			subscribe: (l: any) => {
				bListeners.add(l)
				return () => bListeners.delete(l)
			}
		}

		const { RPCChannel, setProperty } = await import("../src/entries/mod.ts")
		const server = new RPCChannel(transportB, { expose: syncAPI })
		const client = new RPCChannel<object, SyncAPI>(transportA)

		const remote = client.getAPI()

		// Remote methods are automatically Promise-returning
		const sum: Promise<number> = remote.add(5, 7)
		expect(await sum).toBe(12)

		const echoResult: Promise<string> = remote.echo("hello")
		expect(await echoResult).toBe("hello")

		const counterVal: PromiseLike<number> = remote.counter
		expect(await counterVal).toBe(10)

		// Test setProperty on remote property
		expect(await setProperty(remote.counter, 25)).toBeUndefined()
		expect(await remote.counter).toBe(25)
		expect(syncAPI.counter).toBe(25)

		client.destroy()
		server.destroy()
	})

	test("recursively promisifies function leaves and closures returned from methods", async () => {
		type ToastHandle = {
			message: string
			hide(): string // synchronous method in local implementation
		}

		type LocalAPI = {
			createToast(msg: string): ToastHandle
			createCalculator(base: number): (multiplier: number) => number
			nestedHigherOrder(): () => () => string
		}

		type RemoteAPI = Remote<LocalAPI, "remote-refs">
		type _coreFn = Expect<Equal<RemoteValue<() => number, "core">, never>>

		// 1. Returned object's data property stays plain data (not Promise),
		// while its method is automatically promisified:
		type ToastReturn = Awaited<ReturnType<RemoteAPI["createToast"]>>
		type _testToastMessage = Expect<Equal<ToastReturn["message"], string>>
		type _testToastHide = Expect<Equal<ReturnType<ToastReturn["hide"]>, Promise<string>>>

		// 2. Returned closure is automatically promisified:
		type CalculatorClosure = Awaited<ReturnType<RemoteAPI["createCalculator"]>>
		type _testCalculatorReturn = Expect<Equal<ReturnType<CalculatorClosure>, Promise<number>>>

		// 3. Multi-level nested closures are recursively promisified:
		type HigherOrderL1 = Awaited<ReturnType<RemoteAPI["nestedHigherOrder"]>>
		type HigherOrderL2 = Awaited<ReturnType<HigherOrderL1>>
		type _testHigherOrderL2 = Expect<Equal<ReturnType<HigherOrderL2>, Promise<string>>>
	})

	test("runtime bidirectional expose with returned proxy closure and method leaves", async () => {
		const { RPCChannel, proxy } = await import("../src/entries/remote-refs.ts")

		const serverAPI = {
			createToast(msg: string) {
				return {
					message: msg,
					// function leaf wrapped with proxy()
					hide: proxy(() => `hidden:${msg}`)
				}
			},
			createMultiplier(factor: number) {
				// closure function wrapped with proxy()
				return proxy((val: number) => val * factor)
			}
		}

		type ServerAPI = typeof serverAPI

		const aListeners = new Set<(m: any) => void>()
		const bListeners = new Set<(m: any) => void>()

		const transportA = {
			capabilities: { objectMode: true, transfer: true, remoteRefs: true },
			send: (msg: any) => queueMicrotask(() => bListeners.forEach((l) => l(msg))),
			subscribe: (l: any) => {
				aListeners.add(l)
				return () => aListeners.delete(l)
			}
		}
		const transportB = {
			capabilities: { objectMode: true, transfer: true, remoteRefs: true },
			send: (msg: any) => queueMicrotask(() => aListeners.forEach((l) => l(msg))),
			subscribe: (l: any) => {
				bListeners.add(l)
				return () => bListeners.delete(l)
			}
		}

		const server = new RPCChannel(transportB, { expose: serverAPI })
		const client = new RPCChannel<object, ServerAPI>(transportA)

		const remote = client.getAPI()

		// 1. Toast object test: message is sync string, hide() returns Promise<string>
		const toast = await remote.createToast("hello-toast")
		expect(toast.message).toBe("hello-toast")
		const hideResult: Promise<string> = toast.hide()
		expect(await hideResult).toBe("hidden:hello-toast")

		// 2. Closure function test: multiplier is (val: number) => Promise<number>
		const multiply = await remote.createMultiplier(3)
		const multResult: Promise<number> = multiply(7)
		expect(await multResult).toBe(21)

		client.destroy()
		server.destroy()
	})

	test("preserves optional parameters in ValidateOneWayAPI, ValidateBiDirectionalAPI, and ValidateHttpAPI", async () => {
		type SearchAPI = {
			search(query?: string, limit?: number): string[]
		}

		type _oneWay = Expect<Equal<ValidateOneWayAPI<SearchAPI>, SearchAPI>>
		type _biDir = Expect<Equal<ValidateBiDirectionalAPI<SearchAPI>, SearchAPI>>
		type _http = Expect<Equal<ValidateHttpAPI<SearchAPI>, SearchAPI>>

		const { expose } = await import("../src/entries/mod.ts")

		const aListeners = new Set<(m: any) => void>()
		const bListeners = new Set<(m: any) => void>()
		const transportB = {
			send: (msg: any) => queueMicrotask(() => aListeners.forEach((l) => l(msg))),
			subscribe: (l: any) => {
				bListeners.add(l)
				return () => bListeners.delete(l)
			}
		}
		void bListeners

		const api: SearchAPI = {
			search: (query = "", limit = 10) => [query, String(limit)]
		}
		const ctrl = expose(api, transportB)
		ctrl.dispose()
	})

	test("preserves tuple and readonly tuple return types in RemoteValue<T> and Remote<T>", () => {
		type _tuple = Expect<Equal<RemoteValue<[number, string]>, [number, string]>>
		type _readonlyTuple = Expect<
			Equal<RemoteValue<readonly [number, string]>, readonly [number, string]>
		>
		type _array = Expect<Equal<RemoteValue<string[]>, string[]>>
		type _readonlyArray = Expect<Equal<RemoteValue<readonly string[]>, readonly string[]>>

		type TupleAPI = {
			pair(): [number, string]
			readonlyPair(): readonly [number, string]
			list(): string[]
			readonlyList(): readonly string[]
		}
		type RemoteTupleAPI = Remote<TupleAPI>

		type _retPair = Expect<Equal<ReturnType<RemoteTupleAPI["pair"]>, Promise<[number, string]>>>
		type _retReadonlyPair = Expect<
			Equal<ReturnType<RemoteTupleAPI["readonlyPair"]>, Promise<readonly [number, string]>>
		>
		type _retList = Expect<Equal<ReturnType<RemoteTupleAPI["list"]>, Promise<string[]>>>
		type _retReadonlyList = Expect<
			Equal<ReturnType<RemoteTupleAPI["readonlyList"]>, Promise<readonly string[]>>
		>
	})

	test("rejects plain Promise<number> in setProperty() and infers ProxyMarked<T> from proxy()", async () => {
		const { setProperty } = await import("../src/entries/mod.ts")
		const { proxy } = await import("../src/entries/remote-refs.ts")

		const checkRejectPlainPromise = (plainPromise: Promise<number>) => {
			// @ts-expect-error plain Promise<number> is not a RemoteProperty<number>
			void setProperty(plainPromise, 1)
		}
		void checkRejectPlainPromise

		const serverAPI = {
			getStore() {
				return proxy({ count: 1 })
			}
		}
		type RemoteServerAPI = Remote<typeof serverAPI, "remote-refs">
		type StoreType = Awaited<ReturnType<RemoteServerAPI["getStore"]>>
		type _storeCount = Expect<Equal<StoreType["count"], RemoteProperty<number>>>

		const checkSetPropertyOnInferredStore = async (api: RemoteServerAPI) => {
			const store = await api.getStore()
			await setProperty(store.count, 2)
		}
		void checkSetPropertyOnInferredStore
	})

	test("wrapRaw preserves generic methods, overloads, and direct property assignment", async () => {
		const { dispose, expose, wrapRaw } = await import("../src/entries/mod.ts")

		type RawClientAPI = {
			count: number
			echo<T>(v: T): Promise<T>
			format(v: number): Promise<string>
			format(v: string): Promise<string>
		}

		const aListeners = new Set<(m: any) => void>()
		const bListeners = new Set<(m: any) => void>()
		const transportA = {
			send: (msg: any) => queueMicrotask(() => bListeners.forEach((l) => l(msg))),
			subscribe: (l: any) => {
				aListeners.add(l)
				return () => aListeners.delete(l)
			}
		}
		const transportB = {
			send: (msg: any) => queueMicrotask(() => aListeners.forEach((l) => l(msg))),
			subscribe: (l: any) => {
				bListeners.add(l)
				return () => bListeners.delete(l)
			}
		}

		const target = {
			count: 1,
			echo: <T>(v: T) => v,
			format: (v: number | string) => String(v)
		}
		const server = expose(target, transportB)
		const api = wrapRaw<RawClientAPI>(transportA)

		const num: number = await api.echo(123)
		const str: string = await api.echo("abc")
		expect(num).toBe(123)
		expect(str).toBe("abc")
		expect(await api.format(42)).toBe("42")
		expect(await api.format("hi")).toBe("hi")

		api.count = 10
		await Promise.resolve()
		await new Promise((r) => setTimeout(r, 10))
		expect(target.count).toBe(10)

		dispose(api)
		server.dispose()
	})

	test("preserves tuple parameters, AsyncIterable params, and Web built-ins across validators", () => {
		type TupleAndWebAPI = {
			acceptTuple(pair: [string, number], roPair: readonly [string, number]): void
			uploadStream(chunks: AsyncIterable<string>): Promise<number>
			webBuiltins(
				url: URL,
				params: URLSearchParams,
				blob: Blob,
				stream: ReadableStream<Uint8Array>,
				headers: Headers,
				form: FormData,
				signal: AbortSignal
			): void
			Widget: new (pair: [string, number]) => { ok: boolean }
		}

		type _oneWay = Expect<Equal<ValidateOneWayAPI<TupleAndWebAPI>, TupleAndWebAPI>>
		type _biDir = Expect<Equal<ValidateBiDirectionalAPI<TupleAndWebAPI>, TupleAndWebAPI>>
		type _http = Expect<Equal<ValidateHttpAPI<TupleAndWebAPI>, TupleAndWebAPI>>

		type InvalidConstructorAPI = {
			BadWidget: new (cb: () => string) => { ok: boolean }
		}
		type ValidatedCtor = ValidateOneWayAPI<InvalidConstructorAPI>
		type CtorParamReturn = ReturnType<ConstructorParameters<ValidatedCtor["BadWidget"]>[0]>
		type _ctorErr = Expect<Equal<CtorParamReturn, OneWayCallbackError>>
	})

	test("PromisifyReturn is non-distributive over unions, handles any/never, and supports streaming", () => {
		type User = { id: string }

		type _bool = Expect<Equal<PromisifyReturn<boolean>, Promise<boolean>>>
		type _union = Expect<Equal<PromisifyReturn<User | null>, Promise<User | null>>>
		type _any = Expect<Equal<PromisifyReturn<any>, Promise<any>>>
		type _never = Expect<Equal<PromisifyReturn<never>, Promise<never>>>
		type _streamingDirect = Expect<
			Equal<PromisifyReturn<AsyncIterable<number>, "streaming">, AsyncIterable<number>>
		>
		type _streamingAsync = Expect<
			Equal<
				PromisifyReturn<Promise<AsyncIterable<number>>, "streaming">,
				Promise<AsyncIterable<number>>
			>
		>
	})

	test("maps array and tuple properties to RemoteProperty and preserves optional nested objects", async () => {
		const { setProperty } = await import("../src/entries/mod.ts")

		type APIWithPropsAndOptionalNested = {
			tags: string[]
			pair: [number, string]
			nested?: {
				add(a: number, b: number): number
			}
		}

		type RemoteAPI = Remote<APIWithPropsAndOptionalNested>

		type _tags = Expect<Equal<RemoteAPI["tags"], RemoteProperty<string[]>>>
		type _pair = Expect<Equal<RemoteAPI["pair"], RemoteProperty<[number, string]>>>
		type _nested = Expect<
			Equal<
				RemoteAPI["nested"],
				{ readonly add: (a: number, b: number) => Promise<number> } | undefined
			>
		>

		const checkSetProp = async (api: RemoteAPI) => {
			await setProperty(api.tags, ["a", "b"])
			await setProperty(api.pair, [1, "one"])
		}
		void checkSetProp
	})

	test("unwraps proxy(new Map()) via RemoteValue in remote-refs mode instead of keeping local Map", async () => {
		const { proxy } = await import("../src/entries/remote-refs.ts")

		const getMap = () => proxy(new Map<string, number>())
		type ProxyMap = ReturnType<typeof getMap>
		type RemoteMap = RemoteValue<ProxyMap, "remote-refs">

		type _getReturn = Expect<Equal<ReturnType<RemoteMap["get"]>, Promise<number | undefined>>>
		type _sizeProp = Expect<Equal<RemoteMap["size"], RemoteProperty<number>>>
	})

	test("channel.getRawAPI() returns un-transformed RemoteAPI", async () => {
		const { RPCChannel } = await import("../src/entries/mod.ts")

		type RawAPI = {
			count: number
			echo<T>(value: T): Promise<T>
		}

		const aListeners = new Set<(m: any) => void>()
		const transportA = {
			send: (msg: any) => void msg,
			subscribe: (l: any) => {
				aListeners.add(l)
				return () => aListeners.delete(l)
			}
		}

		const channel = new RPCChannel<object, RawAPI>(transportA)
		const raw = channel.getRawAPI()
		type _rawType = Expect<Equal<typeof raw, RawAPI>>
		channel.destroy()
	})
})
