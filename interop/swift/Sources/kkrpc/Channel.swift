import Foundation

/// One transport, serving both directions.
///
/// ``Client`` and ``Server`` each own a read loop, so putting both on one
/// transport makes them race for frames: a response the client is waiting for is
/// as likely to be swallowed by the server's loop as delivered, and the call
/// hangs until it times out. That is fine for the shapes the interop started
/// with — a Swift process that only serves, or only calls — and wrong for the
/// one this exists for: a native application hosting a page, where **both sides
/// call each other**. The page asks the host for a snapshot; the host pushes a
/// new one when something changes underneath it.
///
/// TypeScript has had this since the beginning — `RPCChannel` is one object with
/// `expose` and `getAPI`. This is the same idea: **one loop, split by tag**.
/// `t == "q"` is a request and goes to the serving half; anything else is a
/// response or a callback and goes to the calling half.
///
/// ```swift
/// let channel = Channel(transport: transport, api: [
///     "ping": { _ in "pong" }
/// ])
/// let answer = try await channel.call(method: "render", args: [payload])
/// ```
public actor Channel {
    private let transport: Transport
    private let server: Server
    private let client: Client
    private var readTask: Task<Void, Never>?
    private var isClosed = false

    /// - Parameters:
    ///   - transport: the transport both halves share.
    ///   - api: what the far side may call, in ``Server``'s `[String: Any]` tree.
    ///   - serverPolicy: the request surface the serving half accepts.
    ///   - clientPolicy: the outbound and callback surface the calling half uses.
    ///   - admit: a binding-level fence. When set, every frame either half writes
    ///     (replies, error frames, timeout answers, notifications, requests) is
    ///     dispatched through `writeAdmitted` and evaluated on the main actor
    ///     right before dispatch; an ``AdmittedResult`` reply needs both this and
    ///     its own fence. A failed fence drops the frame silently. `nil` leaves
    ///     the plain write path untouched.
    public init(
        transport: Transport,
        api: [String: Any] = [:],
        serverPolicy: ServerPolicy = .unrestricted,
        clientPolicy: ClientPolicy = .unrestricted,
        admit: (@MainActor () -> Bool)? = nil
    ) {
        // **Both halves are given a silent transport, not this one.** Each would
        // otherwise start its own read loop against the real transport, which is
        // the race this type exists to remove. They keep their *write* path,
        // because a write is unambiguous.
        let server = Server(
            transport: WriteOnlyTransport(transport, admit: admit),
            api: api,
            policy: serverPolicy
        )
        let client = Client(
            transport: WriteOnlyTransport(transport, admit: admit),
            policy: clientPolicy
        )
        self.transport = transport
        self.server = server
        self.client = client
        // Started here, not from a task that captures `self`: the loop must exist
        // before the initializer returns, so `close()` always has one to cancel
        // and a channel is never readable-but-unread. It captures only the
        // transport and the two halves, so the channel is not kept alive by it.
        self.readTask = Task { [transport, server, client, serverPolicy] in
            while !Task.isCancelled {
                let read: String?
                do {
                    read = try await transport.read()
                } catch {
                    break
                }
                // `nil` is the transport saying it is closed, and is the only
                // way this loop ends other than cancellation.
                guard let line = read else { break }
                // A read that was already in flight when close() cancelled this
                // loop may still return a frame: drop it.
                if Task.isCancelled { break }
                if let cap = serverPolicy.maxFrameBytes, line.utf8.count > cap { continue }
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty, let message = try? decodeMessage(trimmed) else { continue }
                if message["t"] as? String == "q" {
                    await server.accept(line)
                } else {
                    await client.accept(trimmed)
                }
            }
        }
    }

    deinit {
        readTask?.cancel()
    }

    /// Call the far side, optionally with a deadline of its own.
    public func call(method: String, args: [Any] = [], timeout: TimeInterval? = nil) async throws -> Any? {
        try await client.call(method: method, args: args, timeout: timeout)
    }

    /// Send an event to the far side without waiting for an answer.
    ///
    /// The far side registers nothing for it either, so an answer that arrives
    /// late is ignored.
    public func notify(method: String, args: [Any] = []) async throws {
        try await client.notify(method: method, args: args)
    }

    // MARK: - Test seams

    /// The two halves by weak reference, so a test can prove a closed channel
    /// releases both of them.
    struct HalfReferences {
        weak var server: Server?
        weak var client: Client?
    }

    func halfReferencesForTesting() -> HalfReferences {
        HalfReferences(server: server, client: client)
    }

    func liveOperationCountForTesting() async -> Int {
        await server.liveOperationCountForTesting
    }

    func pendingCountForTesting() async -> Int {
        await client.pendingCountForTesting
    }

    func waitUntilIdleForTesting() async {
        await server.waitUntilIdleForTesting()
    }

    /// Waits until both read loops a ``close()`` cancelled have ended. Test-only:
    /// the loops are cancelled, not joined, because a transport's `read()` may
    /// block (stdio) and joining would hang `close()`.
    func waitForShutdownForTesting() async {
        if let readTask {
            await readTask.value
        }
        readTask = nil
        await client.waitForReadLoopForTesting()
        await server.waitForReadLoopForTesting()
    }

    public func get(path: [String]) async throws -> Any? {
        try await client.get(path: path)
    }

    public func set(path: [String], value: Any) async throws -> Any? {
        try await client.set(path: path, value: value)
    }

    /// Closes both halves and the transport they share.
    ///
    /// The channel's read loop is cancelled, the client settles every pending
    /// call with ``KkrpcError/transportClosed`` and drops its callbacks, the
    /// server cancels every unfinished operation (writing no response for it),
    /// and the transport is closed exactly once. Idempotent.
    public func close() async {
        guard !isClosed else { return }
        isClosed = true
        readTask?.cancel()
        await client.close()
        await server.close()
        await transport.close()
    }
}

/// A transport that writes through and never reads.
///
/// Handed to the two halves of a ``Channel`` so neither starts a read loop of
/// its own. `read()` suspends until cancelled rather than returning `nil`,
/// because `nil` means *closed* to both loops and would end them immediately.
struct WriteOnlyTransport: Transport {
    private let inner: Transport
    private let bindingAdmit: (@MainActor () -> Bool)?

    init(_ inner: Transport, admit: (@MainActor () -> Bool)? = nil) {
        self.inner = inner
        self.bindingAdmit = admit
    }

    func read() async throws -> String? {
        // Parked, not closed. The owning channel does the reading.
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
        return nil
    }

    func write(_ message: String) async throws {
        if let bindingAdmit {
            try await inner.writeAdmitted(message, admit: bindingAdmit)
        } else {
            try await inner.write(message)
        }
    }

    func writeAdmitted(_ message: String, admit: @escaping @MainActor () -> Bool) async throws {
        if let bindingAdmit {
            // Both fences run in the same main-actor turn, right before dispatch.
            try await inner.writeAdmitted(message, admit: { bindingAdmit() && admit() })
        } else {
            try await inner.writeAdmitted(message, admit: admit)
        }
    }

    func close() async {
        // The channel owns the real transport's lifetime.
    }
}
