/**
 * Server-side documents. Each document is one Y.Doc. The server is a relay and the source of
 * "everything a late joiner needs": it applies updates, and fans every applied update out to the
 * other subscribers of that document.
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
}

class DocRoom {
	readonly doc = new Y.Doc()
	readonly text = this.doc.getText(TEXT_KEY)
	private readonly mailboxes = new Set<UpdateMailbox>()
	/** Tabs currently subscribed to this document. */
	readonly presence = new CountHub()

	readonly awareness = new Awareness(this.doc)
	private readonly awarenessMailboxes = new Set<AwarenessMailbox>()
	/** The one awareness client id each connection may speak for in this document. */
	readonly bound = new Map<string, number>()
	private readonly pushTimes = new Map<string, number[]>()

	constructor(private readonly counters: StoreMetrics) {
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
		})
		this.mailboxes.add(mailbox)
		this.presence.change(1)
		return mailbox
	}

	get subscribers(): number {
		return this.mailboxes.size
	}

	subscribeAwareness(connectionId: string): AwarenessMailbox {
		const mailbox = new AwarenessMailbox(connectionId, this.awareness, (m) =>
			this.awarenessMailboxes.delete(m)
		)
		this.awarenessMailboxes.add(mailbox)
		return mailbox
	}

	pushAwareness(bytes: Uint8Array, connectionId: string): void {
		let times = this.pushTimes.get(connectionId)
		if (!times) this.pushTimes.set(connectionId, (times = []))
		const clientId = applyValidatedAwareness(
			this.awareness,
			bytes,
			connectionId,
			this.bound.get(connectionId),
			times
		)
		this.bound.set(connectionId, clientId)
	}

	/** A connection left: its cursor disappears for everyone else at once. */
	release(connectionId: string): void {
		const clientId = this.bound.get(connectionId)
		this.bound.delete(connectionId)
		this.pushTimes.delete(connectionId)
		if (clientId !== undefined && this.awareness.states.has(clientId)) {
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
	readonly metrics: StoreMetrics = {
		frames: 0,
		merged: 0,
		bytes: 0,
		pushes: 0,
		pushedBytes: 0,
		rejectedPushes: 0
	}

	constructor(private readonly options: { seed?: Record<string, string> } = {}) {}

	get docCount(): number {
		return this.rooms.size
	}

	/** Test and tooling access. */
	text(docId: string): string {
		return this.room(docId).text.toString()
	}

	private room(docId: string): DocRoom {
		if (!DOC_ID_PATTERN.test(docId)) throw new DocError("invalid_doc", "invalid document id")
		let room = this.rooms.get(docId)
		if (!room) {
			if (this.rooms.size >= LIMITS.maxDocs)
				throw new DocError("too_many_docs", "document limit reached")
			room = new DocRoom(this.metrics)
			const seed = this.options.seed?.[docId] ?? (docId === "welcome" ? SEED_WELCOME : "")
			if (seed) room.text.insert(0, seed)
			this.rooms.set(docId, room)
		}
		return room
	}

	/** Register a subscriber. Call this before computing a sync diff so no update falls in a gap. */
	subscribe(docId: string, connectionId: string): UpdateMailbox {
		return this.room(docId).subscribe(connectionId)
	}

	sync(docId: string, stateVector: Uint8Array): { update: Uint8Array; sv: Uint8Array } {
		const { doc } = this.room(docId)
		let update: Uint8Array
		try {
			update = Y.encodeStateAsUpdate(doc, stateVector)
		} catch {
			throw new DocError("invalid_update", "invalid state vector")
		}
		return { update, sv: Y.encodeStateVector(doc) }
	}

	push(docId: string, update: Uint8Array, connectionId: string): number {
		const room = this.room(docId)
		if (update.length > LIMITS.maxUpdateBytes) {
			this.metrics.rejectedPushes++
			throw new DocError("too_large", "update too large")
		}
		if (room.text.length > LIMITS.maxDocChars) {
			this.metrics.rejectedPushes++
			throw new DocError("doc_full", "document is at its size limit")
		}
		try {
			Y.applyUpdate(room.doc, update, connectionId)
		} catch {
			this.metrics.rejectedPushes++
			throw new DocError("invalid_update", "malformed update")
		}
		this.metrics.pushes++
		this.metrics.pushedBytes += update.length
		return update.length
	}

	/** Live count of tabs subscribed to one document. */
	presence(docId: string): CountHub {
		return this.room(docId).presence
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
		}
	}

	/** Call when a connection closes, for every document it touched. */
	releaseConnection(connectionId: string): void {
		for (const room of this.rooms.values()) room.release(connectionId)
	}

	subscribers(docId: string): number {
		return this.room(docId).subscribers
	}

	destroy(): void {
		for (const room of this.rooms.values()) {
			room.destroyAwareness()
			room.doc.destroy()
		}
		this.rooms.clear()
	}
}
