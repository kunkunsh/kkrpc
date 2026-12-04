/**
 * Process entrypoint: `bun run src/server/main.ts`.
 * Env: KKRPC_EDITOR_HOST (default 127.0.0.1), KKRPC_EDITOR_PORT (default 8788),
 * KKRPC_EDITOR_ORIGINS (comma-separated extra browser origins, e.g. the Vite dev server).
 */
import { fileURLToPath } from "node:url"
import { createEditorServer } from "./create-server.ts"

const host = process.env.KKRPC_EDITOR_HOST ?? "127.0.0.1"
const port = Number(process.env.KKRPC_EDITOR_PORT ?? 8788)
const extraOrigins = (process.env.KKRPC_EDITOR_ORIGINS ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean)
const staticDir = fileURLToPath(new URL("../../dist/", import.meta.url))

const server = await createEditorServer({ host, port, staticDir, extraOrigins })
console.log(`kkrpc realtime editor: http://${host}:${server.port}  rpc: ${server.url}`)
console.log("Documents are in memory: restarting this process starts empty.")

let stopping = false
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		if (stopping) return
		stopping = true
		await server.close()
		process.exit(0)
	})
}
