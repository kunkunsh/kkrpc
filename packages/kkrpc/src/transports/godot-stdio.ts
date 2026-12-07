/**
 * JSON-line stdio transports for the GodotJS runtime.
 *
 * These transports use Godot's own stdin and child-process APIs rather than
 * Node-style streams. The built-in `godot` module remains a build external.
 */

import { jsonLineCodec } from "../core/codecs.ts"
import type { RPCMessage } from "../core/protocol.ts"
import type { Transport } from "../core/transport.ts"

/** Minimal Godot APIs used by {@link godotStdioTransport}. */
export interface GodotStdioBinding {
	PackedByteArray: new (bytes: number[]) => GodotPackedByteArray
	OS: {
		/** Read raw stdin bytes, blocking until input is available or stdin closes. */
		read_buffer_from_stdin(bufferSize: number): GodotPackedByteArray
	}
	/** Print one line to process stdout. */
	print(value: string): void
}

/** Options for the GodotJS JSON-line stdio transport. */
export interface GodotStdioTransportOptions {
	/** Observe invalid stdin frames. An oversized frame is reported as an empty string and a RangeError. */
	onInvalidFrame?(frame: string, error?: unknown): void
	/** Maximum bytes in an input frame, excluding LF. Defaults to 1 MiB. */
	maxFrameBytes?: number
	/** Explicit binding for embedded runtimes and tests. Defaults to `require("godot")`. */
	godot?: GodotStdioBinding
	/** Schedule the next blocking read. Defaults to `setTimeout(callback, 0)`. */
	schedule?(callback: () => void): unknown
}

/** Minimal non-blocking pipe returned by Godot's `OS.execute_with_pipe()`. */
export interface GodotChildProcessPipe {
	/** Number of bytes currently available from the child stdout pipe. */
	get_length(): number
	/** Read currently available bytes. */
	get_buffer(length: number): GodotPackedByteArray
	/** Write one line to the child stdin pipe. */
	store_line(line: string): boolean
	/** Flush pending child stdin writes. */
	flush(): void
	/** Close both sides of the child pipe. */
	close(): void
}

/** Minimal packed byte array needed for incremental UTF-8 pipe framing. */
export interface GodotPackedByteArray {
	size(): number
	get(index: number): number
	get_string_from_utf8(): string
}

/** Minimal dictionary returned by Godot's process spawning API. */
export interface GodotChildProcessResult {
	is_empty(): boolean
	get(key: "stdio"): GodotChildProcessPipe | null
	get(key: "pid"): number | null
}

/** Minimal Godot process APIs used by {@link godotChildProcessTransport}. */
export interface GodotChildProcessBinding {
	PackedByteArray: new (bytes: number[]) => GodotPackedByteArray
	OS: {
		execute_with_pipe(path: string, args: string[], blocking: false): GodotChildProcessResult
		is_process_running(pid: number): boolean
		get_process_exit_code(pid: number): number
		kill(pid: number): unknown
	}
}

/** Options for spawning a child process from GodotJS and connecting over stdio. */
export interface GodotChildProcessTransportOptions {
	/** Child executable path. */
	path: string
	/** Child process arguments. */
	args?: string[]
	/** Observe child stdout lines that are not valid RPC frames. An oversized frame is reported as an empty string and a RangeError. */
	onInvalidFrame?(frame: string, error?: unknown): void
	/** Maximum bytes in a child stdout frame, excluding LF. Defaults to 1 MiB. */
	maxFrameBytes?: number
	/** Poll interval for the non-blocking stdout pipe. Defaults to 4 ms. */
	pollIntervalMs?: number
	/** Kill a still-running child when the transport closes. Defaults to true. */
	killOnClose?: boolean
	/** Explicit binding for embedded runtimes and tests. Defaults to `require("godot")`. */
	godot?: GodotChildProcessBinding
	/** Override task scheduling in tests or embedded runtimes. */
	schedule?(callback: () => void, delayMs: number): unknown
}

/** A Godot-owned child process transport with its spawned process ID. */
export interface GodotChildProcessTransport extends Transport<RPCMessage> {
	readonly pid: number
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error))
}

function getGodotBinding(): GodotStdioBinding {
	const runtimeRequire = (globalThis as { require?: (id: string) => unknown }).require
	if (typeof runtimeRequire !== "function") {
		throw new Error("godotStdioTransport requires the GodotJS CommonJS runtime")
	}
	return runtimeRequire("godot") as GodotStdioBinding
}

function getGodotChildProcessBinding(): GodotChildProcessBinding {
	const runtimeRequire = (globalThis as { require?: (id: string) => unknown }).require
	if (typeof runtimeRequire !== "function") {
		throw new Error("godotChildProcessTransport requires the GodotJS CommonJS runtime")
	}
	return runtimeRequire("godot") as GodotChildProcessBinding
}

function isLikelyRpcFrame(wire: string): boolean {
	return wire.trimStart().startsWith("{")
}

/**
 * Create a JSON-line stdio transport for a dedicated GodotJS RPC process.
 *
 * Godot's stdin API blocks the script thread. Scheduling between frames gives
 * pending microtasks a chance to run, but timers and asynchronous I/O can stall
 * while stdin is open and idle. Use only in a dedicated headless/exported worker
 * and do not rely on those handlers to complete without further input.
 * Closing the parent stdin releases a blocked read.
 */
export function godotStdioTransport(
	options: GodotStdioTransportOptions = {}
): Transport<RPCMessage> {
	const godot = options.godot ?? getGodotBinding()
	const codec = jsonLineCodec<RPCMessage>()
	const schedule = options.schedule ?? ((callback: () => void) => setTimeout(callback, 0))
	const maxFrameBytes = options.maxFrameBytes ?? 1024 * 1024
	if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) {
		throw new RangeError("maxFrameBytes must be a positive safe integer")
	}
	let listener: ((message: RPCMessage) => void) | undefined
	let scheduled = false
	let closed = false
	const closeListeners = new Set<(reason?: Error) => void>()
	let remoteClosed = false
	let closeReason: Error | undefined
	let reachedEof = false

	const notifyRemoteClose = (reason?: Error) => {
		if (closed || remoteClosed) return
		remoteClosed = true
		closeReason = reason
		listener = undefined
		for (const closeListener of [...closeListeners]) closeListener(reason)
		closeListeners.clear()
	}

	const deliverFrame = (frame: string) => {
		if (frame.trim().length === 0 || !listener) return
		const wire = `${frame}\n`
		if (!isLikelyRpcFrame(wire)) {
			options.onInvalidFrame?.(wire)
		} else {
			try {
				listener(codec.decode(wire))
			} catch (error) {
				options.onInvalidFrame?.(wire, error)
			}
		}
	}

	const readNext = () => {
		scheduled = false
		if (closed || !listener) return
		if (reachedEof) {
			notifyRemoteClose()
			return
		}
		const frameBytes: number[] = []
		let oversized = false
		try {
			for (;;) {
				// A one-byte read preserves line endings and avoids waiting for a
				// full buffer on Unix or interpreting a short Windows read as padding.
				const bytes = godot.OS.read_buffer_from_stdin(1)
				if (bytes.size() === 0) {
					reachedEof = true
					break
				}
				const byte = bytes.get(0)
				if (byte === 10) break
				if (oversized) continue
				if (frameBytes.length === maxFrameBytes) {
					oversized = true
					frameBytes.length = 0
				} else {
					frameBytes.push(byte)
				}
			}
			if (oversized) {
				options.onInvalidFrame?.("", new RangeError(`Stdin frame exceeds ${maxFrameBytes} bytes`))
			} else if (frameBytes.length) {
				if (frameBytes[frameBytes.length - 1] === 13) frameBytes.pop()
				deliverFrame(new godot.PackedByteArray(frameBytes).get_string_from_utf8())
			}
		} catch (error) {
			notifyRemoteClose(toError(error))
			return
		}
		if (closed || !listener) return
		if (reachedEof && !frameBytes.length) {
			notifyRemoteClose()
			return
		}
		queueRead()
	}
	const queueRead = () => {
		if (closed || !listener || scheduled) return
		scheduled = true
		schedule(readNext)
	}

	return {
		capabilities: { objectMode: false, transfer: false, remoteRefs: true },
		send(message) {
			if (closed || remoteClosed) return Promise.reject(new Error("godotStdioTransport is closed"))
			try {
				const line = codec.encode(message).replace(/\n$/, "")
				godot.print(line)
				return Promise.resolve()
			} catch (error) {
				return Promise.reject(toError(error))
			}
		},
		subscribe(nextListener) {
			if (remoteClosed) return () => {}
			listener = nextListener
			queueRead()
			return () => {
				if (listener === nextListener) listener = undefined
			}
		},
		close() {
			if (closed) return
			closed = true
			listener = undefined
			closeListeners.clear()
		},
		onClose(closeListener) {
			if (remoteClosed) {
				queueMicrotask(() => closeListener(closeReason))
				return () => {}
			}
			closeListeners.add(closeListener)
			return () => closeListeners.delete(closeListener)
		}
	}
}

/**
 * Spawn a child process from GodotJS and connect to it over JSON-line stdio.
 *
 * The child pipe is non-blocking and polled in short scheduled tasks so Godot's
 * main loop remains responsive. Closing the transport closes the pipe and, by
 * default, terminates a child that is still running.
 */
export function godotChildProcessTransport(
	options: GodotChildProcessTransportOptions
): GodotChildProcessTransport {
	const maxFrameBytes = options.maxFrameBytes ?? 1024 * 1024
	if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 1) {
		throw new RangeError("maxFrameBytes must be a positive safe integer")
	}
	const godot = options.godot ?? getGodotChildProcessBinding()
	const result = godot.OS.execute_with_pipe(options.path, options.args ?? [], false)
	const pipe = result.get("stdio")
	const pid = result.get("pid")
	if (result.is_empty() || !pipe || typeof pid !== "number" || pid <= 0) {
		pipe?.close()
		throw new Error(`godotChildProcessTransport failed to start ${options.path}`)
	}

	const codec = jsonLineCodec<RPCMessage>()
	const schedule =
		options.schedule ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
	const pollIntervalMs = options.pollIntervalMs ?? 4
	let listener: ((message: RPCMessage) => void) | undefined
	let frameBytes: number[] = []
	let oversized = false
	let pollScheduled = false
	let closed = false
	let remoteClosed = false
	let closeReason: Error | undefined
	const closeListeners = new Set<(reason?: Error) => void>()

	const notifyRemoteClose = (reason?: Error) => {
		if (closed || remoteClosed) return
		remoteClosed = true
		closeReason = reason
		listener = undefined
		pipe.close()
		for (const closeListener of [...closeListeners]) closeListener(reason)
		closeListeners.clear()
	}
	const deliverFrame = (frame: string) => {
		if (frame.trim().length === 0 || !listener) return
		const wire = `${frame}\n`
		if (!isLikelyRpcFrame(wire)) {
			options.onInvalidFrame?.(wire)
			return
		}
		try {
			listener(codec.decode(wire))
		} catch (error) {
			options.onInvalidFrame?.(wire, error)
		}
	}
	const consumeAvailable = () => {
		while (pipe.get_length() > 0) {
			const bytes = pipe.get_buffer(pipe.get_length())
			for (let index = 0; index < bytes.size(); index++) {
				const byte = bytes.get(index)
				if (byte === 10) {
					if (oversized) {
						oversized = false
						options.onInvalidFrame?.(
							"",
							new RangeError(`Child stdout frame exceeds ${maxFrameBytes} bytes`)
						)
					} else if (frameBytes.length > 0) {
						if (frameBytes[frameBytes.length - 1] === 13) frameBytes.pop()
						const frame = new godot.PackedByteArray(frameBytes).get_string_from_utf8()
						frameBytes = []
						deliverFrame(frame)
					}
				} else if (!oversized) {
					if (frameBytes.length === maxFrameBytes) {
						oversized = true
						frameBytes.length = 0
					} else {
						frameBytes.push(byte)
					}
				}
			}
		}
	}
	const poll = () => {
		pollScheduled = false
		if (closed || remoteClosed || !listener) return
		try {
			consumeAvailable()
			if (!godot.OS.is_process_running(pid)) {
				if (oversized) {
					oversized = false
					options.onInvalidFrame?.(
						"",
						new RangeError(`Child stdout frame exceeds ${maxFrameBytes} bytes`)
					)
				} else if (frameBytes.length > 0) {
					if (frameBytes[frameBytes.length - 1] === 13) frameBytes.pop()
					const frame = new godot.PackedByteArray(frameBytes).get_string_from_utf8()
					frameBytes = []
					deliverFrame(frame)
				}
				const exitCode = godot.OS.get_process_exit_code(pid)
				notifyRemoteClose(
					exitCode === 0
						? undefined
						: new Error(`Child process ${pid} exited with code ${exitCode}`)
				)
				return
			}
		} catch (error) {
			notifyRemoteClose(toError(error))
			return
		}
		queuePoll()
	}
	const queuePoll = () => {
		if (closed || remoteClosed || !listener || pollScheduled) return
		pollScheduled = true
		schedule(poll, pollIntervalMs)
	}

	return {
		pid,
		capabilities: { objectMode: false, transfer: false, remoteRefs: true },
		send(message) {
			if (closed || remoteClosed) {
				return Promise.reject(new Error("godotChildProcessTransport is closed"))
			}
			try {
				if (!pipe.store_line(codec.encode(message).replace(/\n$/, ""))) {
					return Promise.reject(new Error("godotChildProcessTransport failed to write stdin"))
				}
				pipe.flush()
				return Promise.resolve()
			} catch (error) {
				return Promise.reject(toError(error))
			}
		},
		subscribe(nextListener) {
			if (remoteClosed) return () => {}
			listener = nextListener
			queuePoll()
			return () => {
				if (listener === nextListener) listener = undefined
			}
		},
		close() {
			if (closed) return
			closed = true
			listener = undefined
			closeListeners.clear()
			pipe.close()
			if ((options.killOnClose ?? true) && godot.OS.is_process_running(pid)) godot.OS.kill(pid)
		},
		onClose(closeListener) {
			if (remoteClosed) {
				queueMicrotask(() => closeListener(closeReason))
				return () => {}
			}
			closeListeners.add(closeListener)
			return () => closeListeners.delete(closeListener)
		}
	}
}
