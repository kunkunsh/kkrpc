import { expect, type Browser, type Page } from "@playwright/test"

/**
 * The server counts every open connection, not per document. Each spec file registers this with
 * `test.afterEach(closeClients)` so one test's tabs never show up in the next test's "clients" count.
 */
export async function closeClients({ browser }: { browser: Browser }): Promise<void> {
	for (const context of browser.contexts()) await context.close()
}

/**
 * A document id unique to this test run. The server keeps documents in memory for the whole Playwright run, so
 * repeated runs (--repeat-each) must not share a document, or they would see each other's text.
 */
export function docName(base: string): string {
	return `${base}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** Each client is its own browser context, so anything that syncs between two clients went through the server. */
export async function openClient(browser: Browser, docId: string, query = ""): Promise<Page> {
	const context = await browser.newContext()
	const page = await context.newPage()
	await page.goto(`/?doc=${docId}${query}`)
	await expect(page.getByTestId("status")).toHaveText("online")
	return page
}

/** The document text as this page's editor sees it (read-only handle exposed by main.tsx). */
export function textOf(page: Page): Promise<string> {
	return page.evaluate(() =>
		(window as unknown as { __editor: { text(): string } }).__editor.text()
	)
}

/** Waits until both pages hold the same text. Reads inside the poll, so every attempt sees fresh text. */
export async function expectConverged(a: Page, b: Page): Promise<void> {
	await expect(async () => {
		expect(await textOf(b)).toBe(await textOf(a))
	}).toPass()
}

/** Numeric value of a metric cell. */
export async function metric(page: Page, testId: string): Promise<number> {
	return Number((await page.getByTestId(testId).textContent()) ?? "NaN")
}
