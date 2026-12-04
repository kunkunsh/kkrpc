import { describe, expect, test } from "bun:test"
import { fromBase64, isEmptyUpdate, toBase64 } from "../../src/shared/model.ts"

function randomBytes(length: number, seed: number): Uint8Array {
	let s = seed >>> 0
	const out = new Uint8Array(length)
	for (let i = 0; i < length; i++) {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0
		out[i] = s >>> 24
	}
	return out
}

describe("base64 codec", () => {
	for (const length of [0, 1, 2, 3, 100_000]) {
		test(`round trip for ${length} bytes`, () => {
			const bytes = randomBytes(length, length + 1)
			const back = fromBase64(toBase64(bytes))
			expect(back.length).toBe(length)
			expect(back).toEqual(bytes)
		})
	}

	test("round trip for every byte value", () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, i) => i)
		expect(fromBase64(toBase64(bytes))).toEqual(bytes)
	})

	test("empty input encodes to the empty string", () => {
		expect(toBase64(new Uint8Array(0))).toBe("")
	})
})

describe("isEmptyUpdate", () => {
	test("exactly two zero bytes is an empty update", () => {
		expect(isEmptyUpdate(new Uint8Array([0, 0]))).toBe(true)
	})

	test("other lengths and values are not empty updates", () => {
		expect(isEmptyUpdate(new Uint8Array([0]))).toBe(false)
		expect(isEmptyUpdate(new Uint8Array([0, 0, 0]))).toBe(false)
		expect(isEmptyUpdate(new Uint8Array([0, 1]))).toBe(false)
		expect(isEmptyUpdate(new Uint8Array([]))).toBe(false)
	})
})
