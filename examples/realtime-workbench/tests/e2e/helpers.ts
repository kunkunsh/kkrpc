import { expect, type Browser, type Page } from "@playwright/test"

export interface TestClient {
	context: Awaited<ReturnType<Browser["newContext"]>>
	page: Page
	/** Start holding server stream frames (holdInbound clients only). RPC replies are not held. */
	hold: () => void
	/** Deliver every frame held back so far, in order. */
	release: () => void
}

/**
 * Opens a client in its own isolated browser context and waits for the first live snapshot.
 *
 * With holdInbound, the client's server-to-page WebSocket frames are queued once `hold()` is
 * called, while its outgoing requests still go through. A test can then make the client act on
 * state it has not received yet (the real stale-client case) and deliver the queue with release().
 */
export async function openClient(
	browser: Browser,
	label: string,
	baseURL: string | undefined,
	options: { holdInbound?: boolean } = {}
): Promise<TestClient> {
	const context = await browser.newContext()
	const page = await context.newPage()
	let holding = false
	let openGate: () => void = () => {}
	let gate: Promise<void> = Promise.resolve()
	const arm = () => {
		gate = new Promise<void>((resolve) => {
			openGate = resolve
		})
	}
	if (options.holdInbound) {
		arm()
		await page.routeWebSocket(/\/rpc$/, (ws) => {
			const server = ws.connectToServer()
			ws.onMessage((message) => server.send(message))
			server.onMessage(async (message) => {
				// Hold only stream values (snapshots, presence). RPC replies still arrive, so the
				// held client's own answer gets the server's real verdict.
				if (holding && isStreamValue(message)) await gate
				ws.send(message)
			})
			server.onClose(() => ws.close())
			ws.onClose(() => server.close())
		})
	}
	await page.goto(`${baseURL}/?label=${encodeURIComponent(label)}`)
	await expect(page.locator('[data-status="online"]')).toBeVisible()
	return {
		context,
		page,
		hold: () => {
			if (!options.holdInbound) throw new Error("client was not opened with holdInbound")
			holding = true
		},
		release: () => {
			if (!options.holdInbound) return
			holding = false
			openGate()
			arm()
		}
	}
}

function isStreamValue(message: string | Buffer | unknown): boolean {
	if (typeof message !== "string") return false
	try {
		return (JSON.parse(message) as { t?: string }).t === "sr"
	} catch {
		return false
	}
}

/** Demo reset from a client, so every test starts from the seed state. */
export async function resetDemo(page: Page) {
	await page.getByRole("button", { name: "Reset demo" }).first().click()
	await expect(page.getByText(/Demo reset: everyone now sees the seed state/)).toBeVisible()
}
