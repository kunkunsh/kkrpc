import Foundation
import XCTest
#if canImport(WebKit)
import WebKit
#endif
@testable import kkrpc

// MARK: - Deterministic synchronisation helpers

/// A gate a test opens when it wants a suspended handler to continue. A
/// cancellation-resistant handler waits here: the continuation is not tied to
/// task cancellation, so only `open()` releases it.
private final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        await withCheckedContinuation { continuation in
            lock.lock()
            if opened {
                lock.unlock()
                continuation.resume()
            } else {
                waiters.append(continuation)
                lock.unlock()
            }
        }
    }

    func open() {
        lock.lock()
        opened = true
        let pending = waiters
        waiters = []
        lock.unlock()
        pending.forEach { $0.resume() }
    }
}

/// A counter that can be awaited without polling: `wait(for:)` returns as soon
/// as the count reaches the target.
private final class AsyncCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var stored = 0
    private var waiters: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }

    func increment() {
        lock.lock()
        stored += 1
        let ready = waiters.filter { $0.target <= stored }
        waiters.removeAll { $0.target <= stored }
        lock.unlock()
        ready.forEach { $0.continuation.resume() }
    }

    func wait(for target: Int) async {
        await withCheckedContinuation { continuation in
            lock.lock()
            if stored >= target {
                lock.unlock()
                continuation.resume()
            } else {
                waiters.append((target, continuation))
                lock.unlock()
            }
        }
    }
}

/// Raised by ``withTestTimeout`` when the bounded operation did not finish.
private struct TestTimedOut: Error {}

/// Resumes a continuation at most once, whichever task gets there first.
private final class FirstOutcome<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Error>?

    init(_ continuation: CheckedContinuation<T, Error>) {
        self.continuation = continuation
    }

    func resume(_ result: Result<T, Error>) {
        lock.lock()
        let pending = continuation
        continuation = nil
        lock.unlock()
        pending?.resume(with: result)
    }
}

/// Races an operation against a bounded wait, so a RED run fails instead of
/// hanging. The losing task is abandoned, not awaited.
private func withTestTimeout<T: Sendable>(
    _ seconds: Double,
    _ operation: @escaping @Sendable () async -> T
) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
        let first = FirstOutcome(continuation)
        Task {
            first.resume(.success(await operation()))
        }
        Task {
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            first.resume(.failure(TestTimedOut()))
        }
    }
}

/// Awaits `operation`, failing the test rather than hanging when it does not
/// finish in time.
@discardableResult
private func bounded<T: Sendable>(
    _ label: String,
    seconds: Double = 2,
    file: StaticString = #filePath,
    line: UInt = #line,
    _ operation: @escaping @Sendable () async -> T
) async -> T? {
    do {
        return try await withTestTimeout(seconds, operation)
    } catch {
        XCTFail("timed out waiting for \(label)", file: file, line: line)
        return nil
    }
}

private func waitForSignal(_ semaphore: DispatchSemaphore) -> Bool {
    semaphore.wait(timeout: .now() + 2) == .success
}

// MARK: - Transports

/// Records outbound frames and signals every write, so a test can await the
/// writes a dispatch produced. `writeAdmitted` runs the admission closure exactly
/// as a delivery transport would, and records the attempt either way.
private actor RecordingTransport: Transport {
    private(set) var written: [String] = []
    private(set) var admittedWriteCount = 0
    private var writeHook: (@Sendable (String) -> Void)?
    private let changes: AsyncStream<Void>
    private let changeSignal: AsyncStream<Void>.Continuation
    private let admissionChanges: AsyncStream<Void>
    private let admissionSignal: AsyncStream<Void>.Continuation

    init() {
        var writes: AsyncStream<Void>.Continuation!
        self.changes = AsyncStream { writes = $0 }
        self.changeSignal = writes
        var admissions: AsyncStream<Void>.Continuation!
        self.admissionChanges = AsyncStream { admissions = $0 }
        self.admissionSignal = admissions
    }

    func read() async throws -> String? { nil }

    func write(_ message: String) async throws {
        written.append(message)
        changeSignal.yield()
        writeHook?(message)
    }

    func writeAdmitted(_ message: String, admit: @escaping @MainActor () -> Bool) async throws {
        admittedWriteCount += 1
        admissionSignal.yield()
        guard await admit() else { return }
        written.append(message)
        changeSignal.yield()
        writeHook?(message)
    }

    func close() async {
        changeSignal.finish()
        admissionSignal.finish()
    }

    func setWriteHook(_ hook: @escaping @Sendable (String) -> Void) {
        writeHook = hook
    }

    func response(id: String) -> [String: Any]? {
        responses(id: id).first
    }

    func responses(id: String) -> [[String: Any]] {
        written.compactMap { try? decodeMessage($0) }.filter { $0["id"] as? String == id }
    }

    func responseCount() -> Int { written.count }

    func frameCount() -> Int { written.count }

    func waitForWrites(_ count: Int) async {
        if written.count >= count { return }
        for await _ in changes {
            if written.count >= count { return }
        }
    }

    func waitForAdmittedWrites(_ count: Int) async {
        if admittedWriteCount >= count { return }
        for await _ in admissionChanges {
            if admittedWriteCount >= count { return }
        }
    }
}

/// Hands a fixed script of frames to the server's own read loop, then records
/// what the server writes back.
private actor FeedTransport: Transport {
    private var frames: [String]
    private(set) var written: [String] = []
    private let changes: AsyncStream<Void>
    private let changeSignal: AsyncStream<Void>.Continuation

    init(frames: [String]) {
        self.frames = frames
        var writes: AsyncStream<Void>.Continuation!
        self.changes = AsyncStream { writes = $0 }
        self.changeSignal = writes
    }

    func read() async throws -> String? {
        frames.isEmpty ? nil : frames.removeFirst()
    }

    func write(_ message: String) async throws {
        written.append(message)
        changeSignal.yield()
    }

    func close() async { changeSignal.finish() }

    func response(id: String) -> [String: Any]? {
        written.compactMap { try? decodeMessage($0) }.first { $0["id"] as? String == id }
    }

    func responseIDs() -> [String] {
        written.compactMap { (try? decodeMessage($0))?["id"] as? String }
    }

    func waitForWrites(_ count: Int) async {
        if written.count >= count { return }
        for await _ in changes {
            if written.count >= count { return }
        }
    }
}

// MARK: - A recording peer with a pending call

/// A stand-in for a client's pending-call table: it settles the first response
/// for a reserved id and counts every settlement.
private final class PendingPeer: @unchecked Sendable {
    private final class Box {
        var settled: [String: Any]?
        var continuation: CheckedContinuation<[String: Any], Never>?
    }

    private let lock = NSLock()
    private var boxes: [String: Box] = [:]
    private var settlements: [String: Int] = [:]

    func reserve(id: String) {
        lock.lock()
        defer { lock.unlock() }
        if boxes[id] == nil { boxes[id] = Box() }
    }

    func settlementCount(id: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return settlements[id] ?? 0
    }

    func deliver(_ frame: String) {
        guard let message = try? decodeMessage(frame),
              let id = message["id"] as? String else { return }
        lock.lock()
        guard let box = boxes[id] else {
            lock.unlock()
            return
        }
        settlements[id, default: 0] += 1
        let continuation = box.continuation
        box.continuation = nil
        box.settled = message
        lock.unlock()
        continuation?.resume(returning: message)
    }

    func value(id: String) async -> [String: Any] {
        await withCheckedContinuation { continuation in
            lock.lock()
            let box = boxes[id] ?? Box()
            boxes[id] = box
            if let settled = box.settled {
                lock.unlock()
                continuation.resume(returning: settled)
            } else {
                box.continuation = continuation
                lock.unlock()
            }
        }
    }
}

#if canImport(WebKit)
@MainActor
private final class RecordingScriptRunner: ScriptRunner {
    struct Invocation {
        let script: String
        let arguments: [String: Any]
    }

    private(set) var invocations: [Invocation] = []
    var onRun: ((Invocation) -> Void)?

    func run(_ functionBody: String, arguments: [String: Any], in world: WKContentWorld) {
        let invocation = Invocation(script: functionBody, arguments: arguments)
        invocations.append(invocation)
        onRun?(invocation)
    }
}
#endif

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

// MARK: - Frames

private func jsonFrame(_ payload: [String: Any]) -> String {
    (try? encodeMessage(payload)) ?? ""
}

private func request(
    id: String,
    op: String = "call",
    path: [String],
    args: [Any]? = nil
) -> String {
    var payload: [String: Any] = ["t": "q", "id": id, "op": op, "p": path]
    if let args { payload["a"] = args }
    return jsonFrame(payload)
}

private func errorName(_ response: [String: Any]?) -> String? {
    (response?["e"] as? [String: Any])?["n"] as? String
}

private let firstID = "11111111-1111-4111-8111-111111111111"
private let secondID = "22222222-2222-4222-8222-222222222222"
private let thirdID = "33333333-3333-4333-8333-333333333333"
private let fourthID = "44444444-4444-4444-8444-444444444444"

// MARK: - K4: async handler dispatch

final class AsyncHandlerTests: XCTestCase {
    /// An `AsyncHandler` in the api tree is called and its value is the response.
    /// Before K4 the same tree answered `Method not callable`.
    func testAsyncHandlerIsServedInsteadOfMethodNotCallable() async throws {
        let transport = RecordingTransport()
        let snapshot: AsyncHandler = { (args: [Any]) async throws -> Any in
            "snapshot:\(args.first ?? "none")"
        }
        let api: [String: Any] = [
            "apps": [
                "snapshot": snapshot
            ]
        ]
        let server = Server(transport: transport, api: api)

        await server.accept(request(id: firstID, path: ["apps", "snapshot"], args: ["one"]))
        await bounded("the async handler's response") { await transport.waitForWrites(1) }

        let response = await transport.response(id: firstID)
        XCTAssertEqual(response?["v"] as? String, "snapshot:one")
        XCTAssertNil(response?["e"])
        let writes = await transport.responseCount()
        XCTAssertEqual(writes, 1)
    }

    /// A handler suspended on a continuation does not block the read loop: a
    /// later request is answered first and the delayed result arrives after it.
    func testReadLoopKeepsServingWhileAHandlerIsSuspended() async throws {
        let gate = Gate()
        let entered = AsyncCounter()
        let transport = FeedTransport(frames: [
            request(id: firstID, path: ["apps", "slow"]),
            request(id: secondID, path: ["apps", "fast"])
        ])
        let api: [String: Any] = [
            "apps": [
                "slow": { (_: [Any]) async throws -> Any in
                    entered.increment()
                    await gate.wait()
                    return "slow-result"
                } as AsyncHandler,
                "fast": { (_: [Any]) async throws -> Any in
                    "fast-result"
                } as AsyncHandler
            ]
        ]
        let server = Server(transport: transport, api: api)

        await bounded("the fast request's response") { await transport.waitForWrites(1) }
        let ids = await transport.responseIDs()
        XCTAssertEqual(ids.first, secondID, "the later request must be answered while the first is suspended")
        let fast = await transport.response(id: secondID)
        XCTAssertEqual(fast?["v"] as? String, "fast-result")

        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 1, "the suspended call is still a live operation")

        gate.open()
        await bounded("the delayed response") { await transport.waitForWrites(2) }
        let slow = await transport.response(id: firstID)
        XCTAssertEqual(slow?["v"] as? String, "slow-result")
        await server.waitUntilIdleForTesting()
        let idle = await server.liveOperationCountForTesting
        XCTAssertEqual(idle, 0)
        await server.close()
    }

    /// A thrown error becomes an error response.
    func testThrownErrorBecomesAnErrorResponse() async throws {
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    throw KkrpcError.rpcError(name: "Boom", message: "handler failed")
                } as AsyncHandler
            ]
        ]
        let server = Server(transport: transport, api: api)

        await server.accept(request(id: firstID, path: ["apps", "page"]))
        await bounded("the error response") { await transport.waitForWrites(1) }

        let response = await transport.response(id: firstID)
        XCTAssertEqual(errorName(response), "Boom")
        XCTAssertNil(response?["v"])
    }

    /// `Server.close()` cancels an in-flight handler and writes no response for
    /// the cancelled operation.
    func testCloseCancelsInFlightWorkAndWritesNoResponse() async throws {
        let entered = AsyncCounter()
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    entered.increment()
                    try await Task.sleep(nanoseconds: 5_000_000_000)
                    return "late"
                } as AsyncHandler
            ]
        ]
        let server = Server(transport: transport, api: api)

        await server.accept(request(id: firstID, path: ["apps", "page"]))
        await bounded("the handler to start") { await entered.wait(for: 1) }
        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 1)

        await server.close()
        await server.waitUntilIdleForTesting()

        let writes = await transport.responseCount()
        XCTAssertEqual(writes, 0, "a cancelled operation writes no response")
        let after = await server.liveOperationCountForTesting
        XCTAssertEqual(after, 0)
    }

    /// `callTimeout` cancels the handler and answers `Timeout`; the slot stays
    /// live until the handler has actually returned.
    func testCallTimeoutAnswersTimeout() async throws {
        let entered = AsyncCounter()
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    entered.increment()
                    try await Task.sleep(nanoseconds: 5_000_000_000)
                    return "late"
                } as AsyncHandler
            ]
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(callTimeout: 0.2)
        )

        await server.accept(request(id: firstID, path: ["apps", "page"]))
        await bounded("the timeout answer", seconds: 2) { await transport.waitForWrites(1) }

        let response = await transport.response(id: firstID)
        XCTAssertEqual(errorName(response), "Timeout")
        XCTAssertNil(response?["v"])

        await server.waitUntilIdleForTesting()
        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 0)
        let writes = await transport.responseCount()
        XCTAssertEqual(writes, 1, "a late result must not be written after the timeout answer")
    }

    /// `AdmittedResult.admit` decides whether the response is written.
    func testAdmittedResultHonoursItsClosure() async throws {
        let transport = RecordingTransport()
        let gate = await MainActor.run { AdmissionGate(allowed: false) }
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    AdmittedResult(value: "visible", admit: { gate.admit() })
                } as AsyncHandler
            ]
        ]
        let server = Server(transport: transport, api: api)

        await server.accept(request(id: firstID, path: ["apps", "page"]))
        await bounded("the admitted write attempt") { await transport.waitForAdmittedWrites(1) }

        let suppressed = await transport.responseCount()
        let checks = await MainActor.run { gate.checks }
        XCTAssertEqual(suppressed, 0, "a false admission writes nothing")
        XCTAssertEqual(checks, 1, "the admission closure runs once, at dispatch")

        await MainActor.run { gate.allowed = true }
        await server.accept(request(id: secondID, path: ["apps", "page"]))
        await bounded("the admitted response") { await transport.waitForWrites(1) }

        let response = await transport.response(id: secondID)
        XCTAssertEqual(response?["v"] as? String, "visible")
        let checksAfter = await MainActor.run { gate.checks }
        XCTAssertEqual(checksAfter, 2)
    }

    func testAdmittedResultReleasesItsFenceWhenResponseCannotEncode() async {
        let transport = RecordingTransport()
        let gate = await MainActor.run { AdmissionGate(allowed: true) }
        let api: [String: Any] = ["apps": ["page": { (_: [Any]) async throws -> Any in
            AdmittedResult(value: Double.nan, admit: { gate.admit() })
        } as AsyncHandler]]
        let server = Server(transport: transport, api: api)
        await server.accept(request(id: firstID, path: ["apps", "page"]))
        await server.waitUntilIdleForTesting()
        let checks = await MainActor.run { gate.checks }
        let writes = await transport.responseCount()
        XCTAssertEqual(checks, 1)
        XCTAssertEqual(writes, 0)
    }

    /// Eight ordinary calls cannot consume two additional, path-scoped control slots.
    func testReservedControlSlotsRemainAvailableAtSaturation() async throws {
        let gate = Gate()
        let entered = AsyncCounter()
        let transport = RecordingTransport()
        let slow: AsyncHandler = { _ in
            entered.increment()
            await gate.wait()
            return "done"
        }
        let server = Server(
            transport: transport,
            api: ["quickLook": ["start": slow, "cancel": slow, "status": slow]],
            policy: ServerPolicy(maxInFlight: 8, reservedControlSlots: 2,
                                 controlPaths: [["quickLook", "cancel"], ["quickLook", "status"]])
        )
        defer { gate.open() }
        for i in 0..<8 {
            await server.accept(request(id: "00000000-0000-4000-8000-00000000000\(i)", path: ["quickLook", "start"]))
        }
        await bounded("eight ordinary handlers") { await entered.wait(for: 8) }
        let ordinary = "10000000-0000-4000-8000-000000000001"
        await server.accept(request(id: ordinary, path: ["quickLook", "start"]))
        await bounded("ordinary rejection") { await transport.waitForWrites(1) }
        let ordinaryResult = await transport.response(id: ordinary)
        XCTAssertEqual(errorName(ordinaryResult), "Busy")

        await server.accept(request(id: "20000000-0000-4000-8000-000000000001", path: ["quickLook", "cancel"]))
        await server.accept(request(id: "20000000-0000-4000-8000-000000000002", path: ["quickLook", "status"]))
        await bounded("two control handlers") { await entered.wait(for: 10) }
        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 10)
        let eleventh = "30000000-0000-4000-8000-000000000001"
        await server.accept(request(id: eleventh, path: ["quickLook", "start"]))
        await bounded("eleventh rejection") { await transport.waitForWrites(2) }
        let eleventhResult = await transport.response(id: eleventh)
        XCTAssertEqual(errorName(eleventhResult), "Busy")
        gate.open()
        await bounded("all admitted responses") { await transport.waitForWrites(12) }
        await server.waitUntilIdleForTesting()
    }

    /// The ninth live operation gets `Busy`; the first eight are still answered.
    func testNinthLiveCallGetsBusy() async throws {
        let gate = Gate()
        let entered = AsyncCounter()
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    entered.increment()
                    await gate.wait()
                    return "done"
                } as AsyncHandler
            ]
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(maxInFlight: 8)
        )

        let admittedIDs = (0..<8).map { "00000000-0000-4000-8000-00000000000\($0)" }
        for id in admittedIDs {
            await server.accept(request(id: id, path: ["apps", "page"]))
        }
        await bounded("the eight handlers to start") { await entered.wait(for: 8) }

        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 8)

        await server.accept(request(id: firstID, path: ["apps", "page"]))
        await bounded("the Busy answer") { await transport.waitForWrites(1) }
        let busy = await transport.response(id: firstID)
        XCTAssertEqual(errorName(busy), "Busy")
        XCTAssertNil(busy?["v"])

        gate.open()
        await bounded("the eight results") { await transport.waitForWrites(9) }
        for id in admittedIDs {
            let response = await transport.response(id: id)
            XCTAssertEqual(response?["v"] as? String, "done")
        }
        await server.waitUntilIdleForTesting()
        let idle = await server.liveOperationCountForTesting
        XCTAssertEqual(idle, 0)
    }

    /// The same id sent again while the first request is live is discarded: one
    /// handler invocation, one response (the original result), and the pending
    /// call settles successfully.
    func testDuplicateLiveRequestIdIsSilentlyDiscarded() async throws {
        let gate = Gate()
        let entered = AsyncCounter()
        let calls = AsyncCounter()
        let peer = PendingPeer()
        peer.reserve(id: firstID)
        let transport = RecordingTransport()
        await transport.setWriteHook { peer.deliver($0) }

        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    calls.increment()
                    entered.increment()
                    await gate.wait()
                    return "original-result"
                } as AsyncHandler
            ]
        ]
        let server = Server(transport: transport, api: api)

        let frame = request(id: firstID, path: ["apps", "page"])
        await server.accept(frame)
        await bounded("the handler to start") { await entered.wait(for: 1) }

        await server.accept(frame)
        await server.accept(frame)
        XCTAssertEqual(calls.value, 1, "a duplicate id must not invoke the handler again")
        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 1, "the duplicate must not add or replace a slot")
        let early = await transport.responseCount()
        XCTAssertEqual(early, 0, "a duplicate produces no response of its own")

        gate.open()
        let settled = await bounded("the pending call to settle") { await peer.value(id: firstID) }
        XCTAssertEqual(settled?["v"] as? String, "original-result")
        let settlementCount = peer.settlementCount(id: firstID)
        XCTAssertEqual(settlementCount, 1, "the original caller settles exactly once")
        let responses = await transport.responses(id: firstID)
        XCTAssertEqual(responses.count, 1)
        XCTAssertEqual(responses.first?["v"] as? String, "original-result")
        XCTAssertNil(responses.first?["e"])
        await server.waitUntilIdleForTesting()
    }

    /// A duplicate sent after a `Timeout` answer is still discarded while the
    /// handler runs; the id becomes reusable only after it finished.
    func testDuplicateAfterTimeoutKeepsTheSlotThenTheIdIsReusable() async throws {
        let gate = Gate()
        let entered = AsyncCounter()
        let calls = AsyncCounter()
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    calls.increment()
                    entered.increment()
                    await gate.wait()
                    return "finished-\(calls.value)"
                } as AsyncHandler
            ]
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(callTimeout: 0.2)
        )

        let frame = request(id: firstID, path: ["apps", "page"])
        await server.accept(frame)
        await bounded("the timeout answer") { await transport.waitForWrites(1) }
        let timedOut = await transport.response(id: firstID)
        XCTAssertEqual(errorName(timedOut), "Timeout")

        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 1, "a timed-out handler keeps its slot until it returns")

        await server.accept(frame)
        XCTAssertEqual(calls.value, 1)
        let writes = await transport.responseCount()
        XCTAssertEqual(writes, 1, "the third duplicate writes nothing")
        let stillLive = await server.liveOperationCountForTesting
        XCTAssertEqual(stillLive, 1)

        gate.open()
        await server.waitUntilIdleForTesting()
        let idle = await server.liveOperationCountForTesting
        XCTAssertEqual(idle, 0)
        let after = await transport.responseCount()
        XCTAssertEqual(after, 1, "the late result must not be written")

        // The id is accepted again now that the first operation finished.
        await server.accept(frame)
        await bounded("the reused id's response") { await transport.waitForWrites(2) }
        let reused = await transport.responses(id: firstID)
        XCTAssertEqual(reused.count, 2, "one Timeout answer, then one result for the reused id")
        XCTAssertEqual(reused.last?["v"] as? String, "finished-2")
        XCTAssertEqual(calls.value, 2)
        await server.waitUntilIdleForTesting()
    }

    /// Eight handlers that ignore cancellation keep eight slots live after their
    /// timeouts, so a ninth call is still `Busy`; the slots clear only when the
    /// handlers return.
    func testCancellationResistantHandlersKeepTheirSlotsUntilTheyReturn() async throws {
        let gate = Gate()
        let entered = AsyncCounter()
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    entered.increment()
                    await gate.wait()
                    return "done"
                } as AsyncHandler
            ]
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(maxInFlight: 8, callTimeout: 0.2)
        )

        let ids = (0..<8).map { "00000000-0000-4000-8000-00000000010\($0)" }
        for id in ids {
            await server.accept(request(id: id, path: ["apps", "page"]))
        }
        await bounded("the eight timeouts") { await transport.waitForWrites(8) }

        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 8, "timed-out handlers keep their slots")

        await server.accept(request(id: firstID, path: ["apps", "page"]))
        await bounded("the Busy answer") { await transport.waitForWrites(9) }
        let busy = await transport.response(id: firstID)
        XCTAssertEqual(errorName(busy), "Busy")

        gate.open()
        await server.waitUntilIdleForTesting()
        let idle = await server.liveOperationCountForTesting
        XCTAssertEqual(idle, 0)
        let total = await transport.responseCount()
        XCTAssertEqual(total, 9, "eight Timeout answers and one Busy; no late results")
        for id in ids {
            let response = await transport.response(id: id)
            XCTAssertEqual(errorName(response), "Timeout")
        }
    }

    /// The duplicate check runs before the concurrency bound: a duplicate never
    /// produces `Busy` and never counts against `maxInFlight`.
    func testDuplicateIsCheckedBeforeTheConcurrencyBound() async throws {
        let gate = Gate()
        let entered = AsyncCounter()
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    entered.increment()
                    await gate.wait()
                    return "ok"
                } as AsyncHandler
            ]
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(maxInFlight: 1)
        )

        let frame = request(id: firstID, path: ["apps", "page"])
        await server.accept(frame)
        await bounded("the handler to start") { await entered.wait(for: 1) }
        await server.accept(frame)
        let afterDuplicate = await transport.responseCount()
        XCTAssertEqual(afterDuplicate, 0, "a duplicate is discarded, not answered with Busy")

        await server.accept(request(id: secondID, path: ["apps", "page"]))
        await bounded("the Busy answer") { await transport.waitForWrites(1) }
        let busy = await transport.response(id: secondID)
        XCTAssertEqual(errorName(busy), "Busy")

        gate.open()
        await bounded("the original result") { await transport.waitForWrites(2) }
        let original = await transport.response(id: firstID)
        XCTAssertEqual(original?["v"] as? String, "ok")
        await server.waitUntilIdleForTesting()
    }
}

#if canImport(WebKit)
extension AsyncHandlerTests {
    /// The per-reply admission closure travels with an `AdmittedResult` through a
    /// real `Channel` (so through `WriteOnlyTransport`) and is evaluated at
    /// dispatch: a closure that flips to false stops the script call.
    func testAdmissionFlipsThroughChannelAndWriteOnlyTransport() async throws {
        let enteredArguments = DispatchSemaphore(value: 0)
        let continueArguments = DispatchSemaphore(value: 0)
        let admittedSignal = DispatchSemaphore(value: 0)
        let gate = await MainActor.run { AdmissionGate(allowed: true) }
        let (runner, transport) = await MainActor.run { () -> (RecordingScriptRunner, WebViewTransport) in
            let runner = RecordingScriptRunner()
            let policy = DeliveryPolicy(
                script: "void window.__receive?.(frame)",
                world: .page,
                maxFrameBytes: 4096,
                argumentBuilder: { frame in
                    enteredArguments.signal()
                    _ = continueArguments.wait(timeout: .now() + 2)
                    // The document was replaced while the script was held.
                    gate.allowed = false
                    return ["frame": frame]
                }
            )
            let transport = WebViewTransport(
                scriptRunner: runner,
                channelName: "bridge",
                deliveryPolicy: policy
            )
            return (runner, transport)
        }

        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    AdmittedResult(value: "reply", admit: {
                        let allowed = gate.admit()
                        admittedSignal.signal()
                        return allowed
                    })
                } as AsyncHandler
            ]
        ]
        let channel = Channel(transport: transport, api: api)
        await transport.pageDidLoad()
        await transport.deliver(request(id: firstID, path: ["apps", "page"]))

        let reachedPreparation = waitForSignal(enteredArguments)
        continueArguments.signal()
        XCTAssertTrue(reachedPreparation, "the response reached argument preparation")
        let admitted = waitForSignal(admittedSignal)
        XCTAssertTrue(admitted, "the admission closure must run")

        let invocations = await MainActor.run { runner.invocations.count }
        let checks = await MainActor.run { gate.checks }
        XCTAssertEqual(invocations, 0, "admit() == false must suppress the script call")
        XCTAssertEqual(checks, 1)
        await channel.close()
    }

    /// The same path delivers the response when the closure admits it.
    func testAdmittedResultIsDeliveredThroughTheChannel() async throws {
        let runSignal = DispatchSemaphore(value: 0)
        let gate = await MainActor.run { AdmissionGate(allowed: true) }
        let (runner, transport) = await MainActor.run { () -> (RecordingScriptRunner, WebViewTransport) in
            let runner = RecordingScriptRunner()
            runner.onRun = { _ in runSignal.signal() }
            let policy = DeliveryPolicy(
                script: "void window.__receive?.(frame)",
                world: .page,
                maxFrameBytes: 4096,
                argumentBuilder: { frame in ["frame": frame] }
            )
            let transport = WebViewTransport(
                scriptRunner: runner,
                channelName: "bridge",
                deliveryPolicy: policy
            )
            return (runner, transport)
        }
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    AdmittedResult(value: "reply", admit: { gate.admit() })
                } as AsyncHandler
            ]
        ]
        let channel = Channel(transport: transport, api: api)
        await transport.pageDidLoad()
        await transport.deliver(request(id: secondID, path: ["apps", "page"]))

        XCTAssertTrue(waitForSignal(runSignal), "the admitted response must reach the page")
        let invocations = await MainActor.run { runner.invocations }
        let frame = try XCTUnwrap(invocations.first?.arguments["frame"] as? String)
        let message = try decodeMessage(frame)
        XCTAssertEqual(message["id"] as? String, secondID)
        XCTAssertEqual(message["v"] as? String, "reply")
        await channel.close()
    }
}
#endif
