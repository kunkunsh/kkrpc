import { defineConfig, devices } from "@playwright/test"

/**
 * Real browsers, real server. Each client in a test is its own browser context
 * (separate cookies, storage and sockets), so any sync between them goes through
 * the server. Requires `pnpm build` (Playwright's webServer serves dist/ from the
 * kkrpc server) and an installed Google Chrome (channel "chrome").
 */
const PORT = Number(process.env.KKRPC_E2E_PORT ?? 8790)

export default defineConfig({
	testDir: "tests/e2e",
	fullyParallel: false,
	workers: 1,
	retries: 0,
	timeout: 60_000,
	expect: { timeout: 10_000 },
	reporter: [["list"]],
	outputDir: "test-results",
	use: {
		baseURL: `http://127.0.0.1:${PORT}`,
		channel: "chrome",
		trace: "retain-on-failure",
		screenshot: "only-on-failure"
	},
	webServer: {
		command: "bun run src/server/main.ts",
		url: `http://127.0.0.1:${PORT}/healthz`,
		reuseExistingServer: false,
		timeout: 30_000,
		env: { KKRPC_WORKBENCH_PORT: String(PORT) }
	},
	projects: [
		{
			name: "desktop",
			testIgnore: /phone\.spec\.ts/,
			use: {
				...devices["Desktop Chrome"],
				channel: "chrome",
				viewport: { width: 1280, height: 900 }
			}
		},
		{
			name: "phone",
			testMatch: /phone\.spec\.ts/,
			use: { ...devices["Pixel 7"], channel: "chrome" }
		}
	]
})
