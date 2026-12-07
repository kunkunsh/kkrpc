import { expect, test } from "@playwright/test"
import { closeClients } from "./helpers.ts"

test.afterEach(closeClients)

/** Distinct inline color styles inside the visible copy of a code block (light or dark variant). */
async function visibleColorStyles(figure: import("@playwright/test").Locator): Promise<number> {
	return figure.evaluate((el) => {
		const variants = [...el.querySelectorAll<HTMLElement>(":scope > div")]
		const visible = variants.find((v) => getComputedStyle(v).display !== "none")
		if (!visible) return 0
		const styles = new Set<string>()
		for (const span of visible.querySelectorAll<HTMLElement>("span[style]"))
			styles.add(span.getAttribute("style") ?? "")
		return styles.size
	})
}

test("the How it works section expands, and the open state is remembered", async ({ page }) => {
	await page.goto("/")
	await expect(page.getByTestId("status")).toHaveText("online")
	const explainer = page.getByTestId("explainer")
	await expect(explainer).not.toContainText("What this demo shows")

	await page.getByTestId("explainer-toggle").click()
	await expect(explainer).toContainText("What this demo shows")
	await expect(page.getByTestId("explainer-toggle")).toHaveAttribute("aria-expanded", "true")

	await page.reload()
	await expect(page.getByTestId("explainer")).toContainText("What this demo shows")
})

test("code samples are highlighted, and the compile-error samples show the real compiler text", async ({
	page
}) => {
	await page.goto("/")
	await page.getByTestId("explainer-toggle").click()

	const blocks = page.getByTestId("code-block")
	const count = await blocks.count()
	expect(count).toBeGreaterThanOrEqual(5)
	for (let i = 0; i < count; i++) {
		// Shiki gives each token its own color, so a highlighted block has more than one style.
		expect(await visibleColorStyles(blocks.nth(i))).toBeGreaterThan(1)
	}

	await expect(page.locator('[data-sample="errorField"]')).toContainText(
		"Object literal may only specify known properties, but 'updat' does not exist"
	)
	await expect(page.locator('[data-sample="errorMethod"]')).toContainText(
		"Property 'puhs' does not exist on type"
	)
})

test("the keystroke journey is an SVG diagram that fits the page", async ({ page }) => {
	await page.goto("/?doc=" + "journey-" + Date.now())
	await page.getByRole("button", { name: /how it works/i }).click()
	const diagram = page.getByTestId("journey-diagram")
	await diagram.scrollIntoViewIfNeeded()
	await expect(diagram).toBeVisible()
	await expect(diagram.locator("text", { hasText: "docs.push(update)" })).toBeVisible()
	const box = await diagram.boundingBox()
	expect(box && box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
})
