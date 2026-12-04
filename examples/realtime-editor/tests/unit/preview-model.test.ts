import { describe, expect, test } from "bun:test"
import * as Y from "yjs"
import { splitBlocks } from "../../src/client/lib/block-index.ts"
import { deltaToRange, PreviewModel } from "../../src/client/lib/preview-model.ts"

describe("deltaToRange", () => {
	test("insert", () => {
		expect(deltaToRange([{ retain: 3 }, { insert: "xy" }])).toEqual({
			from: 3,
			removed: 0,
			inserted: 2
		})
	})

	test("delete", () => {
		expect(deltaToRange([{ retain: 2 }, { delete: 3 }])).toEqual({
			from: 2,
			removed: 3,
			inserted: 0
		})
	})

	test("replace", () => {
		expect(deltaToRange([{ retain: 1 }, { delete: 2 }, { insert: "abcd" }])).toEqual({
			from: 1,
			removed: 2,
			inserted: 4
		})
	})

	test("retain only is no change", () => {
		expect(deltaToRange([{ retain: 5 }])).toBeNull()
		expect(deltaToRange([])).toBeNull()
	})

	test("two disjoint changes produce one range that spans both", () => {
		// Insert "X" at 1, then delete the two characters at old offsets 5..7.
		expect(deltaToRange([{ retain: 1 }, { insert: "X" }, { retain: 4 }, { delete: 2 }])).toEqual({
			from: 1,
			removed: 6,
			inserted: 5
		})
	})
})

function rng(seed: number) {
	let s = seed >>> 0
	return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32
}

const FRAGMENTS = [
	"# H\n",
	"\n",
	"\n\n",
	"text ",
	"```\n",
	"```\n",
	"- item\n",
	"| a |\n",
	"x",
	"é",
	"> q\n",
	"\r\n",
	"`"
]

describe("PreviewModel stays equal to the text under random local and remote edits", () => {
	test("2000 edits", () => {
		const local = new Y.Doc()
		const remote = new Y.Doc()
		const ytext = local.getText("md")
		const rtext = remote.getText("md")
		const model = new PreviewModel(ytext)
		const rand = rng(7)
		const pick = () => FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)]!
		const sync = () => {
			Y.applyUpdate(remote, Y.encodeStateAsUpdate(local, Y.encodeStateVector(remote)))
			Y.applyUpdate(local, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(local)))
		}
		const check = () => {
			const text = ytext.toString()
			const blocks = model.getSnapshot().blocks
			expect(blocks.map((b) => b.source).join("")).toBe(text)
			expect(blocks.map((b) => b.source)).toEqual(splitBlocks(text).blocks)
		}
		for (let step = 0; step < 2000; step++) {
			const target = rand() < 0.5 ? ytext : rtext
			const len = target.length
			const from = Math.floor(rand() * (len + 1))
			const removed = rand() < 0.3 ? Math.min(len - from, Math.floor(rand() * 10)) : 0
			if (removed > 0) target.delete(from, removed)
			if (rand() < 0.8) target.insert(from, pick())
			if (target === rtext) sync()
			check()
		}
		model.destroy()
	})
})
