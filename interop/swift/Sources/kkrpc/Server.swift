import Foundation

public typealias Handler = ([Any]) -> Any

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

    public init(
        allowedOperations: Set<String>? = nil,
        allowedPaths: [[String]]? = nil,
        minArguments: Int? = nil,
        maxArguments: Int? = nil,
        maxFrameBytes: Int? = nil,
        allowCallbacks: Bool = true
    ) {
        self.allowedOperations = allowedOperations
        self.allowedPaths = allowedPaths
        self.minArguments = minArguments
        self.maxArguments = maxArguments
        self.maxFrameBytes = maxFrameBytes
        self.allowCallbacks = allowCallbacks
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
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        // The frame cap runs before parsing, so an oversized frame costs one
        // UTF-8 length pass and nothing more. It is dropped, not answered: a
        // frame that large is not a request this server will ever serve.
        if let maxFrameBytes = policy.maxFrameBytes, trimmed.utf8.count > maxFrameBytes {
            return
        }
        guard let message = try? decodeMessage(trimmed) else { return }
        // A closed policy drops callback and stream frames outright: they can
        // never answer and must never change state.
        if !policy.allowCallbacks,
           let tag = message["t"] as? String,
           tag == "cb" || tag == "cbr" || tag == "sq" || tag == "sr" {
            return
        }
        guard message["t"] as? String == "q",
              let messageType = message["op"] as? String else { return }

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
    
    private func handleRequest(_ message: [String: Any]) async {
        guard let requestId = message["id"] as? String else { return }
        let argsRaw = message["a"] as? [Any] ?? []
        
        let path = message["p"] as? [String] ?? []
        
        do {
            let resolved = try resolvePath(path)
            guard let callable = resolved as? Handler else {
                throw KkrpcError.rpcError(name: "TypeError", message: "Method not callable")
            }
            let result = callable(convertInboundArgs(args: argsRaw, requestId: requestId))
            await sendResponse(requestId: requestId, result: result)
        } catch {
            await sendError(requestId: requestId, error: error)
        }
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
    
    private func handleConstruct(_ message: [String: Any]) async {
        guard let requestId = message["id"] as? String else { return }
        let argsRaw = message["a"] as? [Any] ?? []
        
        let path = message["p"] as? [String] ?? []
        
        do {
            let resolved = try resolvePath(path)
            guard let constructor = resolved as? Handler else {
                throw KkrpcError.rpcError(name: "TypeError", message: "Constructor not callable")
            }
            let result = constructor(convertInboundArgs(args: argsRaw, requestId: requestId))
            await sendResponse(requestId: requestId, result: result)
        } catch {
            await sendError(requestId: requestId, error: error)
        }
    }
    
    public func close() async {
        readTask?.cancel()
        await transport.close()
    }
}
