import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./app.tsx"
import "./index.css"
import { DocSession } from "./lib/doc-session.ts"
import { randomIdentity } from "./lib/identity.ts"
import { PreviewModel } from "./lib/preview-model.ts"

const params = new URLSearchParams(location.search)
const docId = /^[A-Za-z0-9_-]{1,64}$/.test(params.get("doc") ?? "")
	? (params.get("doc") as string)
	: "welcome"
const protocol = location.protocol === "https:" ? "wss" : "ws"

function newId(): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 24)
}

// `?e2e=1` only: keep the current socket so a test can drop it the way a network failure would.
const e2e = params.get("e2e") === "1"
let lastSocket: WebSocket | undefined
const createSocket = e2e ? (url: string) => (lastSocket = new WebSocket(url)) : undefined

// One session per tab, created outside React so StrictMode's double render cannot open two sockets.
const session = new DocSession({
	url: `${protocol}://${location.host}/rpc`,
	docId,
	sessionId: newId(),
	label: `tab-${newId().slice(0, 4)}`,
	createSocket
})
const preview = new PreviewModel(session.ytext)
const identity = randomIdentity()
session.awareness.setLocalStateField("user", identity)

// Read-only handle for e2e tests and debugging in the console. It cannot change the document
// (with `?e2e=1` it can also drop the socket, which the session then recovers from).
;(window as unknown as { __editor: unknown }).__editor = {
	docId,
	text: () => session.ytext.toString(),
	length: () => session.ytext.length,
	status: () => session.getSnapshot().status,
	snapshot: () => session.getSnapshot(),
	identity: () => identity,
	/** Names of the other tabs whose cursor state this tab knows (for e2e and debugging). */
	peers: () =>
		[...session.awareness.getStates().entries()]
			.filter(([id]) => id !== session.ydoc.clientID)
			.map(([, state]) => (state as { user?: { name?: string } }).user?.name ?? "?"),
	/** `?e2e=1` only: close the live socket without telling the session (a network drop). */
	...(e2e ? { dropSocketForTest: () => lastSocket?.close() } : {})
}

session.connect()
createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<App session={session} preview={preview} docId={docId} />
	</StrictMode>
)
