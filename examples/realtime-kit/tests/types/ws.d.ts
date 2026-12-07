// `ws` ships no type declarations, and this package depends on `ws` only (no @types/ws).
// Only the surface the tests use is declared here.
declare module "ws" {
	import type { EventEmitter } from "node:events"

	export class WebSocket extends EventEmitter {
		readyState: number
		terminate(): void
		close(code?: number, reason?: string): void
		send(data: string | Uint8Array): void
	}

	export class WebSocketServer extends EventEmitter {
		constructor(options: { port?: number; host?: string })
		address(): { port: number } | string | null
		close(callback?: () => void): void
		clients: Set<WebSocket>
	}
}
