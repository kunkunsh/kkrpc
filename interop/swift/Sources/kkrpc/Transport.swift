import Foundation

public let argEnvelopeTag = "__kkrpc_next_arg__"

public enum KkrpcError: Error {
    case transportClosed
    case encodingError
    case decodingError
    case rpcError(name: String, message: String)
    case connectionFailed
    case webSocketHandshakeFailed
}

public protocol Transport {
    func read() async throws -> String?
    func write(_ message: String) async throws
    func writeAdmitted(_ message: String, admit: @escaping @MainActor () -> Bool) async throws
    func close() async
}

public extension Transport {
    /// Writes a message after an optional dispatch-time admission check.
    ///
    /// Transports without a dispatch boundary keep their existing write path and
    /// don't evaluate `admit`.
    func writeAdmitted(_ message: String, admit: @escaping @MainActor () -> Bool) async throws {
        try await write(message)
    }
}

/// Byte chunks in, one frame line at a time out.
///
/// A file handle hands back whatever is available, which is neither one whole
/// frame nor a frame boundary: two frames can arrive in one chunk and one
/// frame can straddle several chunks. The buffer keeps the bytes that do not
/// yet form a line so the next read can complete them.
private final class StdioLineBuffer {
    private let lock = NSLock()
    private var buffer = Data()

    func append(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        buffer.append(data)
    }

    /// The next complete, non-blank line, or nil while no newline is buffered.
    func nextLine() throws -> String? {
        lock.lock()
        defer { lock.unlock() }
        while let newlineIndex = buffer.firstIndex(of: 0x0A) {
            let lineData = Data(buffer[buffer.startIndex..<newlineIndex])
            buffer.removeSubrange(buffer.startIndex...newlineIndex)
            if let line = try Self.decode(lineData) {
                return line
            }
        }
        return nil
    }

    /// At end of input the trailing bytes, if any, form the last line.
    func finish() throws -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard !buffer.isEmpty else { return nil }
        let remaining = Data(buffer)
        buffer.removeAll()
        return try Self.decode(remaining)
    }

    private static func decode(_ data: Data) throws -> String? {
        guard let raw = String(data: data, encoding: .utf8) else {
            throw KkrpcError.decodingError
        }
        guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return raw.hasSuffix("\r") ? String(raw.dropLast()) : raw
    }
}

public struct StdioTransport: Transport {
    private let readChunk: () -> Data
    private let output: FileHandle
    private let lock = NSLock()
    private let lines = StdioLineBuffer()
    
    public init(input: FileHandle = .standardInput, output: FileHandle = .standardOutput) {
        self.readChunk = { input.availableData }
        self.output = output
    }
    
    init(readChunk: @escaping () -> Data, output: FileHandle = .standardOutput) {
        self.readChunk = readChunk
        self.output = output
    }

    public func read() async throws -> String? {
        while true {
            if let line = try lines.nextLine() {
                return line
            }
            let data = readChunk()
            if data.isEmpty {
                return try lines.finish()
            }
            lines.append(data)
        }
    }
    
    public func write(_ message: String) async throws {
        lock.lock()
        defer { lock.unlock() }
        guard let data = (message + "\n").data(using: .utf8) else {
            throw KkrpcError.encodingError
        }
        output.write(data)
    }
    
    public func close() async {}
}

public actor WebSocketTransport: Transport {
    private var task: Task<Void, Error>?
    private let messageStream: AsyncStream<String>
    private let messageContinuation: AsyncStream<String>.Continuation
    private var connection: URLSessionWebSocketTask?
    private var isClosed = false
    
    public init(url: URL) {
        var continuation: AsyncStream<String>.Continuation!
        self.messageStream = AsyncStream { continuation = $0 }
        self.messageContinuation = continuation
    }
    
    public func connect(to url: URL) async throws {
        let session = URLSession(configuration: .default)
        let wsTask = session.webSocketTask(with: url)
        self.connection = wsTask
        
        wsTask.resume()
        
        task = Task {
            while !isClosed {
                do {
                    let message = try await wsTask.receive()
                    switch message {
                    case .string(let text):
                        messageContinuation.yield(text)
                    case .data:
                        break
                    @unknown default:
                        break
                    }
                } catch {
                    messageContinuation.finish()
                    throw error
                }
            }
        }
    }
    
    public func read() async throws -> String? {
        for await message in messageStream {
            return message
        }
        return nil
    }
    
    public func write(_ message: String) async throws {
        guard let connection = connection else {
            throw KkrpcError.transportClosed
        }
        try await connection.send(.string(message))
    }
    
    public func close() async {
        isClosed = true
        task?.cancel()
        connection?.cancel(with: .normalClosure, reason: nil)
        messageContinuation.finish()
    }
}
