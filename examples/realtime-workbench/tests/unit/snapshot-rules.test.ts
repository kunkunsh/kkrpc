import { describe, expect, test } from "bun:test"
import { decideSnapshot, isSnapshot } from "../../src/client/snapshot-rules.ts"
import { WorkbenchStore } from "../../src/server/store.ts"

const base = () => new WorkbenchStore("epoch-a").snapshot()
const session = { epoch: "epoch-a", generation: 3 }

describe("decideSnapshot", () => {
	test("drops frames from another generation", () => {
		expect(decideSnapshot(undefined, base(), session, 2)).toEqual({
			accept: false,
			reason: "stale-generation"
		})
		expect(decideSnapshot(undefined, base(), undefined, 3)).toEqual({
			accept: false,
			reason: "stale-generation"
		})
	})

	test("requires the epoch negotiated by hello", () => {
		const other = { ...base(), epoch: "epoch-b" }
		expect(decideSnapshot(undefined, other, session, 3)).toEqual({
			accept: false,
			reason: "epoch-mismatch"
		})
	})

	test("same epoch: only higher revisions are accepted", () => {
		const current = base()
		expect(
			decideSnapshot(current, { ...current, revision: current.revision + 1 }, session, 3).accept
		).toBe(true)
		expect(decideSnapshot(current, { ...current }, session, 3)).toEqual({
			accept: false,
			reason: "duplicate"
		})
		expect(
			decideSnapshot(current, { ...current, revision: current.revision - 1 }, session, 3)
		).toEqual({
			accept: false,
			reason: "stale-revision"
		})
	})

	test("new epoch from a newly negotiated generation is accepted even with a lower revision", () => {
		const current = { ...base(), revision: 50 }
		const restarted = { ...base(), epoch: "epoch-new", revision: 1 }
		const d = decideSnapshot(current, restarted, { epoch: "epoch-new", generation: 4 }, 4)
		expect(d).toEqual({ accept: true, reason: "new-epoch" })
	})
})

describe("isSnapshot", () => {
	test("rejects truncated or malformed wire values", () => {
		expect(isSnapshot(null)).toBe(false)
		expect(isSnapshot({ epoch: "x", revision: 1 })).toBe(false)
		expect(isSnapshot(base())).toBe(true)
	})
})
