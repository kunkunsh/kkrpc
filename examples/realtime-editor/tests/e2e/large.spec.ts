import { expect, test } from "@playwright/test"
import { closeClients, docName, metric, openClient, textOf } from "./helpers.ts"

test.afterEach(closeClients)

test("a keystroke in a 500-page document sends and renders only a few bytes and blocks", async ({
	browser
}) => {
	const doc = docName("e2e-large-sample")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)

	await a.getByTestId("load-sample").click()
	await expect
		.poll(() => metric(b, "metric-doc-chars"), { timeout: 60_000 })
		.toBeGreaterThan(1_000_000)
	await expect.poll(() => metric(b, "metric-doc-chars")).toBe(await metric(a, "metric-doc-chars"))

	// Warm-up edit at the end: the first preview update after load also counts the initial lazy mounts,
	// so take that cost here and measure the keystroke at the top on its own.
	await a.getByTestId("editor-content").click()
	await a.keyboard.press("ControlOrMeta+End")
	await a.keyboard.type(".")
	await expect.poll(() => textOf(b)).toMatch(/\.$/)

	const sentBefore = await metric(a, "metric-total-out")
	await a.keyboard.press("ControlOrMeta+Home")
	await a.keyboard.type("Z")
	// Wait for this keystroke's push before reading its size.
	await expect.poll(() => metric(a, "metric-total-out")).toBeGreaterThan(sentBefore)
	expect(await metric(a, "metric-last-out")).toBeLessThan(200)

	await expect.poll(() => textOf(b)).toMatch(/^Z/)
	expect(await metric(b, "metric-last-in")).toBeLessThan(200)
	expect(await metric(b, "metric-blocks-changed")).toBeLessThanOrEqual(3)
	expect(await metric(b, "metric-rendered")).toBeLessThanOrEqual(3)
	const total = await metric(b, "metric-blocks-total")
	expect(total).toBeGreaterThan(2000)
	expect(await metric(b, "metric-mounted")).toBeLessThan(total / 2)
})

test("a late joiner receives the whole document in one transfer", async ({ browser }) => {
	const doc = docName("e2e-large-late")
	const a = await openClient(browser, doc)
	await a.getByTestId("load-sample").click()
	await expect
		.poll(() => metric(a, "metric-doc-chars"), { timeout: 60_000 })
		.toBeGreaterThan(1_000_000)
	const docChars = await metric(a, "metric-doc-chars")

	const c = await openClient(browser, doc)
	await expect.poll(() => metric(c, "metric-doc-chars"), { timeout: 60_000 }).toBe(docChars)
	const received = await metric(c, "metric-total-in")
	expect(received).toBeGreaterThanOrEqual(docChars)
	expect(received).toBeLessThan(docChars * 2)
})
