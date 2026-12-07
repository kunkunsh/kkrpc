import { dirname, join } from "path"
import { fileURLToPath } from "url"
import { spawn } from "bun"
import { describe, expect, test } from "bun:test"
import { dispose, wrap } from "kkrpc"
import { nodeStdioTransport } from "kkrpc/stdio"
import type { DirectorAPI, PlayerSnapshot } from "../src/shared/protocol"

const __dirname = dirname(fileURLToPath(import.meta.url))
const serverPath = join(__dirname, "..", "src", "server.ts")

async function spawnDirector() {
	const proc = spawn([process.execPath, "run", serverPath], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
		env: { ...process.env, KKRPC_DISABLE_WEB_UI: "1" }
	})

	const stdoutReader = proc.stdout.getReader()
	const decoder = new TextDecoder()
	let dataListener: ((chunk: Uint8Array | string) => void) | null = null

	const readable = {
		on(event: "data", listener: (chunk: Uint8Array | string) => void) {
			if (event === "data") dataListener = listener
		},
		off(event: "data", listener: (chunk: Uint8Array | string) => void) {
			if (event === "data" && dataListener === listener) dataListener = null
		}
	}

	const writable = {
		write(chunk: string, callback?: (error?: Error | null) => void) {
			try {
				proc.stdin.write(chunk)
				callback?.(null)
			} catch (err) {
				callback?.(err instanceof Error ? err : new Error(String(err)))
			}
		},
		end() {
			proc.stdin.end()
		}
	}

	const readLoop = (async () => {
		try {
			while (true) {
				const { done, value } = await stdoutReader.read()
				if (done) break
				if (dataListener && value) {
					dataListener(decoder.decode(value, { stream: true }))
				}
			}
		} catch {
			// Stream closed
		}
	})()

	const transport = nodeStdioTransport({ readable, writable })
	const api = wrap<DirectorAPI>(transport)

	return {
		api,
		async cleanup() {
			dispose(api)
			proc.kill()
			await proc.exited
			await readLoop
		}
	}
}

describe("godot-demo director", () => {
	test("startRun, ping, and requestWave work over stdio RPC", async () => {
		const { api, cleanup } = await spawnDirector()
		try {
			const run = await api.startRun()
			expect(typeof run.highScore).toBe("number")
			const pong = await api.ping()
			expect(pong.ok).toBe(true)

			const snapshot: PlayerSnapshot = {
				x: 390,
				y: 360,
				survivalSec: 16,
				score: 500,
				difficulty: "normal"
			}
			const plan = await api.requestWave(snapshot)
			expect(plan.hazards.length).toBeGreaterThan(0)
			expect(plan.orbs.length).toBeGreaterThan(0)
			expect(plan.alert?.type).toBe("tier-up")
		} finally {
			await cleanup()
		}
	})

	test("difficulty scales hazard count", async () => {
		const { api, cleanup } = await spawnDirector()
		try {
			await api.startRun()
			const chill = await api.requestWave({
				x: 390,
				y: 360,
				survivalSec: 16,
				score: 200,
				difficulty: "chill"
			})
			const chaos = await api.requestWave({
				x: 390,
				y: 360,
				survivalSec: 16,
				score: 200,
				difficulty: "chaos"
			})
			expect(chaos.hazards.length).toBeGreaterThan(chill.hazards.length)
		} finally {
			await cleanup()
		}
	})
})
