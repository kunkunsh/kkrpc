/**
 * Typed RPC contract. Type-only: safe to import from the browser bundle.
 */
import type {
	Id,
	PresenceFrame,
	Question,
	Revision,
	SnapshotFrame,
	WorkbenchSnapshot
} from "./model.ts"

export interface SessionInfo {
	epoch: string
	domainVersion: number
	connectionId: string
	serverName: string
	clientLabel: string
}

export interface ServerMetrics {
	connections: number
	subscriptions: number
	snapshotPublishes: number
	coalescedSnapshots: number
	receiptHits: number
	conflicts: number
	closeReasons: Record<string, number>
}

export interface ResolveInput {
	questionId: Id
	answerId: Id
	expectedVersion: number
	requestId: string
}

export type ResolveResult =
	| { ok: true; epoch: string; revision: Revision; question: Question }
	| {
			ok: false
			code:
				| "not_found"
				| "invalid_answer"
				| "already_resolved"
				| "conflict"
				| "request_id_reused"
				| "invalid_input"
			epoch: string
			revision: Revision
			question?: Question
			message?: string
	  }

export interface CommentInput {
	itemId: Id
	text: string
	requestId: string
}

export type MutationResult =
	| { ok: true; epoch: string; revision: Revision }
	| {
			ok: false
			code: "not_found" | "invalid_input" | "limit_reached" | "request_id_reused"
			epoch: string
			revision: Revision
			message?: string
	  }

export interface WorkbenchAPI {
	system: {
		hello(input: { domainVersion: number; label?: string; sessionId: string }): Promise<SessionInfo>
		ping(): Promise<{ serverTime: string }>
		watchPresence(): AsyncIterable<PresenceFrame>
		metrics(): Promise<ServerMetrics>
	}
	workbench: {
		getSnapshot(): Promise<WorkbenchSnapshot>
		watch(): AsyncIterable<SnapshotFrame>
	}
	questions: {
		resolve(input: ResolveInput): Promise<ResolveResult>
	}
	items: {
		addComment(input: CommentInput): Promise<MutationResult>
	}
	demo: {
		runScenario(input: { requestId: string }): Promise<MutationResult>
		reset(input: { requestId: string }): Promise<MutationResult>
	}
}
