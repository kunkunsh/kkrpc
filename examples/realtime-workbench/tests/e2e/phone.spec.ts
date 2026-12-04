import { expect, test } from "@playwright/test"
import { openClient } from "./helpers.ts"

test("phone viewport: no horizontal scroll, answer targets at least 44px tall", async ({
	browser,
	baseURL
}, testInfo) => {
	const a = await openClient(browser, "Phone", baseURL)
	const overflow = await a.page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	)
	expect(overflow).toBeLessThanOrEqual(0)
	const radio = a.page.getByRole("radio").first()
	const box = await radio.boundingBox()
	expect(box && box.height >= 44).toBe(true)
	await a.page.screenshot({ path: testInfo.outputPath("06-phone.png"), fullPage: true })
	await a.context.close()
})
