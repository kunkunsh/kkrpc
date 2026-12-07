import { execFileSync } from "node:child_process"
import { constants } from "node:fs"
import { access, chmod, readdir } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "bun"

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(__dirname, "..")

async function findGodotExecutable(directory: string): Promise<string | undefined> {
	let entries
	try {
		entries = await readdir(directory, { withFileTypes: true })
	} catch {
		return undefined
	}
	for (const entry of entries) {
		const entryPath = join(directory, entry.name)
		if (entry.isDirectory()) {
			const executable = await findGodotExecutable(entryPath)
			if (executable) return executable
		} else if (/^godot(?:\.exe|$|.*\.(?:x86_64|arm64|amd64))$/i.test(entry.name)) {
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

async function resolveGodotBin(): Promise<string> {
	if (process.env.GODOT_BIN) return process.env.GODOT_BIN
	const candidate = await findGodotExecutable(
		resolve(projectRoot, "../../packages/kkrpc/godot/.editor-4.6.1")
	)
	if (candidate) return candidate
	throw new Error(
		"GodotJS executable not found. Run `pnpm --filter kkrpc prepare:godot-js` or set GODOT_BIN."
	)
}

console.log("Building GodotJS bundle...")
const buildProc = Bun.spawnSync(["bun", "run", "scripts/build-godot.ts"], {
	cwd: projectRoot,
	stdio: ["inherit", "inherit", "inherit"]
})
if (!buildProc.success) process.exit(1)

const godotPath = await resolveGodotBin()
const godotDir = join(projectRoot, "godot")

console.log("Importing GodotJS project...")
execFileSync(godotPath, ["--headless", "--editor", "--path", godotDir, "--quit"], {
	stdio: "inherit",
	timeout: 30_000
})

const webPort = process.env.KKRPC_WEB_PORT || "4173"
const lanIps: string[] = []
for (const entries of Object.values(networkInterfaces())) {
	for (const net of entries ?? []) {
		if (net.family === "IPv4" && !net.internal) lanIps.push(net.address)
	}
}
console.log("")
console.log("==========================================================")
console.log("  Neon Dodger x kkrpc")
console.log(`  Local Web Controller : http://127.0.0.1:${webPort}`)
for (const ip of lanIps) {
	console.log(`  LAN Web Controller   : http://${ip}:${webPort}`)
}
console.log("  (Focus browser to drive WASD/Arrows -> Godot!)")
console.log("==========================================================")
console.log("")

const gameProc = spawn([godotPath, "--path", godotDir], {
	cwd: projectRoot,
	env: {
		...process.env,
		KKRPC_BUN_BIN: process.execPath,
		KKRPC_DIRECTOR_SCRIPT: join(projectRoot, "src/server.ts"),
		KKRPC_WEB_PORT: webPort
	},
	stdio: ["inherit", "inherit", "inherit"]
})

await gameProc.exited
