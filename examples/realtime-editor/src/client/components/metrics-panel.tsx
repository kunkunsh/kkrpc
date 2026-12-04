import { useSyncExternalStore } from "react"
import type { ReactNode } from "react"
import type { DocSession } from "../lib/doc-session.ts"
import { previewStats } from "../lib/preview-stats.ts"
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card.tsx"

/** Re-renders when the Y.Text length changes. Length is a primitive, so it is a safe external-store snapshot. */
function useDocLength(session: DocSession): number {
	return useSyncExternalStore(
		(listener) => {
			session.ytext.observe(listener)
			return () => session.ytext.unobserve(listener)
		},
		() => session.ytext.length
	)
}

function Cell({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
	return (
		<div className="border-border flex min-w-0 flex-col gap-0.5 rounded-md border px-3 py-2">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd data-testid={testId} className="font-mono text-base font-semibold tabular-nums">
				{children}
			</dd>
		</div>
	)
}

export function MetricsPanel({ session }: { session: DocSession }) {
	const docChars = useDocLength(session)
	const stats = useSyncExternalStore(previewStats.subscribe, previewStats.getSnapshot)
	const snap = useSyncExternalStore(session.subscribe, session.getSnapshot)
	const m = snap.metrics

	return (
		<Card data-testid="metrics">
			<CardHeader>
				<CardTitle>Metrics</CardTitle>
				<p className="text-muted-foreground text-xs">
					&ldquo;Last update&rdquo; is the size in bytes of the last CRDT update sent or received.
					Preview counts describe the last edit.
				</p>
			</CardHeader>
			<CardContent>
				<dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-6">
					<Cell label="Document characters" testId="metric-doc-chars">
						{docChars}
					</Cell>
					<Cell label="Preview blocks" testId="metric-blocks-total">
						{stats.blocksTotal}
					</Cell>
					<Cell label="Blocks changed" testId="metric-blocks-changed">
						{stats.blocksChanged}
					</Cell>
					<Cell label="Blocks re-split" testId="metric-split">
						{stats.blocksSplit}
					</Cell>
					<Cell label="Blocks rendered" testId="metric-rendered">
						{stats.rendered}
					</Cell>
					<Cell label="Blocks mounted" testId="metric-mounted">
						{stats.mounted}
					</Cell>
					<Cell label="Index time (ms)" testId="metric-index-ms">
						{stats.indexMs.toFixed(1)}
					</Cell>
					<Cell label="Last update sent (bytes)" testId="metric-last-out">
						{m.lastOut}
					</Cell>
					<Cell label="Last update received (bytes)" testId="metric-last-in">
						{m.lastIn}
					</Cell>
					<Cell label="Total sent (bytes)" testId="metric-total-out">
						{m.bytesOut}
					</Cell>
					<Cell label="Total received (bytes)" testId="metric-total-in">
						{m.bytesIn}
					</Cell>
					<Cell label="Reconnects" testId="metric-reconnects">
						{m.reconnects}
					</Cell>
				</dl>
			</CardContent>
		</Card>
	)
}
