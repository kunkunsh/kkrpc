/**
 * Remote-reference enabled RPC entry.
 *
 * Use this entry when values marked with `proxy(value)` or unmarked functions
 * (via default `autoProxy: true`) should cross the RPC boundary by reference.
 * Functions and marked objects may appear at the top level or nested inside
 * plain arrays/objects.
 *
 * ```ts
 * import { wrap } from "kkrpc/remote-refs"
 *
 * // Unmarked functions are automatically passed by reference by default:
 * await remote.run({ onProgress: (value) => console.log(value) })
 * ```
 * @module
 */

import type { RPCMessage } from "../core/protocol.ts"
import {
	RemoteReferenceRPCChannel,
	type RemoteReferenceRPCChannelOptions
} from "../core/remote-ref-channel.ts"
import type { Transport } from "../core/transport.ts"
import type {
	PromisifyReturn as CorePromisifyReturn,
	Remote as CoreRemote,
	RemoteValue as CoreRemoteValue,
	RemoteMode,
	ValidateBiDirectionalAPI
} from "../core/types.ts"

export { setProperty } from "../core/channel.ts"
export { RemoteReferenceRPCChannel, RemoteReferenceRPCChannel as RPCChannel }
export type {
	RemoteReferenceRPCChannelOptions,
	RemoteReferenceRPCChannelOptions as RPCChannelOptions
}
export type {
	AnyConstructor,
	AnyFunction,
	BiDirectionalCallbackError,
	REMOTE_PROPERTY_BRAND,
	RemoteMode,
	RemoteProperty,
	ValidateBiDirectionalAPI,
	ValidateBiDirectionalArgs,
	ValidateBiDirectionalParam
} from "../core/types.ts"

export type Remote<T, Mode extends RemoteMode = "remote-refs"> = CoreRemote<T, Mode>
export type RemoteValue<T, Mode extends RemoteMode = "remote-refs"> = CoreRemoteValue<T, Mode>
export type PromisifyReturn<R, Mode extends RemoteMode = "remote-refs"> = CorePromisifyReturn<
	R,
	Mode
>
export {
	RPCEncodeError,
	RPCRemoteReferenceReleasedError,
	isRemoteRefEnvelope,
	isRemoteProxy,
	proxy,
	releaseProxy
} from "../core/remote-ref.ts"
export type { ProxyMarked, RemoteRefEnvelope, RemoteRefKind } from "../core/remote-ref.ts"
export { transfer } from "../core/transfer.ts"
export type {
	RPCError,
	RPCMessage,
	RPCMessageMetadata,
	RPCOperation,
	RPCRequest,
	RPCResponse
} from "../core/protocol.ts"
export type { Transport, TransportCapabilities } from "../core/transport.ts"

export interface ExposedController<
	LocalAPI extends object = object,
	RemoteAPI extends object = object
> {
	channel: RemoteReferenceRPCChannel<LocalAPI, RemoteAPI>
	dispose(): void
}

const channels = new WeakMap<object, { destroy(): void }>()

export function wrap<RemoteAPI extends object = object>(
	transport: Transport<RPCMessage>,
	options: Omit<RemoteReferenceRPCChannelOptions<object>, "expose"> = {}
): Remote<RemoteAPI, "remote-refs"> {
	const channel = new RemoteReferenceRPCChannel<object, RemoteAPI>(transport, options)
	const api = channel.getAPI()
	channels.set(api, channel)
	return api
}

export function wrapRaw<RemoteAPI extends object = object>(
	transport: Transport<RPCMessage>,
	options: Omit<RemoteReferenceRPCChannelOptions<object>, "expose"> = {}
): RemoteAPI {
	const channel = new RemoteReferenceRPCChannel<object, RemoteAPI>(transport, options)
	const api = channel.getRawAPI()
	channels.set(api, channel)
	return api
}

export function expose<
	LocalAPI extends ValidateBiDirectionalAPI<LocalAPI>,
	RemoteAPI extends object = object
>(
	api: LocalAPI,
	transport: Transport<RPCMessage>,
	options: Omit<RemoteReferenceRPCChannelOptions<LocalAPI>, "expose"> = {}
): ExposedController<LocalAPI, RemoteAPI> {
	const channel = new RemoteReferenceRPCChannel<LocalAPI, RemoteAPI>(transport, {
		...options,
		expose: api
	})
	return {
		channel,
		dispose: () => channel.destroy()
	}
}

export function dispose(api: object): void {
	const channel = channels.get(api)
	if (!channel) return
	channels.delete(api)
	channel.destroy()
}
