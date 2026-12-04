import { expect, test } from "@playwright/test"
import { openClient, resetDemo } from "./helpers.ts"

test.describe.configure({ mode: "serial" })

test.describe("realtime workbench, two independent clients", () => {
	test("guide counts connected clients and completes as a second client joins", async ({
		browser,
		baseURL
	}, testInfo) => {
		const a = await openClient(browser, "Desktop", baseURL)
		await expect(a.page.getByText("Step 2 of 4")).toBeVisible()
		await expect(a.page.getByTestId("client-count")).toHaveText("1")
		await a.page.screenshot({ path: testInfo.outputPath("01-one-client.png"), fullPage: true })

		const b = await openClient(browser, "Phone", baseURL)
		await expect(a.page.getByTestId("client-count")).toHaveText("2")
		await expect(b.page.getByTestId("client-count")).toHaveText("2")
		await expect(a.page.getByText("Step 3 of 4")).toBeVisible()
		await a.page.screenshot({ path: testInfo.outputPath("02-two-clients.png"), fullPage: true })

		await a.context.close()
		await b.context.close()
	})

	test("an answer on one client appears on the other without a reload", async ({
		browser,
		baseURL
	}, testInfo) => {
		const a = await openClient(browser, "Desktop", baseURL)
		const b = await openClient(browser, "Phone", baseURL)
		await resetDemo(a.page)
		await expect(b.page.getByRole("article", { name: /Which database/ })).toBeVisible()

		// Marker proves B is not reloaded by the update.
		await b.page.evaluate(() => {
			;(window as unknown as { __noReload: number }).__noReload = 42
		})
		const card = a.page.getByRole("article", { name: /Which database/ })
		await card.getByRole("radio", { name: "SQLite" }).click()
		await card.getByRole("button", { name: "Submit answer" }).click()

		await expect(b.page.getByText(/SQLite by Desktop/)).toBeVisible()
		await expect(b.page.getByRole("article", { name: /Which database/ })).toHaveCount(0)
		expect(
			await b.page.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)
		).toBe(42)

		// Both windows converge on the same canonical revision (A learns it from its own stream).
		const rev = (page: typeof a.page) =>
			page
				.locator("header")
				.getByText(/^rev \d+$/)
				.textContent()
		await expect.poll(() => rev(a.page)).toBe(await rev(b.page))
		// The guide is shared state: both windows show the same step after one window answers.
		await expect(a.page.getByText("Step 4 of 4")).toBeVisible()
		await expect(b.page.getByText("Step 4 of 4")).toBeVisible()
		await b.page.screenshot({
			path: testInfo.outputPath("03-other-client-updated.png"),
			fullPage: true
		})

		await a.context.close()
		await b.context.close()
	})

	test("two clients answering at the same time: one decision, the loser is told, both converge", async ({
		browser,
		baseURL
	}, testInfo) => {
		const a = await openClient(browser, "Desktop", baseURL)
		// Phone is held: it submits before it has received the Desktop commit, the real stale-client case.
		const b = await openClient(browser, "Phone", baseURL, { holdInbound: true })
		await resetDemo(a.page)
		// One simulator step moves Beta to 60% and asks the staging question.
		await a.page.getByRole("button", { name: "Advance simulator" }).click()
		const qA = a.page.getByRole("article", { name: /Ship the frontend/ })
		const qB = b.page.getByRole("article", { name: /Ship the frontend/ })
		await expect(qA).toBeVisible()
		await expect(qB).toBeVisible()

		// From here Phone stops receiving frames: it answers from the state it already holds.
		b.hold()
		await qA.getByRole("radio", { name: "Yes, ship it" }).click()
		await qB.getByRole("radio", { name: "Not yet" }).click()
		await qA.getByRole("button", { name: "Submit answer" }).click()
		await qB.getByRole("button", { name: "Submit answer" }).click()

		// Phone still shows the question (frames held), yet the server refuses its answer.
		await expect(b.page.getByText(/Already answered by Desktop/)).toBeVisible()
		await expect(a.page.getByText(/Answer accepted at revision/)).toBeVisible()
		await b.page.screenshot({ path: testInfo.outputPath("04-loser-notice.png"), fullPage: true })

		b.release()
		await expect(b.page.getByRole("article", { name: /Ship the frontend/ })).toHaveCount(0)
		// Exactly one decision for this question, on both windows.
		for (const page of [a.page, b.page]) {
			await expect(
				page.getByText(/chose .* for: Ship the frontend build to staging\?/)
			).toHaveCount(1)
		}
		await expect(b.page.getByText(/Yes, ship it by Desktop/)).toBeVisible()
		await a.page.screenshot({
			path: testInfo.outputPath("04-conflict-desktop.png"),
			fullPage: true
		})

		await a.context.close()
		await b.context.close()
	})

	test("disconnected client stays offline and cannot answer, then catches up on reconnect", async ({
		browser,
		baseURL
	}, testInfo) => {
		const a = await openClient(browser, "Desktop", baseURL)
		const b = await openClient(browser, "Phone", baseURL)
		await resetDemo(a.page)
		await b.page.getByRole("button", { name: "Disconnect this client" }).click()
		await expect(b.page.getByText("Offline (intentional)").first()).toBeVisible()
		await expect(b.page.getByText(/Offline: answers are disabled/)).toBeVisible()
		await expect(b.page.getByRole("button", { name: "Submit answer" }).first()).toBeDisabled()

		// Give the offline client a reason to see a change: a comment on A.
		await a.page
			.getByRole("textbox", { name: /Add a comment/ })
			.fill("written while Phone was offline")
		await a.page.getByRole("button", { name: "Add comment" }).click()
		await expect(a.page.getByText("written while Phone was offline")).toBeVisible()
		// Still offline: no automatic reconnect.
		await b.page.waitForTimeout(500)
		await expect(b.page.getByText("written while Phone was offline")).toHaveCount(0)
		await expect(b.page.getByText("Offline (intentional)").first()).toBeVisible()

		await b.page.getByRole("button", { name: "Reconnect" }).click()
		await expect(b.page.locator('[data-status="online"]')).toBeVisible()
		await expect(b.page.getByText("written while Phone was offline")).toBeVisible()
		await b.page.screenshot({
			path: testInfo.outputPath("05-reconnected-catch-up.png"),
			fullPage: true
		})

		await a.context.close()
		await b.context.close()
	})

	test("guide can be hidden and the choice survives a reload", async ({ browser, baseURL }) => {
		const a = await openClient(browser, "Desktop", baseURL)
		await a.page.getByRole("button", { name: "Hide guide" }).click()
		await expect(a.page.getByRole("button", { name: "Show getting-started guide" })).toBeVisible()
		await a.page.reload()
		await expect(a.page.locator('[data-status="online"]')).toBeVisible()
		await expect(a.page.getByRole("button", { name: "Show getting-started guide" })).toBeVisible()
		await a.page.getByRole("button", { name: "Show getting-started guide" }).click()
		await expect(a.page.getByText("Getting started")).toBeVisible()
		await a.context.close()
	})
})
