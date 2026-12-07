import { describe, expect, test } from "bun:test"
import { createEncoder, toUint8Array, writeVarString, writeVarUint } from "lib0/encoding"
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from "y-protocols/awareness"
import * as Y from "yjs"
import {
	applyValidatedAwareness,
	AWARENESS_LIMITS,
	AwarenessError,
	AwarenessMailbox,
	decodeAwarenessUpdate,
	isValidAwarenessState
} from "../../src/server/awareness.ts"

/** Hand-built awareness update: `count` entries, each with the given raw JSON text. */
function encodeEntries(
	entries: Array<{ clientID: number; clock: number; json: string }>,
	countOverride?: number
): Uint8Array {
	const e = createEncoder()
	writeVarUint(e, countOverride ?? entries.length)
	for (const entry of entries) {
		writeVarUint(e, entry.clientID)
		writeVarUint(e, entry.clock)
		writeVarString(e, entry.json)
	}
	return toUint8Array(e)
}

const validUser = { user: { name: "Fox 11", color: "#3e63dd", colorLight: "#3e63dd33" } }
const oneValid = () => encodeEntries([{ clientID: 7, clock: 3, json: JSON.stringify(validUser) }])

function codeOf(fn: () => unknown): string | undefined {
	try {
		fn()
	} catch (error) {
		return error instanceof AwarenessError ? error.code : `not an AwarenessError: ${String(error)}`
	}
	return undefined
}

describe("decodeAwarenessUpdate", () => {
	test("a valid single-entry update decodes to its client, clock and state", () => {
		expect(decodeAwarenessUpdate(oneValid())).toEqual([{ clientID: 7, clock: 3, state: validUser }])
	})

	test("eight entries is the largest accepted count", () => {
		const entries = Array.from({ length: 8 }, (_, i) => ({
			clientID: i + 1,
			clock: 1,
			json: "null"
		}))
		expect(decodeAwarenessUpdate(encodeEntries(entries))).toHaveLength(8)
	})

	test("empty bytes are rejected", () => {
		expect(codeOf(() => decodeAwarenessUpdate(new Uint8Array(0)))).toBe("invalid_awareness")
	})

	test("bytes over maxUpdateBytes are rejected before decoding", () => {
		const oversize = new Uint8Array(AWARENESS_LIMITS.maxUpdateBytes + 1).fill(1)
		expect(codeOf(() => decodeAwarenessUpdate(oversize))).toBe("invalid_awareness")
	})

	test("trailing bytes after the last entry are rejected", () => {
		const bytes = oneValid()
		const padded = new Uint8Array(bytes.length + 1)
		padded.set(bytes)
		expect(codeOf(() => decodeAwarenessUpdate(padded))).toBe("invalid_awareness")
	})

	test("a count of 0 is rejected", () => {
		expect(codeOf(() => decodeAwarenessUpdate(encodeEntries([], 0)))).toBe("invalid_awareness")
	})

	test("a count of 9 is rejected", () => {
		const entries = Array.from({ length: 9 }, (_, i) => ({
			clientID: i + 1,
			clock: 1,
			json: "null"
		}))
		expect(codeOf(() => decodeAwarenessUpdate(encodeEntries(entries)))).toBe("invalid_awareness")
	})

	test("a truncated update is rejected", () => {
		const bytes = oneValid()
		expect(codeOf(() => decodeAwarenessUpdate(bytes.slice(0, bytes.length - 3)))).toBe(
			"invalid_awareness"
		)
	})

	test("state text that is not JSON is rejected", () => {
		expect(
			codeOf(() =>
				decodeAwarenessUpdate(encodeEntries([{ clientID: 1, clock: 1, json: "{not json" }]))
			)
		).toBe("invalid_awareness")
	})
})

const cursor = (text: Y.Text, index: number) =>
	Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, index))

describe("isValidAwarenessState", () => {
	test("null is a client leaving", () => {
		expect(isValidAwarenessState(null)).toBe(true)
	})

	test("an empty object is accepted (no user, no cursor)", () => {
		expect(isValidAwarenessState({})).toBe(true)
	})

	test("a user alone is accepted", () => {
		expect(isValidAwarenessState({ user: { name: "Otter 22", color: "#30a46c" } })).toBe(true)
	})

	test("a cursor alone is accepted, with real relative positions", () => {
		const text = new Y.Doc().getText("md")
		text.insert(0, "hello")
		expect(
			isValidAwarenessState({ cursor: { anchor: cursor(text, 1), head: cursor(text, 4) } })
		).toBe(true)
	})

	test("colorLight with 8 hex digits (alpha) is accepted", () => {
		expect(
			isValidAwarenessState({ user: { name: "x", color: "#3e63dd", colorLight: "#3e63dd80" } })
		).toBe(true)
	})

	test("a 3-digit hex color is rejected", () => {
		expect(isValidAwarenessState({ user: { name: "x", color: "#f00" } })).toBe(false)
	})

	test("a name with an emoji is accepted (32 characters is the limit)", () => {
		expect(isValidAwarenessState({ user: { name: "Fox 🦊", color: "#ff0000" } })).toBe(true)
	})

	test("a 33-character name is rejected", () => {
		expect(isValidAwarenessState({ user: { name: "x".repeat(33), color: "#ff0000" } })).toBe(false)
	})

	test("a control character in the name is rejected", () => {
		expect(isValidAwarenessState({ user: { name: "a\u0007b", color: "#ff0000" } })).toBe(false)
	})

	test("the hostile cases from the integration test are all rejected", () => {
		const hostile: unknown[] = [
			{ user: { name: "x", color: "red; background: url(http://evil.example/p.png)" } },
			{ user: { name: "x", color: "ff0000" } },
			{ user: { name: "x", color: "#ff0000", colorLight: '"><img src=x>' } },
			{ user: { name: "x".repeat(33), color: "#ff0000" } },
			{ user: { name: "a\u0000b", color: "#ff0000" } },
			{ user: { name: "x", color: "#ff0000" }, evil: 1 },
			{ user: { name: "x", color: "#ff0000", href: "javascript:1" } },
			{ cursor: { anchor: { type: "nope" }, head: {} } },
			{ cursor: "end" }
		]
		for (const state of hostile) expect(isValidAwarenessState(state)).toBe(false)
	})

	test("a bare non-object is rejected", () => {
		expect(isValidAwarenessState("Fox")).toBe(false)
		expect(isValidAwarenessState(42)).toBe(false)
		expect(isValidAwarenessState([])).toBe(false)
	})
})

describe("AwarenessMailbox", () => {
	test("the initial dirty set holds every state the awareness already has", async () => {
		const server = new Awareness(new Y.Doc())
		const other = new Awareness(new Y.Doc())
		other.setLocalState(validUser)
		applyAwarenessUpdate(server, encodeAwarenessUpdate(other, [other.clientID]), "test")
		server.setLocalState({ user: { name: "Server", color: "#000000" } })

		const mailbox = new AwarenessMailbox("conn", server, () => {})
		const frame = await mailbox.next()
		expect(frame.done).toBe(false)
		const ids = decodeAwarenessUpdate(frame.value as Uint8Array)
			.map((e) => e.clientID)
			.sort()
		expect(ids).toEqual([server.clientID, other.clientID].sort())
	})

	test("the same client marked dirty ten times while nobody reads gives one frame with the latest state", async () => {
		const doc = new Y.Doc()
		const server = new Awareness(doc)
		const mailbox = new AwarenessMailbox("conn", server, () => {})
		for (let i = 0; i < 10; i++) {
			server.setLocalState({ user: { name: `name-${i}`, color: "#3e63dd" } })
			mailbox.markDirty([doc.clientID])
		}
		const frame = await mailbox.next()
		const entries = decodeAwarenessUpdate(frame.value as Uint8Array)
		expect(entries).toHaveLength(1)
		expect((entries[0]!.state as { user: { name: string } }).user.name).toBe("name-9")
		// Nothing else is pending: a closed mailbox proves it, because a queued frame would be returned first.
		const after = mailbox.next()
		mailbox.close()
		expect((await after).done).toBe(true)
	})

	test("close() wakes a blocked next() with done and calls onClose once", async () => {
		const closed: AwarenessMailbox[] = []
		// A new Awareness starts with an empty local state; clear it so there is nothing to send at start.
		const awareness = new Awareness(new Y.Doc())
		awareness.setLocalState(null)
		const mailbox = new AwarenessMailbox("conn", awareness, (m) => closed.push(m))
		const waiting = mailbox.next()
		mailbox.close()
		expect((await waiting).done).toBe(true)
		mailbox.close()
		expect(closed).toEqual([mailbox])
	})

	test("marks after close are ignored", async () => {
		const doc = new Y.Doc()
		const server = new Awareness(doc)
		server.setLocalState(null)
		const mailbox = new AwarenessMailbox("conn", server, () => {})
		mailbox.close()
		server.setLocalState({ user: { name: "late", color: "#3e63dd" } })
		mailbox.markDirty([doc.clientID])
		expect((await mailbox.next()).done).toBe(true)
	})
})

describe("applyValidatedAwareness", () => {
	const clientUpdate = () => {
		const client = new Awareness(new Y.Doc())
		client.setLocalState(validUser)
		return { id: client.clientID, bytes: encodeAwarenessUpdate(client, [client.clientID]) }
	}

	test("a valid update is applied and its client id returned", () => {
		const server = new Awareness(new Y.Doc())
		const { id, bytes } = clientUpdate()
		expect(applyValidatedAwareness(server, bytes, "conn", undefined, [])).toBe(id)
		expect(server.getStates().has(id)).toBe(true)
	})

	test("the 61st push within a second is rate limited", () => {
		const server = new Awareness(new Y.Doc())
		const { bytes } = clientUpdate()
		const recent: number[] = []
		for (let i = 0; i < AWARENESS_LIMITS.maxPushesPerSecond; i++)
			applyValidatedAwareness(server, bytes, "conn", undefined, recent)
		expect(recent).toHaveLength(AWARENESS_LIMITS.maxPushesPerSecond)
		expect(codeOf(() => applyValidatedAwareness(server, bytes, "conn", undefined, recent))).toBe(
			"rate_limited"
		)
	})

	test("after the window has passed, pushes work again", () => {
		const server = new Awareness(new Y.Doc())
		const { id, bytes } = clientUpdate()
		// The window is rolling and measured with Date.now(): old timestamps are simply older than a second.
		const recent = Array.from(
			{ length: AWARENESS_LIMITS.maxPushesPerSecond },
			() => Date.now() - 1500
		)
		expect(applyValidatedAwareness(server, bytes, "conn", undefined, recent)).toBe(id)
		expect(recent).toHaveLength(1)
	})

	test("a connection bound to another client id is refused", () => {
		const server = new Awareness(new Y.Doc())
		const { bytes } = clientUpdate()
		expect(codeOf(() => applyValidatedAwareness(server, bytes, "conn", 123456, []))).toBe(
			"awareness_spoof"
		)
	})
})
