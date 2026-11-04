import Foundation
import XCTest
@testable import kkrpc

// MARK: - Bounded waits
//
// Every assertion that could hang on the defect under test runs under a bound,
// so a RED run fails with a message instead of a stuck test process.

private struct ShutdownTestTimedOut: Error {}

/// Resumes a continuation at most once, whichever task gets there first.
private final class ShutdownFirstResult<T>: @unchecked Sendable {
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

private func shutdownTimeout<T: Sendable>(
    _ seconds: Double,
    _ operation: @escaping @Sendable () async -> T
) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
        let first = ShutdownFirstResult(continuation)
        Task {
            first.resume(.success(await operation()))
        }
        Task {
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            first.resume(.failure(ShutdownTestTimedOut()))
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
        return try await shutdownTimeout(seconds, operation)
    } catch {
        XCTFail("timed out waiting for \(label)", file: file, line: line)
        return nil
    }
}

// MARK: - Deterministic synchronisation

/// A gate a test opens when it wants a handler to continue. The continuation is
/// not tied to task cancellation, so it also models a handler that ignores it.
private final class ShutdownGate: @unchecked Sendable {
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

/// A counter that can be awaited without polling.
private final class ShutdownCounter: @unchecked Sendable {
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

// MARK: - Peer transport

/// The far side of a channel: records what it is sent, answers nothing unless a
/// test delivers a frame, and reports how often it was closed.
private actor ShutdownPeerTransport: Transport {
    private(set) var written: [String] = []
    private(set) var writeAttempts = 0
    private(set) var closeCount = 0
    private var inbox: [String] = []
    private var waitingRead: CheckedContinuation<String?, Never>?
    private var isClosed = false
    private var writeWaiters: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []

    func read() async throws -> String? {
        if !inbox.isEmpty { return inbox.removeFirst() }
        if isClosed { return nil }
        return await withCheckedContinuation { continuation in
            if isClosed {
                continuation.resume(returning: nil)
            } else if !inbox.isEmpty {
                continuation.resume(returning: inbox.removeFirst())
            } else {
                waitingRead = continuation
            }
        }
    }

    func write(_ message: String) async throws {
        writeAttempts += 1
        guard !isClosed else { throw KkrpcError.transportClosed }
        written.append(message.trimmingCharacters(in: .whitespacesAndNewlines))
        let ready = writeWaiters.filter { $0.target <= written.count }
        writeWaiters.removeAll { $0.target <= written.count }
        ready.forEach { $0.continuation.resume() }
    }

    func close() async {
        closeCount += 1
        isClosed = true
        if let waitingRead {
            self.waitingRead = nil
            waitingRead.resume(returning: nil)
        }
    }

    /// Hands the next frame to the channel's read loop.
    func deliver(_ line: String) {
        if let waitingRead {
            self.waitingRead = nil
            waitingRead.resume(returning: line)
        } else {
            inbox.append(line)
        }
    }

    func waitForWrites(_ count: Int) async {
        if written.count >= count { return }
        await withCheckedContinuation { continuation in
            if written.count >= count {
                continuation.resume()
            } else {
                writeWaiters.append((count, continuation))
            }
        }
    }

    func frames() -> [[String: Any]] {
        written.compactMap { try? decodeMessage($0) }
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

private let shutdownFirstID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
private let shutdownSecondID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

// MARK: - K5: shutdown of both halves

final class ChannelShutdownTests: XCTestCase {
    /// `Channel.close()` while a handler is suspended cancels the operation and
    /// writes no response for it. (The assertion moved here from K4, which only
    /// covered `Server.close()`.)
    func testCloseWhileAHandlerIsSuspendedCancelsItAndWritesNoResponse() async throws {
        let entered = ShutdownCounter()
        let cancelled = ShutdownCounter()
        let transport = ShutdownPeerTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) async throws -> Any in
                    entered.increment()
                    do {
                        try await Task.sleep(nanoseconds: 200_000_000)
                    } catch {
                        cancelled.increment()
                        throw error
                    }
                    return "late"
                } as AsyncHandler
            ]
        ]
        let channel = Channel(transport: transport, api: api)

        await transport.deliver(request(id: shutdownFirstID, path: ["apps", "page"]))
        await bounded("the handler to start") { await entered.wait(for: 1) }
        let liveBefore = await channel.liveOperationCountForTesting()
        XCTAssertEqual(liveBefore, 1)

        await channel.close()
        let idle = await bounded("the cancelled handler to finish") {
            await channel.waitUntilIdleForTesting()
            return true
        }
        XCTAssertEqual(idle, true, "close() must cancel the in-flight operation")

        XCTAssertEqual(cancelled.value, 1, "the handler must observe the cancellation")
        let attempts = await transport.writeAttempts
        XCTAssertEqual(attempts, 0, "a cancelled operation must not even attempt a response")
        let liveAfter = await channel.liveOperationCountForTesting()
        XCTAssertEqual(liveAfter, 0)
    }

    /// A pending call is settled with `transportClosed` when the channel closes;
    /// before K5 it never settles.
    func testAPendingCallRejectsWithTransportClosedOnClose() async throws {
        let transport = ShutdownPeerTransport()
        let channel = Channel(transport: transport, api: [:])

        let call = Task { try await channel.call(method: "apps.page") }
        _ = await bounded("the request write") { await transport.waitForWrites(1) }
        await channel.close()

        let outcome = await bounded("the pending call", seconds: 3) { () -> String in
            do {
                _ = try await call.value
                return "resolved"
            } catch let error as KkrpcError {
                if case .transportClosed = error { return "transportClosed" }
                return "other"
            } catch {
                return "other"
            }
        }

        XCTAssertEqual(outcome, "transportClosed")
        let pending = await channel.pendingCountForTesting()
        XCTAssertEqual(pending, 0, "close() drops every pending continuation")
    }

    /// Every pending call settles, not just the first, and none is left behind.
    func testCloseSettlesEveryPendingCall() async throws {
        let transport = ShutdownPeerTransport()
        let channel = Channel(transport: transport, api: [:])

        let first = Task { try await channel.call(method: "apps.page") }
        let second = Task { try await channel.call(method: "apps.history") }
        _ = await bounded("the two request writes") { await transport.waitForWrites(2) }
        await channel.close()

        let outcomes = await bounded("both pending calls", seconds: 3) { () -> [String] in
            var results: [String] = []
            for call in [first, second] {
                do {
                    _ = try await call.value
                    results.append("resolved")
                } catch let error as KkrpcError {
                    if case .transportClosed = error {
                        results.append("transportClosed")
                    } else {
                        results.append("other")
                    }
                } catch {
                    results.append("other")
                }
            }
            return results
        }

        XCTAssertEqual(outcomes, ["transportClosed", "transportClosed"])
    }

    /// `close()` twice is a no-op: the transport is closed exactly once.
    func testCloseIsIdempotentAndClosesTheTransportOnce() async throws {
        let transport = ShutdownPeerTransport()
        let channel = Channel(transport: transport, api: [:])

        await channel.close()
        await channel.close()

        let closes = await transport.closeCount
        XCTAssertEqual(closes, 1, "the transport is closed once, not once per close() call")
    }

    /// A call after `close()` fails with `transportClosed` instead of hanging.
    func testACallAfterCloseIsRefused() async throws {
        let transport = ShutdownPeerTransport()
        let channel = Channel(transport: transport, api: [:])
        await channel.close()

        let outcome = await bounded("the post-close call") { () -> String in
            do {
                _ = try await channel.call(method: "apps.page")
                return "resolved"
            } catch let error as KkrpcError {
                if case .transportClosed = error { return "transportClosed" }
                return "other"
            } catch {
                return "other"
            }
        }

        XCTAssertEqual(outcome, "transportClosed")
        let attempts = await transport.writeAttempts
        XCTAssertEqual(attempts, 0, "a closed channel writes nothing")
    }

    /// `Client.close()` drops its callback records.
    func testClientCloseDropsItsCallbacks() async throws {
        let transport = ShutdownPeerTransport()
        let client = Client(transport: transport)
        await client.registerCallbackForTesting(id: shutdownFirstID) { _ in }
        let before = await client.callbackCountForTesting
        XCTAssertEqual(before, 1)

        await client.close()

        let after = await client.callbackCountForTesting
        XCTAssertEqual(after, 0, "close() drops every callback record")
    }

    /// Two hundred open/close cycles leave no live operation and release both
    /// halves and the channel itself. Bounded as a whole: a shutdown that never
    /// ends fails the test instead of hanging the suite.
    func testTwoHundredOpenCloseCyclesReleaseEverything() async throws {
        struct CycleReport: Sendable {
            let liveOperations: Int
            let leakedChannels: Int
            let leakedHalves: Int
            let completed: Bool
        }

        let report = await bounded("200 open/close cycles", seconds: 20) { () -> CycleReport in
            var liveOperations = 0
            var leakedChannels = 0
            var leakedHalves = 0

            for _ in 0..<200 {
                weak var weakChannel: Channel?
                weak var weakServer: Server?
                weak var weakClient: Client?

                do {
                    let channel = Channel(transport: ShutdownPeerTransport(), api: [:])
                    let halves = await channel.halfReferencesForTesting()
                    weakChannel = channel
                    weakServer = halves.server
                    weakClient = halves.client

                    await channel.close()
                    await channel.waitForShutdownForTesting()

                    let live = await channel.liveOperationCountForTesting()
                    liveOperations += live
                }

                if weakChannel != nil { leakedChannels += 1 }
                if weakServer != nil || weakClient != nil { leakedHalves += 1 }
            }

            return CycleReport(
                liveOperations: liveOperations,
                leakedChannels: leakedChannels,
                leakedHalves: leakedHalves,
                completed: true
            )
        }

        XCTAssertEqual(report?.completed, true, "200 cycles must finish")
        XCTAssertEqual(report?.liveOperations ?? -1, 0, "every operation must be finished after close()")
        XCTAssertEqual(report?.leakedChannels ?? -1, 0, "a closed channel must not stay alive")
        XCTAssertEqual(report?.leakedHalves ?? -1, 0, "close() must release the server and the client")
    }

    /// `Channel.notify` writes a request for an event and registers no pending
    /// entry, so a late answer is ignored and close has nothing to settle.
    func testNotifyWritesARequestAndLeavesNoPendingEntry() async throws {
        let transport = ShutdownPeerTransport()
        let channel = Channel(transport: transport, api: [:])

        do {
            try await channel.notify(method: "events.apps.changed", args: [])
        } catch {
            XCTFail("notify threw \(error)")
        }
        _ = await bounded("the event write to reach the peer") { await transport.waitForWrites(1) }

        let frames = await transport.frames()
        XCTAssertEqual(frames.count, 1)
        let frame = frames.first
        XCTAssertEqual(frame?["t"] as? String, "q")
        XCTAssertEqual(frame?["op"] as? String, "call")
        XCTAssertEqual(frame?["p"] as? [String], ["events", "apps", "changed"])
        let id = try XCTUnwrap(frame?["id"] as? String)

        let pending = await channel.pendingCountForTesting()
        XCTAssertEqual(pending, 0, "notify must not register a pending entry")

        // A late answer for the event is ignored: there is nothing to settle.
        await transport.deliver(jsonFrame(["t": "r", "id": id, "v": ["ok": true]]))
        let stillPending = await channel.pendingCountForTesting()
        XCTAssertEqual(stillPending, 0)
        let live = await channel.liveOperationCountForTesting()
        XCTAssertEqual(live, 0)

        await channel.close()
    }

    /// A per-call timeout rejects the pending entry on time.
    func testACallWithTimeoutRejectsOnTime() async throws {
        let transport = ShutdownPeerTransport()
        let channel = Channel(transport: transport, api: [:])

        let outcome = await bounded("the per-call timeout") { () -> String in
            do {
                _ = try await channel.call(method: "apps.page", timeout: 0.2)
                return "resolved"
            } catch let error as KkrpcError {
                if case let .rpcError(name, _) = error { return name }
                return "other"
            } catch {
                return "other"
            }
        }

        _ = await bounded("the request write") { await transport.waitForWrites(1) }
        await channel.close()

        XCTAssertEqual(outcome, "Timeout")
        let pending = await channel.pendingCountForTesting()
        XCTAssertEqual(pending, 0, "the timeout removes the pending entry")
    }
}
