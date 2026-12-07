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
import type { Remote, ValidateBiDirectionalAPI } from "../core/types.ts"

export { REMOTE_SET, setProperty } from "../core/channel.ts"
export { RemoteReferenceRPCChannel, RemoteReferenceRPCChannel as RPCChannel }
export type {
	RemoteReferenceRPCChannelOptions,
	RemoteReferenceRPCChannelOptions as RPCChannelOptions
}
export type {
	AnyConstructor,
	AnyFunction,
	BiDirectionalCallbackError,
	PromisifyReturn,
	Remote,
	RemoteProperty,
	RemoteValue,
	ValidateBiDirectionalAPI,
	ValidateBiDirectionalArgs,
	ValidateBiDirectionalParam
} from "../core/types.ts"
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
): Remote<RemoteAPI> {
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
	const api = channel.getAPI()
	channels.set(api, channel)
	return api as unknown as RemoteAPI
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
