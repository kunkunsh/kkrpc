import { useState, useSyncExternalStore } from "react"
import { Editor } from "./components/editor.tsx"
import { Explainer } from "./components/explainer.tsx"
import { Header } from "./components/header.tsx"
import { MetricsPanel } from "./components/metrics-panel.tsx"
import { Onboarding } from "./components/onboarding.tsx"
import { Preview } from "./components/preview.tsx"
import { Button } from "./components/ui/button.tsx"
import type { DocSession } from "./lib/doc-session.ts"
import type { PreviewModel } from "./lib/preview-model.ts"
import { cn } from "./lib/utils.ts"

type Pane = "editor" | "preview"

export function App({
	session,
	preview,
	docId
}: {
	session: DocSession
	preview: PreviewModel
	docId: string
}) {
	const snap = useSyncExternalStore(session.subscribe, session.getSnapshot)
	// Below md (768px) only one pane is shown at a time; both stay mounted so typing and sync never pause.
	const [phonePane, setPhonePane] = useState<Pane>("editor")

	return (
		<div className="bg-background text-foreground flex min-h-dvh min-w-0 flex-col gap-4 p-4">
			<Header session={session} docId={docId} />
			<Onboarding session={session} />

			<div className="flex gap-2 md:hidden" role="group" aria-label="Choose pane">
				<Button
					data-testid="tab-editor"
					variant={phonePane === "editor" ? "default" : "outline"}
					size="sm"
					aria-pressed={phonePane === "editor"}
					onClick={() => setPhonePane("editor")}
				>
					Editor
				</Button>
				<Button
					data-testid="tab-preview"
					variant={phonePane === "preview" ? "default" : "outline"}
					size="sm"
					aria-pressed={phonePane === "preview"}
					onClick={() => setPhonePane("preview")}
				>
					Preview
				</Button>
			</div>

			<main className="grid min-w-0 gap-4 md:grid-cols-2">
				<section
					className={cn(
						"border-border bg-card flex h-[72dvh] min-w-0 flex-col overflow-hidden rounded-xl border",
						phonePane === "editor" ? "flex" : "hidden",
						"md:flex"
					)}
				>
					<div className="border-border flex items-center justify-between border-b px-4 py-2 text-sm font-medium">
						<span>Markdown</span>
						<span className="text-muted-foreground text-xs font-normal">source of truth</span>
					</div>
					<div className="min-h-0 flex-1">
						<Editor ytext={session.ytext} awareness={session.awareness} editable={snap.hasSynced} />
					</div>
				</section>

				<section
					className={cn(
						"border-border bg-card flex h-[72dvh] min-w-0 flex-col overflow-hidden rounded-xl border",
						phonePane === "preview" ? "flex" : "hidden",
						"md:flex"
					)}
				>
					<div className="border-border flex items-center justify-between border-b px-4 py-2 text-sm font-medium">
						<span>Preview</span>
						<span className="text-muted-foreground text-xs font-normal">
							only changed blocks re-render
						</span>
					</div>
					<div className="min-h-0 flex-1 overflow-auto p-4">
						<Preview model={preview} />
					</div>
				</section>
			</main>

			<details open className="min-w-0 rounded-xl">
				<summary className="mb-2 cursor-pointer text-sm font-medium">Metrics</summary>
				<MetricsPanel session={session} />
			</details>

			<Explainer />
		</div>
	)
}
