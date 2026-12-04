/**
 * Awareness (remote cursors and names) for one document.
 *
 * Awareness is not part of the document: it is small, short-lived "who is here and where is their
 * cursor" state. It is relayed with the y-protocols Awareness CRDT, but every update is decoded and
 * validated first, because other tabs render it:
 *  - y-codemirror puts `user.color` into an inline `style` attribute, so a free-form string would be
 *    CSS injection (for example a `url(...)` that makes every reader fetch a tracking URL);
 *  - a malformed cursor position can throw inside the editor plugin.
 * Only `user` {name, color, colorLight} and `cursor` {anchor, head} are accepted, with strict shapes.
 * Each connection may speak for exactly one client id per document (no spoofing other tabs).
 */
import { createDecoder, readVarString, readVarUint } from "lib0/decoding"
import { applyAwarenessUpdate, encodeAwarenessUpdate, type Awareness } from "y-protocols/awareness"

export const AWARENESS_LIMITS = {
	maxUpdateBytes: 2048,
	maxNameChars: 32,
	/** Per connection, per rolling second. Cursor drags are coalesced by the client to far fewer. */
	maxPushesPerSecond: 60
} as const

export class AwarenessError extends Error {
	constructor(
		readonly code: "invalid_awareness" | "awareness_spoof" | "rate_limited",
		message: string
	) {
		super(message)
	}
}

export interface DecodedEntry {
	clientID: number
	clock: number
	state: unknown
}

/** Decode a y-protocols awareness update. Throws on anything malformed or trailing. */
export function decodeAwarenessUpdate(bytes: Uint8Array): DecodedEntry[] {
	if (bytes.length === 0 || bytes.length > AWARENESS_LIMITS.maxUpdateBytes) {
		throw new AwarenessError("invalid_awareness", "awareness update has an invalid size")
	}
	try {
		const decoder = createDecoder(bytes)
		const count = readVarUint(decoder)
		if (count < 1 || count > 8) throw new Error("bad count")
		const entries: DecodedEntry[] = []
		for (let i = 0; i < count; i++) {
			const clientID = readVarUint(decoder)
			const clock = readVarUint(decoder)
			const state: unknown = JSON.parse(readVarString(decoder))
			entries.push({ clientID, clock, state })
		}
		if (decoder.pos !== bytes.length) throw new Error("trailing bytes")
		return entries
	} catch (error) {
		if (error instanceof AwarenessError) throw error
		throw new AwarenessError("invalid_awareness", "malformed awareness update")
	}
}

const HEX6 = /^#[0-9a-fA-F]{6}$/
const HEX6_OR_8 = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v)
const onlyKeys = (v: Record<string, unknown>, allowed: string[]) =>
	Object.keys(v).every((k) => allowed.includes(k))
const isId = (v: unknown) =>
	v === null ||
	(isRecord(v) &&
		onlyKeys(v, ["client", "clock"]) &&
		Number.isSafeInteger(v.client) &&
		Number.isSafeInteger(v.clock))

/** Strict shape of a Yjs relative position as produced by `Y.relativePositionToJSON`. */
function isRelativePosition(v: unknown): boolean {
	if (!isRecord(v) || !onlyKeys(v, ["type", "tname", "item", "assoc"])) return false
	if (
		v.tname !== undefined &&
		v.tname !== null &&
		!(typeof v.tname === "string" && v.tname.length <= 64)
	)
		return false
	if (v.assoc !== undefined && typeof v.assoc !== "number") return false
	return isId(v.type ?? null) && isId(v.item ?? null)
}

/** `null` is a client leaving. Otherwise only the two known fields, with strict shapes. */
export function isValidAwarenessState(state: unknown): boolean {
	if (state === null) return true
	if (!isRecord(state) || !onlyKeys(state, ["user", "cursor"])) return false
	const { user, cursor } = state
	if (user !== undefined) {
		if (!isRecord(user) || !onlyKeys(user, ["name", "color", "colorLight"])) return false
		if (
			typeof user.name !== "string" ||
			user.name.length < 1 ||
			user.name.length > AWARENESS_LIMITS.maxNameChars ||
			CONTROL.test(user.name)
		)
			return false
		if (typeof user.color !== "string" || !HEX6.test(user.color)) return false
		if (
			user.colorLight !== undefined &&
			(typeof user.colorLight !== "string" || !HEX6_OR_8.test(user.colorLight))
		)
			return false
	}
	if (cursor !== undefined && cursor !== null) {
		if (!isRecord(cursor) || !onlyKeys(cursor, ["anchor", "head"])) return false
		if (!isRelativePosition(cursor.anchor) || !isRelativePosition(cursor.head)) return false
	}
	return true
}

/** Latest-value queue of changed client ids for one subscriber. Coalesces: a client changed ten times is sent once, current. */
export class AwarenessMailbox {
	private dirty = new Set<number>()
	private waiter: ((result: IteratorResult<Uint8Array>) => void) | undefined
	private isClosed = false

	constructor(
		readonly connectionId: string,
		private readonly awareness: Awareness,
		private readonly onClose: (mailbox: AwarenessMailbox) => void
	) {
		for (const id of awareness.states.keys()) this.dirty.add(id)
	}

	markDirty(ids: number[]): void {
		if (this.isClosed) return
		for (const id of ids) this.dirty.add(id)
		if (this.waiter) {
			const update = this.drain()
			if (update) {
				const resolve = this.waiter
				this.waiter = undefined
				resolve({ done: false, value: update })
			}
		}
	}

	private drain(): Uint8Array | undefined {
		const ids = [...this.dirty].filter((id) => this.awareness.meta.has(id))
		this.dirty.clear()
		return ids.length > 0 ? encodeAwarenessUpdate(this.awareness, ids) : undefined
	}

	next(): Promise<IteratorResult<Uint8Array>> {
		if (this.isClosed) return Promise.resolve({ done: true, value: undefined })
		const update = this.drain()
		if (update) return Promise.resolve({ done: false, value: update })
		return new Promise((resolve) => {
			this.waiter = resolve
		})
	}

	close(): void {
		if (this.isClosed) return
		this.isClosed = true
		this.dirty.clear()
		this.onClose(this)
		const resolve = this.waiter
		this.waiter = undefined
		resolve?.({ done: true, value: undefined })
	}
}

/** Validate, bind to the connection's client id, rate-limit, then apply. Returns the client id. */
export function applyValidatedAwareness(
	awareness: Awareness,
	bytes: Uint8Array,
	connectionId: string,
	boundClientId: number | undefined,
	recentPushes: number[]
): number {
	const now = Date.now()
	while (recentPushes.length > 0 && now - recentPushes[0]! > 1000) recentPushes.shift()
	if (recentPushes.length >= AWARENESS_LIMITS.maxPushesPerSecond)
		throw new AwarenessError("rate_limited", "too many awareness updates")
	recentPushes.push(now)

	const entries = decodeAwarenessUpdate(bytes)
	if (entries.length !== 1) throw new AwarenessError("invalid_awareness", "one client per update")
	const entry = entries[0]!
	if (!isValidAwarenessState(entry.state))
		throw new AwarenessError("invalid_awareness", "invalid awareness state")
	if (boundClientId !== undefined && boundClientId !== entry.clientID) {
		throw new AwarenessError("awareness_spoof", "a connection may only update its own client")
	}
	applyAwarenessUpdate(awareness, bytes, connectionId)
	return entry.clientID
}
