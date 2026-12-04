import { useSyncExternalStore } from "react"
import { sampleDocument } from "../../shared/model.ts"
import type { ConnectionStatus, DocSession } from "../lib/doc-session.ts"
import { Collaborators } from "./collaborators.tsx"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"

type BadgeVariant = "default" | "secondary" | "outline" | "success" | "warning" | "destructive"

function statusVariant(status: ConnectionStatus): BadgeVariant {
	if (status === "online") return "success"
	if (status === "offline" || status === "incompatible") return "destructive"
	if (status === "connecting" || status === "syncing" || status === "reconnecting") return "warning"
	return "secondary"
}

export function Header({ session, docId }: { session: DocSession; docId: string }) {
	const snap = useSyncExternalStore(session.subscribe, session.getSnapshot)
	const offline = snap.status === "offline"

	const toggleConnection = () => {
		if (offline) session.connect()
		else session.disconnect()
	}

	// Insert through the Y.Doc directly: the same path as typing, so the push and the metrics follow.
	const loadSample = () => {
		session.ydoc.transact(() => session.ytext.insert(session.ytext.length, sampleDocument(500)))
	}

	return (
		<header className="border-border flex flex-wrap items-center gap-x-3 gap-y-2 border-b pb-3">
			<h1 className="text-base font-semibold">kkrpc realtime editor</h1>
			<Badge data-testid="status" variant={statusVariant(snap.status)}>
				{snap.status}
			</Badge>
			<span className="text-muted-foreground flex items-center gap-1 text-sm">
				<span data-testid="clients" className="text-foreground font-mono font-semibold">
					{snap.clients}
				</span>
				<span>clients</span>
			</span>
			<span className="text-muted-foreground text-sm">
				doc <code className="text-foreground font-mono">{docId}</code>
			</span>
			<div className="flex flex-wrap gap-2 sm:ml-auto">
				<Button
					data-testid="toggle-connection"
					variant="outline"
					size="sm"
					onClick={toggleConnection}
				>
					{offline ? "Reconnect" : "Disconnect"}
				</Button>
				<Button data-testid="load-sample" variant="outline" size="sm" onClick={loadSample}>
					Load 500-page sample
				</Button>
				<Button asChild variant="outline" size="sm">
					<a href={window.location.href} target="_blank" rel="noopener">
						Open second tab
					</a>
				</Button>
			</div>
			<Collaborators session={session} />
			{snap.blocked !== null && (
				<div
					data-testid="sync-blocked"
					role="alert"
					className="border-destructive/40 bg-destructive/10 text-destructive w-full rounded-md border px-3 py-2 text-sm"
				>
					<span className="font-semibold">Not synced.</span> The server refused a change from this
					tab, so your edits here stay local and are not sent; edits from other tabs still arrive.
					Reloading the page discards this tab's unsent edits and loads the shared document again.{" "}
					<span className="break-all opacity-80">{snap.blocked}</span>
				</div>
			)}
		</header>
	)
}
