import { execFile, spawn } from "node:child_process"
import { constants, readdirSync } from "node:fs"
import { access, chmod, readdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { describe, expect, test } from "bun:test"
import type { RPCRequest, RPCResponse } from "../src/core/protocol.ts"
import { dispose, wrap } from "../src/entries/mod.ts"
import { nodeStdioTransport } from "../src/entries/stdio.ts"

interface GodotWorkerAPI {
	add(left: number, right: number): Promise<number>
	callCallback(value: string, callback: (value: string) => void): Promise<void>
}

const packageRoot = resolve(import.meta.dir, "..")
const editorDir = join(packageRoot, "godot", ".editor-4.6.1")
const godotExecutablePattern = /^godot(?:\.exe|$|.*\.(?:x86_64|arm64|amd64))$/i

function hasLocalGodotExecutable(directory: string): boolean {
	let entries
	try {
		entries = readdirSync(directory, { withFileTypes: true })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
		throw error
	}
	for (const entry of entries) {
		const entryPath = join(directory, entry.name)
		if (entry.isDirectory()) {
			if (hasLocalGodotExecutable(entryPath)) return true
		} else if (godotExecutablePattern.test(entry.name)) {
			return true
		}
	}
	return false
}

const requireGodot = Boolean(process.env.CI || process.env.GODOT_BIN || process.env.RUN_GODOT_TESTS)
const hasGodot = requireGodot || hasLocalGodotExecutable(editorDir)

async function findGodotExecutable(directory: string): Promise<string | undefined> {
	let entries
	try {
		entries = await readdir(directory, { withFileTypes: true })
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
	for (const entry of entries) {
		const entryPath = join(directory, entry.name)
		if (entry.isDirectory()) {
			const executable = await findGodotExecutable(entryPath)
			if (executable) return executable
		} else if (godotExecutablePattern.test(entry.name)) {
			try {
				await access(entryPath, constants.X_OK)
			} catch {
				if (process.platform === "win32") continue
				await chmod(entryPath, 0o755)
			}
			return entryPath
		}
	}
}

async function getGodotExecutable(): Promise<string> {
	if (process.env.GODOT_BIN) return process.env.GODOT_BIN
	const executable = await findGodotExecutable(editorDir)
	if (executable) return executable
	throw new Error("GodotJS executable not found. Run pnpm --filter kkrpc prepare:godot-js first.")
}

async function importGodotProject(executable: string): Promise<void> {
	await new Promise<void>((resolveImport, rejectImport) => {
		execFile(
			executable,
			["--headless", "--editor", "--path", join(packageRoot, "godot"), "--quit"],
			{ timeout: 20_000 },
			(error) => (error ? rejectImport(error) : resolveImport())
		)
	})
}

async function buildGodotFixture(sourceName: string, outputName: string): Promise<string> {
	const output = join(packageRoot, "godot", outputName)
	const result = await Bun.build({
		entrypoints: [join(packageRoot, "godot", sourceName)],
		external: ["godot"],
		format: "cjs",
		minify: true,
		naming: outputName,
		outdir: join(packageRoot, "godot"),
		target: "browser"
	})
	if (!result.success) throw new Error(`Failed to build Godot worker: ${result.logs.join("\n")}`)
	return output
}

async function withTimeout<T>(result: Promise<T>, label: string, ms = 5_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			result,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)
			})
		])
	} finally {
		clearTimeout(timer)
	}
}

async function withGodotWorker(
	run: (child: ReturnType<typeof spawnWorker>, exit: Promise<number | null>) => Promise<void>,
	maxFrameBytes?: number
): Promise<void> {
	const executable = await getGodotExecutable()
	const workerScript = await buildGodotFixture("stdio-worker.fixture.js", "stdio-worker.js")
	try {
		await importGodotProject(executable)
		const child = spawnWorker(executable, maxFrameBytes)
		// A premature worker exit may also cause a write to emit EPIPE.
		child.stdin.on("error", () => {})
		const exit = new Promise<number | null>((resolveExit, rejectExit) => {
			child.once("error", rejectExit)
			child.once("close", resolveExit)
		})
		// A spawn error can arrive before a test starts waiting for process exit.
		void exit.catch(() => {})
		try {
			await run(child, exit)
		} finally {
			child.stdin.destroy()
			child.kill()
			await withTimeout(
				exit.catch(() => null),
				"worker cleanup"
			)
		}
	} finally {
		await rm(workerScript, { force: true })
	}
}

function spawnWorker(executable: string, maxFrameBytes?: number) {
	return spawn(
		executable,
		["--headless", "--path", join(packageRoot, "godot"), "--script", "res://stdio-worker.js"],
		{
			stdio: ["pipe", "pipe", "inherit"],
			env: {
				...process.env,
				KKRPC_TEST_MAX_FRAME_BYTES: maxFrameBytes?.toString() ?? ""
			}
		}
	)
}

function encodeRequest(id: string, method: string, args: unknown[], eol = "\n") {
	const request: RPCRequest = { t: "q", id, op: "call", p: [method], a: args }
	return Buffer.from(JSON.stringify(request) + eol)
}

async function withWorkerWire(
	run: (wire: {
		write: (chunk: Buffer | string) => Promise<void>
		response: (id: string) => Promise<RPCResponse>
		hasResponse: (id: string) => boolean
	}) => Promise<void>,
	maxFrameBytes?: number
) {
	await withGodotWorker(async (child, exit) => {
		const transport = nodeStdioTransport({ readable: child.stdout, writable: child.stdin })
		const responses = new Map<string, RPCResponse>()
		const waiters = new Map<string, (response: RPCResponse) => void>()
		const stop = transport.subscribe((message) => {
			if (message.t !== "r") return
			responses.set(message.id, message)
			waiters.get(message.id)?.(message)
		})
		try {
			await run({
				write: (chunk) =>
					withTimeout(
						new Promise<void>((resolveWrite, rejectWrite) => {
							child.stdin.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()))
						}),
						"stdin write"
					),
				hasResponse: (id) => responses.has(id),
				response: (id) => {
					const reply = responses.get(id)
					if (reply) return Promise.resolve(reply)
					return withTimeout(
						Promise.race([
							new Promise<RPCResponse>((resolveReply) => waiters.set(id, resolveReply)),
							exit.then((code) => {
								throw new Error(`Godot worker exited (${code}) before replying to ${id}`)
							})
						]),
						`reply to ${id}`
					).finally(() => waiters.delete(id))
				}
			})
			child.stdin.end()
			expect(await withTimeout(exit, "worker exit after EOF")).toBe(0)
		} finally {
			stop()
		}
	}, maxFrameBytes)
}

describe.skipIf(!hasGodot)("GodotJS stdio transport", () => {
	test("supports real bidirectional RPC and exits when the parent closes stdin", async () => {
		await withGodotWorker(async (child, exit) => {
			const api = wrap<GodotWorkerAPI>(
				nodeStdioTransport({ readable: child.stdout, writable: child.stdin })
			)
			try {
				expect(await withTimeout(api.add(2, 3), "add reply")).toBe(5)
				expect(await withTimeout(api.add(10, 7), "second add reply")).toBe(17)
				let callbackValue = ""
				await withTimeout(
					api.callCallback("ready", (value) => (callbackValue = value)),
					"remote callback"
				)
				expect(callbackValue).toBe("godot:ready")
			} finally {
				dispose(api)
			}
			expect(await withTimeout(exit, "worker exit after EOF")).toBe(0)
		})
	}, 60_000)

	test("receives large frames with UTF-8 characters split across stdin writes", async () => {
		await withWorkerWire(async ({ write, response }) => {
			for (const size of [4 * 1024, 64 * 1024]) {
				const value = "x".repeat(size - 4) + "😀"
				const id = `echo-${size}`
				const request = encodeRequest(id, "echo", [value])
				const split = request.indexOf(Buffer.from("😀")) + 2
				await write(request.subarray(0, split))
				await delay(15)
				await write(request.subarray(split))
				expect(await response(id)).toMatchObject({ t: "r", id, v: value })
			}
		})
	}, 60_000)

	test("ignores blank LF and CRLF without confusing them with EOF", async () => {
		await withWorkerWire(async ({ write, response }) => {
			for (const [id, blank] of [
				["lf", "\n"],
				["crlf", "\r\n"]
			]) {
				await write(blank)
				await write(encodeRequest(id, "add", [2, 3], "\r\n"))
				expect(await response(id)).toMatchObject({ t: "r", id, v: 5 })
			}
		})
	}, 60_000)

	test("discards an oversized frame and resumes at the following newline", async () => {
		await withWorkerWire(async ({ write, response, hasResponse }) => {
			await write(
				Buffer.concat([
					encodeRequest("oversized", "echo", ["x".repeat(4 * 1024)]),
					encodeRequest("after", "getInvalidFrameCount", [])
				])
			)
			expect(await response("after")).toMatchObject({ t: "r", id: "after", v: 1 })
			expect(hasResponse("oversized")).toBe(false)
		}, 128)
	}, 60_000)

	test("documents that an idle stdin blocks a worker timer but not microtasks", async () => {
		await withWorkerWire(async ({ write, response, hasResponse }) => {
			await write(encodeRequest("timer", "waitForTimer", []))
			await write(encodeRequest("started", "didStartTimer", []))
			expect(await response("started")).toMatchObject({ t: "r", id: "started", v: true })
			// Keep stdin open and idle beyond the worker handler's 50 ms timer.
			await delay(300)
			expect(hasResponse("timer")).toBe(false)
		})
	}, 60_000)

	test("supports GodotJS as the parent of a stdio child process", async () => {
		const executable = await getGodotExecutable()
		const mainScript = await buildGodotFixture("stdio-main.fixture.js", "stdio-main.js")
		try {
			await importGodotProject(executable)
			const child = spawn(
				executable,
				["--headless", "--path", join(packageRoot, "godot"), "--script", "res://stdio-main.js"],
				{
					env: {
						...process.env,
						KKRPC_TEST_BUN: process.execPath,
						KKRPC_TEST_CHILD: join(packageRoot, "godot", "stdio-node-child.fixture.cjs")
					},
					stdio: ["ignore", "inherit", "inherit"]
				}
			)
			const exit = new Promise<number | null>((resolveExit, rejectExit) => {
				child.once("error", rejectExit)
				child.once("exit", resolveExit)
			})
			void exit.catch(() => {})
			try {
				expect(await exit).toBe(0)
			} finally {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill()
					await withTimeout(
						exit.catch(() => null),
						"parent cleanup"
					)
				}
			}
		} finally {
			await rm(mainScript, { force: true })
		}
	}, 60_000)
})
