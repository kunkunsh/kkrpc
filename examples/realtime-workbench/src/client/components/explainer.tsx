import "@shikijs/twoslash/style-rich.css"
import { CODE_SAMPLE_HTML } from "../generated/code-samples.ts"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/card.tsx"

/**
 * Code is rendered at build time by scripts/build-code-samples.ts (Shiki + twoslash).
 * Type errors shown on the lines are real compiler output. The light and dark variants
 * are both in the HTML; Tailwind's dark: variant picks one, so no runtime highlighter is needed.
 */
function Code({ sample, caption }: { sample: keyof typeof CODE_SAMPLE_HTML; caption: string }) {
	const html = CODE_SAMPLE_HTML[sample]
	const box =
		"max-w-full overflow-x-auto overflow-y-hidden rounded-md border border-border p-3 font-mono text-xs leading-relaxed"
	return (
		<figure className="min-w-0 space-y-1.5">
			<figcaption className="text-muted-foreground font-mono text-xs">{caption}</figcaption>
			<div className={`dark:hidden ${box}`} dangerouslySetInnerHTML={{ __html: html.light }} />
			<div className={`hidden dark:block ${box}`} dangerouslySetInnerHTML={{ __html: html.dark }} />
		</figure>
	)
}

export function Explainer() {
	return (
		<Card id="about" className="scroll-mt-20">
			<CardHeader>
				<CardTitle>About this demo</CardTitle>
				<CardDescription>
					What it shows, how kkrpc is wired here, and what it does and does not prove.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-8 text-sm leading-relaxed">
				<section className="space-y-2">
					<h3 className="text-base font-semibold">What this demo is for</h3>
					<p>
						Several independent clients (tabs, devices) share one server-side state. An answer or a
						comment from one client becomes a committed revision on the server, and every connected
						client receives it over the same typed kkrpc connection. There is no REST polling, no
						BroadcastChannel and no localStorage sync for domain data.
					</p>
					<p>
						The agents are scripted: Alpha waits for a database choice, Beta makes progress and asks
						a release question. Nothing executes on the machine. The point is the communication
						layer, not the agents.
					</p>
				</section>

				<section className="space-y-3">
					<h3 className="text-base font-semibold">How the realtime sync works</h3>
					<p>
						There is no peer-to-peer sync. The server owns the only copy of the state, and every
						client holds a read-only copy that the server keeps current.
					</p>
					<ol className="list-decimal space-y-1.5 pl-5">
						<li>
							A client connects and calls <code>watch()</code>. The server registers a mailbox for
							that client and sends the current state as the first frame, so a late joiner starts
							from the latest revision.
						</li>
						<li>
							A client calls <code>questions.resolve(...)</code>. The server checks it and, if
							valid, commits it as one new revision. Two clients answering the same question at once
							produce exactly one commit; the other gets “already answered”.
						</li>
						<li>
							The commit is published to every subscribed mailbox. Each mailbox keeps only the
							newest snapshot, so a slow client skips intermediate revisions instead of making the
							server queue them.
						</li>
						<li>
							kkrpc streams each mailbox to its client as an <code>AsyncIterable</code>. The
							client’s <code>for await</code> loop receives the frame and the page re-renders.
						</li>
						<li>
							If the connection drops, the client reconnects, calls <code>watch()</code> again and
							gets a full snapshot, so it catches up with nothing to replay.
						</li>
					</ol>
					<Code
						sample="sync"
						caption="The four code paths involved (abridged from the real files)"
					/>

					<div className="border-border overflow-x-auto rounded-md border">
						<table className="w-full min-w-[32rem] text-left text-xs">
							<thead className="bg-muted/50 text-muted-foreground">
								<tr>
									<th className="p-2 font-medium">kkrpc provides</th>
									<th className="p-2 font-medium">This demo’s own code provides</th>
								</tr>
							</thead>
							<tbody className="align-top">
								<tr className="border-border border-t">
									<td className="p-2">Typed calls and results between client and server.</td>
									<td className="p-2">
										The authoritative store: revisions, an epoch per server start, optimistic
										versions, idempotent retries.
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2">
										An <code>AsyncIterable</code> that crosses the connection, pulled on demand.
									</td>
									<td className="p-2">
										The fan-out: one latest-value mailbox per subscriber, and the rule to publish
										after every commit.
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2">
										Cancellation: <code>break</code> or a closed connection ends the server-side
										iterator.
									</td>
									<td className="p-2">
										Cleanup of the mailbox when that happens, so no subscriber leaks.
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2">
										A validation plugin: Standard Schema (Zod, Valibot, ArkType) checks inputs
										before a method runs.
									</td>
									<td className="p-2">
										The schemas themselves, and the domain rules a schema cannot express (versions,
										conflicts).
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2">A close notification from the WebSocket transport.</td>
									<td className="p-2">
										Reconnect with backoff, stale-frame rejection, and presence.
									</td>
								</tr>
							</tbody>
						</table>
					</div>
					<p className="text-muted-foreground">
						So kkrpc is the typed pipe and the streaming mechanism. It does not decide what to sync,
						resolve conflicts or reconnect for you. This demo shows one simple pattern on top: send
						a full snapshot after each change. That is easy to reason about and fine for small
						state; for large state you would send deltas instead.
					</p>
				</section>

				<section className="space-y-3">
					<h3 className="text-base font-semibold">How kkrpc is used</h3>
					<p className="text-muted-foreground">
						Both ends import one TypeScript interface. The browser imports it type-only, so no
						server code reaches the bundle.
					</p>
					<Code sample="contract" caption="1. One contract, shared by both sides" />
					<Code
						sample="server"
						caption="2. The server implements it and exposes it over a WebSocket"
					/>
					<Code sample="client" caption="3. The client calls it like a local object" />
					<Code
						sample="typeCheck"
						caption="4. Mistakes are compile errors. The error text is the real compiler output"
					/>
					<p className="text-muted-foreground">
						Types are erased at runtime, so they cannot stop a bad call from a script, an old client
						or a hostile one. kkrpc covers that with a validation plugin that takes Standard Schema
						validators (Zod here):
					</p>
					<Code
						sample="validation"
						caption="5. Runtime validation of method inputs, tied to the same API type"
					/>
				</section>

				<section className="space-y-3">
					<h3 className="text-base font-semibold">Why this instead of the usual options</h3>
					<div className="border-border overflow-x-auto rounded-md border">
						<table className="w-full min-w-[32rem] text-left text-xs">
							<thead className="bg-muted/50 text-muted-foreground">
								<tr>
									<th className="p-2 font-medium">Concern</th>
									<th className="p-2 font-medium">Typical approach</th>
									<th className="p-2 font-medium">Here (kkrpc)</th>
								</tr>
							</thead>
							<tbody className="align-top">
								<tr className="border-border border-t">
									<td className="p-2 font-medium">Method names</td>
									<td className="p-2">
										Strings: URLs, or event names like <code>socket.emit("resolve")</code>. A typo
										fails at runtime.
									</td>
									<td className="p-2">
										Object property paths. A typo is a compile error (sample 4 above).
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2 font-medium">Input and result types</td>
									<td className="p-2">
										Written twice (client and server), or generated, and they can drift apart.
									</td>
									<td className="p-2">
										One interface imported by both sides. Refactors that rename a method update
										every caller.
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2 font-medium">Runtime input checks</td>
									<td className="p-2">
										A separate validation layer per route or event handler, written and wired by
										hand.
									</td>
									<td className="p-2">
										One <code>validationPlugin</code> with schemas typed by the API (
										<code>ValidatorMap&lt;WorkbenchAPI&gt;</code>). Bad calls are rejected before
										the method runs.
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2 font-medium">Live updates</td>
									<td className="p-2">
										Polling, or hand-rolled event names with subscribe/unsubscribe bookkeeping.
									</td>
									<td className="p-2">
										An <code>AsyncIterable</code>. <code>break</code> unsubscribes on the server,
										and the tests check it.
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2 font-medium">Connections</td>
									<td className="p-2">
										Separate request endpoints plus a push socket, each with its own auth and
										errors.
									</td>
									<td className="p-2">
										One bidirectional channel for calls, streams and presence.
									</td>
								</tr>
								<tr className="border-border border-t">
									<td className="p-2 font-medium">Backpressure</td>
									<td className="p-2">Usually written by hand per stream.</td>
									<td className="p-2">
										The stream is pulled on demand (kkrpc pull credit), so a slow client does not
										force the server to buffer everything.
									</td>
								</tr>
							</tbody>
						</table>
					</div>
				</section>

				<section className="space-y-2">
					<h3 className="text-base font-semibold">What this demo does not prove</h3>
					<ul className="text-muted-foreground list-disc space-y-1 pl-5">
						<li>
							Validation of everything. Method <em>inputs</em> are validated by kkrpc's plugin.
							Method outputs and the frames streamed by <code>watch()</code> are not; the client
							shape-checks each snapshot itself.
						</li>
						<li>Authentication or access control. Session ids are demo tokens, not identity.</li>
						<li>
							Interop with non-TypeScript clients. kkrpc is for TypeScript on both ends; a REST API
							is the better fit for third parties.
						</li>
						<li>Performance claims. Latencies shown are loopback measurements, not a benchmark.</li>
					</ul>
				</section>

				<section className="space-y-2">
					<h3 className="text-base font-semibold">Where to look</h3>
					<ul className="text-muted-foreground list-disc space-y-1 pl-5">
						<li>
							<code>src/shared/api.ts</code>: the contract. <code>src/server/store.ts</code>: the
							authoritative state and idempotent commands.
						</li>
						<li>
							<code>src/server/snapshot-hub.ts</code>: one latest-value mailbox per subscriber, so a
							slow client never blocks others.
						</li>
						<li>
							<code>tests/integration</code>: real sockets, including concurrent answers and
							reconnect. <code>tests/types</code>: the type-safety claims above.
						</li>
					</ul>
				</section>
			</CardContent>
		</Card>
	)
}
