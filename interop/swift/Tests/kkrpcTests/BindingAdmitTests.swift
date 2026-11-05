import Foundation
import XCTest
@testable import kkrpc

/// A main-actor switch the tests flip between queueing a write and dispatching it.
@MainActor
private final class Flag {
    var value: Bool
    init(_ value: Bool) { self.value = value }
}

/// Feeds scripted frames to the channel's read loop and records what reaches the
/// wire. While `hold` is set, `writeAdmitted` parks before it evaluates `admit`,
/// which models a frame queued ahead of the dispatch-time check.
private actor FakeTransport: Transport {
    private(set) var written: [String] = []
    private(set) var plainWrites = 0
    private(set) var admittedAttempts = 0
    private var holding: Bool
    private var parked: [CheckedContinuation<Void, Never>] = []
    private let inbound: AsyncStream<String>
    private let inboundSignal: AsyncStream<String>.Continuation
    private let arrivals: AsyncStream<Void>
    private let arrivalSignal: AsyncStream<Void>.Continuation
    private let writes: AsyncStream<Void>
    private let writeSignal: AsyncStream<Void>.Continuation

    init(hold: Bool = false) {
        holding = hold
        var i: AsyncStream<String>.Continuation!
        inbound = AsyncStream { i = $0 }
        inboundSignal = i
        var a: AsyncStream<Void>.Continuation!
        arrivals = AsyncStream { a = $0 }
        arrivalSignal = a
        var w: AsyncStream<Void>.Continuation!
        writes = AsyncStream { w = $0 }
        writeSignal = w
    }

    func deliver(_ line: String) { inboundSignal.yield(line) }

    func read() async throws -> String? {
        var it = inbound.makeAsyncIterator()
        return await it.next()
    }

    func write(_ message: String) async throws {
        plainWrites += 1
        written.append(message)
        writeSignal.yield()
    }

    func writeAdmitted(_ message: String, admit: @escaping @MainActor () -> Bool) async throws {
        admittedAttempts += 1
        arrivalSignal.yield()
        if holding {
            await withCheckedContinuation { parked.append($0) }
        }
        guard await admit() else { return }
        written.append(message)
        writeSignal.yield()
    }

    func close() async {
        inboundSignal.finish()
        arrivalSignal.finish()
        writeSignal.finish()
    }

    func release() {
        holding = false
        let waiters = parked
        parked = []
        waiters.forEach { $0.resume() }
    }

    func waitForArrival(_ count: Int) async {
        if admittedAttempts >= count { return }
        for await _ in arrivals where admittedAttempts >= count { return }
    }

    func waitForWrites(_ count: Int) async {
        if written.count >= count { return }
        for await _ in writes where written.count >= count { return }
    }

    /// Lets the channel finish anything already in flight, then reports the wire.
    func settledWritten() async -> [String] {
        for _ in 0..<50 { await Task.yield() }
        return written
    }
}

private func request(id: String, path: [String]) -> String {
    "{\"t\":\"q\",\"id\":\"\(id)\",\"op\":\"call\",\"p\":[\(path.map { "\"\($0)\"" }.joined(separator: ","))]}"
}

private func within<T: Sendable>(_ label: String, _ op: @escaping @Sendable () async -> T) async -> T? {
    await withTaskGroup(of: T?.self) { group in
        group.addTask { await op() }
        group.addTask {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            return nil
        }
        let first = await group.next() ?? nil
        group.cancelAll()
        if first == nil { XCTFail("timed out: \(label)") }
        return first
    }
}

final class BindingAdmitTests: XCTestCase {
    private let id1 = "11111111-1111-4111-8111-111111111111"

    private func isError(_ frame: String) -> Bool {
        guard let m = try? decodeMessage(frame) else { return false }
        return m["e"] != nil || m["error"] != nil
    }

    // (1) an error frame queued before admission flips is dropped.
    func testErrorFrameDroppedWhenBindingAdmitFlips() async throws {
        let flag = await Flag(true)
        let transport = FakeTransport(hold: true)
        let channel = Channel(transport: transport, api: [:], admit: { flag.value })
        await transport.deliver(request(id: id1, path: ["missing"]))
        _ = await within("error frame reaches dispatch") { await transport.waitForArrival(1) }
        await MainActor.run { flag.value = false }
        await transport.release()
        let wire = await transport.settledWritten()
        XCTAssertTrue(wire.isEmpty, "error frame must be dropped, got \(wire)")
        await channel.close()
    }

    // (2) a timeout answer is dropped.
    func testTimeoutAnswerDroppedWhenBindingAdmitFlips() async throws {
        let flag = await Flag(true)
        let transport = FakeTransport(hold: true)
        let api: [String: Any] = [
            "slow": { (_: [Any]) async throws -> Any in
                try await Task.sleep(nanoseconds: 5_000_000_000)
                return "late"
            } as AsyncHandler
        ]
        let channel = Channel(
            transport: transport, api: api,
            serverPolicy: ServerPolicy(callTimeout: 0.2),
            admit: { flag.value })
        await transport.deliver(request(id: id1, path: ["slow"]))
        _ = await within("timeout answer reaches dispatch") { await transport.waitForArrival(1) }
        await MainActor.run { flag.value = false }
        await transport.release()
        let wire = await transport.settledWritten()
        XCTAssertTrue(wire.isEmpty, "timeout answer must be dropped, got \(wire)")
        await channel.close()
    }

    // (3) a notification is dropped.
    func testNotificationDroppedWhenBindingAdmitFlips() async throws {
        let flag = await Flag(true)
        let transport = FakeTransport(hold: true)
        let channel = Channel(transport: transport, api: [:], admit: { flag.value })
        // The write parks inside the held transport, so notify runs in its own task.
        let sender = Task { try? await channel.notify(method: "events.apps.changed", args: []) }
        _ = await within("notification reaches dispatch") { await transport.waitForArrival(1) }
        await MainActor.run { flag.value = false }
        await transport.release()
        _ = await sender.value
        let wire = await transport.settledWritten()
        XCTAssertTrue(wire.isEmpty, "notification must be dropped, got \(wire)")
        await channel.close()
    }

    private func replyAPI(replyAdmit: Bool) -> [String: Any] {
        [
            "ok": { (_: [Any]) async throws -> Any in
                AdmittedResult(value: "fine", admit: { replyAdmit })
            } as AsyncHandler
        ]
    }

    // (4) a reply delivers when both admits are true.
    func testReplyDeliversWhenBothAdmitsTrue() async throws {
        let flag = await Flag(true)
        let transport = FakeTransport()
        let channel = Channel(transport: transport, api: replyAPI(replyAdmit: true), admit: { flag.value })
        await transport.deliver(request(id: id1, path: ["ok"]))
        _ = await within("reply written") { await transport.waitForWrites(1) }
        let wire = await transport.settledWritten()
        XCTAssertEqual(wire.count, 1)
        XCTAssertFalse(wire.first.map(isError) ?? true)
        await channel.close()
    }

    // (5) only the reply admit is false: dropped.
    func testReplyDroppedWhenOnlyReplyAdmitFalse() async throws {
        let flag = await Flag(true)
        let transport = FakeTransport()
        let channel = Channel(transport: transport, api: replyAPI(replyAdmit: false), admit: { flag.value })
        await transport.deliver(request(id: id1, path: ["ok"]))
        _ = await within("reply reaches dispatch") { await transport.waitForArrival(1) }
        let wire = await transport.settledWritten()
        XCTAssertTrue(wire.isEmpty, "got \(wire)")
        await channel.close()
    }

    // (6) only the binding admit is false: dropped.
    func testReplyDroppedWhenOnlyBindingAdmitFalse() async throws {
        let flag = await Flag(false)
        let transport = FakeTransport()
        let channel = Channel(transport: transport, api: replyAPI(replyAdmit: true), admit: { flag.value })
        await transport.deliver(request(id: id1, path: ["ok"]))
        _ = await within("reply reaches dispatch") { await transport.waitForArrival(1) }
        let wire = await transport.settledWritten()
        XCTAssertTrue(wire.isEmpty, "got \(wire)")
        await channel.close()
    }

    // (7) no binding admit: behaviour unchanged (plain write stays plain, reply
    // still honours its own admit).
    func testNoBindingAdmitLeavesBehaviourUnchanged() async throws {
        let transport = FakeTransport()
        let channel = Channel(transport: transport, api: replyAPI(replyAdmit: true))
        await transport.deliver(request(id: id1, path: ["missing"]))
        _ = await within("error written") { await transport.waitForWrites(1) }
        try await channel.notify(method: "events.apps.changed", args: [])
        _ = await within("notification written") { await transport.waitForWrites(2) }
        let plain = await transport.plainWrites
        XCTAssertEqual(plain, 2, "without a binding admit errors and notifications use plain write")
        await transport.deliver(request(id: "22222222-2222-4222-8222-222222222222", path: ["ok"]))
        _ = await within("reply written") { await transport.waitForWrites(3) }
        let attempts = await transport.admittedAttempts
        XCTAssertEqual(attempts, 1)
        await channel.close()
    }
}
