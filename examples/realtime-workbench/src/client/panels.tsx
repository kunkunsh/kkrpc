import {
	Activity as ActivityIcon,
	Gauge,
	Play,
	Plug,
	Power,
	RefreshCw,
	RotateCcw
} from "lucide-react"
import { useState } from "react"
import type { Item, Question, WorkbenchSnapshot } from "../shared/model.ts"
import { Badge } from "./components/ui/badge.tsx"
import { Button } from "./components/ui/button.tsx"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./components/ui/card.tsx"
import { RadioGroup, RadioGroupItem } from "./components/ui/radio-group.tsx"
import { Separator } from "./components/ui/separator.tsx"
import { Textarea } from "./components/ui/textarea.tsx"
import { cn } from "./lib/utils.ts"
import type { ClientView, WorkbenchClient } from "./workbench-client.ts"

const ITEM_STATUS_LABEL: Record<Item["status"], string> = {
	queued: "Queued",
	running: "Running",
	waiting: "Waiting for input",
	done: "Done"
}

const ITEM_STATUS_VARIANT: Record<Item["status"], "secondary" | "warning" | "success" | "outline"> =
	{
		queued: "outline",
		running: "secondary",
		waiting: "warning",
		done: "success"
	}

function time(iso: string | undefined): string {
	if (!iso) return "—"
	const d = new Date(iso)
	return Number.isNaN(d.getTime()) ? "—" : d.toLocaleTimeString([], { hour12: false })
}

export function QuestionsPanel(props: {
	client: WorkbenchClient
	view: ClientView
	questions: Question[]
	snapshot: WorkbenchSnapshot | undefined
}) {
	const { client, view, questions, snapshot } = props
	const [drafts, setDrafts] = useState<Record<string, string>>({})
	const online = view.status === "online"
	const resolved = (snapshot?.questions ?? [])
		.filter((q) => q.status === "resolved")
		.slice(-3)
		.reverse()

	return (
		<Card>
			<CardHeader>
				<CardTitle>Inbox · {questions.length} pending</CardTitle>
				<CardDescription>
					Answers are committed on the server; the first valid answer wins.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				{questions.length === 0 && (
					<p className="text-muted-foreground text-sm">
						No pending questions. Press “Advance simulator” in the inspector.
					</p>
				)}
				{questions.map((q) => {
					const entry = view.pending[q.id]
					const busy = entry?.state === "sending" || entry?.state === "confirmed"
					const selected = drafts[q.id]
					const canSubmit = online && !!selected && !busy
					return (
						<article
							key={q.id}
							aria-label={`Question: ${q.prompt}`}
							className="border-border bg-muted/40 rounded-lg border p-4"
						>
							<div className="mb-2 flex items-center justify-between gap-2">
								<span className="text-muted-foreground font-mono text-xs">{q.itemId}</span>
								<span className="text-muted-foreground text-xs">since {time(q.createdAt)}</span>
							</div>
							<p className="mb-3 font-medium">{q.prompt}</p>
							<RadioGroup
								aria-label="Choose an answer"
								value={selected ?? ""}
								onValueChange={(value) => setDrafts((d) => ({ ...d, [q.id]: value }))}
								disabled={!online || busy}
							>
								{q.options.map((o) => (
									<RadioGroupItem key={o.id} value={o.id}>
										{o.label}
									</RadioGroupItem>
								))}
							</RadioGroup>
							<div className="mt-3 flex flex-wrap items-center gap-2">
								<Button
									disabled={!canSubmit}
									onClick={() => selected && void client.resolveQuestion(q, selected)}
								>
									{busy ? "Sending…" : "Submit answer"}
								</Button>
								{entry?.state === "unknown" && (
									<Button
										variant="outline"
										onClick={() => void client.resolveQuestion(q, entry.answerId)}
									>
										<RefreshCw /> Retry same answer
									</Button>
								)}
								{!online && (
									<span className="text-muted-foreground text-xs">
										Offline: answers are disabled.
									</span>
								)}
							</div>
							{entry?.state === "unknown" && (
								<p className="text-warning mt-2 text-sm">
									Delivery unknown. Checking latest state before any retry.
								</p>
							)}
							{entry?.state === "confirmed" && (
								<p className="text-muted-foreground mt-2 text-sm">
									Accepted at revision {entry.awaitRevision}; waiting for the stream to confirm.
								</p>
							)}
						</article>
					)
				})}

				{resolved.length > 0 && (
					<>
						<Separator />
						<h3 className="text-muted-foreground text-xs font-medium uppercase tracking-wide">
							Recently answered
						</h3>
						<ul className="space-y-1.5 text-sm">
							{resolved.map((q) => (
								<li key={q.id}>
									<span className="font-medium">{q.prompt}</span>
									{q.status === "resolved" && (
										<span className="text-muted-foreground">
											{" "}
											→ {q.options.find((o) => o.id === q.answerId)?.label ?? q.answerId} by{" "}
											{q.resolvedBy} at {time(q.resolvedAt)}
										</span>
									)}
								</li>
							))}
						</ul>
					</>
				)}
			</CardContent>
		</Card>
	)
}

export function ItemsPanel(props: {
	client: WorkbenchClient
	snapshot: WorkbenchSnapshot | undefined
	items: Item[]
	selectedId: string | undefined
	onSelect: (id: string) => void
	selectedItem: Item | undefined
}) {
	const { client, snapshot, items, selectedId, onSelect, selectedItem } = props
	const [draft, setDraft] = useState("")
	const [sending, setSending] = useState(false)
	const comments = snapshot?.comments.filter((c) => c.itemId === selectedId) ?? []
	const agents = new Map((snapshot?.agents ?? []).map((a) => [a.id, a]))

	const submit = async () => {
		if (!selectedId || draft.trim().length === 0) return
		const text = draft.trim()
		setSending(true)
		const ok = await client.addComment(selectedId, text)
		setSending(false)
		// Clear only if the user has not started typing something else meanwhile.
		if (ok) setDraft((current) => (current.trim() === text ? "" : current))
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Items</CardTitle>
				<CardDescription>Shared across every connected client.</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				<ul className="grid gap-2" role="listbox" aria-label="Items">
					{items.map((item) => (
						<li key={item.id}>
							<button
								role="option"
								aria-selected={item.id === selectedId}
								onClick={() => onSelect(item.id)}
								className={cn(
									"border-border bg-card hover:bg-accent flex min-h-11 w-full cursor-pointer flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors md:min-h-9",
									item.id === selectedId && "border-primary ring-primary ring-1"
								)}
							>
								<span className="font-medium">{item.title}</span>
								<Badge variant={ITEM_STATUS_VARIANT[item.status]}>
									{ITEM_STATUS_LABEL[item.status]}
								</Badge>
								<span className="text-muted-foreground w-full text-xs">
									{agents.get(item.agentId)?.name ?? item.agentId} · v{item.version}
								</span>
							</button>
						</li>
					))}
				</ul>

				{selectedItem && (
					<div className="space-y-3">
						<Separator />
						<h3 className="text-sm font-medium">{selectedItem.title}</h3>
						{comments.length === 0 && (
							<p className="text-muted-foreground text-sm">No comments yet.</p>
						)}
						<ul className="space-y-2">
							{comments.map((c) => (
								<li key={c.id} className="border-border bg-muted/40 rounded-md border p-3 text-sm">
									<div className="text-muted-foreground mb-1 flex justify-between text-xs">
										<span className="text-foreground font-medium">{c.author}</span>
										<span>{time(c.createdAt)}</span>
									</div>
									<p className="whitespace-pre-wrap break-words">{c.text}</p>
								</li>
							))}
						</ul>
						<label className="grid gap-2 text-sm">
							<span className="text-muted-foreground">
								Add a comment (kept locally until saved)
							</span>
							<Textarea
								value={draft}
								maxLength={2048}
								rows={3}
								onChange={(e) => setDraft(e.target.value)}
							/>
						</label>
						<Button
							variant="outline"
							disabled={sending || draft.trim().length === 0}
							onClick={() => void submit()}
						>
							{sending ? "Saving…" : "Add comment"}
						</Button>
					</div>
				)}
			</CardContent>
		</Card>
	)
}

export function ActivityPanel({ snapshot }: { snapshot: WorkbenchSnapshot | undefined }) {
	const entries = [...(snapshot?.activity ?? [])].reverse().slice(0, 30)
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<ActivityIcon className="size-4" /> Activity
				</CardTitle>
				<CardDescription>Server-committed changes only, newest first.</CardDescription>
			</CardHeader>
			<CardContent>
				<ol className="max-h-80 space-y-2 overflow-auto text-sm">
					{entries.map((a) => (
						<li key={a.id} className="border-border flex gap-2 border-b pb-2 last:border-0">
							<span className="text-muted-foreground w-10 shrink-0 font-mono text-xs">
								r{a.revision}
							</span>
							<div className="min-w-0">
								<Badge variant={a.kind === "decision" ? "success" : "secondary"} className="mb-0.5">
									{a.kind}
								</Badge>
								<div className="break-words">{a.label}</div>
							</div>
						</li>
					))}
				</ol>
			</CardContent>
		</Card>
	)
}

export function InspectorPanel({ client, view }: { client: WorkbenchClient; view: ClientView }) {
	const [open, setOpen] = useState(false)
	const online = view.status === "online"
	const byType = Object.entries(view.wire.byType).sort((a, b) => b[1] - a[1])
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Plug className="size-4" /> Connection & inspector
				</CardTitle>
			</CardHeader>
			<CardContent className="space-y-4">
				<dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
					<dt className="text-muted-foreground">Status</dt>
					<dd>
						{view.status}
						{view.statusDetail ? (
							<span className="text-muted-foreground"> ({view.statusDetail})</span>
						) : null}
					</dd>
					<dt className="text-muted-foreground">Generation</dt>
					<dd className="font-mono">{view.generation}</dd>
					<dt className="text-muted-foreground">Snapshot</dt>
					<dd>{view.stale ? "stale (last known)" : "live"}</dd>
					<dt className="text-muted-foreground">Frames</dt>
					<dd>
						{view.framesReceived} accepted · {view.framesIgnored} ignored
					</dd>
					<dt className="text-muted-foreground">Last frame</dt>
					<dd className="font-mono">{time(view.lastFrameAt)}</dd>
					<dt className="text-muted-foreground">RTT</dt>
					<dd>{view.rttMs !== undefined ? `${view.rttMs} ms (measured ping)` : "—"}</dd>
					<dt className="text-muted-foreground">Wire</dt>
					<dd>
						{view.wire.out} out · {view.wire.in} in{" "}
						<span className="text-muted-foreground">(estimated JSON size, not TLS bytes)</span>
					</dd>
				</dl>

				<div className="flex flex-wrap gap-2">
					<Button
						variant="outline"
						size="sm"
						disabled={!online}
						onClick={() => client.disconnect()}
					>
						<Power /> Disconnect this client
					</Button>
					<Button variant="outline" size="sm" disabled={online} onClick={() => client.connect()}>
						<RefreshCw /> Reconnect
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={!online}
						onClick={() => void client.runScenario()}
					>
						<Play /> Advance simulator
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={!online}
						onClick={() => void client.reset()}
					>
						<RotateCcw /> Reset demo
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={!online}
						onClick={() => void client.refreshMetrics()}
					>
						<Gauge /> Server metrics
					</Button>
				</div>
				{view.status === "offline" && (
					<p className="text-muted-foreground text-sm">
						Intentional offline: this tab stays disconnected until you press Reconnect.
					</p>
				)}

				{view.serverMetrics && (
					<dl className="border-border bg-muted/40 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 rounded-md border p-3 text-sm">
						<dt className="text-muted-foreground">Connections</dt>
						<dd>{view.serverMetrics.connections}</dd>
						<dt className="text-muted-foreground">Subscriptions</dt>
						<dd>{view.serverMetrics.subscriptions}</dd>
						<dt className="text-muted-foreground">Publishes</dt>
						<dd>{view.serverMetrics.snapshotPublishes}</dd>
						<dt className="text-muted-foreground">Coalesced</dt>
						<dd>{view.serverMetrics.coalescedSnapshots}</dd>
						<dt className="text-muted-foreground">Receipt hits</dt>
						<dd>{view.serverMetrics.receiptHits}</dd>
						<dt className="text-muted-foreground">Conflicts</dt>
						<dd>{view.serverMetrics.conflicts}</dd>
					</dl>
				)}

				<Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
					{open ? "Hide" : "Show"} RPC frames ({view.recentWire.length})
				</Button>
				{open && (
					<div className="space-y-2">
						<div className="flex flex-wrap gap-1.5">
							{byType.map(([type, count]) => (
								<Badge key={type} variant="outline">
									{type}: {count}
								</Badge>
							))}
						</div>
						<ol className="max-h-64 space-y-1 overflow-auto font-mono text-xs">
							{[...view.recentWire]
								.reverse()
								.slice(0, 25)
								.map((w, i) => (
									<li key={i} className="border-border flex gap-2 border-b py-0.5">
										<span className={w.direction === "out" ? "text-primary" : "text-success"}>
											{w.direction === "out" ? "→" : "←"}
										</span>
										<span>{w.type}</span>
										<span className="text-muted-foreground ml-auto">{w.size} ch</span>
									</li>
								))}
						</ol>
					</div>
				)}
				<p className="text-muted-foreground text-xs">
					To test convergence, open this URL in a second browser context or on another device that
					can reach this server.
				</p>
			</CardContent>
		</Card>
	)
}
