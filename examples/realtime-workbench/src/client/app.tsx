import { Activity, Circle, Network, Users, X } from "lucide-react"
import { useEffect, useState, useSyncExternalStore } from "react"
import type { Question, WorkbenchSnapshot } from "../shared/model.ts"
import { Explainer } from "./components/explainer.tsx"
import { Onboarding } from "./components/onboarding.tsx"
import { Badge } from "./components/ui/badge.tsx"
import { cn } from "./lib/utils.ts"
import { ActivityPanel, InspectorPanel, ItemsPanel, QuestionsPanel } from "./panels.tsx"
import { getIdentity, rpcUrl } from "./session.ts"
import { WorkbenchClient, type ClientView } from "./workbench-client.ts"

const noopSubscribe = () => () => {}
const EMPTY_VIEW: ClientView = {
	status: "idle",
	presence: [],
	myActions: { answered: 0, simulated: 0, commented: 0 },
	stale: true,
	generation: 0,
	framesReceived: 0,
	framesIgnored: 0,
	wire: { out: 0, in: 0, byType: {} },
	recentWire: [],
	pending: {},
	notices: []
}
const getEmptyView = () => EMPTY_VIEW

/** One client per mounted page. Cleanup closes the socket; StrictMode double-mount is safe. */
function useWorkbenchClient(): WorkbenchClient | undefined {
	const [client, setClient] = useState<WorkbenchClient>()
	useEffect(() => {
		const identity = getIdentity()
		const next = new WorkbenchClient({ url: rpcUrl(), ...identity })
		next.connect()
		setClient(next)
		return () => next.dispose()
	}, [])
	return client
}

export function App() {
	const client = useWorkbenchClient()
	const view = useSyncExternalStore(
		client?.subscribe ?? noopSubscribe,
		client?.getSnapshot ?? getEmptyView
	)
	const [selectedItemId, setSelectedItemId] = useState<string>()
	const snapshot: WorkbenchSnapshot | undefined = view.snapshot

	if (!client) return <div className="text-muted-foreground p-10 text-sm">Starting…</div>

	const pendingQuestions =
		snapshot?.questions.filter((q): q is Question => q.status === "pending") ?? []
	const itemId = selectedItemId ?? snapshot?.items[0]?.id
	const selectedItem = snapshot?.items.find((i) => i.id === itemId)

	return (
		<div className="bg-background min-h-screen">
			<header className="border-border bg-background/90 sticky top-0 z-10 border-b backdrop-blur">
				<div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3">
					<div className="flex items-center gap-2 font-semibold">
						<Network className="text-primary size-4" aria-hidden="true" />
						kkrpc <span className="text-muted-foreground font-normal">Realtime Workbench</span>
					</div>
					<Badge
						variant={
							view.status === "online"
								? "success"
								: view.status === "reconnecting"
									? "warning"
									: "secondary"
						}
						data-status={view.status}
					>
						<Circle
							className={cn(
								"size-2 fill-current",
								view.status === "online" ? "text-success" : "text-muted-foreground"
							)}
							aria-hidden="true"
						/>
						<span aria-live="polite">{statusLabel(view.status)}</span>
					</Badge>
					<div
						className="text-muted-foreground flex items-center gap-1.5 text-sm"
						title={view.presence.map((p) => p.label).join(", ")}
					>
						<Users className="size-4" aria-hidden="true" />
						<span data-testid="client-count">{view.presence.length}</span> connected
					</div>
					<a href="#about" className="text-primary text-sm underline-offset-4 hover:underline">
						How it works
					</a>
					<div className="text-muted-foreground ml-auto flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs">
						<span title="server epoch">epoch {snapshot?.epoch ?? "—"}</span>
						<span title="canonical revision">rev {snapshot?.revision ?? "—"}</span>
						<span title="this tab">you: {view.sessionLabel ?? "…"}</span>
					</div>
				</div>
			</header>

			<div className="mx-auto max-w-7xl space-y-3 px-4 pt-3">
				{view.notices.map((n) => (
					<div
						key={n.id}
						role="status"
						className={cn(
							"border-border bg-card flex items-start justify-between gap-3 rounded-lg border px-4 py-2.5 text-sm",
							n.tone === "error" && "border-l-destructive border-l-4",
							n.tone === "warn" && "border-l-warning border-l-4",
							n.tone === "info" && "border-l-primary border-l-4"
						)}
					>
						<span>{n.text}</span>
						<button
							aria-label="Dismiss"
							className="text-muted-foreground hover:text-foreground"
							onClick={() => client.dismissNotice(n.id)}
						>
							<X className="size-4" />
						</button>
					</div>
				))}
			</div>

			<main className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4 px-4 py-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(300px,1fr)]">
				<div className="flex min-w-0 flex-col gap-4">
					<Onboarding client={client} view={view} />
					<QuestionsPanel
						client={client}
						view={view}
						questions={pendingQuestions}
						snapshot={snapshot}
					/>
					<ItemsPanel
						client={client}
						snapshot={snapshot}
						items={snapshot?.items ?? []}
						selectedId={itemId}
						onSelect={setSelectedItemId}
						selectedItem={selectedItem}
					/>
				</div>
				<aside className="flex min-w-0 flex-col gap-4">
					<ActivityPanel snapshot={snapshot} />
					<InspectorPanel client={client} view={view} />
				</aside>
			</main>
			<div className="mx-auto max-w-7xl px-4 pb-4">
				<Explainer />
			</div>
			<footer className="text-muted-foreground mx-auto flex max-w-7xl items-center gap-2 px-4 pb-6 text-xs">
				<Activity className="size-3.5" aria-hidden="true" />
				Every change is a server-committed revision, delivered over kkrpc streaming RPC.
			</footer>
		</div>
	)
}

function statusLabel(status: ClientView["status"]): string {
	switch (status) {
		case "online":
			return "Connected"
		case "connecting":
			return "Connecting"
		case "syncing":
			return "Syncing"
		case "reconnecting":
			return "Reconnecting"
		case "offline":
			return "Offline (intentional)"
		case "incompatible":
			return "Incompatible server"
		case "error":
			return "Error"
		case "disposed":
			return "Closed"
		default:
			return "Idle"
	}
}
