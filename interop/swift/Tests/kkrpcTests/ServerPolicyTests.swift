import Foundation
import XCTest
@testable import kkrpc

/// A transport whose read loop ends immediately and which records every frame
/// the server writes back. `Server.accept` is called directly by the tests, so
/// assertions run in the same turn as the dispatch.
private actor RecordingTransport: Transport {
    private(set) var written: [String] = []

    func read() async throws -> String? { nil }

    func write(_ message: String) async throws {
        written.append(message)
    }

    func close() async {}

    func response(id: String) -> [String: Any]? {
        written.compactMap { try? decodeMessage($0) }.first { $0["id"] as? String == id }
    }

    func responseCount() -> Int { written.count }
}

/// A transport that hands the channel a fixed script of frames and lets a test
/// await the writes that result from them.
private actor ScriptedTransport: Transport {
    private var frames: [String]
    private(set) var written: [String] = []
    private let changes: AsyncStream<Void>
    private let changeSignal: AsyncStream<Void>.Continuation

    init(frames: [String]) {
        self.frames = frames
        var signal: AsyncStream<Void>.Continuation!
        self.changes = AsyncStream { signal = $0 }
        self.changeSignal = signal
    }

    func read() async throws -> String? {
        frames.isEmpty ? nil : frames.removeFirst()
    }

    func write(_ message: String) async throws {
        written.append(message)
        changeSignal.yield()
    }

    func close() async {
        changeSignal.finish()
    }

    func response(id: String) -> [String: Any]? {
        written.compactMap { try? decodeMessage($0) }.first { $0["id"] as? String == id }
    }

    func waitForWrites(_ count: Int) async {
        if written.count >= count { return }
        for await _ in changes {
            if written.count >= count { return }
        }
    }
}

private actor OversizedResponseTransport: Transport {
    private let frames: AsyncStream<String>
    private let signal: AsyncStream<String>.Continuation

    init() {
        var continuation: AsyncStream<String>.Continuation!
        frames = AsyncStream { continuation = $0 }
        signal = continuation
    }
    func read() async throws -> String? {
        for await frame in frames { return frame }
        return nil
    }
    func write(_ message: String) async throws {
        guard let id = try decodeMessage(message)["id"] as? String else { return }
        signal.yield(String(repeating: " ", count: 512) + jsonFrame(["t": "r", "id": id, "v": "oversized"]))
        signal.yield(jsonFrame(["t": "r", "id": id, "v": "allowed"]))
    }
    func close() async { signal.finish() }
}

private func jsonFrame(_ payload: [String: Any]) -> String {
    (try? encodeMessage(payload)) ?? ""
}

private func request(
    id: String,
    op: String,
    path: [String],
    args: [Any]? = nil,
    value: Any? = nil
) -> String {
    var payload: [String: Any] = ["t": "q", "id": id, "op": op, "p": path]
    if let args { payload["a"] = args }
    if let value { payload["v"] = value }
    return jsonFrame(payload)
}

private func pageCall(id: String, argument: String) -> String {
    request(id: id, op: "call", path: ["apps", "page"], args: [argument])
}

private let setID = "11111111-1111-1111-1111-111111111111"
private let getID = "22222222-2222-2222-2222-222222222222"
private let newID = "33333333-3333-3333-3333-333333333333"
private let refID = "44444444-4444-4444-4444-444444444444"
private let callID = "55555555-5555-5555-5555-555555555555"

private func errorName(_ response: [String: Any]?) -> String? {
    (response?["e"] as? [String: Any])?["n"] as? String
}

final class ServerPolicyTests: XCTestCase {
    /// `ServerPolicy.unrestricted`, the default, keeps every operation working and
    /// keeps the api tree writable exactly as today.
    func testUnrestrictedPolicyKeepsTodayBehaviour() async throws {
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "echo": { (args: [Any]) -> Any in args.first ?? "no-args" } as Handler
            ],
            "Widget": { (_: [Any]) -> Any in "constructed" } as Handler
        ]
        let server = Server(transport: transport, api: api)

        await server.accept(request(id: callID, op: "call", path: ["apps", "echo"], args: ["hi"]))
        let callResponse = await transport.response(id: callID)
        XCTAssertEqual(callResponse?["v"] as? String, "hi")

        await server.accept(request(id: setID, op: "set", path: ["apps", "pinned"], value: true))
        let setResponse = await transport.response(id: setID)
        XCTAssertEqual(setResponse?["v"] as? Bool, true)

        await server.accept(request(id: getID, op: "get", path: ["apps", "pinned"]))
        let getResponse = await transport.response(id: getID)
        XCTAssertEqual(getResponse?["v"] as? Bool, true)

        await server.accept(request(id: newID, op: "new", path: ["Widget"]))
        let newResponse = await transport.response(id: newID)
        XCTAssertEqual(newResponse?["v"] as? String, "constructed")

        await server.close()
    }

    /// With the bridge policy (`allowedOperations: ["call"]`) no other operation
    /// reaches the api tree, and a refused operation answers an error instead.
    func testBridgePolicyRefusesOperationsOutsideTheList() async throws {
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "pinned": { (_: [Any]) -> Any in "still-the-handler" } as Handler
            ],
            "Widget": { (_: [Any]) -> Any in "constructed" } as Handler
        ]
        let policy = ServerPolicy(
            allowedOperations: ["call"],
            allowedPaths: [["apps", "pinned"], ["Widget"]]
        )
        let server = Server(transport: transport, api: api, policy: policy)

        // `set` onto a live handler path: refused, and the handler must survive.
        await server.accept(request(id: setID, op: "set", path: ["apps", "pinned"], value: 1))
        let setResponse = await transport.response(id: setID)
        XCTAssertEqual(errorName(setResponse), "PolicyViolation")

        // `get`: refused with an error, never a value.
        await server.accept(request(id: getID, op: "get", path: ["apps", "pinned"]))
        let getResponse = await transport.response(id: getID)
        XCTAssertEqual(errorName(getResponse), "PolicyViolation")
        XCTAssertNil(getResponse?["v"])

        // `new`: refused.
        await server.accept(request(id: newID, op: "new", path: ["Widget"]))
        let newResponse = await transport.response(id: newID)
        XCTAssertEqual(errorName(newResponse), "PolicyViolation")

        // `ref`: refused (it never dispatched in this server, and still must not).
        await server.accept(request(id: refID, op: "ref", path: ["apps", "pinned"], args: []))
        let refResponse = await transport.response(id: refID)
        XCTAssertEqual(errorName(refResponse), "PolicyViolation")

        // The tree still answers with the original handler after the attempts.
        await server.accept(request(id: callID, op: "call", path: ["apps", "pinned"]))
        let callResponse = await transport.response(id: callID)
        XCTAssertEqual(callResponse?["v"] as? String, "still-the-handler")
    }

    /// Only the exact paths of the policy are served.
    func testBridgePolicyRefusesPathsOutsideTheList() async throws {
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) -> Any in "page" } as Handler,
                "invoke": { (_: [Any]) -> Any in "invoke" } as Handler
            ]
        ]
        let policy = ServerPolicy(
            allowedOperations: ["call"],
            allowedPaths: [["apps", "page"]]
        )
        let server = Server(transport: transport, api: api, policy: policy)

        await server.accept(request(id: callID, op: "call", path: ["apps", "page"], args: [1]))
        let pageResponse = await transport.response(id: callID)
        XCTAssertEqual(pageResponse?["v"] as? String, "page")

        await server.accept(request(id: setID, op: "call", path: ["apps", "invoke"], args: [1]))
        let invokeResponse = await transport.response(id: setID)
        XCTAssertEqual(errorName(invokeResponse), "PolicyViolation")
        XCTAssertNil(invokeResponse?["v"])

        await server.accept(request(id: getID, op: "call", path: ["apps"], args: [1]))
        let parentResponse = await transport.response(id: getID)
        XCTAssertEqual(errorName(parentResponse), "PolicyViolation")
    }

    /// The argument list is bounded before the handler runs: zero and two
    /// arguments are refused where the policy requires exactly one.
    func testBridgePolicyRefusesWrongArgumentCounts() async throws {
        let transport = RecordingTransport()
        let calls = Counter()
        let api: [String: Any] = [
            "apps": [
                "page": { (args: [Any]) -> Any in
                    calls.increment()
                    return args.count
                } as Handler
            ]
        ]
        let policy = ServerPolicy(
            allowedOperations: ["call"],
            allowedPaths: [["apps", "page"]],
            minArguments: 1,
            maxArguments: 1
        )
        let server = Server(transport: transport, api: api, policy: policy)

        await server.accept(request(id: callID, op: "call", path: ["apps", "page"], args: ["one"]))
        let oneResponse = await transport.response(id: callID)
        XCTAssertEqual(oneResponse?["v"] as? Int, 1)

        await server.accept(request(id: setID, op: "call", path: ["apps", "page"]))
        let zeroResponse = await transport.response(id: setID)
        XCTAssertEqual(errorName(zeroResponse), "PolicyViolation")

        await server.accept(request(id: getID, op: "call", path: ["apps", "page"], args: [1, 2]))
        let twoResponse = await transport.response(id: getID)
        XCTAssertEqual(errorName(twoResponse), "PolicyViolation")

        XCTAssertEqual(calls.value, 1, "only the admitted request may reach the handler")
    }

    /// A frame larger than the policy cap is dropped before it is parsed; a
    /// frame exactly at the cap is served.
    func testBridgePolicyDropsFramesOverTheByteCap() async throws {
        let cap = 512
        let base = pageCall(id: callID, argument: "").utf8.count
        XCTAssertLessThan(base, cap)

        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": ["page": { (_: [Any]) -> Any in "ok" } as Handler]
        ]
        let policy = ServerPolicy(
            allowedOperations: ["call"],
            allowedPaths: [["apps", "page"]],
            maxFrameBytes: cap
        )
        let server = Server(transport: transport, api: api, policy: policy)

        let atCap = pageCall(id: callID, argument: String(repeating: "x", count: cap - base))
        XCTAssertEqual(atCap.utf8.count, cap)
        await server.accept(atCap)
        await server.waitUntilIdleForTesting()
        let served = await transport.response(id: callID)
        XCTAssertEqual(served?["v"] as? String, "ok")

        let overCap = pageCall(id: setID, argument: String(repeating: "x", count: cap - base + 1))
        XCTAssertEqual(overCap.utf8.count, cap + 1)
        await server.accept(overCap)
        let dropped = await transport.response(id: setID)
        let count = await transport.responseCount()
        XCTAssertNil(dropped)
        XCTAssertEqual(count, 1)
    }

    func testPaddedFramesAreDroppedByServerAndChannel() async throws {
        let frame = pageCall(id: callID, argument: "x")
        let padded = String(repeating: " ", count: 200) + frame
        let cap = frame.utf8.count + 1
        let api: [String: Any] = ["apps": ["page": { (_: [Any]) -> Any in "ok" } as Handler]]
        let direct = RecordingTransport()
        let server = Server(transport: direct, api: api, policy: ServerPolicy(maxFrameBytes: cap))
        await server.accept(padded)
        await server.waitUntilIdleForTesting()
        let directCount = await direct.responseCount()
        XCTAssertEqual(directCount, 0)
        await server.close()

        let next = pageCall(id: setID, argument: "x")
        let transport = ScriptedTransport(frames: [padded, next])
        let channel = Channel(transport: transport, api: api, serverPolicy: ServerPolicy(maxFrameBytes: cap))
        await transport.waitForWrites(1)
        await channel.waitUntilIdleForTesting()
        let rejected = await transport.response(id: callID)
        let served = await transport.response(id: setID)
        XCTAssertNil(rejected)
        XCTAssertEqual(served?["v"] as? String, "ok")
        await channel.close()
    }

    func testChannelDropsOversizedResponseBeforeDispatch() async throws {
        let channel = Channel(transport: OversizedResponseTransport(), serverPolicy: ServerPolicy(maxFrameBytes: 256))
        let result = try await withTimeout(2) { try await channel.call(method: "example") }
        XCTAssertEqual(result as? String, "allowed")
        await channel.close()
    }

    /// The policy travels through `Channel.init(serverPolicy:)` to the server it
    /// builds, which still serves admitted frames on the shared transport.
    func testChannelForwardsTheServerPolicy() async throws {
        let transport = ScriptedTransport(frames: [
            request(id: setID, op: "set", path: ["apps", "pinned"], value: 1),
            request(id: callID, op: "call", path: ["apps", "pinned"], args: [1])
        ])
        let api: [String: Any] = [
            "apps": [
                "pinned": { (_: [Any]) -> Any in "still-the-handler" } as Handler
            ]
        ]
        let policy = ServerPolicy(
            allowedOperations: ["call"],
            allowedPaths: [["apps", "pinned"]]
        )
        let channel = Channel(transport: transport, api: api, serverPolicy: policy)

        await transport.waitForWrites(2)

        let setResponse = await transport.response(id: setID)
        let callResponse = await transport.response(id: callID)
        XCTAssertEqual(errorName(setResponse), "PolicyViolation")
        XCTAssertEqual(callResponse?["v"] as? String, "still-the-handler")

        await channel.close()
    }

    // MARK: - K3: no callbacks or references

    /// A request carrying a callback argument is refused before the handler runs,
    /// so the handler never receives a callback facade and no state is created.
    func testBridgePolicyRefusesACallbackArgumentEnvelope() async throws {
        let transport = RecordingTransport()
        let calls = Counter()
        let api: [String: Any] = [
            "apps": [
                "page": { (_: [Any]) -> Any in
                    calls.increment()
                    return "ok"
                } as Handler
            ]
        ]
        let policy = ServerPolicy(
            allowedOperations: ["call"],
            allowedPaths: [["apps", "page"]],
            minArguments: 1,
            maxArguments: 1,
            allowCallbacks: false
        )
        let server = Server(transport: transport, api: api, policy: policy)

        let callbackArgument: [String: Any] = [argEnvelopeTag: "callback", "id": callID]
        await server.accept(
            request(id: callID, op: "call", path: ["apps", "page"], args: [callbackArgument])
        )
        let refused = await transport.response(id: callID)
        XCTAssertEqual(errorName(refused), "PolicyViolation")
        XCTAssertNil(refused?["v"])
        XCTAssertEqual(calls.value, 0, "a callback argument must not reach the handler")
        let count = await transport.responseCount()
        XCTAssertEqual(count, 1, "the refusal is the only write")

        // The same server still serves a plain value argument afterwards.
        await server.accept(request(id: setID, op: "call", path: ["apps", "page"], args: ["value"]))
        let served = await transport.response(id: setID)
        XCTAssertEqual(served?["v"] as? String, "ok")
        XCTAssertEqual(calls.value, 1)
    }

    /// `allowCallbacks: false` refuses a remote-reference operation even when the
    /// operation list is otherwise open.
    func testClosedCallbackPolicyRefusesRemoteReferences() async throws {
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": ["page": { (_: [Any]) -> Any in "ok" } as Handler]
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(allowCallbacks: false)
        )

        await server.accept(request(id: refID, op: "ref", path: ["apps", "page"], args: []))
        let response = await transport.response(id: refID)
        XCTAssertEqual(errorName(response), "PolicyViolation")
        XCTAssertNil(response?["v"])

        await server.accept(request(id: callID, op: "call", path: ["apps", "page"], args: []))
        let served = await transport.response(id: callID)
        XCTAssertEqual(served?["v"] as? String, "ok")
    }

    /// Callback and stream frames never answer and never change server state
    /// under the closed policy; the server keeps serving requests.
    func testClosedCallbackPolicyIgnoresCallbackAndStreamFrames() async throws {
        let transport = RecordingTransport()
        let api: [String: Any] = [
            "apps": ["page": { (_: [Any]) -> Any in "ok" } as Handler]
        ]
        let server = Server(
            transport: transport,
            api: api,
            policy: ServerPolicy(allowCallbacks: false)
        )

        await server.accept(jsonFrame(["t": "cb", "id": callID, "a": []]))
        await server.accept(jsonFrame(["t": "cbr", "ids": [callID]]))
        await server.accept(jsonFrame(["t": "sq", "id": callID, "sid": setID, "op": "pull", "n": 1]))
        await server.accept(jsonFrame(["t": "sr", "id": callID, "sid": setID, "d": true]))
        let count = await transport.responseCount()
        XCTAssertEqual(count, 0, "no frame may be answered")

        await server.accept(request(id: callID, op: "call", path: ["apps", "page"], args: []))
        let served = await transport.response(id: callID)
        XCTAssertEqual(served?["v"] as? String, "ok")
    }

    /// The closed client policy never dispatches a callback frame and never
    /// releases a callback record; the default policy still does both.
    func testClosedClientPolicyDoesNotDispatchCallbackFrames() async throws {
        let transport = RecordingTransport()
        let client = Client(transport: transport, policy: ClientPolicy(allowCallbacks: false))
        let calls = Counter()
        await client.registerCallbackForTesting(id: callID) { _ in calls.increment() }
        let registered = await client.callbackCountForTesting
        XCTAssertEqual(registered, 1)

        await client.accept(jsonFrame(["t": "cb", "id": callID, "a": []]))
        XCTAssertEqual(calls.value, 0, "a cb frame must not reach a callback")
        await client.accept(jsonFrame(["t": "cbr", "ids": [callID]]))
        let afterRelease = await client.callbackCountForTesting
        XCTAssertEqual(afterRelease, 1, "a cbr frame must not release a callback")
        await client.accept(jsonFrame(["t": "sq", "id": callID, "sid": setID, "op": "pull", "n": 1]))
        await client.accept(jsonFrame(["t": "sr", "id": callID, "sid": setID, "d": true]))
        XCTAssertEqual(calls.value, 0)

        // The same frames are dispatched by a default-policy client.
        let openClient = Client(transport: RecordingTransport())
        let openCalls = Counter()
        await openClient.registerCallbackForTesting(id: callID) { _ in openCalls.increment() }
        await openClient.accept(jsonFrame(["t": "cb", "id": callID, "a": []]))
        XCTAssertEqual(openCalls.value, 1)

        await client.close()
        await openClient.close()
    }

    /// `ClientPolicy(allowCallbacks: false)` refuses a function argument before
    /// a callback id is created or a frame is written.
    func testClosedClientPolicyRefusesAFunctionArgument() async throws {
        let transport = ScriptedTransport(frames: [])
        let client = Client(transport: transport, policy: ClientPolicy(allowCallbacks: false))

        do {
            _ = try await withTimeout(2) {
                let callback: Callback = { _ in }
                return try await client.call(method: "apps.page", args: [callback])
            }
            XCTFail("a function argument was encoded under a closed callback policy")
        } catch {
            guard case let KkrpcError.rpcError(name, _) = error else {
                return XCTFail("expected a PolicyViolation, got \(error)")
            }
            XCTAssertEqual(name, "PolicyViolation")
        }

        let count = await transport.written.count
        XCTAssertEqual(count, 0, "nothing may be written for a refused argument")
        await client.close()
    }

    /// `Channel.init(clientPolicy:)` hands the closed policy to the client it
    /// builds, so a function argument is refused through the channel too.
    func testChannelForwardsTheClientPolicy() async throws {
        let transport = ScriptedTransport(frames: [])
        let channel = Channel(
            transport: transport,
            api: [:],
            clientPolicy: ClientPolicy(allowCallbacks: false)
        )

        do {
            _ = try await withTimeout(2) {
                let callback: Callback = { _ in }
                return try await channel.call(method: "apps.page", args: [callback])
            }
            XCTFail("a function argument was encoded through the channel")
        } catch {
            guard case let KkrpcError.rpcError(name, _) = error else {
                return XCTFail("expected a PolicyViolation, got \(error)")
            }
            XCTAssertEqual(name, "PolicyViolation")
        }

        let count = await transport.written.count
        XCTAssertEqual(count, 0, "nothing may be written for a refused argument")
        await channel.close()
    }

    /// The default `ClientPolicy` still encodes a function argument as a
    /// callback record, so the closed policy is opt-in.
    func testDefaultClientPolicyStillEncodesFunctionArguments() async throws {
        let transport = ScriptedTransport(frames: [])
        let client = Client(transport: transport)

        let call = Task {
            try? await client.call(method: "apps.page", args: [{ (_: [Any]) in } as Callback])
        }
        await transport.waitForWrites(1)

        let written = await transport.written
        let message = (try? decodeMessage(written.first ?? "")) ?? [:]
        let envelope = (message["a"] as? [Any])?.first as? [String: Any]
        XCTAssertEqual(envelope?[argEnvelopeTag] as? String, "callback")
        XCTAssertNotNil(envelope?["id"] as? String)

        call.cancel()
        await client.close()
    }

    /// The default `ServerPolicy` still hands a callback facade to a handler, so
    /// the closed policy is opt-in.
    func testDefaultServerPolicyStillAcceptsCallbackArguments() async throws {
        let transport = RecordingTransport()
        let calls = Counter()
        let api: [String: Any] = [
            "apps": [
                "page": { (args: [Any]) -> Any in
                    calls.increment()
                    return args.first is Callback ? "callback" : "value"
                } as Handler
            ]
        ]
        let server = Server(transport: transport, api: api)

        let envelope: [String: Any] = [argEnvelopeTag: "callback", "id": callID]
        await server.accept(
            request(id: callID, op: "call", path: ["apps", "page"], args: [envelope])
        )
        let response = await transport.response(id: callID)
        XCTAssertEqual(response?["v"] as? String, "callback")
        XCTAssertEqual(calls.value, 1)
    }
}

/// Raised by `withTimeout` when the bounded operation did not finish in time.
private struct TimedOut: Error {}

/// Resumes a continuation at most once, whichever task gets there first.
private final class FirstResult<T>: @unchecked Sendable {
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

/// Races an operation against a bounded wait, so a test can fail fast instead of
/// hanging when a refusal is missing. The losing task is abandoned, not awaited:
/// a call that is still waiting for a response never resumes on cancellation.
private func withTimeout<T: Sendable>(
    _ seconds: Double,
    _ operation: @escaping @Sendable () async throws -> T
) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
        let first = FirstResult(continuation)
        Task {
            do {
                first.resume(.success(try await operation()))
            } catch {
                first.resume(.failure(error))
            }
        }
        Task {
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            first.resume(.failure(TimedOut()))
        }
    }
}


/// A small mutable counter shared with a handler.
private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var stored = 0

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }

    func increment() {
        lock.lock()
        stored += 1
        lock.unlock()
    }
}
