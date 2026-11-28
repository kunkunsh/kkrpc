#if canImport(WebKit)
import Foundation
import WebKit

/// Main-actor execution seam so delivery can be tested without a live WebView.
@MainActor
public protocol ScriptRunner: AnyObject {
    func run(_ functionBody: String, arguments: [String: Any], in world: WKContentWorld)
}

@MainActor
extension WKWebView: ScriptRunner {
    public func run(_ functionBody: String, arguments: [String: Any], in world: WKContentWorld) {
        callAsyncJavaScript(
            functionBody,
            arguments: arguments,
            in: nil,
            in: world,
            completionHandler: nil
        )
    }
}

/// Fixed JavaScript inputs and byte bounds for a policy-backed delivery.
@MainActor
public final class DeliveryPolicy {
    public let script: String
    public let world: WKContentWorld
    public let maxFrameBytes: Int
    public let argumentBuilder: @MainActor (String) -> [String: Any]

    public init(
        script: String,
        world: WKContentWorld,
        maxFrameBytes: Int,
        argumentBuilder: @escaping @MainActor (String) -> [String: Any]
    ) {
        self.script = script
        self.world = world
        self.maxFrameBytes = maxFrameBytes
        self.argumentBuilder = argumentBuilder
    }
}

/// A ``Transport`` between a native application and a page it is hosting in a
/// `WKWebView`.
///
/// The other transports here assume a stream: ``StdioTransport`` reads a file
/// handle, ``WebSocketTransport`` reads frames off a socket. A `WKWebView` is
/// neither. What it offers is two one-way halves that have to be joined:
///
/// - **Page to host**: `WKUserContentController.add(_:name:)` registers a named
///   handler and the page calls `window.webkit.messageHandlers.<name>.postMessage`.
///   The body arrives as an already-deserialised value, so a frame sent as an
///   object arrives as `[String: Any]` and one sent as text arrives as `String`;
///   both are accepted, and both are turned back into the JSON line the rest of
///   kkrpc expects.
/// - **Host to page**: there is no inverse of `postMessage`, so the host has to
///   *evaluate* a call to a function the page installed. The name matches the
///   TypeScript `webview` transport's default, `__kkrpc_<channelName>`, so
///   neither side has to be told what the other chose.
///
/// # Two things this deliberately does
///
/// **It never fails a write for a page that is not ready.** A `WKWebView` that
/// has not finished loading has no such function, and `evaluateJavaScript`
/// reports that as an error. Frames written before the page announces itself are
/// therefore held and flushed in order once it does — without that, every RPC
/// made during startup is lost, which is exactly when a host wants to push a
/// first snapshot.
///
/// **The default delivery path encodes the frame as a JSON string literal.**
/// A policy-backed delivery instead uses a fixed script and named arguments.
/// Interpolating a JSON object into a script is how a quote inside a device name
/// becomes a syntax error; JSON's string grammar is a subset of JavaScript's, so
/// a JSON-encoded string is always a valid literal.
public actor WebViewTransport: Transport {
    private final class DispatchState: @unchecked Sendable {
        let lock = NSLock()
        var closed = false
        func close() { lock.withLock { closed = true } }
        func whileOpen(_ action: () -> Void) { lock.withLock { if !closed { action() } } }
    }
    private final class Admission: @unchecked Sendable {
        let callback: @MainActor () -> Bool
        @MainActor private var consumed = false
        init(_ callback: @escaping @MainActor () -> Bool) { self.callback = callback }
        @MainActor func take() -> Bool { guard !consumed else { return false }; consumed = true; return callback() }
        @MainActor func discard() { _ = take() }
    }
    private let channelName: String
    private let receiveName: String
    private weak var webView: WKWebView?
    private weak var scriptRunner: (any ScriptRunner)?
    private let deliveryPolicy: DeliveryPolicy?

    private var inbox: [String] = []
    private var waiting: CheckedContinuation<String?, Never>?
    private struct PendingWrite {
        let id: UUID
        let frame: String
        let admission: Admission
    }

    private var pendingWrites: [PendingWrite] = []
    private var flushingWrites: [UUID: PendingWrite] = [:]
    private let dispatchState = DispatchState()
    private var beforeFlushForTesting: (@Sendable () async -> Void)?
    func setBeforeFlushForTesting(_ hook: @escaping @Sendable () async -> Void) { beforeFlushForTesting = hook }
    private var pageIsReady = false
    private var isClosed = false

    /// - Parameters:
    ///   - webView: the view hosting the page. Held weakly: the view owns its
    ///     configuration, which owns the message handler, which owns this.
    ///   - channelName: the name the page posts to and the host registered.
    ///   - receiveName: the page-side function the host calls. Defaults to the
    ///     TypeScript transport's own default.
    public init(
        webView: WKWebView,
        channelName: String,
        receiveName: String? = nil,
        deliveryPolicy: DeliveryPolicy? = nil
    ) {
        self.webView = webView
        self.scriptRunner = webView
        self.deliveryPolicy = deliveryPolicy
        self.channelName = channelName
        self.receiveName = receiveName ?? "__kkrpc_\(channelName)"
    }

    init(
        scriptRunner: any ScriptRunner,
        channelName: String,
        receiveName: String? = nil,
        deliveryPolicy: DeliveryPolicy
    ) {
        self.webView = nil
        self.scriptRunner = scriptRunner
        self.deliveryPolicy = deliveryPolicy
        self.channelName = channelName
        self.receiveName = receiveName ?? "__kkrpc_\(channelName)"
    }

    /// Called by the host when the page has installed its inbound hook.
    ///
    /// Everything written before this point is flushed here, in order.
    public func pageDidLoad() async {
        await withTaskCancellationHandler {
        pageIsReady = true
        let held = pendingWrites
        pendingWrites = []
        for pending in held { flushingWrites[pending.id] = pending }
        for pending in held {
            if isClosed { continue }
            await beforeFlushForTesting?()
            await evaluate(pending)
            flushingWrites[pending.id] = nil
        }
        } onCancel: { Task { await self.close() } }
    }

    /// Called by the host's `WKScriptMessageHandler` for every frame the page posts.
    ///
    /// `body` is whatever WebKit deserialised: a `String` for a page that sent
    /// text, or a dictionary for one that sent an object. Anything else is
    /// dropped — the handler name is a public surface and a page may post to it
    /// by mistake.
    public func deliver(_ body: Any) {
        guard !isClosed else { return }
        let json: String?
        switch body {
        case let text as String:
            json = text
        case let object as [String: Any]:
            json = (try? JSONSerialization.data(withJSONObject: object)).flatMap {
                String(data: $0, encoding: .utf8)
            }
        default:
            json = nil
        }
        guard let json else { return }

        if let waiting {
            self.waiting = nil
            waiting.resume(returning: json)
        } else {
            inbox.append(json)
        }
    }

    public func read() async throws -> String? {
        if isClosed { return nil }
        if !inbox.isEmpty {
            return inbox.removeFirst()
        }
        return await withCheckedContinuation { continuation in
            if isClosed {
                continuation.resume(returning: nil)
            } else {
                waiting = continuation
            }
        }
    }

    public func write(_ message: String) async throws {
        try await writeAdmitted(message, admit: { true })
    }

    public func writeAdmitted(_ message: String, admit: @escaping @MainActor () -> Bool) async throws {
        guard !isClosed else { await MainActor.run { _ = admit() }; throw KkrpcError.transportClosed }
        let frame = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !frame.isEmpty else { await MainActor.run { _ = admit() }; return }

        if let deliveryPolicy {
            let maxFrameBytes = deliveryPolicy.maxFrameBytes
            guard frame.utf8.count <= maxFrameBytes else {
                await MainActor.run { _ = admit() }
                throw KkrpcError.encodingError
            }
        }

        let pending = PendingWrite(id: UUID(), frame: frame, admission: Admission(admit))
        guard pageIsReady else {
            pendingWrites.append(pending)
            return
        }
        flushingWrites[pending.id] = pending
        await evaluate(pending)
        flushingWrites[pending.id] = nil
    }

    public func close() async {
        isClosed = true
        dispatchState.close()
        let discarded = pendingWrites + Array(flushingWrites.values)
        pendingWrites = []
        flushingWrites = [:]
        for pending in discarded { await MainActor.run { pending.admission.discard() } }
        inbox = []
        if let waiting {
            self.waiting = nil
            waiting.resume(returning: nil)
        }
    }

    /// How many frames are waiting for the page to install its hook. Test-only,
    /// and named so: the buffering is the behaviour worth asserting and there is
    /// no other way to observe it without a live page.
    var heldWriteCountForTesting: Int { pendingWrites.count }

    private func evaluate(_ pending: PendingWrite) async {
        let frame = pending.frame, admission = pending.admission, dispatchState = self.dispatchState
        if let deliveryPolicy {
            let scriptRunner = self.scriptRunner
            await MainActor.run {
                dispatchState.whileOpen {
                    let arguments = deliveryPolicy.argumentBuilder(frame)
                    guard admission.take() else { return }
                    scriptRunner?.run(deliveryPolicy.script, arguments: arguments, in: deliveryPolicy.world)
                }
            }
            return
        }

        guard let literal = Self.javaScriptStringLiteral(frame) else { await MainActor.run { admission.discard() }; return }
        let script = "globalThis.\(receiveName) && globalThis.\(receiveName)(\(literal))"
        let webView = self.webView
        await MainActor.run {
            dispatchState.whileOpen {
                guard admission.take() else { return }
                webView?.evaluateJavaScript(script, completionHandler: nil)
            }
        }
    }

    /// A JavaScript string literal for arbitrary text.
    ///
    /// JSON's string grammar is a subset of JavaScript's, so a JSON-encoded
    /// string is a valid JS literal — the same trick the rest of this project
    /// uses for pasted terminal text, and the reason a device name containing a
    /// quote does not become a syntax error.
    static func javaScriptStringLiteral(_ value: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let array = String(data: data, encoding: .utf8),
              array.count > 2
        else { return nil }
        return String(array.dropFirst().dropLast())
    }
}

/// Bridges `WKScriptMessageHandler`'s synchronous, main-actor callback into the
/// transport's actor.
///
/// A separate object rather than a conformance on ``WebViewTransport`` because
/// `WKUserContentController` **retains** its handler, and a transport retained by
/// the configuration it is attached to can never be released. This holds the
/// transport weakly for the same reason.
public final class WebViewTransportMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var transport: WebViewTransport?

    public init(transport: WebViewTransport) {
        self.transport = transport
    }

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let body = message.body
        guard let transport else { return }
        Task { await transport.deliver(body) }
    }
}
#endif
