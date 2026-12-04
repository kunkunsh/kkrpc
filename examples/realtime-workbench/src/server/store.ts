/**
 * Server-owned authoritative state. One instance per server process.
 *
 * Every mutation is a synchronous, await-free critical section: validate, check
 * idempotency receipts, build a new immutable snapshot, install it, then notify
 * listeners. Rejected or replayed requests never change the revision.
 */
import type { MutationResult, ResolveInput, ResolveResult } from "../shared/api.ts"
import {
	DOMAIN_VERSION,
	LIMITS,
	type Activity,
	type Agent,
	type Comment,
	type Item,
	type Question,
	type WorkbenchSnapshot
} from "../shared/model.ts"

export interface Actor {
	sessionId: string
	label: string
}

export interface StoreMetrics {
	snapshotPublishes: number
	receiptHits: number
	conflicts: number
}

type Receipt = { payload: string; result: unknown; at: number }
type CommitListener = (snapshot: WorkbenchSnapshot) => void

const encoder = new TextEncoder()

export function createEpoch(): string {
	return `epoch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export class WorkbenchStore {
	private snap: WorkbenchSnapshot
	private seq = 0
	private receipts = new Map<string, Receipt>()
	private listeners = new Set<CommitListener>()
	readonly metrics: StoreMetrics = { snapshotPublishes: 0, receiptHits: 0, conflicts: 0 }

	constructor(
		private readonly epoch: string = createEpoch(),
		private readonly now: () => string = () => new Date().toISOString()
	) {
		this.snap = this.buildSeed(this.now())
	}

	/** Current immutable snapshot. Safe to share by reference. */
	snapshot(): WorkbenchSnapshot {
		return this.snap
	}

	/** Register a commit listener. Returns an unsubscribe function. */
	onCommit(listener: CommitListener): () => void {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	resolve(input: ResolveInput, actor: Actor): ResolveResult {
		const check = validateResolve(input)
		if (check) return this.failResolve("invalid_input", check)
		const payload = JSON.stringify([input.questionId, input.answerId, input.expectedVersion])
		const replay = this.lookupReceipt<ResolveResult>("resolve", actor, input.requestId, payload)
		if (replay) return replay.result
		if (replay === null) return this.failResolve("request_id_reused")

		const question = this.snap.questions.find((q) => q.id === input.questionId)
		if (!question) return this.failResolve("not_found")
		if (question.status === "resolved") {
			this.metrics.conflicts++
			return { ...this.base(), ok: false, code: "already_resolved", question }
		}
		if (question.version !== input.expectedVersion) {
			this.metrics.conflicts++
			return { ...this.base(), ok: false, code: "conflict", question }
		}
		const option = question.options.find((o) => o.id === input.answerId)
		if (!option) return { ...this.base(), ok: false, code: "invalid_answer", question }

		const at = this.now()
		const resolved: Question = {
			...question,
			version: question.version + 1,
			status: "resolved",
			answerId: option.id,
			resolvedAt: at,
			resolvedBy: actor.label
		}
		const agents = this.snap.agents.map((a) =>
			a.id === this.itemAgent(question.itemId) ? { ...a, status: "running" as const } : a
		)
		const items = this.snap.items.map((i) =>
			i.id === question.itemId ? { ...i, status: "running" as const, version: i.version + 1 } : i
		)
		this.install(
			{
				agents,
				items,
				questions: this.snap.questions.map((q) => (q.id === resolved.id ? resolved : q))
			},
			{
				kind: "decision",
				itemId: question.itemId,
				label: `${actor.label} chose "${option.label}" for: ${question.prompt}`
			},
			at
		)
		const result: ResolveResult = {
			ok: true,
			epoch: this.epoch,
			revision: this.snap.revision,
			question: resolved
		}
		this.storeReceipt("resolve", actor, input.requestId, payload, result)
		return result
	}

	addComment(
		input: { itemId: string; text: string; requestId: string },
		actor: Actor
	): MutationResult {
		const check = validateComment(input)
		if (check) return this.failMutation("invalid_input", check)
		const payload = JSON.stringify([input.itemId, input.text])
		const replay = this.lookupReceipt<MutationResult>("addComment", actor, input.requestId, payload)
		if (replay) return replay.result
		if (replay === null) return this.failMutation("request_id_reused")
		if (!this.snap.items.some((i) => i.id === input.itemId)) return this.failMutation("not_found")
		if (this.snap.comments.length >= LIMITS.maxComments) return this.failMutation("limit_reached")

		const at = this.now()
		const comment: Comment = {
			id: this.nextId("c"),
			itemId: input.itemId,
			author: actor.label,
			text: input.text,
			createdAt: at
		}
		this.install(
			{ comments: [...this.snap.comments, comment] },
			{ kind: "comment", itemId: input.itemId, label: `${actor.label} commented` },
			at
		)
		const result: MutationResult = { ok: true, epoch: this.epoch, revision: this.snap.revision }
		this.storeReceipt("addComment", actor, input.requestId, payload, result)
		return result
	}

	/**
	 * Deterministic simulator step: Beta's progress advances by 20. At 60 it asks
	 * a question once; at 100 it completes. One step is one committed revision.
	 */
	runScenario(input: { requestId: string }, actor: Actor): MutationResult {
		if (typeof input.requestId !== "string" || input.requestId.length < 8)
			return this.failMutation("invalid_input", "requestId too short")
		const payload = "step"
		const replay = this.lookupReceipt<MutationResult>(
			"runScenario",
			actor,
			input.requestId,
			payload
		)
		if (replay) return replay.result
		if (replay === null) return this.failMutation("request_id_reused")

		const at = this.now()
		const beta = this.snap.agents.find((a) => a.id === "agent-beta")
		if (!beta || beta.status === "done")
			return this.failMutation("invalid_input", "scenario finished")
		const progress = Math.min(100, beta.progress + 20)
		const done = progress >= 100
		const agents = this.snap.agents.map((a) =>
			a.id === beta.id ? { ...a, progress, status: done ? ("done" as const) : a.status } : a
		)
		const items = this.snap.items.map((i) =>
			i.id === "item-102"
				? { ...i, status: done ? ("done" as const) : i.status, version: i.version + 1 }
				: i
		)
		let questions = this.snap.questions
		let label = `Beta progress ${progress}%`
		const askAlready = questions.some((q) => q.itemId === "item-102")
		if (progress >= 60 && !askAlready && !done) {
			const q: Question = {
				id: this.nextId("q"),
				itemId: "item-102",
				prompt: "Ship the frontend build to staging?",
				options: [
					{ id: "yes", label: "Yes, ship it" },
					{ id: "no", label: "Not yet" }
				],
				version: 1,
				createdAt: at,
				status: "pending"
			}
			questions = [...questions, q].slice(-LIMITS.maxQuestions)
			label += " and asked a question"
		}
		this.install({ agents, items, questions }, { kind: "progress", itemId: "item-102", label }, at)
		const result: MutationResult = { ok: true, epoch: this.epoch, revision: this.snap.revision }
		this.storeReceipt("runScenario", actor, input.requestId, payload, result)
		return result
	}

	/**
	 * Demo reset: same epoch, revision keeps increasing, and every entity gets a
	 * fresh ID so a stale pending request cannot resolve a replacement question.
	 */
	reset(input: { requestId: string }, actor: Actor): MutationResult {
		if (typeof input.requestId !== "string" || input.requestId.length < 8)
			return this.failMutation("invalid_input", "requestId too short")
		const payload = "reset"
		const replay = this.lookupReceipt<MutationResult>("reset", actor, input.requestId, payload)
		if (replay) return replay.result
		if (replay === null) return this.failMutation("request_id_reused")

		const at = this.now()
		const seed = this.buildSeed(at)
		this.install(
			{ agents: seed.agents, items: seed.items, questions: seed.questions, comments: [] },
			{ kind: "reset", label: `${actor.label} reset the demo` },
			at
		)
		const result: MutationResult = { ok: true, epoch: this.epoch, revision: this.snap.revision }
		this.storeReceipt("reset", actor, input.requestId, payload, result)
		return result
	}

	// ---- internals -------------------------------------------------------

	private buildSeed(at: string): WorkbenchSnapshot {
		const q = this.nextId("q")
		const agents: Agent[] = [
			{ id: "agent-alpha", name: "Alpha", status: "waiting", progress: 25 },
			{ id: "agent-beta", name: "Beta", status: "running", progress: 40 }
		]
		const items: Item[] = [
			{
				id: "item-101",
				agentId: "agent-alpha",
				title: "Choose database engine",
				status: "waiting",
				version: 1
			},
			{
				id: "item-102",
				agentId: "agent-beta",
				title: "Build frontend",
				status: "running",
				version: 1
			}
		]
		const questions: Question[] = [
			{
				id: q,
				itemId: "item-101",
				prompt: "Which database should the service use?",
				options: [
					{ id: "sqlite", label: "SQLite" },
					{ id: "postgres", label: "Postgres" }
				],
				version: 1,
				createdAt: at,
				status: "pending"
			}
		]
		const activity: Activity[] = [
			{
				id: this.nextId("a"),
				revision: 1,
				kind: "question",
				itemId: "item-101",
				label: "Alpha asked for a database choice",
				at
			}
		]
		return {
			epoch: this.epoch,
			revision: 1,
			generatedAt: at,
			agents,
			items,
			questions,
			comments: [],
			activity
		}
	}

	private install(
		patch: Partial<Pick<WorkbenchSnapshot, "agents" | "items" | "questions" | "comments">>,
		entry: { kind: Activity["kind"]; itemId?: string; label: string },
		at: string
	): void {
		const revision = this.snap.revision + 1
		const activity: Activity = {
			id: this.nextId("a"),
			revision,
			kind: entry.kind,
			label: entry.label,
			at,
			...(entry.itemId ? { itemId: entry.itemId } : {})
		}
		const next: WorkbenchSnapshot = {
			epoch: this.epoch,
			revision,
			generatedAt: at,
			agents: patch.agents ?? this.snap.agents,
			items: patch.items ?? this.snap.items,
			questions: patch.questions ?? this.snap.questions,
			comments: patch.comments ?? this.snap.comments,
			activity: [...this.snap.activity, activity].slice(-LIMITS.maxActivity)
		}
		this.snap = next
		this.metrics.snapshotPublishes++
		for (const listener of [...this.listeners]) listener(next)
	}

	private itemAgent(itemId: string): string | undefined {
		return this.snap.items.find((i) => i.id === itemId)?.agentId
	}

	private nextId(prefix: string): string {
		this.seq++
		return `${prefix}-${this.seq}`
	}

	private base() {
		return { epoch: this.epoch, revision: this.snap.revision }
	}

	private failResolve(
		code: Extract<ResolveResult, { ok: false }>["code"],
		message?: string
	): Extract<ResolveResult, { ok: false }> {
		return { ok: false, code, message, ...this.base() }
	}

	private failMutation(
		code: Extract<MutationResult, { ok: false }>["code"],
		message?: string
	): Extract<MutationResult, { ok: false }> {
		return { ok: false, code, message, ...this.base() }
	}

	/** Returns the stored result on identical replay, null on request-id reuse, undefined when new. */
	private lookupReceipt<T>(method: string, actor: Actor, requestId: string, payload: string) {
		this.pruneReceipts()
		const entry = this.receipts.get(receiptKey(method, actor, requestId, this.epoch))
		if (!entry) return undefined
		if (entry.payload !== payload) return null
		this.metrics.receiptHits++
		return { result: entry.result as T }
	}

	private storeReceipt(
		method: string,
		actor: Actor,
		requestId: string,
		payload: string,
		result: unknown
	): void {
		const key = receiptKey(method, actor, requestId, this.epoch)
		this.receipts.delete(key)
		this.receipts.set(key, { payload, result, at: Date.now() })
		while (this.receipts.size > LIMITS.maxReceipts) {
			const oldest = this.receipts.keys().next().value
			if (oldest === undefined) break
			this.receipts.delete(oldest)
		}
	}

	private pruneReceipts(): void {
		const cutoff = Date.now() - LIMITS.receiptTtlMs
		for (const [key, entry] of this.receipts) {
			if (entry.at < cutoff) this.receipts.delete(key)
		}
	}

	/** Exposed for diagnostics and tests only. */
	get receiptCount(): number {
		return this.receipts.size
	}

	get domainVersion(): number {
		return DOMAIN_VERSION
	}
}

function receiptKey(method: string, actor: Actor, requestId: string, epoch: string): string {
	return `${epoch}|${actor.sessionId}|${method}|${requestId}`
}

function validateResolve(input: ResolveInput): string | undefined {
	if (!isShortId(input?.questionId)) return "questionId"
	if (!isShortId(input?.answerId)) return "answerId"
	if (!Number.isSafeInteger(input?.expectedVersion) || input.expectedVersion < 1)
		return "expectedVersion"
	if (!isRequestId(input?.requestId)) return "requestId"
	return undefined
}

function validateComment(input: {
	itemId: string
	text: string
	requestId: string
}): string | undefined {
	if (!isShortId(input?.itemId)) return "itemId"
	if (typeof input.text !== "string" || input.text.trim().length === 0) return "text is empty"
	if (encoder.encode(input.text).byteLength > LIMITS.maxCommentBytes) return "text too large"
	if (!isRequestId(input.requestId)) return "requestId"
	return undefined
}

function isShortId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value)
}

function isRequestId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value)
}
