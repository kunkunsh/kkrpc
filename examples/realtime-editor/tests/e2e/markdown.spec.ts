import { expect, test } from "@playwright/test"
import { closeClients, docName, openClient, textOf } from "./helpers.ts"

test.afterEach(closeClients)

test("GFM markdown renders in the preview, and a blank line inside a fence keeps one code block", async ({
	browser
}) => {
	const doc = docName("e2e-markdown-gfm")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	// insertText, not type: CodeMirror continues a list on Enter, which would change the typed source.
	await a.keyboard.insertText(
		"# Heading\n\nsome **bold** text\n\n- item one\n- item two\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n"
	)
	const preview = b.getByTestId("preview")
	await expect(preview.locator("h1")).toHaveText("Heading")
	await expect(preview.locator("strong")).toHaveText("bold")
	await expect(preview.locator("li")).toHaveCount(2)
	await expect(preview.locator("table th")).toHaveCount(2)
	await expect(preview.locator("pre")).toHaveCount(1)
	await expect(preview.locator("pre")).toContainText("const b = 2")
})

test("typed HTML, script and javascript links never execute in another tab", async ({
	browser
}) => {
	const doc = docName("e2e-markdown-xss")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	await a.keyboard.type(
		'<img src=x onerror="window.__pwned=1"> <script>window.__pwned=1</script> [x](javascript:window.__pwned=1)'
	)
	await expect.poll(() => textOf(b)).toContain("onerror")
	await expect(b.getByTestId("preview")).toContainText("x")

	expect(
		await b.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)
	).toBeUndefined()
	const preview = b.getByTestId("preview")
	await expect(preview.locator("img")).toHaveCount(0)
	await expect(preview.locator("script")).toHaveCount(0)
	await expect(preview.locator('a[href^="javascript:"]')).toHaveCount(0)
})

test("a markdown image is never fetched", async ({ browser }) => {
	const doc = docName("e2e-markdown-image")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	const requested: string[] = []
	b.on("request", (req) => {
		if (req.url().includes("127.0.0.1:1")) requested.push(req.url())
	})
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("![probe](http://127.0.0.1:1/x.png)")
	await expect(b.getByTestId("preview")).toContainText("[image: probe]")
	expect(requested).toEqual([])
})
