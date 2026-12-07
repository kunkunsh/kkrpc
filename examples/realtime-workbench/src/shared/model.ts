/**
 * Serializable domain model shared by server and browser.
 * JSON-only values: no functions, Maps, Sets, class instances or Dates.
 */

export const DOMAIN_VERSION = 1

export const LIMITS = {
	maxSubscribers: 20,
	maxItems: 100,
	maxQuestions: 100,
	maxComments: 200,
	maxActivity: 100,
	maxCommentBytes: 2 * 1024,
	maxInboundPayloadBytes: 256 * 1024,
	receiptTtlMs: 10 * 60 * 1000,
	maxReceipts: 1000
} as const

export type Id = string
export type Revision = number
export type AgentStatus = "idle" | "running" | "waiting" | "done"
export type ItemStatus = "queued" | "running" | "waiting" | "done"

export interface Agent {
	id: Id
	name: string
	status: AgentStatus
	progress: number
}

export interface Item {
	id: Id
	agentId: Id
	title: string
	status: ItemStatus
	version: number
}

export interface QuestionOption {
	id: Id
	label: string
}

export interface QuestionBase {
	id: Id
	itemId: Id
	prompt: string
	options: QuestionOption[]
	version: number
	createdAt: string
}

export type Question =
	| (QuestionBase & { status: "pending" })
	| (QuestionBase & {
			status: "resolved"
			answerId: Id
			resolvedAt: string
			resolvedBy: string
	  })

export interface Comment {
	id: Id
	itemId: Id
	author: string
	text: string
	createdAt: string
}

export interface Activity {
	id: Id
	revision: Revision
	kind: "question" | "decision" | "comment" | "progress" | "reset"
	itemId?: Id
	label: string
	at: string
}

export interface WorkbenchSnapshot {
	epoch: string
	revision: Revision
	generatedAt: string
	agents: Agent[]
	items: Item[]
	questions: Question[]
	comments: Comment[]
	activity: Activity[]
}

export interface SnapshotFrame {
	type: "snapshot"
	snapshot: WorkbenchSnapshot
}

export interface PresenceClient {
	connectionId: string
	label: string
}

export interface PresenceFrame {
	type: "presence"
	clients: PresenceClient[]
	at: string
}
