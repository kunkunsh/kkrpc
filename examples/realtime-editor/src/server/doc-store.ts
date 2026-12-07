/**
 * Server-side documents. Each document is one Y.Doc. The server is a relay and the source of
 * "everything a late joiner needs": it applies updates, and fans every applied update out to the
 * other subscribers of that document.
 *
 * Lifetime: a room is created by `docs.watch`, `awareness.watch`, `awareness.push` or `docs.push`
 * (and for seeded ids such as `welcome`). Read-only calls (`docs.sync`, `system.watchPresence`) on
 * an unknown id never create one. A room is freed when nobody is subscribed, no awareness state is
 * left and its text is empty. A room with text stays in memory while it is in use; when
 * `LIMITS.maxDocs` is reached, the idle room (no subscribers, no awareness) that was touched
 * longest ago is evicted to make space, so abandoned text cannot lock out new documents. Rooms
 * that are in use and seeded ids are never evicted; if none can go, `too_many_docs` is thrown.
 *
 * Memory per room is bounded by `LIMITS.maxRoomBytes` (total accepted push bytes for the life of
 * the server), not by the visible text length.
 *
 * Content: every push is decoded and checked BEFORE it is applied (`isTextOnlyUpdate`). Only plain
 * string inserts (and deletions) into the root text type are accepted; anything else (another root
 * type, embeds, formatting, nested types, attributes) is refused with `invalid_update` and never
 * reaches the document, so one hostile push cannot affect other tabs.
 */
import { Awareness, removeAwarenessStates } from "y-protocols/awareness"
import * as Y from "yjs"
import { DOC_ID_PATTERN, LIMITS, SEED_WELCOME, TEXT_KEY } from "../shared/model.ts"
import { applyValidatedAwareness, AwarenessError, AwarenessMailbox } from "./awareness.ts"
import { CountHub } from "./count-hub.ts"
import { UpdateMailbox, type MailboxCounters } from "./update-mailbox.ts"

export class DocError extends Error {
	constructor(
		readonly code:
			| "invalid_doc"
			| "too_many_docs"
			| "too_large"
			| "invalid_update"
			| "doc_full"
			| "not_ready",
		message: string
	) {
		super(message)
	}
}

export interface StoreMetrics extends MailboxCounters {
	pushes: number
	pushedBytes: number
	rejectedPushes: number
	/** Idle rooms dropped to make space for a new document (`LIMITS.maxDocs`). */
	evictedRooms: number
}

let foreignRootReported = false
/** Monotonic touch order: millisecond timestamps tie, which made the eviction order arbitrary. */
let touchClock = 0

/**
 * True when every struct of a Yjs (v1) update is a plain string insert into the root text type,
 * a deleted-content placeholder, or a GC/Skip range. Deletions travel in the delete set and need
 * no check. An item whose parent is not written in the update (it is implied by its left or right
 * origin) inherits the parent of an item that passed this same check, so it is in the text too.
 * Refused: another root name, a parent given by an item id (only nested types have that), map-style
 * keys (`parentSub`), and every other content kind (embed, format, JSON, any, binary, type, doc).
 * Throws on bytes that do not decode.
 */
export function isTextOnlyUpdate(update: Uint8Array): boolean {
	for (const struct of Y.decodeUpdate(update).structs) {
		if (struct instanceof Y.GC || struct instanceof Y.Skip) continue
		if (!(struct instanceof Y.Item)) return false
		// A decoded (not integrated) item holds the root NAME, an item ID, or null here.
		const parent = struct.parent as unknown
		if (parent !== null && parent !== TEXT_KEY) return false
		if (struct.parentSub !== null) return false
		if (!(struct.content instanceof Y.ContentString || struct.content instanceof Y.ContentDeleted))
			return false
	}
	return true
}

const EMPTY_DOC = new Y.Doc()
const EMPTY_UPDATE = Y.encodeStateAsUpdate(EMPTY_DOC)
const EMPTY_STATE_VECTOR = Y.encodeStateVector(EMPTY_DOC)

class DocRoom {
	readonly doc = new Y.Doc()
	readonly text = this.doc.getText(TEXT_KEY)
	private readonly mailboxes = new Set<UpdateMailbox>()
	/** Raw bytes of every accepted push, the hard memory bound (`LIMITS.maxRoomBytes`). */
	acceptedBytes = 0
	/** Last time anything touched this room; the eviction order among idle rooms. */
	lastTouched = ++touchClock

	readonly awareness = new Awareness(this.doc)
	private readonly awarenessMailboxes = new Set<AwarenessMailbox>()
	/** The one awareness client id each connection may speak for in this document. */
	readonly bound = new Map<string, number>()
	/** Client id -> the live connection that owns it (the first one that pushed it). */
	readonly owners = new Map<number, string>()
	private readonly pushTimes = new Map<string, number[]>()

	constructor(
		private readonly counters: StoreMetrics,
		/** Tabs currently subscribed to this document. Shared with presence listeners. */
		readonly presence: CountHub,
		/** Called whenever a subscriber leaves, so the store can free an unused room. */
		private readonly onLeave: () => void
	) {
		// The server is a relay, not a participant: it has no cursor of its own.
		this.awareness.setLocalState(null)
		this.awareness.on(
			"update",
			(
				{ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
				origin: unknown
			) => {
				const ids = [...added, ...updated, ...removed]
				for (const mailbox of [...this.awarenessMailboxes]) {
					if (mailbox.connectionId !== origin) mailbox.markDirty(ids)
				}
			}
		)
		this.doc.on("update", (update: Uint8Array, origin: unknown) => {
			for (const mailbox of [...this.mailboxes]) {
				// The author already has this change; echoing it would only cost bytes.
				if (mailbox.connectionId !== origin) mailbox.push(update)
			}
		})
	}

	subscribe(connectionId: string): UpdateMailbox {
		const mailbox = new UpdateMailbox(connectionId, this.counters, (m) => {
			if (this.mailboxes.delete(m)) this.presence.change(-1)
			this.lastTouched = ++touchClock
			this.onLeave()
		})
		this.mailboxes.add(mailbox)
		this.lastTouched = ++touchClock
		this.presence.change(1)
		return mailbox
	}

	get subscribers(): number {
		return this.mailboxes.size
	}

	subscribeAwareness(connectionId: string): AwarenessMailbox {
		const mailbox = new AwarenessMailbox(connectionId, this.awareness, (m) => {
			this.awarenessMailboxes.delete(m)
			this.onLeave()
		})
		this.awarenessMailboxes.add(mailbox)
		return mailbox
	}

	/** Nobody is subscribed and no cursor is live: the room can be evicted (its text is lost). */
	get idle(): boolean {
		return this.mailboxes.size === 0 && this.awarenessMailboxes.size === 0
	}

	/** Nobody subscribed, no awareness state and no text: nothing would be lost by freeing it. */
	get unused(): boolean {
		return (
			this.mailboxes.size === 0 &&
			this.awarenessMailboxes.size === 0 &&
			this.awareness.states.size === 0 &&
			this.text.length === 0
		)
	}

	/** True when the document holds a root type other than the text (should be impossible). */
	hasForeignRootTypes(): boolean {
		for (const key of this.doc.share.keys()) if (key !== TEXT_KEY) return true
		return false
	}

	pushAwareness(bytes: Uint8Array, connectionId: string): void {
		let times = this.pushTimes.get(connectionId)
		if (!times) this.pushTimes.set(connectionId, (times = []))
		const clientId = applyValidatedAwareness(
			this.awareness,
			bytes,
			connectionId,
			this.bound.get(connectionId),
			times,
			(id) => this.owners.get(id)
		)
		this.bound.set(connectionId, clientId)
		this.owners.set(clientId, connectionId)
	}

	/** A connection left: its cursor disappears for everyone else at once (only if it owned it). */
	release(connectionId: string): void {
		const clientId = this.bound.get(connectionId)
		this.bound.delete(connectionId)
		this.pushTimes.delete(connectionId)
		if (clientId === undefined || this.owners.get(clientId) !== connectionId) return
		this.owners.delete(clientId)
		if (this.awareness.states.has(clientId)) {
			removeAwarenessStates(this.awareness, [clientId], connectionId)
			// The leaver's own mailbox is skipped by origin; everyone else gets the removal.
		}
	}

	destroyAwareness(): void {
		this.awareness.destroy()
	}
}

export class DocStore {
	private readonly rooms = new Map<string, DocRoom>()
	/** Presence counts by document id. Exists while a room exists or someone watches presence. */
	private readonly presenceHubs = new Map<string, CountHub>()
	readonly metrics: StoreMetrics = {
		frames: 0,
		merged: 0,
		bytes: 0,
		pushes: 0,
		pushedBytes: 0,
		rejectedPushes: 0,
		evictedRooms: 0
	}

	constructor(private readonly options: { seed?: Record<string, string> } = {}) {}

	get docCount(): number {
		return this.rooms.size
	}

	/** Test and tooling access. Never creates a room, except for a seeded id. */
	text(docId: string): string {
		return this.existing(docId)?.text.toString() ?? ""
	}

	private seedOf(docId: string): string {
		return this.options.seed?.[docId] ?? (docId === "welcome" ? SEED_WELCOME : "")
	}

	/** The room if it exists (or is seeded, which creates it). Validates the id. */
	private existing(docId: string): DocRoom | undefined {
		if (!DOC_ID_PATTERN.test(docId)) throw new DocError("invalid_doc", "invalid document id")
		const room = this.rooms.get(docId)
		if (room) return room
		return this.seedOf(docId) ? this.room(docId) : undefined
	}

	private hub(docId: string): CountHub {
		let hub = this.presenceHubs.get(docId)
		if (!hub) this.presenceHubs.set(docId, (hub = new CountHub()))
		return hub
	}

	private room(docId: string): DocRoom {
		if (!DOC_ID_PATTERN.test(docId)) throw new DocError("invalid_doc", "invalid document id")
		let room = this.rooms.get(docId)
		if (!room) {
			if (this.rooms.size >= LIMITS.maxDocs && !this.evictIdleRoom())
				throw new DocError("too_many_docs", "document limit reached")
			room = new DocRoom(this.metrics, this.hub(docId), () => this.freeIfUnused(docId))
			const seed = this.seedOf(docId)
			if (seed) room.text.insert(0, seed)
			this.rooms.set(docId, room)
		}
		return room
	}

	/** Drop the least recently touched idle, non-seeded room. Returns false when none qualifies. */
	private evictIdleRoom(): boolean {
		let victim: [string, DocRoom] | undefined
		for (const entry of this.rooms) {
			const [id, candidate] = entry
			if (!candidate.idle || this.seedOf(id)) continue
			if (!victim || candidate.lastTouched < victim[1].lastTouched) victim = entry
		}
		if (!victim) return false
		const [id, evicted] = victim
		this.rooms.delete(id)
		evicted.destroyAwareness()
		evicted.doc.destroy()
		this.metrics.evictedRooms++
		const hub = this.presenceHubs.get(id)
		if (hub && hub.listenerCount === 0) this.presenceHubs.delete(id)
		return true
	}

	/** Free a room nobody uses and that holds no text, and a presence hub nobody listens to. */
	private freeIfUnused(docId: string): void {
		const room = this.rooms.get(docId)
		if (room?.unused) {
			this.rooms.delete(docId)
			room.destroyAwareness()
			room.doc.destroy()
		}
		const hub = this.presenceHubs.get(docId)
		if (hub && hub.listenerCount === 0 && !this.rooms.has(docId)) this.presenceHubs.delete(docId)
	}

	/** Register a subscriber. Call this before computing a sync diff so no update falls in a gap. */
	subscribe(docId: string, connectionId: string): UpdateMailbox {
		return this.room(docId).subscribe(connectionId)
	}

	/** On an unknown id: the empty diff and the empty state vector, without creating the room. */
	sync(docId: string, stateVector: Uint8Array): { update: Uint8Array; sv: Uint8Array } {
		const room = this.existing(docId)
		try {
			if (!room) {
				Y.decodeStateVector(stateVector) // validate only
				return { update: EMPTY_UPDATE, sv: EMPTY_STATE_VECTOR }
			}
			return {
				update: Y.encodeStateAsUpdate(room.doc, stateVector),
				sv: Y.encodeStateVector(room.doc)
			}
		} catch {
			throw new DocError("invalid_update", "invalid state vector")
		}
	}

	push(docId: string, update: Uint8Array, connectionId: string): number {
		if (update.length > LIMITS.maxUpdateBytes) {
			this.metrics.rejectedPushes++
			throw new DocError("too_large", "update too large")
		}
		const room = this.room(docId)
		try {
			if (
				room.text.length > LIMITS.maxDocChars ||
				room.acceptedBytes + update.length > LIMITS.maxRoomBytes
			) {
				this.metrics.rejectedPushes++
				throw new DocError("doc_full", "document is at its size limit")
			}
			let textOnly: boolean
			try {
				textOnly = isTextOnlyUpdate(update)
			} catch {
				textOnly = false
			}
			if (!textOnly) {
				this.metrics.rejectedPushes++
				throw new DocError("invalid_update", "only plain text edits of the document are accepted")
			}
			try {
				Y.applyUpdate(room.doc, update, connectionId)
			} catch {
				this.metrics.rejectedPushes++
				throw new DocError("invalid_update", "malformed update")
			}
			room.acceptedBytes += update.length
			room.lastTouched = ++touchClock
			// Defence in depth: the check above should make this impossible. Never freeze the room.
			if (room.hasForeignRootTypes() && !foreignRootReported) {
				foreignRootReported = true
				console.error(`DocStore: document ${docId} gained a root type other than "${TEXT_KEY}"`)
			}
			this.metrics.pushes++
			this.metrics.pushedBytes += update.length
			return update.length
		} finally {
			this.freeIfUnused(docId)
		}
	}

	/**
	 * Follow the number of tabs subscribed to a document. The listener gets the current count at
	 * once (0 for an unknown id, without creating a room) and every change after that, including
	 * after `docs.watch` creates the room. Returns the unsubscribe function.
	 */
	watchPresence(docId: string, listener: (count: number) => void): () => void {
		if (!DOC_ID_PATTERN.test(docId)) throw new DocError("invalid_doc", "invalid document id")
		const hub = this.hub(docId)
		listener(hub.current)
		const unsubscribe = hub.subscribe(listener)
		return () => {
			unsubscribe()
			this.freeIfUnused(docId)
		}
	}

	subscribeAwareness(docId: string, connectionId: string): AwarenessMailbox {
		return this.room(docId).subscribeAwareness(connectionId)
	}

	pushAwareness(docId: string, bytes: Uint8Array, connectionId: string): void {
		try {
			this.room(docId).pushAwareness(bytes, connectionId)
		} catch (error) {
			if (error instanceof AwarenessError) this.metrics.rejectedPushes++
			throw error
		} finally {
			this.freeIfUnused(docId)
		}
	}

	/** Call when a connection closes, for every document it touched. */
	releaseConnection(connectionId: string): void {
		for (const [docId, room] of [...this.rooms]) {
			room.release(connectionId)
			this.freeIfUnused(docId)
		}
	}

	/** Test and tooling access: the stored awareness clock of one client, if any. */
	awarenessClock(docId: string, clientId: number): number | undefined {
		return this.rooms.get(docId)?.awareness.meta.get(clientId)?.clock
	}

	/** Tabs subscribed to one document. Never creates a room. */
	subscribers(docId: string): number {
		return this.rooms.get(docId)?.subscribers ?? 0
	}

	destroy(): void {
		for (const room of this.rooms.values()) {
			room.destroyAwareness()
			room.doc.destroy()
		}
		this.rooms.clear()
		this.presenceHubs.clear()
	}
}
