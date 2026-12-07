/**
 * Counters for the metrics panel and the e2e tests: how much preview work one change caused.
 * `markdownRenders` counts committed renders of a block's markdown (not index work).
 */
export interface PreviewStats {
	version: number
	blocksTotal: number
	/** Blocks whose source changed in the last edit (new object identity). */
	blocksChanged: number
	/** Blocks the last edit re-split. */
	blocksSplit: number
	/** Markdown blocks re-rendered by React since the previous edit. */
	rendered: number
	/** Blocks currently turned into markdown (the rest are cheap placeholders). */
	mounted: number
	indexMs: number
}

export const renderCounter = { commits: 0, mounted: 0 }

let stats: PreviewStats = {
	version: 0,
	blocksTotal: 0,
	blocksChanged: 0,
	blocksSplit: 0,
	rendered: 0,
	mounted: 0,
	indexMs: 0
}
const listeners = new Set<() => void>()

export const previewStats = {
	subscribe(listener: () => void): () => void {
		listeners.add(listener)
		return () => listeners.delete(listener)
	},
	getSnapshot: (): PreviewStats => stats,
	set(next: PreviewStats): void {
		stats = next
		for (const listener of [...listeners]) listener()
	}
}
