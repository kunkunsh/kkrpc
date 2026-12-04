/**
 * Pure acceptance rules for incoming authoritative snapshots.
 * Kept free of sockets and React so they can be unit-tested directly.
 */
import type { WorkbenchSnapshot } from "../shared/model.ts"

export interface SessionState {
	epoch: string
	generation: number
}

export type SnapshotDecision =
	| { accept: true; reason: "initial" | "new-epoch" | "newer-revision" }
	| {
			accept: false
			reason: "stale-generation" | "epoch-mismatch" | "duplicate" | "stale-revision"
	  }

/**
 * - Frames from a generation other than the negotiated session are dropped.
 * - A frame must carry the epoch returned by this connection's hello.
 * - Within the same epoch, only a strictly higher revision is accepted.
 * - A different epoch is accepted only because this generation negotiated it.
 */
export function decideSnapshot(
	current: WorkbenchSnapshot | undefined,
	incoming: WorkbenchSnapshot,
	session: SessionState | undefined,
	frameGeneration: number
): SnapshotDecision {
	if (!session || session.generation !== frameGeneration)
		return { accept: false, reason: "stale-generation" }
	if (incoming.epoch !== session.epoch) return { accept: false, reason: "epoch-mismatch" }
	if (!current) return { accept: true, reason: "initial" }
	if (current.epoch !== incoming.epoch) return { accept: true, reason: "new-epoch" }
	if (incoming.revision > current.revision) return { accept: true, reason: "newer-revision" }
	if (incoming.revision === current.revision) return { accept: false, reason: "duplicate" }
	return { accept: false, reason: "stale-revision" }
}

/** Client-side shape check at the wire boundary. Rejects malformed or truncated snapshots. */
export function isSnapshot(value: unknown): value is WorkbenchSnapshot {
	if (typeof value !== "object" || value === null) return false
	const s = value as Partial<WorkbenchSnapshot>
	return (
		typeof s.epoch === "string" &&
		Number.isSafeInteger(s.revision) &&
		typeof s.generatedAt === "string" &&
		Array.isArray(s.agents) &&
		Array.isArray(s.items) &&
		Array.isArray(s.questions) &&
		Array.isArray(s.comments) &&
		Array.isArray(s.activity)
	)
}
