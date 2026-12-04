/**
 * One preview block. Rendering is what costs time on a big document, so each block:
 *  - is memoized on the block object, which BlockIndex keeps stable for unchanged blocks;
 *  - stays a cheap placeholder until it is near the viewport (IntersectionObserver);
 *  - uses react-markdown without raw HTML, with sanitized URLs and no remote images.
 *
 * The content comes from other people's edits, so safety is not optional: HTML is shown as text,
 * `javascript:` links are dropped, links open in a new tab with `noopener`, images are never fetched.
 */
import { memo, useEffect, useRef, useState } from "react"
import ReactMarkdown, { defaultUrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"
import type { Block } from "../lib/block-index.ts"
import { renderCounter } from "../lib/preview-stats.ts"

const remarkPlugins = [remarkGfm]

const components = {
	a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
		<a href={href} target="_blank" rel="noopener noreferrer nofollow">
			{children}
		</a>
	),
	// Never fetch an image another user pointed at: it would leak this reader's IP address.
	img: ({ alt, src }: { alt?: string; src?: string }) => (
		<span className="bg-muted text-muted-foreground rounded px-1 text-xs" title={src}>
			[image: {alt || "no description"}]
		</span>
	)
}

/** Rough height before rendering, so the scrollbar does not jump wildly. */
function estimateHeight(source: string): number {
	const lines = source.split("\n").length
	return Math.max(28, lines * 24)
}

export const MarkdownBlock = memo(function MarkdownBlock({ block }: { block: Block }) {
	const ref = useRef<HTMLDivElement>(null)
	const [visible, setVisible] = useState(false)

	useEffect(() => {
		if (visible) return
		const el = ref.current
		if (!el) return
		if (typeof IntersectionObserver === "undefined") {
			setVisible(true)
			return
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) {
					setVisible(true)
					observer.disconnect()
				}
			},
			{ rootMargin: "800px 0px" }
		)
		observer.observe(el)
		return () => observer.disconnect()
	}, [visible])

	// Count committed markdown renders (effects, not render bodies, so StrictMode does not double count).
	useEffect(() => {
		if (visible) renderCounter.commits++
	}, [visible, block.source])
	useEffect(() => {
		if (!visible) return
		renderCounter.mounted++
		return () => {
			renderCounter.mounted--
		}
	}, [visible])

	return (
		<div
			ref={ref}
			data-block-id={block.id}
			data-rendered={visible ? "true" : "false"}
			className="preview-block"
			style={visible ? undefined : { minHeight: estimateHeight(block.source) }}
		>
			{visible ? (
				<ReactMarkdown
					remarkPlugins={remarkPlugins}
					urlTransform={defaultUrlTransform}
					components={components}
				>
					{block.source}
				</ReactMarkdown>
			) : null}
		</div>
	)
})
