/**
 * Live markdown preview. Subscribes to a PreviewModel (incremental block index) and renders one
 * memoized MarkdownBlock per block, keyed by the block's stable id.
 */
import { useEffect, useRef, useSyncExternalStore } from "react"
import type { PreviewModel } from "../lib/preview-model.ts"
import { previewStats, renderCounter } from "../lib/preview-stats.ts"
import { MarkdownBlock } from "./markdown-block.tsx"

export function Preview({ model }: { model: PreviewModel }) {
	const state = useSyncExternalStore(model.subscribe, model.getSnapshot)
	const lastCommits = useRef(renderCounter.commits)

	// Child effects ran first, so the counter already includes this commit's block renders.
	useEffect(() => {
		const rendered = renderCounter.commits - lastCommits.current
		lastCommits.current = renderCounter.commits
		previewStats.set({
			version: state.version,
			blocksTotal: state.blocks.length,
			blocksChanged: state.blocksChanged,
			blocksSplit: state.blocksSplit,
			rendered,
			mounted: renderCounter.mounted,
			indexMs: state.indexMs
		})
	}, [state])

	return (
		<div data-testid="preview" className="preview prose-preview">
			{state.blocks.map((block) => (
				<MarkdownBlock key={block.id} block={block} />
			))}
		</div>
	)
}
