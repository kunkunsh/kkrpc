/** Latest-value broadcast of the connection count. Slow readers only ever see the newest value. */
export class CountHub {
	private count = 0
	private readonly listeners = new Set<(count: number) => void>()

	get current(): number {
		return this.count
	}

	get listenerCount(): number {
		return this.listeners.size
	}

	change(delta: number): void {
		this.count += delta
		for (const listener of [...this.listeners]) listener(this.count)
	}

	subscribe(listener: (count: number) => void): () => void {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}
}
