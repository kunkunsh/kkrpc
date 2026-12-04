import { describe, expect, test } from "bun:test"
import { extractRegion } from "../../scripts/code-sample-source.ts"

const ROOT = `${import.meta.dir}/../..`

describe("code sample extraction by line markers", () => {
	test("cuts the EditorAPI interface out of the real file", () => {
		const text = extractRegion(
			{ file: "src/shared/api.ts", start: "export interface EditorAPI {", end: "}" },
			ROOT
		)
		expect(text.startsWith("export interface EditorAPI {")).toBe(true)
		expect(text.endsWith("}")).toBe(true)
		expect(text).toContain("docs: {")
	})

	test("fails when the start marker is not in the file", () => {
		expect(() =>
			extractRegion(
				{ file: "src/shared/api.ts", start: "export interface NoSuchThing {", end: "}" },
				ROOT
			)
		).toThrow(/marker not found.*NoSuchThing/)
	})

	test("fails when the end marker is not in the file after the start", () => {
		expect(() =>
			extractRegion(
				{ file: "src/shared/api.ts", start: "export interface EditorAPI {", end: "NO END LINE" },
				ROOT
			)
		).toThrow(/marker not found.*NO END LINE/)
	})

	test("fails when the file itself is missing", () => {
		expect(() =>
			extractRegion({ file: "src/does/not/exist.ts", start: "x", end: "y" }, ROOT)
		).toThrow(/cannot read/)
	})
})

describe("the sample list", () => {
	test("every sample's source markers resolve against the real files", async () => {
		// Importing the list runs every extraction; a stale marker throws here.
		const { CODE_SAMPLES } = await import("../../scripts/code-samples.ts")
		expect(CODE_SAMPLES.length).toBeGreaterThanOrEqual(5)
		for (const sample of CODE_SAMPLES) expect(sample.code.length).toBeGreaterThan(0)
		expect(CODE_SAMPLES.filter((s) => s.typeChecked).length).toBe(2)
	})
})
