import { expect } from "bun:test"
import { DocSession, type DocSessionOptions } from "../../src/client/lib/doc-session.ts"
import { createEditorServer, type EditorServer } from "../../src/server/create-server.ts"

export async function startServer(): Promise<EditorServer> {
	return createEditorServer({ port: 0, heartbeatMs: 60_000 })
}

let counter = 0
export function makeSession(
	server: EditorServer,
	docId: string,
	extra: Partial<DocSessionOptions> = {}
): DocSession {
	counter++
	return new DocSession({
		url: server.url,
		docId,
		sessionId: `session-${String(counter).padStart(4, "0")}-${Math.random().toString(36).slice(2, 8)}`,
		label: `tab-${counter}`,
		backoffMs: [20, 40, 80],
		...extra
	})
}

export async function waitFor(
	check: () => boolean,
	label: string,
	timeoutMs = 5000
): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (check()) return
		await new Promise((r) => setTimeout(r, 10))
	}
	expect(check(), `timed out waiting for: ${label}`).toBe(true)
}

export const online = (s: DocSession) => s.getSnapshot().status === "online"
