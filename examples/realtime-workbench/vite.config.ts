import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite"

const rpcTarget = `ws://127.0.0.1:${process.env.KKRPC_WORKBENCH_PORT ?? 8787}`

export default defineConfig({
	plugins: [tailwindcss()],
	server: {
		proxy: {
			// Same-origin WebSocket for RPC. Vite's HMR uses its own socket and never carries business data.
			"/rpc": { target: rpcTarget, ws: true }
		}
	}
})
