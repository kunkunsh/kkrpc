/**
 * Transport-agnostic client store. It holds the last authoritative snapshot,
 * connection status, pending mutations and diagnostics, and exposes the
 * `subscribe` / `getSnapshot` pair that React's useSyncExternalStore expects.
 *
 * `getSnapshot()` returns the same object until something actually changes.
 */
import type { ResolveResult, ServerMetrics, SessionInfo } from "../shared/api.ts"
import type { PresenceClient, Question, WorkbenchSnapshot } from "../shared/model.ts"
import { WorkbenchConnection, type ConnectionStatus, type WireEvent } from "./connection.ts"
import { decideSnapshot, isSnapshot, type SessionState } from "./snapshot-rules.ts"

export interface PendingAnswer {
	questionId: string
	answerId: string
	requestId: string
	expectedVersion: number
	state: "sending" | "confirmed" | "unknown"
	awaitRevision?: number
}

export interface Notice {
	id: number
	tone: "info" | "warn" | "error"
	text: string
}

export interface MyActions {
	answered: number
	simulated: number
	commented: number
}

export interface ClientView {
	status: ConnectionStatus
	presence: PresenceClient[]
	myActions: MyActions
	statusDetail?: string
	snapshot?: WorkbenchSnapshot
	/** True while the last snapshot is older than the live connection could guarantee. */
	stale: boolean
	sessionLabel?: string
	connectionId?: string
	generation: number
	framesReceived: number
	framesIgnored: number
	lastFrameAt?: string
	rttMs?: number
	wire: { out: number; in: number; byType: Record<string, number> }
	recentWire: WireEvent[]
	pending: Record<string, PendingAnswer>
	notices: Notice[]
	serverMetrics?: ServerMetrics
}

export interface WorkbenchClientOptions {
	url: string
	sessionId: string
	label: string
	createSocket?: (url: string) => WebSocket
	backoffMs?: number[]
}

const RECENT_WIRE_LIMIT = 60
const NOTICE_LIMIT = 5

export class WorkbenchClient {
	private view: ClientView = {
		status: "idle",
		presence: [],
		myActions: { answered: 0, simulated: 0, commented: 0 },
		stale: false,
		generation: 0,
		framesReceived: 0,
		framesIgnored: 0,
		wire: { out: 0, in: 0, byType: {} },
		recentWire: [],
		pending: {},
		notices: []
	}
	private listeners = new Set<() => void>()
	private session: SessionState | undefined
	private noticeSeq = 0
	private readonly connection: WorkbenchConnection
	private disposed = false

	constructor(private readonly options: WorkbenchClientOptions) {
		this.connection = new WorkbenchConnection({
			url: options.url,
			sessionId: options.sessionId,
			label: options.label,
			createSocket: options.createSocket,
			backoffMs: options.backoffMs,
			events: {
				onStatus: (status, detail) => this.onStatus(status, detail),
				onSession: (info, generation) => this.onSession(info, generation),
				onFrame: (snapshot, generation) => this.onFrame(snapshot, generation),
				onWire: (event) => this.onWire(event),
				onPresence: (clients) => this.patch({ presence: clients })
			}
		})
	}

	readonly subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	readonly getSnapshot = (): ClientView => this.view

	connect(): void {
		this.connection.connect()
	}

	disconnect(): void {
		this.connection.disconnect()
	}

	dispose(): void {
		if (this.disposed) return
		this.disposed = true
		this.connection.dispose()
		this.listeners.clear()
	}

	/** Submit an answer. Resolves to the authoritative outcome; never auto-generates a new id on ambiguity. */
	async resolveQuestion(question: Question, answerId: string): Promise<void> {
		if (!this.connection.liveApi) {
			this.notice("error", "Offline: the answer was not sent.")
			return
		}
		const prior = this.view.pending[question.id]
		// Reuse the request id only for the same payload; a different answer is a new request.
		const reuse =
			prior && prior.state === "unknown" && prior.answerId === answerId ? prior : undefined
		const entry: PendingAnswer = {
			questionId: question.id,
			answerId,
			requestId: reuse?.requestId ?? newRequestId(),
			expectedVersion: question.version,
			state: "sending"
		}
		this.patch({ pending: { ...this.view.pending, [question.id]: entry } })
		try {
			const result: ResolveResult = await this.connection.resolve({
				questionId: entry.questionId,
				answerId: entry.answerId,
				expectedVersion: entry.expectedVersion,
				requestId: entry.requestId
			})
			if (result.ok) {
				this.setPending(question.id, {
					...entry,
					state: "confirmed",
					awaitRevision: result.revision
				})
				this.patch({
					myActions: { ...this.view.myActions, answered: this.view.myActions.answered + 1 }
				})
				this.notice("info", `Answer accepted at revision ${result.revision}.`)
			} else {
				this.clearPending(question.id)
				this.notice(
					result.code === "conflict" || result.code === "already_resolved" ? "warn" : "error",
					describeResolveFailure(result.code, result.question)
				)
			}
		} catch {
			// The request may or may not have been applied: report unknown, never failed.
			this.setPending(question.id, { ...entry, state: "unknown" })
			this.notice(
				"warn",
				"Delivery unknown (connection lost). Checking latest state. Press Submit to retry the same answer."
			)
			try {
				const snapshot = await this.connection.snapshot()
				this.acceptSnapshotIfCurrent(snapshot)
			} catch {
				// Still offline; the stream will deliver the state on reconnect.
			}
		}
	}

	async addComment(itemId: string, text: string): Promise<boolean> {
		if (!this.connection.liveApi) {
			this.notice("error", "Offline: comment not sent.")
			return false
		}
		try {
			const result = await this.connection.addComment({ itemId, text, requestId: newRequestId() })
			if (!result.ok) {
				this.notice(
					"error",
					`Comment not saved: ${result.code}${result.message ? ` (${result.message})` : ""}`
				)
				return false
			}
			this.patch({
				myActions: { ...this.view.myActions, commented: this.view.myActions.commented + 1 }
			})
			return true
		} catch {
			this.notice(
				"warn",
				"Comment delivery unknown (connection lost); it may have been saved. Check the thread before retrying."
			)
			return false
		}
	}

	async runScenario(): Promise<void> {
		await this.simpleMutation(
			() => this.connection.runScenario(newRequestId()),
			"Simulator advanced one step.",
			"simulated"
		)
	}

	async reset(): Promise<void> {
		await this.simpleMutation(
			() => this.connection.reset(newRequestId()),
			"Demo reset: everyone now sees the seed state.",
			"reset"
		)
	}

	async refreshMetrics(): Promise<void> {
		try {
			this.patch({ serverMetrics: await this.connection.metrics() })
		} catch {
			this.notice("warn", "Server metrics unavailable while offline.")
		}
	}

	async measureRtt(): Promise<void> {
		try {
			this.patch({ rttMs: Math.round(await this.connection.measureRtt()) })
		} catch {
			// Offline: keep the last measured value.
		}
	}

	dismissNotice(id: number): void {
		this.patch({ notices: this.view.notices.filter((n) => n.id !== id) })
	}

	// ---- connection events ----------------------------------------------------

	private onStatus(status: ConnectionStatus, detail?: string): void {
		const stale = status !== "online"
		this.patch({
			status,
			statusDetail: detail,
			stale,
			generation: this.connection.currentGeneration
		})
		if (status === "online") void this.measureRtt()
		if (status === "incompatible")
			this.notice("error", `Incompatible server: ${detail ?? "version mismatch"}`)
	}

	private onSession(info: SessionInfo, generation: number): void {
		const previousEpoch = this.session?.epoch ?? this.view.snapshot?.epoch
		this.session = { epoch: info.epoch, generation }
		if (previousEpoch && previousEpoch !== info.epoch) {
			// New epoch means the server restarted or reset: pending answers from the old epoch cannot resolve.
			this.patch({ pending: {} })
			this.notice(
				"warn",
				"Server epoch changed (restart). Previous pending answers were discarded."
			)
		}
		this.patch({ sessionLabel: info.clientLabel, connectionId: info.connectionId, generation })
	}

	private onFrame(snapshot: WorkbenchSnapshot, generation: number): void {
		if (!isSnapshot(snapshot)) {
			this.patch({ framesIgnored: this.view.framesIgnored + 1 })
			return
		}
		this.acceptSnapshot(snapshot, generation)
	}

	private acceptSnapshotIfCurrent(snapshot: WorkbenchSnapshot): void {
		if (!isSnapshot(snapshot)) return
		this.acceptSnapshot(snapshot, this.connection.currentGeneration)
	}

	private acceptSnapshot(snapshot: WorkbenchSnapshot, generation: number): void {
		const decision = decideSnapshot(this.view.snapshot, snapshot, this.session, generation)
		if (!decision.accept) {
			this.patch({ framesIgnored: this.view.framesIgnored + 1 })
			return
		}
		const pending = { ...this.view.pending }
		const notices: string[] = []
		for (const [questionId, entry] of Object.entries(pending)) {
			const question = snapshot.questions.find((q) => q.id === questionId)
			if (question?.status === "resolved") {
				if (entry.state !== "sending" && question.answerId !== entry.answerId) {
					notices.push(`Another client answered first: "${question.answerId}".`)
				}
				delete pending[questionId]
			} else if (
				entry.state === "confirmed" &&
				entry.awaitRevision !== undefined &&
				snapshot.revision >= entry.awaitRevision
			) {
				delete pending[questionId]
			}
		}
		for (const text of notices) this.notice("warn", text)
		this.patch({
			snapshot,
			stale: this.view.status !== "online",
			framesReceived: this.view.framesReceived + 1,
			lastFrameAt: new Date().toISOString(),
			pending
		})
	}

	private onWire(event: WireEvent): void {
		const byType = {
			...this.view.wire.byType,
			[event.type]: (this.view.wire.byType[event.type] ?? 0) + 1
		}
		const recentWire = [...this.view.recentWire, event].slice(-RECENT_WIRE_LIMIT)
		this.patch({
			wire: {
				out: this.view.wire.out + (event.direction === "out" ? 1 : 0),
				in: this.view.wire.in + (event.direction === "in" ? 1 : 0),
				byType
			},
			recentWire
		})
	}

	// ---- helpers ---------------------------------------------------------------

	private async simpleMutation(
		run: () => Promise<{ ok: boolean; code?: string; message?: string }>,
		successText: string,
		kind: "simulated" | "reset"
	): Promise<void> {
		try {
			const result = await run()
			if (result.ok && kind === "simulated")
				this.patch({
					myActions: { ...this.view.myActions, simulated: this.view.myActions.simulated + 1 }
				})
			this.notice(
				result.ok ? "info" : "warn",
				result.ok
					? successText
					: `Not applied: ${result.code}${result.message ? ` (${result.message})` : ""}`
			)
		} catch {
			this.notice("error", "Offline: not sent.")
		}
	}

	private setPending(questionId: string, entry: PendingAnswer): void {
		this.patch({ pending: { ...this.view.pending, [questionId]: entry } })
	}

	private clearPending(questionId: string): void {
		const pending = { ...this.view.pending }
		delete pending[questionId]
		this.patch({ pending })
	}

	private notice(tone: Notice["tone"], text: string): void {
		const id = ++this.noticeSeq
		this.patch({ notices: [...this.view.notices, { id, tone, text }].slice(-NOTICE_LIMIT) })
	}

	private patch(partial: Partial<ClientView>): void {
		this.view = { ...this.view, ...partial }
		for (const listener of [...this.listeners]) listener()
	}
}

export function describeResolveFailure(code: string, question?: Question): string {
	switch (code) {
		case "already_resolved":
			return question?.status === "resolved"
				? `Already answered by ${question.resolvedBy}: "${question.answerId}". Your choice was not applied.`
				: "Already answered by another client."
		case "conflict":
			return "The question changed before your answer arrived. The latest state is shown."
		case "invalid_answer":
			return "That option is no longer valid."
		case "not_found":
			return "This question no longer exists (the demo may have been reset)."
		case "request_id_reused":
			return "Internal request id reuse rejected."
		default:
			return `Answer not applied: ${code}`
	}
}

export function newRequestId(): string {
	const bytes = new Uint8Array(12)
	crypto.getRandomValues(bytes)
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}
