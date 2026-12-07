import { describe, expect, test } from "bun:test"
import { BlockIndex, splitBlocks } from "../../src/client/lib/block-index.ts"

// Ported from the prototype fuzz (same fragments, same seeds, same step count).
function rng(seed: number) {
	let s = seed >>> 0
	return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32
}

const FRAGMENTS = [
	"# Heading\n",
	"## Sub heading\n",
	"Plain paragraph text.\n",
	"Another line\n",
	"\n",
	"\n\n",
	"   \n",
	"```\n",
	"```ts\n",
	"````\n",
	"~~~\n",
	"~~~~\n",
	"``` x`y\n",
	"- item\n",
	"- [ ] task\n",
	"1. first\n",
	"2. second\n",
	"> quote\n",
	"    indented code\n",
	"---\n",
	"===\n",
	"Title\n=====\n",
	"| a | b |\n|---|---|\n| 1 | 2 |\n",
	"<div>\n",
	"</div>\n",
	"[ref]: http://example.com\n",
	"![img](x.png)\n",
	"text with **bold** and `code`\n",
	"\t",
	"\r",
	"\r\n",
	"  ",
	"#",
	"-",
	">",
	"`",
	"*",
	"x",
	" ",
	"\n",
	"é",
	"日本語\n"
]
const pick = (rand: () => number) => FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)]!

describe("BlockIndex incremental split", () => {
	test("600 seeds x 80 random edits equal a full split after every edit", () => {
		const failures: string[] = []
		let edits = 0
		for (let seed = 1; seed <= 600; seed++) {
			const rand = rng(seed)
			let text = ""
			const parts = 5 + Math.floor(rand() * 80)
			for (let i = 0; i < parts; i++) text += pick(rand)
			const index = new BlockIndex(text)
			for (let step = 0; step < 80; step++) {
				const from = Math.floor(rand() * (text.length + 1))
				const removed = rand() < 0.4 ? Math.min(text.length - from, Math.floor(rand() * 14)) : 0
				const insertion = rand() < 0.85 ? pick(rand) : ""
				const next = text.slice(0, from) + insertion + text.slice(from + removed)
				index.update(next, from, removed, insertion.length)
				text = next
				edits++
				const expected = splitBlocks(text).blocks
				const actual = index.blocks.map((b) => b.source)
				if (actual.join("") !== text)
					failures.push(`seed ${seed} step ${step}: blocks do not concatenate to text`)
				const same = expected.length === actual.length && expected.every((s, i) => s === actual[i])
				if (!same && failures.length < 5)
					failures.push(`seed ${seed} step ${step}: differs from full split`)
			}
		}
		expect(edits).toBe(600 * 80)
		expect(failures).toEqual([])
	})

	test("empty text has no blocks", () => {
		expect(splitBlocks("")).toEqual({ blocks: [], endsInFence: false })
		expect(new BlockIndex("").blocks).toEqual([])
	})

	test("text without a trailing newline keeps its last block", () => {
		expect(splitBlocks("a\nb").blocks).toEqual(["a\nb"])
		expect(splitBlocks("a\n\nb").blocks).toEqual(["a\n\n", "b"])
	})

	test("CRLF input splits on blank lines and concatenates back", () => {
		const text = "a\r\n\r\nb\r\n"
		const index = new BlockIndex(text)
		expect(index.blocks.map((b) => b.source)).toEqual(["a\r\n\r\n", "b\r\n"])
		expect(index.text).toBe(text)
	})

	test("an unclosed fence is reported and the update re-splits to the end", () => {
		// Four blocks: the re-split region (edited block plus one block of margin) stops before the last one.
		const index = new BlockIndex("a\n\nb\n\nc\n\nd\n")
		expect(index.blocks.map((b) => b.source)).toEqual(["a\n\n", "b\n\n", "c\n\n", "d\n"])
		// Opening a fence at the start of block "b" swallows "c" and "d" as well.
		const next = "a\n\n```\nb\n\nc\n\nd\n"
		index.update(next, 3, 0, 4)
		expect(index.lastExtended).toBe(true)
		expect(splitBlocks(next).endsInFence).toBe(true)
		expect(index.blocks.map((b) => b.source)).toEqual(splitBlocks(next).blocks)
	})

	test("an edit that removes a blank line merges two blocks", () => {
		const index = new BlockIndex("a\n\nb\n")
		expect(index.blocks.length).toBe(2)
		index.update("ab\n", 1, 2, 0)
		expect(index.blocks.map((b) => b.source)).toEqual(["ab\n"])
	})

	test("an edit that adds a blank line splits one block", () => {
		const index = new BlockIndex("a\nb\n")
		expect(index.blocks.length).toBe(1)
		index.update("a\n\nb\n", 2, 0, 1)
		expect(index.blocks.map((b) => b.source)).toEqual(["a\n\n", "b\n"])
	})

	test("an edit inside block N keeps the object identity of blocks outside N-1..N+1", () => {
		const source = Array.from({ length: 10 }, (_, i) => `p${i}\n\n`).join("")
		const index = new BlockIndex(source)
		const before = [...index.blocks]
		const starts: number[] = []
		let pos = 0
		for (const b of before) {
			starts.push(pos)
			pos += b.source.length
		}
		const n = 5
		index.update(
			source.slice(0, starts[n] + 1) + "x" + source.slice(starts[n] + 1),
			starts[n] + 1,
			0,
			1
		)
		expect(index.blocks.length).toBe(10)
		for (let i = 0; i < 10; i++) {
			if (Math.abs(i - n) <= 1) continue
			expect(index.blocks[i]).toBe(before[i]!)
		}
		expect(index.blocks[n]!.source).toBe("px5\n\n")
	})
})
