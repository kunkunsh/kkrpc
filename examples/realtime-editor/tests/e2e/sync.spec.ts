import { expect, test } from "@playwright/test"
import { closeClients, docName, expectConverged, openClient, textOf } from "./helpers.ts"

test.afterEach(closeClients)

test("onboarding counts a second tab and shows success once it is open", async ({ browser }) => {
	const doc = docName("e2e-onboarding")
	const a = await openClient(browser, doc)
	await expect(a.getByTestId("clients")).toHaveText("1")
	await expect(a.getByTestId("onboarding")).toContainText("Open a second tab to see sync")

	const opened = a.context().waitForEvent("page")
	await a.getByRole("link", { name: "Open second tab" }).click()
	const b = await opened
	await expect(b.getByTestId("status")).toHaveText("online")

	await expect(a.getByTestId("clients")).toHaveText("2")
	await expect(a.getByTestId("onboarding")).toContainText("Success")
})

test("typing in one tab appears in the other, both ways", async ({ browser }) => {
	const doc = docName("e2e-typing")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)

	await a.getByTestId("editor-content").click()
	await a.keyboard.type("hello from A")
	await expect.poll(() => textOf(b)).toContain("hello from A")

	await b.getByTestId("editor-content").click()
	await b.keyboard.press("ControlOrMeta+End")
	await b.keyboard.type(" and hello from B")
	await expect.poll(() => textOf(a)).toContain("and hello from B")
	await expect(b.getByTestId("preview")).toContainText("hello from A")
	await expectConverged(a, b)
})

test("concurrent typing in both tabs converges to identical text with all 40 characters", async ({
	browser
}) => {
	const doc = docName("e2e-concurrent")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	await b.getByTestId("editor-content").click()

	await Promise.all([
		a.keyboard.type("ABCDEFGHIJKLMNOPQRST"),
		b.keyboard.type("abcdefghijklmnopqrst")
	])

	await expectConverged(a, b)
	const merged = await textOf(a)
	expect(merged.length).toBe(40)
	for (const ch of "ABCDEFGHIJKLMNOPQRST" + "abcdefghijklmnopqrst") expect(merged).toContain(ch)
})
