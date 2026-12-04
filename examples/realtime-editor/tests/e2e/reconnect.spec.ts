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

test("a network drop reconnects by itself and both tabs converge", async ({ browser }) => {
	const doc = docName("e2e-reconnect-network")
	const a = await openClient(browser, doc)
	const b = await openClient(browser, doc)
	await a.getByTestId("editor-content").click()
	await a.keyboard.type("base ")
	await expect.poll(() => textOf(b)).toContain("base ")

	await b.context().setOffline(true)
	await b.getByTestId("editor-content").click()
	await b.keyboard.press("ControlOrMeta+End")
	await b.keyboard.type("B-during-drop ")
	await a.getByTestId("editor-content").click()
	await a.keyboard.press("ControlOrMeta+End")
	await a.keyboard.type("A-during-drop")

	await b.context().setOffline(false)
	await expect(b.getByTestId("status")).toHaveText("online")
	await expect.poll(() => textOf(b)).toContain("A-during-drop")
	await expect.poll(() => textOf(a)).toContain("B-during-drop")
	await expectConverged(a, b)
})
