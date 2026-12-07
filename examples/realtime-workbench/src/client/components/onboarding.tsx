import { CheckCircle2, Circle, ExternalLink, X } from "lucide-react"
import { useState } from "react"
import type { ClientView, WorkbenchClient } from "../workbench-client.ts"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card.tsx"

const DISMISS_KEY = "kkrpc-workbench:onboarding-dismissed"

function readDismissed(): boolean {
	try {
		return window.localStorage.getItem(DISMISS_KEY) === "1"
	} catch {
		return false
	}
}

function writeDismissed(value: boolean): void {
	try {
		if (value) window.localStorage.setItem(DISMISS_KEY, "1")
		else window.localStorage.removeItem(DISMISS_KEY)
	} catch {
		// Storage blocked: the guide simply reappears on reload.
	}
}

/**
 * Getting-started guide. Every step completes from real state, not from clicks
 * on the guide itself: connection, presence count, this tab's answer, this tab's
 * simulator step.
 */
export function Onboarding({ client, view }: { client: WorkbenchClient; view: ClientView }) {
	const [dismissed, setDismissed] = useState(readDismissed)
	const clientCount = view.presence.length
	// Shared progress: derived from the server snapshot, so every window shows the same steps.
	const snapshot = view.snapshot
	const someoneAnswered = snapshot?.questions.some((q) => q.status === "resolved") ?? false
	const someoneSimulated = snapshot?.activity.some((a) => a.kind === "progress") ?? false
	const steps = [
		{
			title: "Connect to the server",
			done: view.status === "online",
			hint: "This tab is a live kkrpc client. The first snapshot arrives over the streaming channel."
		},
		{
			title: "Open a second client",
			done: clientCount >= 2,
			hint: `Each tab or device is its own client. ${clientCount} connected now: ${view.presence.map((p) => p.label).join(", ") || "none yet"}.`,
			action: (
				<Button variant="outline" size="sm" onClick={() => openAnotherClient(clientCount + 1)}>
					<ExternalLink /> Open another client
				</Button>
			)
		},
		{
			title: "Answer the question here",
			done: someoneAnswered,
			hint: "Pick an option in Inbox and press Submit. Any window counts; this step completes for everyone."
		},
		{
			title: "Watch the other window update",
			done: someoneSimulated,
			hint: "Press Advance simulator in the inspector. Every step is one server commit, and every connected client updates live."
		}
	]
	const currentIndex = steps.findIndex((s) => !s.done)
	const allDone = currentIndex === -1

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
					Show getting-started guide
				</Button>
			</div>
		)
	}

	return (
		<Card aria-labelledby="onboarding-title">
			<CardHeader className="flex-row items-start justify-between gap-3">
				<div className="space-y-1">
					<CardTitle id="onboarding-title">Getting started</CardTitle>
					<CardDescription>
						{allDone
							? "You have seen the core loop: one server, several clients, one consistent state."
							: `Step ${currentIndex + 1} of ${steps.length}: ${steps[currentIndex].title}`}
					</CardDescription>
				</div>
				<div className="flex items-center gap-2">
					<Badge variant={clientCount >= 2 ? "success" : "secondary"}>
						{clientCount} {clientCount === 1 ? "client" : "clients"} connected
					</Badge>
					<button
						aria-label="Hide guide"
						className="text-muted-foreground hover:text-foreground"
						onClick={() => {
							writeDismissed(true)
							setDismissed(true)
						}}
					>
						<X className="size-4" />
					</button>
				</div>
			</CardHeader>
			<CardContent>
				<ol className="space-y-3">
					{steps.map((step, i) => {
						const active = i === currentIndex
						return (
							<li
								key={step.title}
								className={active ? "border-primary/40 bg-primary/5 rounded-lg border p-3" : "p-3"}
							>
								<div className="flex items-start gap-3">
									{step.done ? (
										<CheckCircle2
											className="text-success mt-0.5 size-4 shrink-0"
											aria-label="done"
										/>
									) : (
										<Circle
											className="text-muted-foreground mt-0.5 size-4 shrink-0"
											aria-label={active ? "current step" : "not started"}
										/>
									)}
									<div className="min-w-0 space-y-1">
										<div
											className={
												step.done
													? "text-muted-foreground text-sm line-through"
													: "text-sm font-medium"
											}
										>
											{step.title}
										</div>
										{(active || step.done) && (
											<p className="text-muted-foreground text-sm">{step.hint}</p>
										)}
										{active && step.action && <div className="pt-1">{step.action}</div>}
									</div>
								</div>
							</li>
						)
					})}
				</ol>
				{allDone && (
					<div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
						<span className="text-muted-foreground">
							Try a conflict: answer the next question in two windows at once.
						</span>
						<Button
							variant="outline"
							size="sm"
							onClick={() => void client.reset()}
							disabled={view.status !== "online"}
						>
							Reset demo
						</Button>
					</div>
				)}
			</CardContent>
		</Card>
	)
}

function openAnotherClient(n: number): void {
	const url = new URL(window.location.href)
	url.searchParams.set("label", `Client ${n}`)
	window.open(url.toString(), "_blank", "noopener")
}
