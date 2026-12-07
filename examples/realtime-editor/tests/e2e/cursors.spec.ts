import { expect, test } from "@playwright/test"
import { closeClients, docName, openClient, textOf } from "./helpers.ts"

test.afterEach(closeClients)

async function nameOf(page: import("@playwright/test").Page): Promise<string> {
	return page.evaluate(
		() =>
			(window as unknown as { __editor: { identity(): { name: string } } }).__editor.identity().name
	)
}

test("a remote caret and name show up in another tab, and the collaborators strip lists the tab", async ({
	browser
}) => {
	const doc = docName("e2e-cursor-caret")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	const nameA = await nameOf(a)

	await a.getByTestId("editor-content").click()
	await a.keyboard.type("hello from A")

	await expect(b.getByTestId("collaborators")).toContainText(nameA)
	await expect(b.locator(".cm-ySelectionCaret")).toHaveCount(1)
	await expect(b.locator(".cm-ySelectionInfo")).toHaveText(nameA)
})

test("a selection made in one tab is highlighted in another", async ({ browser }) => {
	const doc = docName("e2e-cursor-select")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("select these words")
	await expect.poll(() => textOf(b)).toContain("select these words")

	await a.keyboard.press("ControlOrMeta+End")
	for (let i = 0; i < 5; i++) await a.keyboard.press("Shift+ArrowLeft")
	await expect(b.locator(".cm-ySelection").first()).toBeVisible()
})

test("a remote insert above a remote cursor keeps the cursor on its own word", async ({
	browser
}) => {
	const doc = docName("e2e-cursor-anchor")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("hello world")
	await expect.poll(() => textOf(b)).toContain("hello world")

	// B types at the top of the document, far from A's cursor.
	await b.getByTestId("editor-content").click()
	await b.keyboard.press("ControlOrMeta+Home")
	await b.keyboard.type(">>> ")
	await expect.poll(() => textOf(a)).toBe(">>> hello world")

	// A keeps typing where it was: the character lands after "world", not at the old offset.
	await a.keyboard.type("!")
	await expect.poll(() => textOf(a)).toBe(">>> hello world!")
	await expect.poll(() => textOf(b)).toBe(">>> hello world!")
})

test("a tab that closes takes its caret and name with it", async ({ browser }) => {
	const doc = docName("e2e-cursor-close")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("bye")
	await expect(b.locator(".cm-ySelectionCaret")).toHaveCount(1)
	await expect(b.getByTestId("collaborator")).toHaveCount(2)

	await a.close()
	await expect(b.getByTestId("collaborator")).toHaveCount(1)
	await expect(b.locator(".cm-ySelectionCaret")).toHaveCount(0)
})

test("going offline drops each other's cursors, and reconnecting brings them back", async ({
	browser
}) => {
	const doc = docName("e2e-cursor-offline")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	const nameA = await nameOf(a)
	const nameB = await nameOf(b)
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("A is here")
	await expect(b.locator(".cm-ySelectionCaret")).toHaveCount(1)

	await a.getByTestId("toggle-connection").click()
	await expect(a.getByTestId("status")).toHaveText("offline")
	await expect(b.locator(".cm-ySelectionCaret")).toHaveCount(0)
	await expect(b.getByTestId("collaborators")).not.toContainText(nameA)
	await expect(a.getByTestId("collaborators")).not.toContainText(nameB)

	await a.getByTestId("toggle-connection").click()
	await expect(a.getByTestId("status")).toHaveText("online")
	await expect(b.getByTestId("collaborators")).toContainText(nameA)
	await expect(a.getByTestId("collaborators")).toContainText(nameB)
	await expect(b.locator(".cm-ySelectionCaret")).toHaveCount(1)
})
