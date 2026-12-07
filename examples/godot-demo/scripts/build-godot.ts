import { dirname, join } from "path"
import { fileURLToPath } from "url"
import { build } from "bun"

const __dirname = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(__dirname, "..")

const result = await build({
	entrypoints: [join(projectRoot, "src/godot/main.ts")],
	outdir: join(projectRoot, "godot"),
	external: ["godot"],
	format: "cjs",
	target: "browser",
	minify: {
		syntax: true,
		whitespace: true
	}
})

if (result.success) {
	console.log("✓ GodotJS bundle built successfully")
} else {
	console.error("✗ GodotJS build failed")
	process.exit(1)
}
