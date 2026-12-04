import { expect, test } from "@playwright/test"
import { closeClients, docName } from "./helpers.ts"

test.afterEach(closeClients)

/** Two independent browser contexts: anything that syncs between them went through the server. */
test("typing in one tab appears in the other, rendered as markdown", async ({ browser }) => {
	const doc = docName("smoke")
	const a = await (await browser.newContext()).newPage()
	const b = await (await browser.newContext()).newPage()
	await a.goto(`/?doc=${doc}`)
	await b.goto(`/?doc=${doc}`)
	await expect(a.getByTestId("status")).toHaveText("online")
	await expect(b.getByTestId("status")).toHaveText("online")
	await expect(a.getByTestId("clients")).toHaveText("2")

	await a.getByTestId("editor-content").click()
	await a.keyboard.type("# Hello from A\n\nsome **bold** text")
	await expect(b.getByTestId("preview").locator("h1")).toHaveText("Hello from A")
	await expect(b.getByTestId("preview").locator("strong")).toHaveText("bold")

	await b.getByTestId("editor-content").click()
	await b.keyboard.press("ControlOrMeta+End")
	await b.keyboard.type("\n\nreply from B")
	await expect(a.getByTestId("preview")).toContainText("reply from B")
	const textA = await a.evaluate(() => (window as any).__editor.text())
	const textB = await b.evaluate(() => (window as any).__editor.text())
	expect(textA).toBe(textB)
})
