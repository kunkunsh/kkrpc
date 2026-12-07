import { expect, test } from "@playwright/test"
import { closeClients, docName, expectConverged, openClient, textOf } from "./helpers.ts"

test.afterEach(closeClients)

test("Disconnect and Reconnect: offline edits in both tabs merge", async ({ browser }) => {
	const doc = docName("e2e-reconnect-button")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("start ")
	await expect.poll(() => textOf(b)).toContain("start ")

	await b.getByTestId("toggle-connection").click()
	await expect(b.getByTestId("status")).toHaveText("offline")
	await expect(b.getByTestId("toggle-connection")).toHaveText("Reconnect")

	await a.getByTestId("editor-content").click()
	await a.keyboard.press("ControlOrMeta+End")
	await a.keyboard.type(" A-live")
	await b.getByTestId("editor-content").click()
	await b.keyboard.press("ControlOrMeta+End")
	await b.keyboard.type(" B-offline")
	// While B is offline, A's edit has not reached it.
	expect(await textOf(b)).not.toContain("A-live")

	await b.getByTestId("toggle-connection").click()
	await expect(b.getByTestId("status")).toHaveText("online")
	await expect.poll(() => textOf(b)).toContain("A-live")
	await expect.poll(() => textOf(a)).toContain("B-offline")
	await expectConverged(a, b)
})

test("a dropped socket reconnects by itself and both tabs converge", async ({ browser }) => {
	const doc = docName("e2e-reconnect-network")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc, "&e2e=1")
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("base ")
	await expect.poll(() => textOf(b)).toContain("base ")

	// A real drop: B's WebSocket is closed underneath the session (setOffline would keep it open).
	const reconnects = () =>
		b.evaluate(
			() =>
				(
					window as unknown as { __editor: { snapshot(): { metrics: { reconnects: number } } } }
				).__editor.snapshot().metrics.reconnects
		)
	expect(await reconnects()).toBe(0)
	await b.evaluate(() =>
		(window as unknown as { __editor: { dropSocketForTest(): void } }).__editor.dropSocketForTest()
	)
	await b.getByTestId("editor-content").click()
	await b.keyboard.press("ControlOrMeta+End")
	await b.keyboard.type("B-during-drop ")
	await a.getByTestId("editor-content").click()
	await a.keyboard.press("ControlOrMeta+End")
	await a.keyboard.type("A-during-drop")

	await expect.poll(reconnects).toBe(1)
	await expect(b.getByTestId("status")).toHaveText("online")
	await expect.poll(() => textOf(b)).toContain("A-during-drop")
	await expect.poll(() => textOf(a)).toContain("B-during-drop")
	await expectConverged(a, b)
})
