/**
 * Keeps a BlockIndex in step with a Y.Text, applying each change incrementally.
 *
 * `Y.Text` reports changes as a delta (retain / insert / delete). Any single transaction, local or
 * remote, is reduced to ONE replaced range: from the first change to the end of the last one.
 * BlockIndex re-splits only the blocks around that range and keeps the identity of the rest.
 */
import type * as Y from "yjs"
import { BlockIndex, type Block } from "./block-index.ts"

export interface PreviewChange {
	version: number
	blocks: readonly Block[]
	/** Blocks the last change created (new object identity). 0 for a change that touched nothing visible. */
	blocksChanged: number
	/** Blocks re-split by the last change: the work the index did, not the work React did. */
	blocksSplit: number
	/** Ms spent updating the index for the last change. */
	indexMs: number
}

/** Reduce a Y.Text delta to the replaced range, or null when nothing changed. */
export function deltaToRange(
	delta: ReadonlyArray<{ retain?: number; insert?: unknown; delete?: number }>
): { from: number; removed: number; inserted: number } | null {
	let oldPos = 0
	let newPos = 0
	let from = -1
	let oldEnd = 0
	let newEnd = 0
	for (const op of delta) {
		if (op.retain !== undefined) {
			oldPos += op.retain
			newPos += op.retain
		} else if (op.delete !== undefined) {
			if (from < 0) from = oldPos
			oldPos += op.delete
			oldEnd = oldPos
			newEnd = newPos
		} else if (typeof op.insert === "string") {
			if (from < 0) from = newPos
			newPos += op.insert.length
			oldEnd = oldPos
			newEnd = newPos
		}
	}
	if (from < 0) return null
	return { from, removed: oldEnd - from, inserted: newEnd - from }
}

export class PreviewModel {
	private readonly index: BlockIndex
	private state: PreviewChange
	private readonly listeners = new Set<() => void>()
	private readonly observer: (event: Y.YTextEvent) => void

	constructor(private readonly ytext: Y.Text) {
		this.index = new BlockIndex(ytext.toString())
		this.state = {
			version: 0,
			blocks: [...this.index.blocks],
			blocksChanged: this.index.blocks.length,
			blocksSplit: this.index.lastSplit,
			indexMs: 0
		}
		this.observer = (event) => this.onChange(event)
		ytext.observe(this.observer)
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	getSnapshot = (): PreviewChange => this.state

	destroy(): void {
		this.ytext.unobserve(this.observer)
		this.listeners.clear()
	}

	private onChange(event: Y.YTextEvent): void {
		const range = deltaToRange(event.delta)
		if (!range) return
		const started = performance.now()
		const before = new Set(this.index.blocks)
		this.index.update(this.ytext.toString(), range.from, range.removed, range.inserted)
		const blocks = [...this.index.blocks]
		let changed = 0
		for (const block of blocks) if (!before.has(block)) changed++
		this.state = {
			version: this.state.version + 1,
			blocks,
			blocksChanged: changed,
			blocksSplit: this.index.lastSplit,
			indexMs: performance.now() - started
		}
		for (const listener of [...this.listeners]) listener()
	}
}
