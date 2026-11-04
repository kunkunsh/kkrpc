import Foundation

public typealias Callback = ([Any]) -> Void

/// The outbound surface a ``Client`` uses.
///
/// ``unrestricted`` is the default and keeps the historical behaviour, where a
/// function argument becomes a callback record. With `allowCallbacks: false` a
/// function argument is refused before any callback id is created, and inbound
/// callback frames are ignored.
public struct ClientPolicy: Sendable, Equatable {
    /// Whether function arguments may be encoded as callbacks and callback
    /// frames may be dispatched. `false` closes both directions.
    public let allowCallbacks: Bool

    public init(allowCallbacks: Bool = true) {
        self.allowCallbacks = allowCallbacks
    }

    /// Today's behaviour: callbacks are allowed.
    public static let unrestricted = ClientPolicy()
}

public struct ResponsePayload {
    public let result: Any?
    public let error: KkrpcError?
    
    public init(result: Any? = nil, error: KkrpcError? = nil) {
        self.result = result
        self.error = error
    }
}

public actor Client {
    private let transport: Transport
    private let policy: ClientPolicy
    private var pending: [String: CheckedContinuation<ResponsePayload, Never>] = [:]
    private var timers: [String: Task<Void, Never>] = [:]
    private var callbacks: [String: Callback] = [:]
    private var readTask: Task<Void, Never>?
    private var isClosed = false
    
    public init(transport: Transport, policy: ClientPolicy = .unrestricted) {
        self.transport = transport
        self.policy = policy
        self.readTask = Task {
            await self.readLoop()
        }
    }

    /// Registers a callback without an outgoing request, so a test can prove a
    /// `cb` frame cannot reach the callback registry when it is closed.
    func registerCallbackForTesting(id: String, _ callback: @escaping Callback) {
        callbacks[id] = callback
    }

    /// The number of live callback records, so a test can prove a release frame
    /// under a closed policy changes nothing.
    var callbackCountForTesting: Int {
        callbacks.count
    }

    /// The number of calls waiting for an answer, so a test can prove an event
    /// write registers none.
    var pendingCountForTesting: Int {
        pending.count
    }
    
    deinit {
        readTask?.cancel()
        for timer in timers.values {
            timer.cancel()
        }
    }
    
    public func call(method: String, args: [Any] = [], timeout: TimeInterval? = nil) async throws -> Any? {
        return try await sendRequest(
            op: "call",
            args: args,
            path: method.split(separator: ".").map(String.init),
            value: nil,
            timeout: timeout
        )
    }
    
    public func get(path: [String]) async throws -> Any? {
        return try await sendRequest(op: "get", args: [], path: path, value: nil)
    }
    
    public func set(path: [String], value: Any) async throws -> Any? {
        return try await sendRequest(op: "set", args: [], path: path, value: value)
    }

    /// Writes a request and registers no pending entry.
    ///
    /// This is the event direction: the far side answers nothing, so an answer
    /// that does arrive later is ignored because no continuation is waiting for
    /// it. Argument encoding, including the callback policy, is the same as for
    /// ``call(method:args:timeout:)``.
    public func notify(method: String, args: [Any] = []) async throws {
        guard !isClosed else {
            throw KkrpcError.transportClosed
        }
        let processedArgs = try encodeArguments(args)
        var payload: [String: Any] = [
            "t": "q",
            "id": generateUUID(),
            "op": "call",
            "p": method.split(separator: ".").map(String.init)
        ]
        if !processedArgs.isEmpty {
            payload["a"] = processedArgs
        }
        let message = try encodeMessage(payload)
        try await transport.write(message)
    }

    /// Encodes arguments, allocating a callback id only when the policy allows it.
    private func encodeArguments(_ args: [Any]) throws -> [Any] {
        var processed: [Any] = []
        for arg in args {
            if let cb = arg as? Callback {
                // A closed policy refuses before a callback id is allocated, so
                // no registry entry and no frame can be created for it.
                guard policy.allowCallbacks else {
                    throw KkrpcError.rpcError(
                        name: "PolicyViolation",
                        message: "Callbacks are not allowed"
                    )
                }
                let callbackId = generateUUID()
                callbacks[callbackId] = cb
                processed.append([argEnvelopeTag: "callback", "id": callbackId])
            } else {
                processed.append(arg)
            }
        }
        return processed
    }
    
    private func sendRequest(
        op: String,
        args: [Any],
        path: [String],
        value: Any?,
        timeout: TimeInterval? = nil
    ) async throws -> Any? {
        guard !isClosed else {
            throw KkrpcError.transportClosed
        }
        let requestId = generateUUID()
        let processedArgs = try encodeArguments(args)
        
        var payload: [String: Any] = [
            "t": "q",
            "id": requestId,
            "op": op,
            "p": path
        ]
        
        if !processedArgs.isEmpty {
            payload["a"] = processedArgs
        }
        if let value = value {
            payload["v"] = value
        }
        
        let message = try encodeMessage(payload)
        let transport = self.transport
        
        let response = await withCheckedContinuation { continuation in
            pending[requestId] = continuation
            // The timer is registered in the same actor turn as the pending
            // entry, so a fast answer can never race a late registration.
            if let timeout = timeout, timeout > 0 {
                timers[requestId] = Task { [weak self] in
                    do {
                        try await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                    } catch {
                        return
                    }
                    await self?.expireCall(requestId: requestId)
                }
            }
            Task {
                do {
                    try await transport.write(message)
                } catch {
                    self.handleWriteFailure(requestId: requestId, error: error)
                }
            }
        }
        if let error = response.error {
            throw error
        }
        return response.result
    }

    /// Settles a call whose own deadline passed, and removes it from the table.
    private func expireCall(requestId: String) {
        timers.removeValue(forKey: requestId)
        guard let continuation = pending.removeValue(forKey: requestId) else {
            return
        }
        continuation.resume(
            returning: ResponsePayload(
                error: KkrpcError.rpcError(name: "Timeout", message: "Operation timed out")
            )
        )
    }

    private func handleWriteFailure(requestId: String, error: Error) {
        guard let continuation = pending.removeValue(forKey: requestId) else {
            return
        }
        timers.removeValue(forKey: requestId)?.cancel()
        let rpcError = error as? KkrpcError
            ?? KkrpcError.rpcError(name: "Error", message: String(describing: error))
        continuation.resume(returning: ResponsePayload(error: rpcError))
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
    /// both halves share; without it a `Client` and a `Server` on one transport
    /// race for every frame. A frame that is not a response or a callback is
    /// ignored here, exactly as the loop above ignores it.
    public func accept(_ line: String) async {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        guard let message = try? decodeMessage(trimmed) else { return }
        guard let messageType = message["t"] as? String else { return }

        switch messageType {
        case "r":
            await handleResponse(message)
        case "cb":
            // A closed policy never reaches the callback registry.
            guard policy.allowCallbacks else { return }
            await handleCallback(message)
        case "cbr", "sq", "sr":
            // Callback releases and stream frames are not part of the closed
            // surface; they are ignored either way and must not change state.
            return
        default:
            break
        }
    }

    private func handleResponse(_ message: [String: Any]) async {
        guard let requestId = message["id"] as? String,
              let continuation = pending.removeValue(forKey: requestId) else {
            return
        }
        timers.removeValue(forKey: requestId)?.cancel()
        
        if let errorValue = message["e"] {
            let error = decodeError(errorValue)
            continuation.resume(returning: ResponsePayload(error: error))
        } else {
            continuation.resume(returning: ResponsePayload(result: message["v"]))
        }
    }
    
    private func handleCallback(_ message: [String: Any]) async {
        guard let callbackId = message["id"] as? String,
              let callback = callbacks[callbackId] else {
            return
        }
        
        let args = (message["a"] as? [Any] ?? []).map(decodeArgument)
        callback(args)
    }
    
    /// Closes the client.
    ///
    /// Cancels the read loop and every per-call timer, settles each pending call
    /// with ``KkrpcError/transportClosed``, drops the callback records, and
    /// closes the transport. Idempotent: a second call does nothing.
    public func close() async {
        guard !isClosed else { return }
        isClosed = true
        readTask?.cancel()
        for timer in timers.values {
            timer.cancel()
        }
        timers.removeAll()
        let waiting = pending
        pending.removeAll()
        callbacks.removeAll()
        for continuation in waiting.values {
            continuation.resume(returning: ResponsePayload(error: KkrpcError.transportClosed))
        }
        await transport.close()
    }

    /// Waits for the read loop a ``close()`` cancelled to end. Test-only.
    ///
    /// ``close()`` cancels the loop instead of joining it, because a transport's
    /// `read()` may block (stdio) and joining would hang the caller. The half is
    /// released once the loop returns; this seam lets a test await exactly that
    /// without polling.
    func waitForReadLoopForTesting() async {
        if let readTask {
            await readTask.value
        }
        readTask = nil
    }
}
