import { useState, useSyncExternalStore } from "react"
import type { DocSession } from "../lib/doc-session.ts"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card.tsx"

const DISMISSED_KEY = "kkrpc-editor:onboarding-dismissed"

/** Storage can be blocked (private windows, disabled site data). The page works without it. */
function readDismissed(): boolean {
	try {
		return window.localStorage.getItem(DISMISSED_KEY) === "1"
	} catch {
		return false
	}
}

function writeDismissed(value: boolean): void {
	try {
		if (value) window.localStorage.setItem(DISMISSED_KEY, "1")
		else window.localStorage.removeItem(DISMISSED_KEY)
	} catch {
		// Storage unavailable: the card simply shows again on the next visit.
	}
}

export function Onboarding({ session }: { session: DocSession }) {
	const snap = useSyncExternalStore(session.subscribe, session.getSnapshot)
	const [dismissed, setDismissed] = useState(readDismissed)
	const connected = snap.clients >= 2

	if (dismissed) {
		return (
			<div>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => {
						writeDismissed(false)
						setDismissed(false)
					}}
				>
					Show setup guide
				</Button>
			</div>
		)
	}

	return (
		<Card data-testid="onboarding">
			<CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
				<CardTitle className="flex items-center gap-2">
					Try the sync in two tabs
					{connected ? (
						<Badge variant="success">Two tabs connected</Badge>
					) : (
						<Badge variant="secondary">One tab open</Badge>
					)}
				</CardTitle>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => {
						writeDismissed(true)
						setDismissed(true)
					}}
				>
					Dismiss
				</Button>
			</CardHeader>
			<CardContent className="flex flex-col gap-3 text-sm">
				{connected ? (
					<p className="text-success">
						Success: this document is open in two tabs. Edits sync both ways.
					</p>
				) : (
					<p className="text-muted-foreground">
						Open a second tab to see sync.{" "}
						<a
							className="text-primary underline underline-offset-4"
							href={window.location.href}
							target="_blank"
							rel="noopener"
						>
							Open this document in a second tab
						</a>
					</p>
				)}
				<ol className="text-muted-foreground list-decimal space-y-1 pl-5">
					<li>Type in one tab. The other tab updates within a moment.</li>
					<li>
						Click Disconnect in one tab, type in both tabs, then click Reconnect. Both tabs
						converge.
					</li>
					<li>
						Click Load 500-page sample and watch the metrics: only the preview blocks that changed
						are rendered again.
					</li>
				</ol>
			</CardContent>
		</Card>
	)
}
