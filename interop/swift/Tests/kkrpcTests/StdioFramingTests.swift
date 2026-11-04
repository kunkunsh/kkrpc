import Foundation
import XCTest
@testable import kkrpc

/// One stdio pipe pair plus the transport under test.
private final class StdioPipeHarness {
    let inputPipe: Pipe
    let outputPipe: Pipe
    let transport: StdioTransport

    init() {
        let input = Pipe()
        let output = Pipe()
        self.inputPipe = input
        self.outputPipe = output
        self.transport = StdioTransport(
            input: input.fileHandleForReading,
            output: output.fileHandleForWriting
        )
    }

    /// Hands the transport exactly one read chunk.
    func feed(_ chunk: String) throws {
        try inputPipe.fileHandleForWriting.write(contentsOf: Data(chunk.utf8))
    }

    /// Closes the write end so the next read past the buffered bytes sees EOF.
    func finishInput() throws {
        try inputPipe.fileHandleForWriting.close()
    }

    func read() async throws -> String? {
        try await transport.read()
    }

    /// Everything the transport has written so far, as text.
    func writtenText() -> String {
        let data = outputPipe.fileHandleForReading.availableData
        return String(decoding: data, as: UTF8.self)
    }
}

/// Accumulates newline-terminated lines from a readability handler.
private final class LineCollector {
    private let lock = NSLock()
    private var buffer = Data()
    private var lines: [String] = []
    private let expectedCount: Int
    private let expectation: XCTestExpectation

    init(expectedCount: Int, expectation: XCTestExpectation) {
        self.expectedCount = expectedCount
        self.expectation = expectation
    }

    func consume(_ data: Data) {
        lock.lock()
        defer { lock.unlock() }
        buffer.append(data)
        while let newlineIndex = buffer.firstIndex(of: 0x0A) {
            let lineData = Data(buffer[buffer.startIndex..<newlineIndex])
            buffer.removeSubrange(buffer.startIndex...newlineIndex)
            let line = String(decoding: lineData, as: UTF8.self)
                .trimmingCharacters(in: .whitespaces)
            if !line.isEmpty {
                lines.append(line)
            }
        }
        if lines.count >= expectedCount {
            expectation.fulfill()
        }
    }

    var collected: [String] {
        lock.lock()
        defer { lock.unlock() }
        return lines
    }
}

final class StdioFramingTests: XCTestCase {
    // MARK: - RED: the observed defect

    /// `availableData` is not one line: two frames that arrive in the same
    /// read chunk must still come back as two frames.
    func testTwoFramesInOneChunkAreReturnedAsSeparateLines() async throws {
        let harness = StdioPipeHarness()
        try harness.feed("{\"first\":1}\n{\"second\":2}\n")
        try harness.finishInput()

        let first = try await harness.read()
        let second = try await harness.read()
        let end = try await harness.read()

        XCTAssertEqual(first, "{\"first\":1}")
        XCTAssertEqual(second, "{\"second\":2}")
        XCTAssertNil(end)
    }

    // MARK: - GREEN: a frame split across read chunks

    /// A frame that straddles a chunk boundary is reassembled, and the next
    /// frame in that chunk becomes its own line.
    func testFrameSplitAcrossChunkBoundariesIsReassembled() async throws {
        let harness = StdioPipeHarness()
        try harness.feed("frame-one\nframe-tw")

        let first = try await harness.read()
        XCTAssertEqual(first, "frame-one")

        try harness.feed("o\n")
        try harness.finishInput()

        let second = try await harness.read()
        let end = try await harness.read()
        XCTAssertEqual(second, "frame-two")
        XCTAssertNil(end)
    }

    /// Whole and partial chunks interleaved keep frame order and content.
    func testInterleavedWholeAndPartialChunksKeepOrder() async throws {
        let harness = StdioPipeHarness()
        try harness.feed("AAA\nBB")
        let first = try await harness.read()
        XCTAssertEqual(first, "AAA")

        try harness.feed("B\nCC")
        let second = try await harness.read()
        XCTAssertEqual(second, "BBB")

        try harness.feed("C\n")
        try harness.finishInput()
        let third = try await harness.read()
        let end = try await harness.read()
        XCTAssertEqual(third, "CCC")
        XCTAssertNil(end)
    }

    /// A frame larger than one chunk, delivered one byte at a time, is still
    /// one frame.
    func testFrameDeliveredInSingleByteChunksIsOneFrame() async throws {
        let bytes = Array("{\"text\":\"é\"}\n".utf8)
        var offset = 0
        let transport = StdioTransport(readChunk: {
            guard offset < bytes.count else { return Data() }
            defer { offset += 1 }
            return Data([bytes[offset]])
        })
        let frameRead = try await transport.read()
        let end = try await transport.read()
        XCTAssertEqual(frameRead, "{\"text\":\"é\"}")
        XCTAssertNil(end)
        XCTAssertEqual(offset, bytes.count)

    }

    // MARK: - Line hygiene

    func testBlankLinesBetweenFramesAreSkipped() async throws {
        let harness = StdioPipeHarness()
        try harness.feed("\n\r\nframe\n\n")
        try harness.finishInput()

        let line = try await harness.read()
        let end = try await harness.read()
        XCTAssertEqual(line, "frame")
        XCTAssertNil(end)
    }

    func testCarriageReturnTerminatedLinesAreTrimmed() async throws {
        let harness = StdioPipeHarness()
        try harness.feed("one\r\ntwo\r\n")
        try harness.finishInput()

        let first = try await harness.read()
        let second = try await harness.read()
        let end = try await harness.read()
        XCTAssertEqual(first, "one")
        XCTAssertEqual(second, "two")
        XCTAssertNil(end)
    }

    /// A final frame without its newline is not lost at EOF, and EOF after it
    /// is reported as nil.
    func testTrailingFrameWithoutNewlineIsReturnedAtEndOfInput() async throws {
        let harness = StdioPipeHarness()
        try harness.feed("complete\ntail")
        try harness.finishInput()

        let first = try await harness.read()
        let second = try await harness.read()
        let end = try await harness.read()
        let stillEnd = try await harness.read()
        XCTAssertEqual(first, "complete")
        XCTAssertEqual(second, "tail")
        XCTAssertNil(end)
        XCTAssertNil(stillEnd)
    }

    // MARK: - Write side (guard, unchanged by this task)

    func testWriteTerminatesEveryMessageWithExactlyOneNewline() async throws {
        let harness = StdioPipeHarness()
        try await harness.transport.write("first")
        try await harness.transport.write("second")

        XCTAssertEqual(harness.writtenText(), "first\nsecond\n")
    }

    // MARK: - End to end through the real Server read loop

    func testServerServesTwoRequestsDeliveredInOneChunk() async throws {
        let inputPipe = Pipe()
        let outputPipe = Pipe()
        let api: [String: Any] = [
            "math": [
                "add": { (args: [Any]) -> Any in
                    guard let a = args.first as? Int, let b = args.last as? Int else { return 0 }
                    return a + b
                } as Handler
            ]
        ]
        let server = Server(
            transport: StdioTransport(
                input: inputPipe.fileHandleForReading,
                output: outputPipe.fileHandleForWriting
            ),
            api: api
        )

        let responsesArrived = expectation(description: "two responses")
        responsesArrived.assertForOverFulfill = false
        let collector = LineCollector(expectedCount: 2, expectation: responsesArrived)
        outputPipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if !data.isEmpty {
                collector.consume(data)
            }
        }

        let firstId = "11111111-1111-1111-1111-111111111111"
        let secondId = "22222222-2222-2222-2222-222222222222"
        let first = "{\"t\":\"q\",\"id\":\"\(firstId)\",\"op\":\"call\",\"p\":[\"math\",\"add\"],\"a\":[1,2]}"
        let second = "{\"t\":\"q\",\"id\":\"\(secondId)\",\"op\":\"call\",\"p\":[\"math\",\"add\"],\"a\":[3,4]}"
        try inputPipe.fileHandleForWriting.write(contentsOf: Data((first + "\n" + second + "\n").utf8))
        try inputPipe.fileHandleForWriting.close()

        await fulfillment(of: [responsesArrived], timeout: 5)
        outputPipe.fileHandleForReading.readabilityHandler = nil
        await server.close()

        var answers: [String: Int] = [:]
        for line in collector.collected {
            guard let data = line.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let id = object["id"] as? String,
                  let value = object["v"] as? Int else { continue }
            answers[id] = value
        }

        XCTAssertEqual(answers, [firstId: 3, secondId: 7])
    }
}
