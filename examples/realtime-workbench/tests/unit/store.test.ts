import { describe, expect, test } from "bun:test"
import { WorkbenchStore } from "../../src/server/store.ts"
import { LIMITS } from "../../src/shared/model.ts"

const FIXED = "2026-01-01T00:00:00.000Z"
const alice = { sessionId: "session-alice-1", label: "Alice" }
const bob = { sessionId: "session-bob-001", label: "Bob" }

function newStore() {
	return new WorkbenchStore("epoch-test", () => FIXED)
}

function pendingQuestion(store: WorkbenchStore) {
	const q = store.snapshot().questions.find((x) => x.status === "pending")
	if (!q) throw new Error("no pending question")
	return q
}

describe("WorkbenchStore resolve", () => {
	test("accepts one answer, bumps revision once, appends exactly one decision", () => {
		const store = newStore()
		const q = pendingQuestion(store)
		const before = store.snapshot().revision
		const result = store.resolve(
			{
				questionId: q.id,
				answerId: "sqlite",
				expectedVersion: q.version,
				requestId: "req-00000001"
			},
			alice
		)
		expect(result.ok).toBe(true)
		expect(store.snapshot().revision).toBe(before + 1)
		const decisions = store.snapshot().activity.filter((a) => a.kind === "decision")
		expect(decisions.length).toBe(1)
	})

	test("concurrent different answers at the same version: exactly one commit, loser gets already_resolved", () => {
		const store = newStore()
		const q = pendingQuestion(store)
		const a = store.resolve(
			{
				questionId: q.id,
				answerId: "sqlite",
				expectedVersion: q.version,
				requestId: "req-alice-01"
			},
			alice
		)
		const b = store.resolve(
			{
				questionId: q.id,
				answerId: "postgres",
				expectedVersion: q.version,
				requestId: "req-bob-0001"
			},
			bob
		)
		expect(a.ok).toBe(true)
		expect(b.ok).toBe(false)
		if (!b.ok) expect(b.code).toBe("already_resolved")
		expect(store.snapshot().activity.filter((x) => x.kind === "decision").length).toBe(1)
		expect(store.metrics.conflicts).toBe(1)
	})

	test("stale expectedVersion returns conflict without a commit", () => {
		const store = newStore()
		const q = pendingQuestion(store)
		const rev = store.snapshot().revision
		const r = store.resolve(
			{
				questionId: q.id,
				answerId: "sqlite",
				expectedVersion: q.version + 5,
				requestId: "req-version1"
			},
			alice
		)
		expect(r.ok).toBe(false)
		if (!r.ok) expect(r.code).toBe("conflict")
		expect(store.snapshot().revision).toBe(rev)
	})

	test("unknown option is invalid_answer and does not commit", () => {
		const store = newStore()
		const q = pendingQuestion(store)
		const rev = store.snapshot().revision
		const r = store.resolve(
			{
				questionId: q.id,
				answerId: "mysql",
				expectedVersion: q.version,
				requestId: "req-badoption"
			},
			alice
		)
		expect(r.ok).toBe(false)
		if (!r.ok) expect(r.code).toBe("invalid_answer")
		expect(store.snapshot().revision).toBe(rev)
	})

	test("malformed input is rejected before any state is touched", () => {
		const store = newStore()
		const rev = store.snapshot().revision
		const r = store.resolve(
			{ questionId: "../etc", answerId: "x", expectedVersion: 1, requestId: "short" },
			alice
		)
		expect(r.ok).toBe(false)
		if (!r.ok) expect(r.code).toBe("invalid_input")
		expect(store.snapshot().revision).toBe(rev)
	})
})

describe("idempotency receipts", () => {
	test("identical replay returns the stored result and does not commit again", () => {
		const store = newStore()
		const q = pendingQuestion(store)
		const input = {
			questionId: q.id,
			answerId: "sqlite",
			expectedVersion: q.version,
			requestId: "req-replay-01"
		}
		const first = store.resolve(input, alice)
		const rev = store.snapshot().revision
		const second = store.resolve(input, alice)
		expect(second).toEqual(first)
		expect(store.snapshot().revision).toBe(rev)
		expect(store.metrics.receiptHits).toBe(1)
	})

	test("same requestId with a different payload is rejected", () => {
		const store = newStore()
		const q = pendingQuestion(store)
		store.resolve(
			{
				questionId: q.id,
				answerId: "sqlite",
				expectedVersion: q.version,
				requestId: "req-reuse-01"
			},
			alice
		)
		const r = store.resolve(
			{
				questionId: q.id,
				answerId: "postgres",
				expectedVersion: q.version,
				requestId: "req-reuse-01"
			},
			alice
		)
		expect(r.ok).toBe(false)
		if (!r.ok) expect(r.code).toBe("request_id_reused")
	})

	test("receipts are scoped by session: another session with the same requestId is not a replay", () => {
		const store = newStore()
		const q = pendingQuestion(store)
		store.resolve(
			{
				questionId: q.id,
				answerId: "sqlite",
				expectedVersion: q.version,
				requestId: "req-scoped-01"
			},
			alice
		)
		const r = store.resolve(
			{
				questionId: q.id,
				answerId: "sqlite",
				expectedVersion: q.version,
				requestId: "req-scoped-01"
			},
			bob
		)
		expect(r.ok).toBe(false)
		if (!r.ok) expect(r.code).toBe("already_resolved")
	})
})

describe("comments", () => {
	test("persists once per request and rejects oversize UTF-8 text", () => {
		const store = newStore()
		const itemId = store.snapshot().items[0].id
		const ok = store.addComment({ itemId, text: "hello", requestId: "req-comment-1" }, alice)
		expect(ok.ok).toBe(true)
		expect(store.snapshot().comments.length).toBe(1)
		const big = "é".repeat(Math.ceil((LIMITS.maxCommentBytes + 2) / 2))
		const r = store.addComment({ itemId, text: big, requestId: "req-comment-2" }, alice)
		expect(r.ok).toBe(false)
		expect(store.snapshot().comments.length).toBe(1)
	})

	test("refuses comments beyond the bound", () => {
		const store = newStore()
		const itemId = store.snapshot().items[0].id
		for (let i = 0; i < LIMITS.maxComments; i++) {
			store.addComment(
				{ itemId, text: `c${i}`, requestId: `req-bulk-${String(i).padStart(4, "0")}` },
				alice
			)
		}
		const r = store.addComment(
			{ itemId, text: "one too many", requestId: "req-bulk-overflow" },
			alice
		)
		expect(r.ok).toBe(false)
		if (!r.ok) expect(r.code).toBe("limit_reached")
		expect(store.snapshot().comments.length).toBe(LIMITS.maxComments)
	})
})

describe("simulator and reset", () => {
	test("scenario steps advance Beta, ask once at 60%, complete at 100%", () => {
		const store = newStore()
		const steps: number[] = []
		for (let i = 0; i < 3; i++) {
			const r = store.runScenario({ requestId: `req-step-${i}-xx` }, alice)
			expect(r.ok).toBe(true)
			steps.push(store.snapshot().agents.find((a) => a.id === "agent-beta")!.progress)
		}
		expect(steps).toEqual([60, 80, 100])
		const finished = store.runScenario({ requestId: "req-step-after" }, alice)
		expect(finished.ok).toBe(false)
		const asks = store.snapshot().questions.filter((q) => q.itemId === "item-102")
		expect(asks.length).toBe(1)
		expect(store.snapshot().agents.find((a) => a.id === "agent-beta")!.status).toBe("done")
	})

	test("reset keeps the epoch, increases revision, and issues fresh question ids", () => {
		const store = newStore()
		const oldQ = pendingQuestion(store)
		const rev = store.snapshot().revision
		const r = store.reset({ requestId: "req-reset-001" }, alice)
		expect(r.ok).toBe(true)
		expect(store.snapshot().epoch).toBe("epoch-test")
		expect(store.snapshot().revision).toBe(rev + 1)
		expect(pendingQuestion(store).id).not.toBe(oldQ.id)
		const stale = store.resolve(
			{
				questionId: oldQ.id,
				answerId: "sqlite",
				expectedVersion: oldQ.version,
				requestId: "req-stale-001"
			},
			alice
		)
		expect(stale.ok).toBe(false)
		if (!stale.ok) expect(stale.code).toBe("not_found")
	})
})
