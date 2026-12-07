/**
 * Who is connected right now. Presence is a separate stream from the workbench
 * domain: connecting or disconnecting never changes the domain revision.
 */
import type { PresenceClient, PresenceFrame } from "../shared/model.ts"

export class PresenceHub {
	private readonly clients = new Map<string, PresenceClient>()
	private readonly listeners = new Set<(frame: PresenceFrame) => void>()

	/** Called after hello, once a connection has a display label. */
	upsert(client: PresenceClient): void {
		this.clients.set(client.connectionId, client)
		this.publish()
	}

	remove(connectionId: string): void {
		if (this.clients.delete(connectionId)) this.publish()
	}

	frame(): PresenceFrame {
		return {
			type: "presence",
			clients: [...this.clients.values()].sort((a, b) => a.label.localeCompare(b.label)),
			at: new Date().toISOString()
		}
	}

	/** Returns an unsubscribe function. Listeners get the newest frame only. */
	subscribe(listener: (frame: PresenceFrame) => void): () => void {
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
		}
	}

	get size(): number {
		return this.clients.size
	}

	private publish(): void {
		const frame = this.frame()
		for (const listener of [...this.listeners]) listener(frame)
	}
}
