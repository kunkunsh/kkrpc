import Foundation
import XCTest
@testable import kkrpc

/// Review findings 4 and 5: the live-id duplicate check precedes policy
/// responses, and no input is served once a server or channel is closed.

private final class FixBFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.lock(); defer { lock.unlock() }; return count }
    func bump() { lock.lock(); count += 1; lock.unlock() }
}

private final class FixBGate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    func wait() async {
        await withCheckedContinuation { c in
            lock.lock()
            if opened { lock.unlock(); c.resume() } else { waiters.append(c); lock.unlock() }
        }
    }
    func open() {
        lock.lock(); opened = true; let w = waiters; waiters = []; lock.unlock()
        w.forEach { $0.resume() }
    }
}

/// Records writes. `read()` parks until `release(_:)` supplies a line, and is
/// deliberately NOT released by `close()`: it models a read already in flight.
private actor FixBTransport: Transport {
    private(set) var written: [String] = []
    private var pending: CheckedContinuation<String?, Never>?
    private var released: String??

    func read() async throws -> String? {
        if let released { self.released = nil; return released }
        return await withCheckedContinuation { pending = $0 }
    }
    func write(_ message: String) async throws { written.append(message) }
    func close() async {}
    func release(_ line: String?) {
        if let pending {
            self.pending = nil
            pending.resume(returning: line)
        } else {
            released = .some(line)
        }
    }
    func writeCount() -> Int { written.count }
}

private func fixBRequest(id: String, op: String = "call", path: [String]) -> String {
    (try? encodeMessage(["t": "q", "id": id, "op": op, "p": path, "a": [Any]()] as [String: Any])) ?? ""
}

final class ReviewFixBTests: XCTestCase {
    func testRepeatedLiveIdWithForbiddenOperationIsDiscardedSilently() async throws {
        let gate = FixBGate()
        let transport = FixBTransport()
        let api: [String: Any] = [
            "slow": { (_: [Any]) async throws -> Any in
                await gate.wait()
                return "done"
            } as AsyncHandler
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(allowedOperations: ["call"])
        )
        await server.accept(fixBRequest(id: "A", path: ["slow"]))
        let live = await server.liveOperationCountForTesting
        XCTAssertEqual(live, 1)

        // Same live id, operation the policy forbids: must be discarded, not answered.
        await server.accept(fixBRequest(id: "A", op: "get", path: ["slow"]))
        let early = await transport.writeCount()
        XCTAssertEqual(early, 0, "a repeated live id must produce no response, even a PolicyViolation")

        gate.open()
        await server.waitUntilIdleForTesting()
        let frames = await transport.written.compactMap { try? decodeMessage($0) }
        XCTAssertEqual(frames.count, 1)
        XCTAssertEqual(frames.first?["v"] as? String, "done", "the original call completes normally")
        await server.close()
    }

    func testServerIgnoresInputOnceClosed() async throws {
        let transport = FixBTransport()
        let ran = FixBFlag()
        let api: [String: Any] = ["f": { (_: [Any]) -> Any in ran.bump(); return 1 } as Handler]
        let server = Server(transport: transport, api: api)
        await server.close()
        await server.accept(fixBRequest(id: "B", path: ["f"]))
        XCTAssertEqual(ran.value, 0, "a closed server must not run the handler")
        let writes = await transport.writeCount()
        XCTAssertEqual(writes, 0)
    }

    func testChannelDropsARequestReadAfterCloseReturned() async throws {
        let transport = FixBTransport()
        let ran = FixBFlag()
        let api: [String: Any] = ["f": { (_: [Any]) -> Any in ran.bump(); return 1 } as Handler]
        let channel = Channel(transport: transport, api: api)
        // Let the loop enter the held read.
        try await Task.sleep(nanoseconds: 100_000_000)
        await channel.close()
        await transport.release(fixBRequest(id: "C", path: ["f"]))
        await channel.waitForShutdownForTesting()
        XCTAssertEqual(ran.value, 0, "a request supplied after close() must not execute")
        let writes = await transport.writeCount()
        XCTAssertEqual(writes, 0, "and must not be answered")
    }
}
