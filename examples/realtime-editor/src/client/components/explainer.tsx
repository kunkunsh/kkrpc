import "@shikijs/twoslash/style-rich.css"
import { useState } from "react"
import { CODE_SAMPLE_HTML } from "../generated/code-samples.ts"
import { Button } from "./ui/button.tsx"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card.tsx"

const OPEN_KEY = "kkrpc-editor:explainer-open"

/** Storage can be blocked. The page works without it; the section is then collapsed on each visit. */
function readOpen(): boolean {
	try {
		return window.localStorage.getItem(OPEN_KEY) === "1"
	} catch {
		return false
	}
}

function writeOpen(value: boolean): void {
	try {
		window.localStorage.setItem(OPEN_KEY, value ? "1" : "0")
	} catch {
		// Storage unavailable: nothing to remember.
	}
}

/**
 * Code is rendered at build time by scripts/build-code-samples.ts (Shiki, plus twoslash for the
 * compile-error samples). Both color schemes are in the HTML and Tailwind's dark: variant picks one.
 * The box sizes to its content; it scrolls sideways only when a line is genuinely longer than the page.
 */
function Code({ sample, caption }: { sample: keyof typeof CODE_SAMPLE_HTML; caption: string }) {
	const html = CODE_SAMPLE_HTML[sample]!
	const box =
		"w-fit max-w-full overflow-x-auto rounded-md border border-border font-mono text-xs leading-relaxed [&_pre]:m-0 [&_pre]:p-3 [&_pre]:text-left [&_.twoslash-error-line]:!w-auto [&_.twoslash-error-line]:whitespace-pre-wrap"
	return (
		<figure data-testid="code-block" data-sample={sample} className="min-w-0 space-y-1.5">
			<figcaption className="text-muted-foreground font-mono text-xs">{caption}</figcaption>
			<div className={`dark:hidden ${box}`} dangerouslySetInnerHTML={{ __html: html.light }} />
			<div className={`hidden dark:block ${box}`} dangerouslySetInnerHTML={{ __html: html.dark }} />
		</figure>
	)
}

function Table({ head, rows }: { head: string[]; rows: string[][] }) {
	return (
		<div className="border-border overflow-x-auto rounded-md border">
			<table className="w-full min-w-[30rem] text-left text-xs">
				<thead className="bg-muted/50 text-muted-foreground">
					<tr>
						{head.map((h) => (
							<th key={h} className="p-2 font-medium">
								{h}
							</th>
						))}
					</tr>
				</thead>
				<tbody className="align-top">
					{rows.map((row) => (
						<tr key={row[0]} className="border-border border-t">
							{row.map((cell, i) => (
								<td key={i} className={`p-2 ${i === 0 ? "font-medium" : ""}`}>
									{cell}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	)
}

function Sections() {
	return (
		<CardContent className="space-y-8 text-sm leading-relaxed">
			<section className="space-y-2">
				<h3 className="text-base font-semibold">1. What this demo shows</h3>
				<ul className="list-disc space-y-1 pl-5">
					<li>Several tabs edit one document at the same time.</li>
					<li>
						Only small changes travel over the connection. A keystroke is a CRDT update of about 30
						bytes (170 to 265 bytes on the wire with kkrpc).
					</li>
					<li>Only the preview blocks that changed are rendered again.</li>
				</ul>
			</section>

			<section className="space-y-3">
				<h3 className="text-base font-semibold">2. A typed contract</h3>
				<p>
					Both sides import one TypeScript interface. The browser imports it type-only, so no server
					code reaches the bundle.
				</p>
				<Code sample="contract" caption="src/shared/api.ts: the whole contract" />
				<p>
					The compiler catches calls that do not match it. These two blocks are real compiler
					output:
				</p>
				<Code sample="errorField" caption="A misspelled field" />
				<Code sample="errorMethod" caption="A misspelled method" />
				<p className="text-muted-foreground">
					Types are erased when the code runs, so the server also checks the same inputs at runtime
					with the Zod validation plugin. kkrpc core currently also serves get, set and new requests
					on any path of the exposed object, which the validation plugin does not check, so this
					server puts callOnlyPlugin first: only calls to the API&rsquo;s own functions get through.
				</p>
			</section>

			<section className="space-y-3">
				<h3 className="text-base font-semibold">3. A keystroke&rsquo;s journey</h3>
				<JourneyDiagram />
				<p>
					The editor changes the local copy first, so typing never waits for the network. The
					session sends the change in the background. The server applies it and streams it to the
					other tabs.
				</p>
				<Code
					sample="keystroke"
					caption="src/client/lib/doc-session.ts: the local change and the push"
				/>
				<Code
					sample="fanout"
					caption="src/server/doc-store.ts: the fan-out skips the tab that made the change"
				/>
			</section>

			<section className="space-y-3">
				<h3 className="text-base font-semibold">4. Joining and reconnecting</h3>
				<Code
					sample="join"
					caption="src/client/lib/doc-session.ts: the steps of a join or a reconnect"
				/>
				<p>
					A tab subscribes first, then exchanges state vectors (a compact summary of what each side
					already has), then pushes what the server lacks. Subscribing first means no update can
					fall into a gap.
				</p>
				<p>
					The order of these steps does not change the result. CRDT updates are idempotent, so
					applying one twice changes nothing. They also commute, so the order of different updates
					does not matter. After a dropped connection the same steps run again, and only the
					difference is sent.
				</p>
			</section>

			<section className="space-y-3">
				<h3 className="text-base font-semibold">5. Remote cursors</h3>
				<p>
					Awareness is short-lived state: names, colors and cursor positions. It is not part of the
					document and is not saved.
				</p>
				<p>
					It travels as a second kkrpc stream with latest-value semantics. The server keeps only the
					newest state for each tab, so a slow tab never builds a backlog.
				</p>
				<p>The server validates every awareness update before it relays it, for three reasons:</p>
				<ul className="list-disc space-y-1 pl-5">
					<li>
						The color ends up in an inline style attribute. A free-form string there would allow CSS
						injection, such as a url() that makes every reader fetch a tracking address.
					</li>
					<li>A malformed cursor position can throw inside the editor plugin.</li>
					<li>
						Each connection may speak for one client id only, and a client id belongs to the first
						live connection that used it: while that connection is live, no other connection can
						push for it or remove it. Clocks far ahead of the stored one are refused. Known limit:
						an id can be claimed while its owner is reconnecting. Each connection is also limited to
						60 updates a second.
					</li>
				</ul>
				<Code
					sample="awarenessValidate"
					caption="src/server/awareness.ts: the state check, applied to every update"
				/>
				<p>
					A tab sends its cursor after each change, with a short delay that merges bursts such as a
					selection drag. After a reconnect it announces itself again with a newer clock, so the
					server does not ignore it as stale.
				</p>
				<Code
					sample="awarenessPush"
					caption="src/client/lib/doc-session.ts: when this tab sends its cursor"
				/>
			</section>

			<section className="space-y-3">
				<h3 className="text-base font-semibold">6. Why big documents stay fast</h3>
				<p>
					The markdown is split into blocks. An edit re-splits only the blocks around it, and every
					other block keeps its identity, so React does not touch it.
				</p>
				<Code
					sample="blockIndex"
					caption="src/client/lib/block-index.ts: the update signature and its doc comment"
				/>
				<p>
					Each block is memoized. A block far from the viewport stays a cheap placeholder until it
					scrolls near. The metrics panel shows the counts for each edit, so you can check this
					yourself.
				</p>
				<Code
					sample="lazyBlock"
					caption="src/client/components/markdown-block.tsx: memo, and mounting near the viewport"
				/>
			</section>

			<section className="space-y-3">
				<h3 className="text-base font-semibold">7. kkrpc compared with the usual Yjs providers</h3>
				<p>
					This demo uses kkrpc, not a standard Yjs provider. The usual choices are y-websocket,
					Hocuspocus, PartyKit, Y-Sweet and y-webrtc.
				</p>
				<Table
					head={["Aspect", "In this demo", "Pro or con"]}
					rows={[
						[
							"Contract",
							"One typed API for both sides. Inputs are checked with Zod.",
							"Pro: misspelled methods are compile errors, and bad input is rejected by the server."
						],
						[
							"Connection",
							"One WebSocket carries document sync and the other RPCs.",
							"Pro: one connection to manage."
						],
						[
							"Transports",
							"The same code runs over WebSocket, Worker, Electron, Tauri and stdio.",
							"Pro: only the transport changes."
						],
						[
							"Wire format",
							"JSON. Yjs updates travel as base64 inside the RPC message.",
							"Con, measured: +33% on large transfers; one keystroke is 30 raw bytes but 170 to 273 on the wire (a binary protocol would send about 33). The metrics panel counts raw CRDT bytes."
						],
						[
							"Streams",
							"Updates arrive through an AsyncIterable.",
							"Mixed: kkrpc's stream credit window is 32 frames, so a client that pulled once can be sent up to 32 frames before the server pauses; only updates after that are merged in its mailbox. Memory per document is capped by the 64 MiB limit on accepted push bytes, counted for the life of the server; test it with your own load."
						],
						[
							"Features",
							"No persistence, no multi-instance scaling, no compaction.",
							"Con: all of these are missing from this demo."
						],
						[
							"Compatibility",
							"The sync and push messages are not wire-compatible with y-websocket clients.",
							"Con: not wire-compatible with y-websocket clients."
						],
						[
							"Cursors",
							"Awareness is a typed kkrpc stream. This demo validates it on the server before relaying it.",
							"Pro: hostile or malformed states are rejected before they reach other tabs."
						],
						[
							"Production",
							"This is a demo.",
							"kkrpc can carry this traffic. A product also needs persistence, auth and multi-instance scaling: build them on this, or compare the dedicated Yjs providers listed above for what each one ships."
						]
					]}
				/>
			</section>

			<section className="space-y-2">
				<h3 className="text-base font-semibold">8. Limits</h3>
				<ul className="list-disc space-y-1 pl-5">
					<li>
						A list item with several paragraphs renders as a list, followed by separate paragraphs.
					</li>
					<li>
						Reference-style links and footnotes resolve only inside the block that defines them.
					</li>
					<li>
						Awareness (names and cursors) times out after 30 s without renewal, the y-protocols
						default. Tabs renew their state at half that interval. Awareness is not persisted.
					</li>
					<li>
						Documents live in memory. Restarting the server clears them, except the seeded welcome
						document.
					</li>
					<li>
						Size caps: one update may be up to 8 MiB raw. A document refuses pushes once it has
						accepted 64 MiB of updates in total for the life of the server (deleted text included);
						that is what bounds its memory. The 20-million-character limit is only a soft cap on the
						visible text.
					</li>
					<li>
						The server holds at most 50 documents and 200 connections. Empty documents nobody has
						open are freed. At the limit, the idle document used longest ago is dropped to make room
						(a demo trade-off; a real server would persist it).
					</li>
					<li>
						Per connection: one watch of each kind per document, 8 subscriptions in total, and 200
						push or sync calls a second.
					</li>
					<li>
						Every push is checked before it is applied: only plain text inserts and deletions are
						accepted. Other shared types, embeds and formatting are refused and never reach the
						document.
					</li>
				</ul>
			</section>
		</CardContent>
	)
}

export function Explainer() {
	const [open, setOpen] = useState(readOpen)
	const toggle = () => {
		const next = !open
		writeOpen(next)
		setOpen(next)
	}
	return (
		<Card data-testid="explainer" id="how-it-works" className="scroll-mt-20">
			<CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
				<div className="space-y-1">
					<CardTitle>How it works</CardTitle>
					<CardDescription>
						What the demo shows, the code behind it, and what it does not do.
					</CardDescription>
				</div>
				<Button
					data-testid="explainer-toggle"
					aria-expanded={open}
					variant="outline"
					size="sm"
					onClick={toggle}
				>
					{open ? "Hide explanation" : "How it works"}
				</Button>
			</CardHeader>
			{open ? <Sections /> : null}
		</Card>
	)
}

/** Inline SVG so it follows the light/dark theme through the same CSS variables as the rest of the page. */
function JourneyDiagram() {
	const box = "fill-card stroke-border"
	const frame = "fill-muted/40 stroke-border"
	const label = "fill-foreground text-[12px]"
	const title = "fill-muted-foreground text-[11px] font-medium uppercase tracking-wide"
	const note = "fill-muted-foreground text-[11px]"
	const rows: Array<[number, string, string]> = [
		[40, "Editor (CodeMirror)", "keystroke"],
		[88, "Y.Doc: change applied at once", "typing never waits for the network"],
		[136, "DocSession: outbox", "merged within 5 ms"],
		[260, "DocStore.push", "applied to the server's Y.Doc"],
		[308, "Fan-out to the other tabs", "the author is skipped"],
		[426, "DocSession applies the update", "idempotent, order does not matter"],
		[474, "Y.Doc, editor and preview", "only changed blocks re-render"]
	]
	return (
		<svg
			role="img"
			aria-label="A keystroke goes from the editor to the local Y.Doc, then through the DocSession outbox and a kkrpc push to the server, which streams it to the other tabs"
			data-testid="journey-diagram"
			viewBox="0 0 400 540"
			className="mx-auto h-auto w-full max-w-md"
		>
			<defs>
				<marker
					id="journey-arrow"
					viewBox="0 0 10 10"
					refX="8"
					refY="5"
					markerWidth="7"
					markerHeight="7"
					orient="auto"
				>
					<path d="M0 0 L10 5 L0 10 z" className="fill-muted-foreground" />
				</marker>
			</defs>
			<rect x="10" y="6" width="380" height="182" rx="10" className={frame} />
			<text x="24" y="26" className={title}>
				Tab A (where you type)
			</text>
			<rect x="10" y="230" width="380" height="124" rx="10" className={frame} />
			<text x="24" y="250" className={title}>
				Server
			</text>
			<rect x="10" y="396" width="380" height="132" rx="10" className={frame} />
			<text x="24" y="416" className={title}>
				Tab B (another tab)
			</text>
			{rows.map(([y, text, hint]) => (
				<g key={text}>
					<rect x="40" y={y} width="320" height="38" rx="6" className={box} />
					<text x="52" y={y + 16} className={label}>
						{text}
					</text>
					<text x="52" y={y + 31} className={note}>
						{hint}
					</text>
				</g>
			))}
			{[78, 126].map((y) => (
				<line
					key={y}
					x1="200"
					y1={y}
					x2="200"
					y2={y + 10}
					className="stroke-muted-foreground"
					strokeWidth="1.5"
					markerEnd="url(#journey-arrow)"
				/>
			))}
			<line
				x1="200"
				y1="298"
				x2="200"
				y2="308"
				className="stroke-muted-foreground"
				strokeWidth="1.5"
				markerEnd="url(#journey-arrow)"
			/>
			<line
				x1="200"
				y1="464"
				x2="200"
				y2="474"
				className="stroke-muted-foreground"
				strokeWidth="1.5"
				markerEnd="url(#journey-arrow)"
			/>
			<line
				x1="200"
				y1="188"
				x2="200"
				y2="258"
				className="stroke-primary"
				strokeWidth="1.5"
				markerEnd="url(#journey-arrow)"
				strokeDasharray="4 3"
			/>
			<text x="212" y="205" className="fill-primary text-[11px]">
				docs.push(update)
			</text>
			<text x="212" y="220" className={note}>
				kkrpc call over WebSocket, base64
			</text>
			<line
				x1="200"
				y1="354"
				x2="200"
				y2="424"
				className="stroke-primary"
				strokeWidth="1.5"
				markerEnd="url(#journey-arrow)"
				strokeDasharray="4 3"
			/>
			<text x="212" y="371" className="fill-primary text-[11px]">
				docs.watch() stream
			</text>
			<text x="212" y="386" className={note}>
				kkrpc stream, merged updates
			</text>
		</svg>
	)
}
