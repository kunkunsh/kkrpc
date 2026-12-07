/**
 * Starts the RPC server and the Vite dev server together. Ctrl-C stops both.
 * The Vite dev server proxies /rpc (WebSocket) to the RPC server.
 */
const PORT = process.env.KKRPC_WORKBENCH_PORT ?? "8787"
const VITE_PORT = process.env.VITE_PORT ?? "5173"
const env = {
	...process.env,
	KKRPC_WORKBENCH_PORT: PORT,
	KKRPC_WORKBENCH_ORIGINS: `http://localhost:${VITE_PORT},http://127.0.0.1:${VITE_PORT}`
}

const server = Bun.spawn(["bun", "run", "src/server/main.ts"], {
	env,
	stdout: "inherit",
	stderr: "inherit"
})
const vite = Bun.spawn(["bunx", "vite", "--port", VITE_PORT, "--strictPort"], {
	env,
	stdout: "inherit",
	stderr: "inherit"
})

const shutdown = () => {
	server.kill()
	vite.kill()
}
process.on("SIGINT", shutdown)
process.on("SIGTERM", shutdown)
await Promise.race([server.exited, vite.exited])
shutdown()
export {}
