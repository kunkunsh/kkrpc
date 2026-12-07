/**
 * Process entrypoint: `bun run src/server/main.ts`.
 * Env: KKRPC_WORKBENCH_HOST (default 127.0.0.1), KKRPC_WORKBENCH_PORT (default 8787),
 * KKRPC_WORKBENCH_ORIGINS (comma-separated extra browser origins, e.g. the Vite dev server).
 */
import { fileURLToPath } from "node:url"
import { createWorkbenchServer } from "./create-server.ts"

const host = process.env.KKRPC_WORKBENCH_HOST ?? "127.0.0.1"
const port = Number(process.env.KKRPC_WORKBENCH_PORT ?? 8787)
const extraOrigins = (process.env.KKRPC_WORKBENCH_ORIGINS ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean)
const staticDir = fileURLToPath(new URL("../../dist/", import.meta.url))

const server = await createWorkbenchServer({ host, port, staticDir, extraOrigins })
console.log(`kkrpc realtime workbench: http://${host}:${server.port}  rpc: ${server.url}`)
console.log("In-memory state: restarting this process starts a new epoch.")

let stopping = false
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, async () => {
		if (stopping) return
		stopping = true
		await server.close()
		process.exit(0)
	})
}
