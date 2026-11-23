// @ts-check

const { expose } = require("../dist/mod.cjs")
const { godotStdioTransport } = require("../dist/godot.cjs")
const { OS, SceneTree } = require("godot")

class KkrpcStdioWorker extends SceneTree {
	_initialize() {
		const configuredLimit = OS.get_environment("KKRPC_TEST_MAX_FRAME_BYTES")
		let invalidFrameCount = 0
		const transport = godotStdioTransport({
			maxFrameBytes: configuredLimit ? Number(configuredLimit) : undefined,
			onInvalidFrame() {
				invalidFrameCount++
			}
		})
		let timerStarted = false
		this.controller = expose(
			{
				async add(left, right) {
					await Promise.resolve()
					return left + right
				},
				getInvalidFrameCount() {
					return invalidFrameCount
				},
				echo(value) {
					return value
				},
				async waitForTimer() {
					timerStarted = true
					await new Promise((resolve) => setTimeout(resolve, 50))
					return true
				},
				async didStartTimer() {
					await Promise.resolve()
					return timerStarted
				},
				async callCallback(value, callback) {
					callback(`godot:${value}`)
				}
			},
			transport
		)
		transport.onClose(() => this.quit(0))
	}

	_finalize() {
		this.controller?.dispose()
	}
}

exports.default = KkrpcStdioWorker
