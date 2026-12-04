import { expect, test } from "@playwright/test"
import { closeClients, docName, textOf } from "./helpers.ts"

test.afterEach(closeClients)

test("phone layout: no horizontal scroll, Editor/Preview toggle, typing works", async ({
	page
}) => {
	await page.goto("/")
	await expect(page.getByTestId("status")).toHaveText("online")
	await expect(page.getByTestId("tab-editor")).toBeVisible()

	const overflow = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		inner: window.innerWidth
	}))
	expect(overflow.scroll).toBeLessThanOrEqual(overflow.inner)

	await expect(page.getByTestId("editor-content")).toBeVisible()
	await page.getByTestId("tab-preview").click()
	await expect(page.getByTestId("preview")).toBeVisible()
	await expect(page.getByTestId("editor-content")).toBeHidden()

	await page.getByTestId("tab-editor").click()
	await expect(page.getByTestId("editor-content")).toBeVisible()
	await page.getByTestId("editor-content").click()
	await page.keyboard.press("ControlOrMeta+End")
	await page.keyboard.type(" phone-typed")
	await expect.poll(() => textOf(page)).toContain("phone-typed")
})

test("phone layout with the How it works section open: no horizontal scroll", async ({ page }) => {
	await page.goto("/")
	await expect(page.getByTestId("status")).toHaveText("online")
	await page.getByTestId("explainer-toggle").click()
	await expect(page.getByTestId("explainer")).toContainText("Limits")
	const overflow = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		inner: window.innerWidth
	}))
	expect(overflow.scroll).toBeLessThanOrEqual(overflow.inner)
})

test("phone: the collaborators strip wraps and does not overflow with several tabs", async ({
	page
}) => {
	const doc = docName("e2e-phone-people")
	await page.goto(`/?doc=${doc}`)
	await expect(page.getByTestId("status")).toHaveText("online")
	const others = []
	for (let i = 0; i < 3; i++) {
		const context = await page.context().browser()!.newContext()
		const p = await context.newPage()
		await p.goto(`/?doc=${doc}`)
		await expect(p.getByTestId("status")).toHaveText("online")
		others.push(p)
	}
	await expect(page.getByTestId("collaborator")).toHaveCount(4)
	const overflow = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		inner: window.innerWidth
	}))
	expect(overflow.scroll).toBeLessThanOrEqual(overflow.inner)
})
