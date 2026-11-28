#if canImport(WebKit)
import Foundation
import XCTest
import WebKit
@testable import kkrpc

@MainActor
private final class RecordingScriptRunner: ScriptRunner {
    struct Invocation {
        let script: String
        let arguments: [String: Any]
        let world: WKContentWorld
    }

    private(set) var invocations: [Invocation] = []

    func run(_ script: String, arguments: [String: Any], in world: WKContentWorld) {
        invocations.append(Invocation(script: script, arguments: arguments, world: world))
    }
}

@MainActor
private final class AdmissionGate {
    var allowed: Bool
    private(set) var checks = 0

    init(allowed: Bool) {
        self.allowed = allowed
    }

    func admit() -> Bool {
        checks += 1
        return allowed
    }
}

private actor RecordingTransport: Transport {
    private(set) var messages: [String] = []
    private(set) var admittedWriteCount = 0

    func read() async throws -> String? { nil }

    func write(_ message: String) async throws {
        messages.append(message)
    }

    func writeAdmitted(_ message: String, admit: @escaping @MainActor () -> Bool) async throws {
        admittedWriteCount += 1
        guard await admit() else { return }
        messages.append(message)
    }

    func counts() -> (admittedWrites: Int, writes: Int) {
        (admittedWriteCount, messages.count)
    }

    func close() async {}
}

private func waitForSignal(_ semaphore: DispatchSemaphore) -> Bool {
    semaphore.wait(timeout: .now() + 2) == .success
}

private actor FlushPause {
    private(set) var entered = false
    private var continuation: CheckedContinuation<Void, Never>?
    func wait() async { entered = true; await withCheckedContinuation { continuation = $0 } }
    func resume() { continuation?.resume(); continuation = nil }
}

final class WebViewDeliveryTests: XCTestCase {
    private static let fixedScript = "void window.__kunkunBridgeReceive?.(frame)"

    func testCloseReleasesHeldFlushBeforeItResumesAndWritesNothing() async throws {
        let (runner, gate, transport) = await MainActor.run {
            let runner = RecordingScriptRunner(), gate = AdmissionGate(allowed: true)
            let policy = DeliveryPolicy(script: Self.fixedScript, world: .page, maxFrameBytes: 4096, argumentBuilder: { ["frame": $0] })
            return (runner, gate, WebViewTransport(scriptRunner: runner, channelName: "bridge", deliveryPolicy: policy))
        }
        let pause = FlushPause()
        await transport.setBeforeFlushForTesting { await pause.wait() }
        try await transport.writeAdmitted("one", admit: { gate.admit() })
        try await transport.writeAdmitted("two", admit: { gate.admit() })
        let flushing = Task { await transport.pageDidLoad() }
        for _ in 0..<100 where !(await pause.entered) { try await Task.sleep(nanoseconds: 10_000_000) }
        let entered = await pause.entered
        XCTAssertTrue(entered)
        await transport.close()
        let checks = await MainActor.run { gate.checks }
        XCTAssertEqual(checks, 2, "both held admissions must release before flush resumes")
        await pause.resume()
        _ = await flushing.value
        let count = await MainActor.run { runner.invocations.count }
        XCTAssertEqual(count, 0)
    }

    func testCancelledFlushReleasesHeldAdmissionsBeforeResuming() async throws {
        let (runner, gate, transport) = await MainActor.run {
            let runner = RecordingScriptRunner(), gate = AdmissionGate(allowed: true)
            let policy = DeliveryPolicy(script: Self.fixedScript, world: .page, maxFrameBytes: 4096, argumentBuilder: { ["frame": $0] })
            return (runner, gate, WebViewTransport(scriptRunner: runner, channelName: "bridge", deliveryPolicy: policy))
        }
        let pause = FlushPause()
        await transport.setBeforeFlushForTesting { await pause.wait() }
        try await transport.writeAdmitted("one", admit: { gate.admit() })
        let flushing = Task { await transport.pageDidLoad() }
        for _ in 0..<100 where !(await pause.entered) { try await Task.sleep(nanoseconds: 10_000_000) }
        flushing.cancel()
        for _ in 0..<100 {
            if await MainActor.run(body: { gate.checks == 1 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let checks = await MainActor.run { gate.checks }
        XCTAssertEqual(checks, 1, "cancellation releases while flush is paused")
        await pause.resume()
        _ = await flushing.value
        let count = await MainActor.run { runner.invocations.count }
        XCTAssertEqual(count, 0)
    }

    @MainActor
    func testRejectedAndClosedQueuedWritesReleaseTheirAdmission() async throws {
        let runner = RecordingScriptRunner(), gate = AdmissionGate(allowed: true)
        let policy = DeliveryPolicy(script: Self.fixedScript, world: .page, maxFrameBytes: 2, argumentBuilder: { ["frame": $0] })
        let transport = WebViewTransport(scriptRunner: runner, channelName: "bridge", deliveryPolicy: policy)
        do { try await transport.writeAdmitted("oversize", admit: { gate.admit() }); XCTFail("oversize must fail") } catch {}
        XCTAssertEqual(gate.checks, 1)
        try await transport.writeAdmitted("ok", admit: { gate.admit() })
        await transport.close()
        XCTAssertEqual(gate.checks, 2)
        do { try await transport.writeAdmitted("ok", admit: { gate.admit() }); XCTFail("closed must fail") } catch {}
        XCTAssertEqual(gate.checks, 3)
        XCTAssertTrue(runner.invocations.isEmpty)
    }

    @MainActor
    func testUsesFixedScriptAndPassesHostileFrameOnlyAsArgument() async throws {
        let runner = RecordingScriptRunner()
        let world = WKContentWorld.world(name: "kkrpc-delivery-test")
        let frame = "' \" \\ </script> \u{2028} ${x}"
        let policy = DeliveryPolicy(
            script: Self.fixedScript,
            world: world,
            maxFrameBytes: 4096,
            argumentBuilder: { ["frame": $0] }
        )
        let transport = WebViewTransport(
            scriptRunner: runner,
            channelName: "bridge",
            deliveryPolicy: policy
        )

        await transport.pageDidLoad()
        try await transport.write(frame)

        let invocation = try XCTUnwrap(runner.invocations.first)
        XCTAssertEqual(Data(invocation.script.utf8), Data(Self.fixedScript.utf8))
        XCTAssertEqual(invocation.arguments["frame"] as? String, frame)
        XCTAssertEqual(invocation.arguments.count, 1)
        XCTAssertTrue(invocation.world === world)
    }

    @MainActor
    func testAdmissionFalseSuppressesDispatch() async throws {
        let runner = RecordingScriptRunner()
        let gate = AdmissionGate(allowed: false)
        let policy = DeliveryPolicy(
            script: Self.fixedScript,
            world: .page,
            maxFrameBytes: 4096,
            argumentBuilder: { ["frame": $0] }
        )
        let transport = WebViewTransport(
            scriptRunner: runner,
            channelName: "bridge",
            deliveryPolicy: policy
        )

        // Queue first, then flush so the buffered closure is checked at dispatch.
        try await transport.writeAdmitted("frame", admit: { gate.admit() })
        await transport.pageDidLoad()

        XCTAssertEqual(gate.checks, 1)
        XCTAssertTrue(runner.invocations.isEmpty)
    }

    @MainActor
    func testRefusesAnOutboundFrameOverTheUtf8ByteCap() async throws {
        let runner = RecordingScriptRunner()
        let policy = DeliveryPolicy(
            script: Self.fixedScript,
            world: .page,
            maxFrameBytes: 2,
            argumentBuilder: { ["frame": $0] }
        )
        let transport = WebViewTransport(
            scriptRunner: runner,
            channelName: "bridge",
            deliveryPolicy: policy
        )

        await transport.pageDidLoad()
        var rejectedOverCap = false
        do {
            try await transport.write("éx")
        } catch KkrpcError.encodingError {
            rejectedOverCap = true
        }
        XCTAssertTrue(rejectedOverCap, "a frame over the UTF-8 byte cap must be refused")
        XCTAssertTrue(runner.invocations.isEmpty)

        try await transport.write("é")

        XCTAssertEqual(runner.invocations.count, 1)
        XCTAssertEqual(runner.invocations.first?.arguments["frame"] as? String, "é")
    }

    func testAdmissionIsRecheckedAfterAQueuedMainActorHop() async throws {
        let enteredArguments = DispatchSemaphore(value: 0)
        let continueArguments = DispatchSemaphore(value: 0)
        let (runner, gate, transport) = await MainActor.run {
            let runner = RecordingScriptRunner()
            let gate = AdmissionGate(allowed: true)
            let world = WKContentWorld.world(name: "kkrpc-delayed-delivery-test")
            let policy = DeliveryPolicy(
                script: Self.fixedScript,
                world: world,
                maxFrameBytes: 4096,
                argumentBuilder: { frame in
                    enteredArguments.signal()
                    _ = waitForSignal(continueArguments)
                    gate.allowed = false
                    return ["frame": frame]
                }
            )
            let transport = WebViewTransport(
                scriptRunner: runner,
                channelName: "bridge",
                deliveryPolicy: policy
            )
            return (runner, gate, transport)
        }
        await transport.pageDidLoad()
        let write = Task {
            try await transport.writeAdmitted("queued", admit: { gate.admit() })
        }

        let reachedArguments = waitForSignal(enteredArguments)
        continueArguments.signal()
        XCTAssertTrue(reachedArguments, "the frame reached argument preparation")
        try await write.value

        let result = await MainActor.run { (runner.invocations.count, gate.checks) }
        XCTAssertEqual(result.0, 0)
        XCTAssertEqual(result.1, 1)
    }

    func testWriteOnlyTransportForwardsTheAdmissionClosure() async throws {
        let inner = RecordingTransport()
        let gate = await MainActor.run { AdmissionGate(allowed: false) }
        let transport = WriteOnlyTransport(inner)

        try await transport.writeAdmitted("frame", admit: { gate.admit() })

        let counts = await inner.counts()
        let gateChecks = await MainActor.run { gate.checks }
        XCTAssertEqual(counts.admittedWrites, 1)
        XCTAssertEqual(counts.writes, 0)
        XCTAssertEqual(gateChecks, 1)
    }
}
#endif
