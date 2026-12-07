import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite"

const rpcTarget = `ws://127.0.0.1:${process.env.KKRPC_EDITOR_PORT ?? 8788}`

export default defineConfig({
	plugins: [tailwindcss()],
	// One copy of yjs: y-codemirror.next and the app must share the same module instance.
	resolve: { dedupe: ["yjs"] },
	server: {
		proxy: {
			// Same-origin WebSocket for RPC. Vite's HMR uses its own socket and never carries document data.
			"/rpc": { target: rpcTarget, ws: true }
		}
	}
})
