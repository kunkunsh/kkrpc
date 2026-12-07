/**
 * Incremental markdown block index.
 *
 * A document is split into blocks by one local rule: a block is a run of non-blank lines followed by
 * its blank lines, and blank lines inside a fenced code block do not end it. Because every block
 * starts with no fence open, re-splitting from any block start gives the same blocks a full scan
 * would, as long as the re-split region also ends with no fence open. That makes incremental
 * updates exact by construction (and the fuzz test checks it).
 *
 * After an edit only the blocks around it are re-split. Unchanged blocks keep their object identity
 * and id, so a preview that memoizes on the block re-renders only what changed.
 *
 * Known fidelity limits of splitting at blank lines (each block is rendered on its own):
 * - A list item with several paragraphs renders as a list followed by separate paragraphs.
 * - Reference-style links and footnotes only resolve inside the block that defines them.
 */

export interface Block {
	/** Stable across edits for blocks whose source did not change. Use as the React key. */
	readonly id: number
	readonly source: string
}

const BLANK = /^[ \t\r]*$/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/

interface Fence {
	char: string
	length: number
}

/** True when `line` closes `fence` (same character, at least as long, nothing after it). */
function closesFence(line: string, fence: Fence): boolean {
	const match = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/.exec(line)
	return !!match && match[1][0] === fence.char && match[1].length >= fence.length
}

function opensFence(line: string): Fence | null {
	const match = FENCE_OPEN.exec(line)
	if (!match) return null
	const marker = match[1]
	// A backtick fence's info string may not contain a backtick (CommonMark).
	if (marker[0] === "`" && match[2].includes("`")) return null
	return { char: marker[0], length: marker.length }
}

export interface SplitResult {
	blocks: string[]
	/** True when the text ends inside an unclosed fence. */
	endsInFence: boolean
}

/** Split text into blocks. The blocks always concatenate back to the exact input. */
export function splitBlocks(text: string): SplitResult {
	if (text.length === 0) return { blocks: [], endsInFence: false }
	const blocks: string[] = []
	let current = ""
	let fence: Fence | null = null
	let inBlankRun = false // current block already ended its content and is collecting blank lines
	let pos = 0
	while (pos < text.length) {
		const newline = text.indexOf("\n", pos)
		const end = newline === -1 ? text.length : newline + 1
		const line = text.slice(pos, end).replace(/\n$/, "")
		const raw = text.slice(pos, end)
		pos = end

		if (fence) {
			current += raw
			if (closesFence(line, fence)) fence = null
			continue
		}
		const blank = BLANK.test(line)
		if (blank) {
			current += raw
			inBlankRun = true
			continue
		}
		// Non-blank line outside a fence.
		if (inBlankRun && current.length > 0) {
			blocks.push(current)
			current = ""
		}
		inBlankRun = false
		current += raw
		const opened = opensFence(line)
		if (opened) fence = opened
	}
	if (current.length > 0) blocks.push(current)
	return { blocks, endsInFence: fence !== null }
}

/** Blocks re-split on each side of an edit, so merges and splits across a block boundary are covered. */
const MARGIN = 1

export class BlockIndex {
	blocks: Block[] = []
	/** Number of blocks re-split by the last update (equals blocks.length after a rebuild). */
	lastSplit = 0
	/** Whether the last update fell back to splitting everything after the edit (unclosed fence). */
	lastExtended = false
	private nextId = 1

	constructor(text: string) {
		this.rebuild(text)
	}

	get text(): string {
		return this.blocks.map((b) => b.source).join("")
	}

	rebuild(text: string): void {
		this.blocks = splitBlocks(text).blocks.map((source) => ({ id: this.nextId++, source }))
		this.lastSplit = this.blocks.length
		this.lastExtended = false
	}

	/**
	 * Apply one edit: `removed` characters at `from` were replaced by `inserted` characters.
	 * `newText` is the full text after the edit.
	 */
	update(newText: string, from: number, removed: number, inserted: number): void {
		const delta = inserted - removed
		if (this.blocks.length === 0) return this.rebuild(newText)

		const starts: number[] = []
		let pos = 0
		for (const block of this.blocks) {
			starts.push(pos)
			pos += block.source.length
		}
		// Defensive: a mismatch means the index lost sync with the document, so start over.
		if (from < 0 || from + removed > pos || newText.length !== pos + delta)
			return this.rebuild(newText)

		// First block whose end is at or after `from`; last block that starts at or before the removed range end.
		let first = 0
		while (
			first < this.blocks.length - 1 &&
			starts[first] + this.blocks[first].source.length < from
		)
			first++
		let last = first
		while (last < this.blocks.length - 1 && starts[last + 1] <= from + removed) last++
		first = Math.max(0, first - MARGIN)
		last = Math.min(this.blocks.length - 1, last + MARGIN)

		const regionStart = starts[first]
		let oldRegionEnd = starts[last] + this.blocks[last].source.length
		let split = splitBlocks(newText.slice(regionStart, oldRegionEnd + delta))
		let extended = false
		// An unclosed fence would swallow the blocks after the region: re-split through the end of the document.
		if (split.endsInFence && last < this.blocks.length - 1) {
			last = this.blocks.length - 1
			oldRegionEnd = pos
			split = splitBlocks(newText.slice(regionStart))
			extended = true
		}

		const oldRegion = this.blocks.slice(first, last + 1)
		const lexed = split.blocks
		// Keep identical blocks at both ends of the region so React does not re-render them.
		let head = 0
		while (head < oldRegion.length && head < lexed.length && oldRegion[head].source === lexed[head])
			head++
		let tail = 0
		while (
			tail < oldRegion.length - head &&
			tail < lexed.length - head &&
			oldRegion[oldRegion.length - 1 - tail].source === lexed[lexed.length - 1 - tail]
		)
			tail++
		const middle = lexed
			.slice(head, lexed.length - tail)
			.map((source) => ({ id: this.nextId++, source }))
		this.blocks.splice(first + head, oldRegion.length - head - tail, ...middle)
		this.lastSplit = lexed.length
		this.lastExtended = extended
	}
}
