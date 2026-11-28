import Foundation

public typealias Handler = ([Any]) -> Any

/// A handler that may suspend, and therefore must not hold the server's read
/// loop. Accepted in the api tree next to ``Handler``.
public typealias AsyncHandler = @Sendable ([Any]) async throws -> Any

/// A result whose response is written only if `admit` still holds at dispatch
/// time. The closure is the per-reply fence: it runs on the main actor in the
/// same turn the delivery transport dispatches the frame.
public struct AdmittedResult: @unchecked Sendable {
    public let value: Any
    public let admit: @MainActor () -> Bool

    public init(value: Any, admit: @escaping @MainActor () -> Bool) {
        self.value = value
        self.admit = admit
    }
}

/// The request surface a ``Server`` accepts.
///
/// A policy is a closed allow-list applied before dispatch: an operation, path
/// or argument count outside it is answered with a `PolicyViolation` error and
/// never reaches the api tree. ``unrestricted`` is the default and keeps the
/// historical behaviour, where every request is served.
public struct ServerPolicy: Sendable, Equatable {
    /// Operations that may be served, or `nil` for all of them.
    public let allowedOperations: Set<String>?
    /// Exact paths that may be served, or `nil` for any path.
    public let allowedPaths: [[String]]?
    /// Minimum argument count for `call` and `new`, or `nil` for no minimum.
    public let minArguments: Int?
    /// Maximum argument count for `call` and `new`, or `nil` for no maximum.
    public let maxArguments: Int?
    /// Largest inbound frame in UTF-8 bytes, checked before parsing; larger
    /// frames are dropped without a response.
    public let maxFrameBytes: Int?
    /// Whether callback arguments, callback frames and remote references are
    /// accepted. `false` closes that part of the surface.
    public let allowCallbacks: Bool
    /// Largest number of unfinished asynchronous operations, or `nil` for no
    /// bound. A request beyond it is answered `Busy`.
    public let maxInFlight: Int?
    /// Additional slots reserved for calls on `controlPaths`. With zero slots,
    /// admission is identical to the ordinary `maxInFlight` policy.
    public let reservedControlSlots: Int
    /// Exact method paths allowed to use the additional control slots.
    public let controlPaths: [[String]]
    /// Seconds an asynchronous operation may run before it is cancelled and
    /// answered `Timeout`, or `nil` for no timeout.
    public let callTimeout: TimeInterval?

    public init(
        allowedOperations: Set<String>? = nil,
        allowedPaths: [[String]]? = nil,
        minArguments: Int? = nil,
        maxArguments: Int? = nil,
        maxFrameBytes: Int? = nil,
        allowCallbacks: Bool = true,
        maxInFlight: Int? = nil,
        reservedControlSlots: Int = 0,
        controlPaths: [[String]] = [],
        callTimeout: TimeInterval? = nil
    ) {
        self.allowedOperations = allowedOperations
        self.allowedPaths = allowedPaths
        self.minArguments = minArguments
        self.maxArguments = maxArguments
        self.maxFrameBytes = maxFrameBytes
        self.allowCallbacks = allowCallbacks
        self.maxInFlight = maxInFlight
        self.reservedControlSlots = max(0, reservedControlSlots)
        self.controlPaths = controlPaths
        self.callTimeout = callTimeout
    }

    /// Today's behaviour: every operation on every path is served.
    public static let unrestricted = ServerPolicy()

    /// The reason this request is refused, or `nil` when the policy admits it.
    ///
    /// Messages carry no value from the request: a refusal names the rule, never
    /// the offending input.
    func refusalReason(for message: [String: Any]) -> String? {
        guard let operation = message["op"] as? String else { return "Missing operation" }
        if !allowCallbacks {
            if operation == "ref" { return "Remote references not allowed" }
            if let args = message["a"] as? [Any], args.contains(where: isCallbackArgument) {
                return "Callbacks not allowed"
            }
        }
        if let allowedOperations, !allowedOperations.contains(operation) {
            return "Operation not allowed"
        }
        if let allowedPaths {
            guard let path = message["p"] as? [String], allowedPaths.contains(path) else {
                return "Path not allowed"
            }
        }
        if operation == "call" || operation == "new" {
            let count = (message["a"] as? [Any])?.count ?? 0
            if let minArguments, count < minArguments {
                return "Too few arguments"
            }
            if let maxArguments, count > maxArguments {
                return "Too many arguments"
            }
        }
        return nil
    }

    /// Whether an argument is the callback marker envelope a closed policy refuses.
    private func isCallbackArgument(_ value: Any) -> Bool {
        guard let envelope = value as? [String: Any] else { return false }
        return envelope[argEnvelopeTag] as? String == "callback"
    }
}

public actor Server {
    private let transport: Transport
    private let policy: ServerPolicy
    private var api: [String: Any]
    private var readTask: Task<Void, Never>?

    /// One unfinished asynchronous operation.
    ///
    /// The entry is created before its handler task can run and removed only by
    /// that task's own completion: a timeout answer or ``close()`` marks it
    /// responded and cancels it, but the slot stays live (and counts against
    /// `maxInFlight`) until the handler has actually returned or thrown.
    private struct LiveOperation {
        let token: UUID
        let handler: Task<Void, Never>
        let timer: Task<Void, Never>?
        var responded: Bool
    }

    private var inFlight: [String: LiveOperation] = [:]
    private var isClosed = false

    public init(transport: Transport, api: [String: Any], policy: ServerPolicy = .unrestricted) {
        self.transport = transport
        self.policy = policy
        self.api = api
        self.readTask = Task {
            await self.readLoop()
        }
    }

    deinit {
        readTask?.cancel()
        for live in inFlight.values {
            live.handler.cancel()
            live.timer?.cancel()
        }
    }

    private func readLoop() async {
        while !Task.isCancelled {
            do {
                guard let line = try await transport.read() else {
                    break
                }
                await accept(line)
            } catch {
                break
            }
        }
    }

    /// Handle one frame that somebody else read.
    ///
    /// Exists for ``Channel``, which owns a single read loop over a transport
    /// both halves share; without it a `Server` and a `Client` on one transport
    /// race for every frame. Safe to call directly: a frame that is not a
    /// request is ignored here, exactly as the loop above ignores it.
    public func accept(_ line: String) async {
        // A closed server serves nothing: a frame a read loop was already
        // holding when `close()` ran must not reach a handler or the wire.
        if isClosed { return }
        // The frame cap runs before parsing, so an oversized frame costs one
        // UTF-8 length pass and nothing more. It is dropped, not answered: a
        // frame that large is not a request this server will ever serve.
        if let maxFrameBytes = policy.maxFrameBytes, line.utf8.count > maxFrameBytes {
            return
        }
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let message = try? decodeMessage(trimmed) else { return }
        // A closed policy drops callback and stream frames outright: they can
        // never answer and must never change state.
        if !policy.allowCallbacks,
           let tag = message["t"] as? String,
           tag == "cb" || tag == "cbr" || tag == "sq" || tag == "sr" {
            return
        }
        guard message["t"] as? String == "q",
              let messageType = message["op"] as? String else { return }

        // A repeated live id is discarded silently before any policy answer:
        // replying (even PolicyViolation) would settle the original caller's
        // pending call on the wrong frame.
        if let requestId = message["id"] as? String, inFlight[requestId] != nil { return }

        if let refusal = policy.refusalReason(for: message) {
            if let requestId = message["id"] as? String {
                await sendError(
                    requestId: requestId,
                    error: KkrpcError.rpcError(name: "PolicyViolation", message: refusal)
                )
            }
            return
        }

        switch messageType {
        case "call":
            await handleRequest(message)
        case "get":
            await handleGet(message)
        case "set":
            await handleSet(message)
        case "new":
            await handleConstruct(message)
        default:
            break
        }
    }
    
    private func resolvePath(_ path: [String]) throws -> Any {
        var target: Any = api
        for part in path {
            guard let obj = target as? [String: Any],
                  let value = obj[part] else {
                throw KkrpcError.rpcError(name: "PathError", message: "Path not found: \(path.joined(separator: "."))")
            }
            target = value
        }
        return target
    }

    private func setPath(_ path: [String], value: Any) throws {
        try setPath(path, value: value, in: &api)
    }

    private func setPath(_ path: [String], value: Any, in target: inout [String: Any]) throws {
        guard let key = path.first else {
            throw KkrpcError.rpcError(name: "MissingPath", message: "Missing path")
        }
        if path.count == 1 {
            target[key] = value
            return
        }
        guard var child = target[key] as? [String: Any] else {
            throw KkrpcError.rpcError(name: "TypeError", message: "Set target is not an object")
        }
        try setPath(Array(path.dropFirst()), value: value, in: &child)
        target[key] = child
    }
    
    private func convertInboundArg(_ arg: Any, requestId: String) -> Any {
        guard let envelope = arg as? [String: Any],
              let envelopeType = envelope[argEnvelopeTag] as? String else {
            return arg
        }
        if envelopeType == "value" {
            return envelope["v"] as Any
        }
        if envelopeType == "callback", let callbackId = envelope["id"] as? String {
            let callback: Callback = { [weak self] callbackArgs in
                Task {
                    await self?.sendCallback(requestId: requestId, callbackId: callbackId, args: callbackArgs)
                }
            }
            return callback
        }
        return arg
    }

    private func convertInboundArgs(args: [Any], requestId: String) -> [Any] {
        var processed: [Any] = []
        for arg in args {
            processed.append(convertInboundArg(arg, requestId: requestId))
        }
        return processed
    }
    
    private func sendCallback(requestId: String, callbackId: String, args: [Any]) async {
        let payload: [String: Any] = [
            "t": "cb",
            "id": callbackId,
            "a": args
        ]
        guard let message = try? encodeMessage(payload) else { return }
        try? await transport.write(message)
    }
    
    private func sendResponse(requestId: String, result: Any) async {
        let payload: [String: Any] = [
            "t": "r",
            "id": requestId,
            "v": result
        ]
        guard let message = try? encodeMessage(payload) else { return }
        try? await transport.write(message)
    }

    /// Writes a handler's result, honouring the per-reply admission fence an
    /// ``AdmittedResult`` carries. The fence runs inside the delivery transport's
    /// dispatch turn, not here.
    private func sendResult(requestId: String, result: Any) async {
        guard let admitted = result as? AdmittedResult else {
            await sendResponse(requestId: requestId, result: result)
            return
        }
        let payload: [String: Any] = [
            "t": "r",
            "id": requestId,
            "v": admitted.value
        ]
        guard JSONSerialization.isValidJSONObject(payload), let message = try? encodeMessage(payload) else {
            await MainActor.run { _ = admitted.admit() }
            return
        }
        try? await transport.writeAdmitted(message, admit: admitted.admit)
    }
    
    private func sendError(requestId: String, error: Error) async {
        let errorMessage: String
        let errorName: String
        if let rpcError = error as? KkrpcError {
            switch rpcError {
            case .rpcError(let name, let message):
                errorName = name
                errorMessage = message
            default:
                errorName = "Error"
                errorMessage = String(describing: error)
            }
        } else {
            errorName = "Error"
            errorMessage = error.localizedDescription
        }
        
        let payload: [String: Any] = [
            "t": "r",
            "id": requestId,
            "e": [
                "n": errorName,
                "m": errorMessage
            ]
        ]
        guard let message = try? encodeMessage(payload) else { return }
        try? await transport.write(message)
    }
    
    private func handleGet(_ message: [String: Any]) async {
        guard let requestId = message["id"] as? String else { return }
        guard let pathRaw = message["p"] as? [Any] else {
            await sendError(requestId: requestId, error: KkrpcError.rpcError(name: "MissingPath", message: "Missing path"))
            return
        }
        let path = pathRaw.compactMap { $0 as? String }
        
        do {
            let result = try resolvePath(path)
            await sendResponse(requestId: requestId, result: result)
        } catch {
            await sendError(requestId: requestId, error: error)
        }
    }
    
    private func handleSet(_ message: [String: Any]) async {
        guard let requestId = message["id"] as? String else { return }
        guard let pathRaw = message["p"] as? [Any], !pathRaw.isEmpty else {
            await sendError(requestId: requestId, error: KkrpcError.rpcError(name: "MissingPath", message: "Missing path"))
            return
        }
        let path = pathRaw.compactMap { $0 as? String }
        guard !path.isEmpty else {
            await sendError(requestId: requestId, error: KkrpcError.rpcError(name: "MissingPath", message: "Missing path"))
            return
        }
        
        do {
            try setPath(path, value: message["v"] ?? NSNull())
            await sendResponse(requestId: requestId, result: true)
        } catch {
            await sendError(requestId: requestId, error: error)
        }
    }
    
    private func handleRequest(_ message: [String: Any]) async {
        await dispatch(message, notCallable: "Method not callable")
    }

    /// Dispatch a `call` or `new`.
    ///
    /// A synchronous ``Handler`` keeps today's inline path: it has no suspension
    /// point, so it cannot hold the read loop. An ``AsyncHandler`` is started as
    /// an operation recorded here, so the read loop moves on while it awaits.
    private func dispatch(_ message: [String: Any], notCallable: String) async {
        guard let requestId = message["id"] as? String else { return }

        // The duplicate check precedes everything else, including the
        // concurrency bound: a repeated live id is discarded silently (no task,
        // no response, no slot). Answering it would settle the original caller's
        // pending call on the wrong frame, and a legitimate client never repeats
        // a live id because ids come from `crypto.randomUUID()`.
        if inFlight[requestId] != nil { return }

        let path = message["p"] as? [String] ?? []
        let isControl = message["op"] as? String == "call" && policy.controlPaths.contains(path)
        if let maxInFlight = policy.maxInFlight, inFlight.count >= maxInFlight,
           !isControl || inFlight.count - maxInFlight >= policy.reservedControlSlots {
            await sendError(
                requestId: requestId,
                error: KkrpcError.rpcError(name: "Busy", message: "Too many concurrent operations")
            )
            return
        }

        let argsRaw = message["a"] as? [Any] ?? []

        do {
            let resolved = try resolvePath(path)
            if let asyncHandler = resolved as? AsyncHandler {
                startOperation(
                    requestId: requestId,
                    handler: asyncHandler,
                    args: convertInboundArgs(args: argsRaw, requestId: requestId)
                )
                return
            }
            guard let callable = resolved as? Handler else {
                throw KkrpcError.rpcError(name: "TypeError", message: notCallable)
            }
            let result = callable(convertInboundArgs(args: argsRaw, requestId: requestId))
            await sendResult(requestId: requestId, result: result)
        } catch {
            await sendError(requestId: requestId, error: error)
        }
    }

    /// Records an operation and starts its handler. Synchronous on the actor: the
    /// entry exists before the task can run, because an inheriting `Task` only
    /// starts when this actor turn ends.
    private func startOperation(requestId: String, handler: @escaping AsyncHandler, args: [Any]) {
        let token = UUID()
        let handlerTask = Task { [weak self] in
            // Hold the server for the duration of the handler: the entry in
            // `inFlight` is removed by this task's own completion.
            guard let server = self else { return }
            await server.runOperation(
                requestId: requestId,
                token: token,
                handler: handler,
                args: args
            )
        }
        let timeoutSeconds = policy.callTimeout
        let timer = timeoutSeconds.map { seconds in
            Task { [weak self] in
                do {
                    try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                } catch {
                    return
                }
                await self?.fireTimeout(requestId: requestId, token: token)
            }
        }
        inFlight[requestId] = LiveOperation(
            token: token,
            handler: handlerTask,
            timer: timer,
            responded: false
        )
    }

    private func runOperation(
        requestId: String,
        token: UUID,
        handler: AsyncHandler,
        args: [Any]
    ) async {
        let outcome: Result<Any, Error>
        do {
            outcome = .success(try await handler(args))
        } catch {
            outcome = .failure(error)
        }
        await finishOperation(requestId: requestId, token: token, outcome: outcome)
    }

    /// The only place an operation leaves the table: its own completion. A
    /// timeout answer or ``close()`` sets `responded`, which suppresses the
    /// response without releasing the slot early.
    private func finishOperation(
        requestId: String,
        token: UUID,
        outcome: Result<Any, Error>
    ) async {
        guard let live = inFlight[requestId], live.token == token else { return }
        inFlight.removeValue(forKey: requestId)
        live.timer?.cancel()
        guard !live.responded else {
            if case .success(let value) = outcome, let admitted = value as? AdmittedResult {
                await MainActor.run { _ = admitted.admit() }
            }
            return
        }
        switch outcome {
        case .success(let value):
            await sendResult(requestId: requestId, result: value)
        case .failure(let error):
            await sendError(requestId: requestId, error: error)
        }
    }

    private func fireTimeout(requestId: String, token: UUID) async {
        guard var live = inFlight[requestId],
              live.token == token,
              !live.responded else { return }
        live.responded = true
        inFlight[requestId] = live
        live.handler.cancel()
        await sendError(
            requestId: requestId,
            error: KkrpcError.rpcError(name: "Timeout", message: "Operation timed out")
        )
    }

    private func handleConstruct(_ message: [String: Any]) async {
        await dispatch(message, notCallable: "Constructor not callable")
    }
    
    /// The number of unfinished asynchronous operations. Test-only, and named
    /// so: the slot accounting is the behaviour worth asserting and there is no
    /// other way to observe it.
    var liveOperationCountForTesting: Int { inFlight.count }

    /// Waits until every operation started before the call has finished, so a
    /// test can observe completion without polling.
    func waitUntilIdleForTesting() async {
        let tasks = inFlight.values.map(\.handler)
        for task in tasks {
            await task.value
        }
    }

    /// Closes the server: cancels the read loop and every unfinished operation,
    /// and closes the transport. An operation keeps its slot until its handler
    /// actually returns, but its response is suppressed from here on. Idempotent.
    public func close() async {
        guard !isClosed else { return }
        isClosed = true
        readTask?.cancel()
        // Cancel every unfinished operation and suppress its response. The
        // entries stay until their handlers return: a handler that ignores
        // cancellation keeps its slot (and `maxInFlight` accounting) until then.
        for requestId in Array(inFlight.keys) {
            guard var live = inFlight[requestId] else { continue }
            live.responded = true
            inFlight[requestId] = live
            live.handler.cancel()
            live.timer?.cancel()
        }
        await transport.close()
    }

    /// Waits for the read loop a ``close()`` cancelled to end. Test-only.
    ///
    /// ``close()`` cancels the loop instead of joining it, because a transport's
    /// `read()` may block (stdio) and joining would hang the caller.
    func waitForReadLoopForTesting() async {
        if let readTask {
            await readTask.value
        }
        readTask = nil
    }
}
