/**
 * Cuts code samples out of real source files by line markers, so the page cannot drift from the code.
 *
 * A region starts at the first line whose trimmed text equals `start` (searched after `after`, if given)
 * and ends at the first later line with the same trimmed text AND the same indentation as the start line.
 * Matching on indentation keeps `}` or `})` from closing on a nested brace. A missing marker or file throws,
 * so a stale marker fails `bun run codegen` (and therefore dev, build and test:e2e).
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export interface RegionSpec {
	/** Path relative to the project root, for example "src/shared/api.ts". */
	file: string
	/** Optional line that must appear first; the start marker is searched after it. */
	after?: string
	start: string
	/** May equal `start` to cut a single line. */
	end: string
}

export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

const indentOf = (line: string): string => /^\s*/.exec(line)?.[0] ?? ""

export function extractRegion(spec: RegionSpec, root: string = PROJECT_ROOT): string {
	const where = `${spec.file}`
	let text: string
	try {
		text = readFileSync(join(root, spec.file), "utf8")
	} catch (error) {
		throw new Error(
			`cannot read ${where}: ${error instanceof Error ? error.message : String(error)}`
		)
	}
	const lines = text.split("\n")

	let from = 0
	if (spec.after !== undefined) {
		const anchor = lines.findIndex((line) => line.trim() === spec.after)
		if (anchor < 0) throw new Error(`marker not found in ${where}: after "${spec.after}"`)
		from = anchor + 1
	}
	const s = lines.findIndex((line, i) => i >= from && line.trim() === spec.start)
	if (s < 0)
		throw new Error(
			`marker not found in ${where}: start "${spec.start}"${spec.after ? ` (after "${spec.after}")` : ""}`
		)

	const indent = indentOf(lines[s]!)
	const e = lines.findIndex(
		(line, i) => i >= s && line.trim() === spec.end && indentOf(line) === indent
	)
	if (e < 0)
		throw new Error(
			`marker not found in ${where}: end "${spec.end}" with indentation of start line`
		)

	// Remove the start line's indentation from every line, so the sample begins at column 0.
	return lines
		.slice(s, e + 1)
		.map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
		.join("\n")
}
