import Foundation
import Testing
@testable import SartoProtocol

private final class FixWebSocketDriver: ChannelWebSocketDriver, @unchecked Sendable {
    private let lock = NSLock()
    private var inbound: [URLSessionWebSocketTask.Message] = []
    private var waiters: [CheckedContinuation<URLSessionWebSocketTask.Message, Error>] = []
    private var sent: [URLSessionWebSocketTask.Message] = []
    private var cancelled = false

    var peerCloseCode: Int? { nil }

    var isCancelled: Bool { lock.withLock { cancelled } }

    func push(_ message: URLSessionWebSocketTask.Message) {
        lock.lock()
        if !waiters.isEmpty {
            let waiter = waiters.removeFirst()
            lock.unlock()
            waiter.resume(returning: message)
            return
        }
        inbound.append(message)
        lock.unlock()
    }

    func takeSent() -> [URLSessionWebSocketTask.Message] {
        lock.withLock {
            let out = sent
            sent.removeAll()
            return out
        }
    }

    func send(_ message: URLSessionWebSocketTask.Message) async throws {
        let wasCancelled = lock.withLock { () -> Bool in
            if cancelled { return true }
            sent.append(message)
            return false
        }
        if wasCancelled { throw URLError(.cancelled) }
    }

    func receive() async throws -> URLSessionWebSocketTask.Message {
        try await withCheckedThrowingContinuation { cont in
            lock.lock()
            if cancelled {
                lock.unlock()
                cont.resume(throwing: URLError(.cancelled))
                return
            }
            if !inbound.isEmpty {
                let next = inbound.removeFirst()
                lock.unlock()
                cont.resume(returning: next)
                return
            }
            waiters.append(cont)
            lock.unlock()
        }
    }

    func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        lock.lock()
        cancelled = true
        let pending = waiters
        waiters.removeAll()
        lock.unlock()
        for waiter in pending { waiter.resume(throwing: URLError(.cancelled)) }
    }
}

private func makeChannels() throws -> (client: SartoChannel, host: SartoChannel) {
    let clientKey = NoiseKeyPair()
    let hostKey = NoiseKeyPair()
    let initHS = try NoiseHandshake(
        pattern: .ik,
        role: .initiator,
        staticKey: clientKey,
        remoteStaticKey: hostKey.publicKeyData
    )
    let respHS = try NoiseHandshake(
        pattern: .ik,
        role: .responder,
        staticKey: hostKey,
        acceptRemoteStatic: { $0 == clientKey.publicKeyData }
    )
    _ = try respHS.readMessage(try initHS.writeMessage())
    _ = try initHS.readMessage(try respHS.writeMessage())
    return (SartoChannel(ciphers: try initHS.split()), SartoChannel(ciphers: try respHS.split()))
}

private func welcomeData(protocolVersion: Int = 4) throws -> Data {
    try JSONEncoder().encode(WelcomeMessage(
        protocol: protocolVersion,
        host: WelcomeHostInfo(name: "Host", platform: "darwin", version: "0.2.0"),
        features: ["bytes"],
        device: WelcomeDeviceInfo(id: "dev_fix123", name: "Device")
    ))
}

private let testHello = HelloMessage(client: HelloClientInfo(kind: "desktop", version: "0.2.0", platform: "darwin"))

/// A connected transport whose host side the test drives through `host` and `driver`.
private struct ChannelHarness {
    let driver: FixWebSocketDriver
    let host: SartoChannel
    let transport: EncryptedChannelTransport

    static func make() async throws -> ChannelHarness {
        let (client, host) = try makeChannels()
        let driver = FixWebSocketDriver()
        for f in try host.seal(.json(try welcomeData())) { driver.push(.data(f)) }
        let transport = try await EncryptedChannelTransport(
            driver: driver,
            channel: client,
            hello: testHello,
            keepaliveInterval: 600,
            keepaliveTimeout: 600
        )
        let harness = ChannelHarness(driver: driver, host: host, transport: transport)
        _ = try harness.drainJSON()
        return harness
    }

    func push(_ json: String) throws {
        for f in try host.seal(.json(Data(json.utf8))) { driver.push(.data(f)) }
    }

    func pushBytes(stream: UInt32, _ data: Data) throws {
        for f in try host.seal(.bytes(stream: stream, data: data)) { driver.push(.data(f)) }
    }

    func drainJSON() throws -> [JSONValue] {
        var out: [JSONValue] = []
        for msg in driver.takeSent() {
            guard case .data(let frame) = msg, case .json(let data)? = try host.open(frame: frame) else { continue }
            out.append(try JSONDecoder().decode(JSONValue.self, from: data))
        }
        return out
    }

    func nextRequestID() async throws -> Int {
        for _ in 0..<500 {
            for value in try drainJSON() where value.objectValue?["type"] == .string("request") {
                return Int(value.objectValue?["id"]?.doubleValue ?? -1)
            }
            try await Task.sleep(nanoseconds: 2_000_000)
        }
        throw PortRPCError(code: "timeout", message: "No request was sent")
    }
}

private func replica(with entries: [ThreadEntry]) -> ThreadReplica {
    ThreadReplica(snapshot: SessionSnapshot(
        session: SessionView(id: "s1", agentId: "claude", projectPath: "/p", status: .ready),
        entries: entries,
        seq: 1
    ))
}

private func patchBatch(_ json: String, seq: Int = 2) throws -> PatchBatch {
    try JSONDecoder().decode(PatchBatch.self, from: Data("{\"sessionId\":\"s1\",\"seq\":\(seq),\"patches\":[\(json)]}".utf8))
}

/// Polls until the condition holds, so a slow CI runner does not fail a fixed sleep.
func eventually(_ timeout: TimeInterval = 2, _ condition: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if await condition() { return true }
        try? await Task.sleep(nanoseconds: 5_000_000)
    }
    return await condition()
}

@Suite("Protocol review fixes: replica merges, resync, welcome, binary streams, lifetimes")
struct ProtocolReviewFixTests {
    // MARK: - entry.update merges into every entry kind

    @Test("entry.update rewrites a sign-in notice like the agent host's settleSignInNotices")
    func noticeUpdateMerges() throws {
        var r = replica(with: [
            .notice(id: "n1", severity: "warning", title: "Sign in to Claude", description: "Run login", cause: nil, model: nil),
        ])
        let applied = r.apply(try patchBatch(
            "{\"op\":\"entry.update\",\"id\":\"n1\",\"changes\":{\"severity\":\"info\",\"title\":\"Signed in to Claude\",\"description\":\"You can send messages again\"}}"
        ))
        #expect(applied)
        #expect(r.byId["n1"] == .notice(id: "n1", severity: "info", title: "Signed in to Claude", description: "You can send messages again", cause: nil, model: nil))

        r.apply(try patchBatch("{\"op\":\"entry.update\",\"id\":\"n1\",\"changes\":{\"description\":null,\"cause\":\"turn_failed\"}}", seq: 3))
        #expect(r.byId["n1"] == .notice(id: "n1", severity: "info", title: "Signed in to Claude", description: nil, cause: "turn_failed", model: nil))
    }

    @Test("entry.update carries a takeover's agentId, summarize, turns, omitted and carried")
    func takeoverUpdateMerges() throws {
        var r = replica(with: [
            .takeover(id: "k1", agentId: "claude", turns: 0, omitted: 0, carried: "", summarize: nil),
        ])
        r.apply(try patchBatch("{\"op\":\"entry.update\",\"id\":\"k1\",\"changes\":{\"agentId\":\"codex\",\"summarize\":true}}"))
        #expect(r.byId["k1"] == .takeover(id: "k1", agentId: "codex", turns: 0, omitted: 0, carried: "", summarize: true))
        r.apply(try patchBatch("{\"op\":\"entry.update\",\"id\":\"k1\",\"changes\":{\"turns\":12,\"omitted\":3,\"carried\":\"Earlier: fixed the parser\"}}", seq: 3))
        #expect(r.byId["k1"] == .takeover(id: "k1", agentId: "codex", turns: 12, omitted: 3, carried: "Earlier: fixed the parser", summarize: true))
    }

    @Test("entry.update merges the remaining kinds, clears optional fields on null and never changes id or kind")
    func everyKindMerges() throws {
        var r = replica(with: [
            .turnEnd(id: "e1", stopReason: "end_turn", durationMs: 10),
            .sessionMessage(id: "m1", senderId: nil, content: [.text("hi")]),
            .subagent(id: "sa1", sessionId: "child-1"),
            .sessionStarted(id: "ss1", sessionId: "child-2", after: nil),
            .user(id: "u1", text: "hello", content: [.text("hello")], at: 5, approval: false),
            .agent(id: "a1", markdown: "md", streaming: true, at: 7),
            .thought(id: "t1", markdown: "think", streaming: true, durationMs: 9),
            .tool(ToolEntryData(id: "tool1", title: "Read", toolKind: "read", status: "pending", rawInput: "{}", description: "desc", label: "lbl", planVersion: 2)),
        ])
        let patches = [
            "{\"op\":\"entry.update\",\"id\":\"e1\",\"changes\":{\"stopReason\":\"cancelled\",\"durationMs\":99}}",
            "{\"op\":\"entry.update\",\"id\":\"m1\",\"changes\":{\"senderId\":\"s9\",\"content\":[{\"type\":\"text\",\"text\":\"bye\"}]}}",
            "{\"op\":\"entry.update\",\"id\":\"sa1\",\"changes\":{\"sessionId\":\"child-9\"}}",
            "{\"op\":\"entry.update\",\"id\":\"ss1\",\"changes\":{\"after\":\"a1\"}}",
            "{\"op\":\"entry.update\",\"id\":\"u1\",\"changes\":{\"approval\":true,\"at\":null,\"steered\":true}}",
            "{\"op\":\"entry.update\",\"id\":\"a1\",\"changes\":{\"at\":null,\"streaming\":false}}",
            "{\"op\":\"entry.update\",\"id\":\"t1\",\"changes\":{\"durationMs\":null,\"streaming\":false}}",
            "{\"op\":\"entry.update\",\"id\":\"tool1\",\"changes\":{\"description\":null,\"label\":null,\"rawInput\":null,\"planVersion\":null,\"status\":\"completed\"}}",
            "{\"op\":\"entry.update\",\"id\":\"e1\",\"changes\":{\"id\":\"other\",\"kind\":\"agent\"}}",
        ]
        #expect(r.apply(try patchBatch(patches.joined(separator: ","))))
        #expect(r.byId["e1"] == .turnEnd(id: "e1", stopReason: "cancelled", durationMs: 99))
        #expect(r.byId["m1"] == .sessionMessage(id: "m1", senderId: "s9", content: [.text("bye")]))
        #expect(r.byId["sa1"] == .subagent(id: "sa1", sessionId: "child-9"))
        #expect(r.byId["ss1"] == .sessionStarted(id: "ss1", sessionId: "child-2", after: "a1"))
        #expect(r.byId["u1"] == .user(id: "u1", text: "hello", content: [.text("hello")], at: nil, approval: true, steered: true))
        #expect(r.byId["a1"] == .agent(id: "a1", markdown: "md", streaming: false, at: nil))
        #expect(r.byId["t1"] == .thought(id: "t1", markdown: "think", streaming: false, durationMs: nil))
        guard case .tool(let tool)? = r.byId["tool1"] else {
            Issue.record("Expected the tool entry")
            return
        }
        #expect(tool.status == "completed")
        #expect(tool.description == nil)
        #expect(tool.label == nil)
        #expect(tool.rawInput == nil)
        #expect(tool.planVersion == nil)
        #expect(r.byId["other"] == nil)
        #expect(r.order.count == 8)
    }

    // MARK: - Streaming text deltas append in place

    @Test("entry.appendText appends in place instead of copying the whole message per delta")
    func appendTextIsLinear() throws {
        var r = replica(with: [.agent(id: "a1", markdown: "", streaming: true, at: nil)])
        let delta = String(repeating: "x", count: 64)
        let deltas = 40_000
        let start = Date()
        var seq = 1
        for _ in 0..<(deltas / 100) {
            seq += 1
            let patches = Array(repeating: ThreadPatch.entryAppendText(id: "a1", text: delta), count: 100)
            r.apply(PatchBatch(sessionId: "s1", seq: seq, patches: patches))
        }
        let elapsed = Date().timeIntervalSince(start)
        guard case .agent(_, let md, _, _, _)? = r.byId["a1"] else {
            Issue.record("Expected the agent entry")
            return
        }
        #expect(md.utf8.count == deltas * 64)
        // Copying the message per delta moves ~51 GB here; appending in place takes milliseconds.
        #expect(elapsed < 3, "40k deltas took \(elapsed)s")
    }

    // MARK: - thread.truncate (an edit from a sent message)

    @Test("thread.truncate drops the entry and every entry after it, and asks for a snapshot when it is not loaded")
    func threadTruncate() throws {
        var r = replica(with: [])
        let added = try patchBatch(
            "{\"op\":\"entry.add\",\"entry\":{\"kind\":\"agent\",\"id\":\"a1\",\"markdown\":\"one\"}}," +
            "{\"op\":\"entry.add\",\"entry\":{\"kind\":\"agent\",\"id\":\"a2\",\"markdown\":\"two\"}}," +
            "{\"op\":\"entry.add\",\"entry\":{\"kind\":\"agent\",\"id\":\"a3\",\"markdown\":\"three\"}}",
            seq: 2
        )
        let addedApplied = r.apply(added)
        #expect(addedApplied)
        let event = "{\"type\":\"event\",\"event\":{\"type\":\"session.patches\",\"batch\":{\"sessionId\":\"s1\",\"seq\":3,\"patches\":[{\"op\":\"thread.truncate\",\"id\":\"a2\"}]}}}"
        guard case .sessionPatches(let batch)? = HostEvent.decode(fromEnvelopeData: Data(event.utf8)) else {
            Issue.record("Expected sessionPatches")
            return
        }
        let expected = try patchBatch("{\"op\":\"thread.truncate\",\"id\":\"a2\"}", seq: 3)
        #expect(batch == expected)
        let truncated = r.apply(batch)
        #expect(truncated)
        #expect(r.entries.map(\.id) == ["a1"])
        #expect(r.byId["a2"] == nil)
        #expect(r.byId["a3"] == nil)
        #expect(r.seq == 3)

        // An entry on an older page this replica lacks: only a snapshot sets the thread right.
        let missing = try patchBatch("{\"op\":\"thread.truncate\",\"id\":\"gone\"}", seq: 4)
        let missingApplied = r.apply(missing)
        #expect(missingApplied == false)
        #expect(r.seq == 3)
    }

    // MARK: - An undecodable patch batch asks for a resync

    @Test("A session.patches batch that does not decode asks for that session's resync instead of .unknown")
    func undecodableBatchRequestsResync() throws {
        let bad = "{\"type\":\"event\",\"event\":{\"type\":\"session.patches\",\"batch\":{\"sessionId\":\"s1\",\"seq\":5,\"patches\":[{\"op\":\"entry.add\",\"entry\":{\"kind\":\"agent\"}}]}}}"
        guard case .sessionPatches(let batch)? = HostEvent.decode(fromEnvelopeData: Data(bad.utf8)) else {
            Issue.record("Expected a sessionPatches resync signal")
            return
        }
        #expect(batch.sessionId == "s1")
        #expect(batch.requiresResync)
        #expect(batch.patches.isEmpty)
        var r = replica(with: [])
        #expect(r.apply(batch) == false)

        let noSession = "{\"type\":\"event\",\"event\":{\"type\":\"session.patches\",\"batch\":{\"seq\":5,\"patches\":[]}}}"
        #expect(HostEvent.decode(fromEnvelopeData: Data(noSession.utf8)) == .resync)

        let good = "{\"type\":\"event\",\"event\":{\"type\":\"session.patches\",\"batch\":{\"sessionId\":\"s1\",\"seq\":2,\"patches\":[{\"op\":\"entry.add\",\"entry\":{\"kind\":\"agent\",\"id\":\"a1\",\"markdown\":\"hi\"}},{\"op\":\"entry.update\",\"id\":\"a1\",\"changes\":{\"streaming\":true,\"n\":1.5,\"z\":[null,false,\"s\",{}]}},{\"op\":\"future.op\"}]}}}"
        guard case .sessionPatches(let goodBatch)? = HostEvent.decode(fromEnvelopeData: Data(good.utf8)) else {
            Issue.record("Expected sessionPatches")
            return
        }
        #expect(!goodBatch.requiresResync)
        #expect(goodBatch == (try JSONDecoder().decode(PatchBatch.self, from: Data(
            "{\"sessionId\":\"s1\",\"seq\":2,\"patches\":[{\"op\":\"entry.add\",\"entry\":{\"kind\":\"agent\",\"id\":\"a1\",\"markdown\":\"hi\"}},{\"op\":\"entry.update\",\"id\":\"a1\",\"changes\":{\"streaming\":true,\"n\":1.5,\"z\":[null,false,\"s\",{}]}},{\"op\":\"future.op\"}]}".utf8
        ))))
        #expect(HostEvent.decode(from: try JSONDecoder().decode(JSONValue.self, from: Data(
            "{\"type\":\"session.patches\",\"batch\":{\"sessionId\":\"s1\",\"seq\":5,\"patches\":[{\"op\":\"entry.add\"}]}}".utf8
        ))) == .sessionPatches(.resyncRequired(sessionId: "s1")))
    }

    // MARK: - Welcome

    @Test("An undecodable welcome fails the connection instead of being skipped")
    func undecodableWelcomeIsFatal() async throws {
        let (client, host) = try makeChannels()
        let driver = FixWebSocketDriver()
        for f in try host.seal(.json(Data("{\"type\":\"welcome\",\"protocol\":4,\"features\":[]}".utf8))) {
            driver.push(.data(f))
        }
        let start = Date()
        await #expect(throws: PortRPCError.self) {
            _ = try await EncryptedChannelTransport(driver: driver, channel: client, hello: testHello)
        }
        #expect(Date().timeIntervalSince(start) < 1)
        #expect(driver.isCancelled)

        let (client2, host2) = try makeChannels()
        let driver2 = FixWebSocketDriver()
        for f in try host2.seal(.json(try welcomeData(protocolVersion: 99))) { driver2.push(.data(f)) }
        await #expect(throws: PortRPCError.self) {
            _ = try await EncryptedChannelTransport(driver: driver2, channel: client2, hello: testHello)
        }
    }

    @Test("The wait for the welcome ends after the optional timeout")
    func welcomeTimeout() async throws {
        let (client, _) = try makeChannels()
        let driver = FixWebSocketDriver()
        let start = Date()
        do {
            _ = try await EncryptedChannelTransport(
                driver: driver,
                channel: client,
                hello: testHello,
                welcomeTimeout: 0.15
            )
            Issue.record("Expected the welcome wait to time out")
        } catch let error as PortRPCError {
            #expect(error.code == "host_offline")
            #expect(error.message == "The host did not answer in time")
        }
        let waited = Date().timeIntervalSince(start)
        #expect(waited >= 0.14 && waited < 2)
        #expect(driver.isCancelled)

        // A welcome inside the timeout connects as before.
        let harnessChannels = try makeChannels()
        let driver2 = FixWebSocketDriver()
        for f in try harnessChannels.host.seal(.json(try welcomeData())) { driver2.push(.data(f)) }
        let transport = try await EncryptedChannelTransport(
            driver: driver2,
            channel: harnessChannels.client,
            hello: testHello,
            welcomeTimeout: 5
        )
        #expect(transport.welcome.device.id == "dev_fix123")
        await transport.close()
    }

    // MARK: - Binary downloads out of band

    @Test("Stream downloads reach typed callers as raw Data and legacy callers as base64")
    func binaryDownloadsOutOfBand() async throws {
        let blob = Data((0..<300_000).map { UInt8(($0 * 7) & 0xff) })

        let h = try await ChannelHarness.make()
        let session = SartoHostSession(transport: h.transport)
        let task = Task { try await session.requestResponse("sessions.blob", params: .object(["hash": .string("x")])) }
        let id = try await h.nextRequestID()
        try h.push("{\"type\":\"response\",\"id\":\(id),\"result\":{\"mimeType\":\"image/png\",\"bytes\":{\"$stream\":2,\"size\":\(blob.count)}}}")
        try h.pushBytes(stream: 2, blob.prefix(200_000))
        try h.pushBytes(stream: 2, blob.suffix(from: 200_000))
        try h.push("{\"type\":\"stream.end\",\"stream\":2}")
        let response = try await task.value
        #expect(response.data(atKey: "bytes") == blob)
        #expect(response.data(at: [.string("bytes")]) == blob)
        #expect(response.buffers.count == 1)
        #expect(try response.result().objectValue?["mimeType"] == .string("image/png"))
        struct Mime: Decodable { let mimeType: String }
        #expect(try response.decodeResult(Mime.self).mimeType == "image/png")

        // The untyped request keeps returning base64 at the binary's place.
        let legacy = Task { try await session.request("sessions.blob", params: .null) }
        let id2 = try await h.nextRequestID()
        try h.push("{\"type\":\"response\",\"id\":\(id2),\"result\":{\"bytes\":{\"$stream\":4,\"size\":3}}}")
        try h.pushBytes(stream: 4, Data([1, 2, 3]))
        try h.push("{\"type\":\"stream.end\",\"stream\":4}")
        #expect(try await legacy.value.objectValue?["bytes"] == .string(Data([1, 2, 3]).base64EncodedString()))
        await session.close()

        // A consumer of the transport's plain `messages` sees the base64 inlined, as before.
        let h2 = try await ChannelHarness.make()
        try h2.push("{\"type\":\"response\",\"id\":1,\"result\":{\"png\":{\"$stream\":2,\"size\":2}}}")
        try h2.pushBytes(stream: 2, Data([9, 8]))
        try h2.push("{\"type\":\"stream.end\",\"stream\":2}")
        var iterator = h2.transport.messages.makeAsyncIterator()
        let first = try #require(try await iterator.next())
        let value = try JSONDecoder().decode(JSONValue.self, from: first)
        #expect(value.objectValue?["result"]?.objectValue?["png"] == .string(Data([9, 8]).base64EncodedString()))
        await h2.transport.close()
    }

    #if os(macOS)
    @Test("Unix socket WITH_BUFFERS frames keep their buffers out of band")
    func unixSocketBuffersOutOfBand() throws {
        let message = Data("{\"type\":\"response\",\"id\":3,\"result\":{\"data\":null,\"list\":[1,null]}}".utf8)
        let paths = Data("[[\"result\",\"data\"],[\"result\",\"list\",1]]".utf8)
        var wrapped = Data("[".utf8)
        wrapped.append(message)
        wrapped.append(Data(",".utf8))
        wrapped.append(paths)
        wrapped.append(Data("]".utf8))
        var body = Data()
        func be(_ v: Int) -> Data { withUnsafeBytes(of: UInt32(v).bigEndian) { Data($0) } }
        body.append(be(wrapped.count))
        body.append(wrapped)
        body.append(be(3))
        body.append(Data([1, 2, 3]))
        body.append(be(2))
        body.append(Data([4, 5]))

        let inbound = try #require(UnixSocketPortTransport.decodeInbound(body))
        #expect(inbound.buffers.map(\.path) == [[.string("result"), .string("data")], [.string("result"), .string("list"), .number(1)]])
        #expect(inbound.buffers.map(\.data) == [Data([1, 2, 3]), Data([4, 5])])
        let json = try JSONDecoder().decode(JSONValue.self, from: inbound.json)
        #expect(json.objectValue?["id"] == .number(3))

        let legacy = try #require(UnixSocketPortTransport.decodeWithBuffers(body))
        let legacyValue = try JSONDecoder().decode(JSONValue.self, from: legacy)
        #expect(legacyValue.objectValue?["result"]?.objectValue?["data"] == .string(Data([1, 2, 3]).base64EncodedString()))
        #expect(legacyValue.objectValue?["result"]?.objectValue?["list"] == .array([.number(1), .string(Data([4, 5]).base64EncodedString())]))
    }
    #endif

    // MARK: - Lifetimes

    @Test("A dropped transport and session deinit and close the socket")
    func droppedTransportAndSessionDeinit() async throws {
        weak var weakTransport: EncryptedChannelTransport?
        weak var weakSession: SartoHostSession?
        let driver: FixWebSocketDriver
        do {
            let h = try await ChannelHarness.make()
            driver = h.driver
            let session = SartoHostSession(transport: h.transport)
            weakTransport = h.transport
            weakSession = session
            try await Task.sleep(nanoseconds: 20_000_000)
            #expect(weakSession != nil)
        }
        #expect(await eventually { weakSession == nil })
        #expect(await eventually { weakTransport == nil })
        #expect(await eventually { driver.isCancelled })

        weak var weakTerminal: SartoTerminalSession?
        let driver2: FixWebSocketDriver
        do {
            let h = try await ChannelHarness.make()
            driver2 = h.driver
            let terminal = SartoTerminalSession(transport: h.transport)
            weakTerminal = terminal
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(await eventually { weakTerminal == nil })
        #expect(await eventually { driver2.isCancelled })
    }

    // MARK: - JSONValue fast paths

    @Test("JSONValue parses and serializes like JSONDecoder and JSONEncoder")
    func jsonValueFastPaths() throws {
        let samples = [
            "{\"a\":1,\"b\":-2.5,\"c\":1e21,\"d\":[true,false,null],\"e\":\"q\\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9\\ud83d\\ude00\",\"f\":{},\"g\":[],\"h\":0,\"i\":-0.0,\"j\":123456789012345678}",
            "[1, 2 ,3 ]",
            "\"plain\"",
            "  null  ",
            "9007199254740993",
            "{\"nested\":{\"deep\":[[[{\"x\":\"\u{4e2d}\u{6587}\"}]]]}}",
        ]
        for sample in samples {
            let data = Data(sample.utf8)
            let reference = try JSONDecoder().decode(JSONValue.self, from: data)
            let parsed = try JSONValue(jsonData: data)
            #expect(parsed == reference, "\(sample)")
            let reparsed = try JSONDecoder().decode(JSONValue.self, from: try parsed.jsonData())
            #expect(reparsed == reference, "\(sample)")
        }
        for bad in ["", "{", "[1,]", "{\"a\" 1}", "tru", "01", "1.", "\"\\x\"", "[1] 2", "\"a\u{01}\"", "-"] {
            #expect(throws: (any Error).self, "\(bad)") { _ = try JSONValue(jsonData: Data(bad.utf8)) }
        }
        let nested = String(repeating: "[", count: 128) + String(repeating: "]", count: 128)
        #expect(throws: Never.self) { _ = try JSONValue(jsonData: Data(nested.utf8)) }
        let deep = String(repeating: "[", count: 10_000) + String(repeating: "]", count: 10_000)
        #expect(throws: (any Error).self) { _ = try JSONValue(jsonData: Data(deep.utf8)) }
        #expect(throws: (any Error).self) { _ = try JSONValue.number(.infinity).jsonData() }
        #expect(String(decoding: try JSONValue.number(42).jsonData(), as: UTF8.self) == "42")
    }

    @Test("Typed requests decode a missing or null result like the untyped path")
    func typedRequestNullResult() async throws {
        let h = try await ChannelHarness.make()
        let session = SartoHostSession(transport: h.transport)
        let missing = Task { try await session.request("x.optional", params: .null, as: [String]?.self) }
        let id = try await h.nextRequestID()
        try h.push("{\"type\":\"response\",\"id\":\(id)}")
        #expect(try await missing.value == nil)

        let required = Task { try await session.request("x.required", params: .null, as: [String].self) }
        let id2 = try await h.nextRequestID()
        try h.push("{\"type\":\"response\",\"id\":\(id2),\"result\":null}")
        await #expect(throws: (any Error).self) { _ = try await required.value }

        let present = Task { try await session.request("x.list", params: .null, as: [String].self) }
        let id3 = try await h.nextRequestID()
        try h.push("{\"id\":\(id3),\"result\":[\"a\",\"b\"],\"type\":\"response\"}")
        #expect(try await present.value == ["a", "b"])
        await session.close()
    }

    @Test("Game states that differ only in the server clock are equal, so a frame re-renders nothing")
    func gameStateEqualityIgnoresTheClock() {
        func state(serverNow: Double, kills: Double) -> GameStateInfo? {
            let event = HostEvent.decode(from: .object([
                "type": .string("game.frame"),
                "frame": .object([
                    "type": .string("state"),
                    "state": .object([
                        "revision": .number(3),
                        "serverNow": .number(serverNow),
                        "hero": .object(["name": .string("Vibe Coder")]),
                        "stage": .object(["kills": .number(kills)]),
                    ]),
                ]),
            ]))
            guard case .gameFrame(.state(let decoded)) = event else { return nil }
            return decoded
        }
        let first = state(serverNow: 1_000, kills: 4)
        let later = state(serverNow: 1_200, kills: 4)
        let changed = state(serverNow: 1_200, kills: 5)
        #expect(first != nil)
        #expect(first == later)
        #expect(later?.serverNow == 1_200)
        #expect(later != changed)
    }

    @Test("Game state decodes character registration flag, #xxxx BattleTag and 16x22 pixel hero avatar")
    func gameStateDecodesHeroRegistrationAndAvatar() {
        let pixels = String(repeating: "0", count: 40) + String(repeating: ".", count: 312)
        let event = HostEvent.decode(from: .object([
            "type": .string("game.frame"),
            "frame": .object([
                "type": .string("state"),
                "state": .object([
                    "revision": .number(7),
                    "serverNow": .number(9_000),
                    "hero": .object([
                        "name": .string("PixelHero"),
                        "tag": .string("4821"),
                        "registered": .bool(true),
                        "avatar": .object([
                            "v": .number(1),
                            "w": .number(16),
                            "h": .number(22),
                            "palette": .array([.string("#1b1726"), .string("#34508c")]),
                            "pixels": .string(pixels),
                        ]),
                    ]),
                ]),
            ]),
        ]))
        guard case .gameFrame(.state(let decoded)) = event else {
            Issue.record("expected game state frame")
            return
        }
        #expect(decoded.heroRegistered == true)
        #expect(decoded.heroName == "PixelHero")
        #expect(decoded.heroTag == "4821")
        #expect(decoded.heroDisplayTag == "PixelHero#4821")
        #expect(decoded.heroAvatar?.w == 16)
        #expect(decoded.heroAvatar?.h == 22)
        #expect(decoded.heroAvatar?.palette == ["#1b1726", "#34508c"])
        #expect(decoded.heroAvatar?.pixels == pixels)
    }

    @Test("Game state decodes Balatro scoring chain, card editions, build hand and patch costs")
    func gameStateDecodesBalatroScoringAndEditions() {
        let event = HostEvent.decode(from: .object([
            "type": .string("game.frame"),
            "frame": .object([
                "type": .string("state"),
                "state": .object([
                    "revision": .number(11),
                    "serverNow": .number(12_000),
                    "hero": .object(["name": .string("Zhengru"), "tag": .string("9966")]),
                    "power": .object([
                        "base": .number(100),
                        "total": .number(182),
                        "effective": .number(182),
                        "startChips": .number(27),
                        "startMult": .number(4.4),
                        "chips": .number(30),
                        "mult": .number(6.05),
                        "hand": .object([
                            "id": .string("pair"),
                            "name": .string("结对编程 · Pair"),
                            "desc": .string("2 张同流派"),
                            "chips": .number(2),
                            "mult": .number(0.4),
                        ]),
                        "steps": .array([
                            .object([
                                "slot": .number(0),
                                "cardId": .string("c1"),
                                "kind": .string("chips"),
                                "label": .string("+3"),
                                "chips": .number(30),
                                "mult": .number(4.4),
                                "source": .string("card"),
                                "value": .number(3),
                            ]),
                            .object([
                                "slot": .number(1),
                                "copySlot": .number(2),
                                "cardId": .string("c3"),
                                "kind": .string("xmult"),
                                "label": .string("Blueprint ×1.18"),
                                "chips": .number(30),
                                "mult": .number(6.05),
                                "big": .bool(true),
                                "source": .string("blueprint"),
                                "value": .number(1.18),
                            ]),
                            .object([
                                "slot": .number(0),
                                "cardId": .string("c1"),
                                "kind": .string("xmult"),
                                "label": .string("Poly ×1.18"),
                                "chips": .number(30),
                                "mult": .number(7.14),
                                "big": .bool(true),
                                "source": .string("edition"),
                                "edition": .string("poly"),
                                "value": .number(1.18),
                            ]),
                        ]),
                    ]),
                    "stage": .object([
                        "chapter": .number(1),
                        "stage": .number(5),
                        "bossRequired": .number(2700),
                    ]),
                    "cards": .array([
                        .object([
                            "id": .string("c1"),
                            "school": .string("orchestrate"),
                            "tier": .number(2),
                            "def": .string("orch-pair"),
                            "edition": .string("poly"),
                            "name": .string("Parallel Core"),
                            "desc": .string("Multiplies Mult"),
                            "effectKind": .string("xmult"),
                            "effectValue": .number(1.24),
                            "rightmostBonus": .number(0.08),
                        ]),
                    ]),
                    "patchCost": .object([
                        "edition": .number(108),
                        "rebase": .number(55),
                        "upgrade": .number(216),
                    ]),
                    "mergeCost": .object([
                        "computePerTier": .number(20),
                        "materialPerTier": .number(3),
                        "maxTier": .number(4),
                    ]),
                ]),
            ]),
        ]))
        guard case .gameFrame(.state(let decoded)) = event else {
            Issue.record("expected game state frame")
            return
        }
        #expect(decoded.startChips == 27)
        #expect(decoded.chips == 30)
        #expect(decoded.mult == 6.05)
        #expect(decoded.buildHand?.id == "pair")
        #expect(decoded.scoringSteps.count == 3)
        #expect(decoded.scoringSteps[0].source == "card")
        #expect(decoded.scoringSteps[0].value == 3)
        #expect(decoded.scoringSteps[1].copySlot == 2)
        #expect(decoded.scoringSteps[1].source == "blueprint")
        #expect(decoded.scoringSteps[1].big == true)
        #expect(decoded.scoringSteps[2].source == "edition")
        #expect(decoded.scoringSteps[2].edition == "poly")
        #expect(decoded.scoringSteps[2].value == 1.18)
        #expect(decoded.bossRequired == 2700)
        #expect(decoded.cards.first?.edition == "poly")
        #expect(decoded.cards.first?.effectKind == "xmult")
        #expect(decoded.cards.first?.effectValue == 1.24)
        #expect(decoded.patchEditionCost == 108)
        #expect(decoded.patchRebaseCost == 55)
        #expect(decoded.patchUpgradeCost == 216)
        #expect(decoded.mergeComputePerTier == 20)
        #expect(decoded.mergeMaterialPerTier == 3)
        #expect(decoded.mergeMaxTier == 4)
    }

    @Test("Game state decodes v4 Todo Airdrop Crates and 5-slot Arcade Challenge runs")
    func gameStateDecodesTodoCrateAndArcadeRun() {
        let event = HostEvent.decode(from: .object([
            "type": .string("game.frame"),
            "frame": .object([
                "type": .string("state"),
                "state": .object([
                    "revision": .number(15),
                    "serverNow": .number(20_000),
                    "hero": .object(["name": .string("Zhengru"), "tag": .string("9966")]),
                    "todoCrate": .object([
                        "progress": .number(2),
                        "target": .number(3),
                        "pending": .number(1),
                        "lastOpen": .object([
                            "id": .string("crate:1"),
                            "openedAt": .number(19_500),
                            "compute": .number(85),
                            "card": .object([
                                "id": .string("c9"),
                                "school": .string("rewrite"),
                                "tier": .number(1),
                                "def": .string("rewrite-turbo"),
                                "edition": .string("holo"),
                            ]),
                            "editionUpgrade": .object([
                                "cardId": .string("c1"),
                                "cardDef": .string("orch-pipe"),
                                "from": .string("none"),
                                "to": .string("foil"),
                            ]),
                        ]),
                    ]),
                    "hackathon": .object([
                        "envs": .array([.object(["name": .string("localhost"), "unlocked": .bool(true)])]),
                        "memoryCard": .object([
                            "id": .string("mem:a-clone"),
                            "school": .string("orchestrate"),
                            "tier": .number(1),
                            "def": .string("a-clone"),
                            "edition": .string("none"),
                        ]),
                        "run": .object([
                            "env": .number(0),
                            "envName": .string("localhost"),
                            "status": .string("payday"),
                            "mode": .string("arcade"),
                            "starter": .string("clone"),
                            "round": .number(1),
                            "roundsTotal": .number(3),
                            "credits": .number(95),
                            "power": .number(240),
                            "chips": .number(32),
                            "mult": .number(7.5),
                            "kills": .number(3),
                            "interestNext": .number(15),
                            "rerollCost": .number(15),
                            "hasDebt": .bool(true),
                            "peakPower": .number(280),
                            "payday": .object([
                                "round": .number(1),
                                "bounty": .number(40),
                                "speedBonus": .number(18),
                                "interest": .number(10),
                                "total": .number(68),
                            ]),
                            "slots": .array([
                                .object([
                                    "id": .string("ac1"),
                                    "school": .string("orchestrate"),
                                    "tier": .number(1),
                                    "def": .string("a-clone"),
                                    "edition": .string("none"),
                                    "effectKind": .string("copyRight"),
                                    "sellValue": .number(22),
                                ]),
                                .null,
                            ]),
                            "shopChips": .array([
                                .object([
                                    "price": .number(55),
                                    "sold": .bool(false),
                                    "synergy": .string("retrigger_xmult"),
                                    "card": .object([
                                        "id": .string("ac5"),
                                        "school": .string("orchestrate"),
                                        "tier": .number(1),
                                        "def": .string("a-retrigger"),
                                        "effectKind": .string("retrigger"),
                                    ]),
                                ]),
                            ]),
                        ]),
                    ]),
                    "mergeCost": .object([
                        "computePerTier": .number(20),
                        "materialPerTier": .number(0),
                        "maxTier": .number(4),
                    ]),
                ]),
            ]),
        ]))
        guard case .gameFrame(.state(let decoded)) = event else {
            Issue.record("expected game state frame")
            return
        }
        #expect(decoded.mergeMaterialPerTier == 0)
        #expect(decoded.todoCrate.progress == 2)
        #expect(decoded.todoCrate.target == 3)
        #expect(decoded.todoCrate.pending == 1)
        #expect(decoded.todoCrate.lastOpen?.compute == 85)
        #expect(decoded.todoCrate.lastOpen?.card?.def == "rewrite-turbo")
        #expect(decoded.todoCrate.lastOpen?.editionUpgrade?.to == "foil")
        #expect(decoded.hackathon.memoryCard?.def == "a-clone")
        #expect(decoded.hackathon.run?.mode == "arcade")
        #expect(decoded.hackathon.run?.starter == "clone")
        #expect(decoded.hackathon.run?.payday?.total == 68)
        #expect(decoded.hackathon.run?.slots.count == 2)
        #expect(decoded.hackathon.run?.shopChips.first?.synergy == "retrigger_xmult")
        #expect(decoded.hackathon.run?.hasDebt == true)
    }

    @Test("GameStateInfo saturates huge JSON numbers, clamps slotCount, and decodes Vault/Shop/Bounties/TodoOffer")
    func gameStateOverflowAndCampaignDecoding() {
        let vaultObj: JSONValue = .object([
            "compute": .number(1240),
            "xp": .number(680),
            "bonusChips": .number(2),
            "minutes": .number(185),
            "capMinutes": .number(720),
            "full": .bool(false),
            "overdrive": .bool(true),
            "coinsPerHour": .number(312),
        ])
        let shopObj: JSONValue = .object([
            "rerollCost": .number(35),
            "freeRerolls": .number(2),
            "items": .array([
                .object([
                    "index": .number(0),
                    "price": .number(680),
                    "sold": .bool(false),
                    "card": .object([
                        "id": .string("s0"),
                        "school": .string("orchestrate"),
                        "tier": .number(5),
                        "def": .string("orch-nexus"),
                        "edition": .string("poly"),
                        "salvageValue": .number(0),
                    ]),
                ]),
            ]),
        ])
        let todoObj: JSONValue = .object([
            "progress": .number(1),
            "target": .number(3),
            "pending": .number(2),
            "offer": .object([
                "id": .string("supply:7"),
                "choices": .array([
                    .object([
                        "index": .number(1),
                        "kind": .string("empower"),
                        "empower": .object([
                            "cardId": .string("c1"),
                            "cardDef": .string("orch-nexus"),
                            "mode": .string("tier"),
                            "fromTier": .number(4),
                            "toTier": .number(5),
                            "savedCoins": .number(216),
                        ]),
                    ]),
                    .object([
                        "index": .number(2),
                        "kind": .string("perk"),
                        "perk": .object([
                            "id": .string("hot-reload"),
                            "name": .string("Hot Reload"),
                            "desc": .string("+15% attack speed"),
                            "school": .string("rewrite"),
                            "family": .string("package"),
                            "rarity": .string("rare"),
                        ]),
                        "powerGain": .number(7_500.4),
                    ]),
                ]),
                "baseCoins": .number(100),
            ]),
        ])
        let stateObj: JSONValue = .object([
            "revision": .number(42),
            "serverNow": .number(1_795_900_000_000),
            "hero": .object([
                "name": .string("OverflowHero"),
                "level": .number(70),
                "xp": .number(1e30),
                "xpNext": .number(1e30),
                "compute": .number(1e25),
            ]),
            "power": .object([
                "base": .number(1e24),
                "total": .number(50_000),
            ]),
            "slotCount": .number(9999),
            "stage": .object([
                "chapter": .number(7),
                "stage": .number(10),
                "required": .number(1e25),
                "bossRequired": .number(1e25),
                "stuck": .bool(true),
                "timeoutHpPct": .number(34.2),
            ]),
            "battle": .object([
                "boss": .object([
                    "name": .string("singularity-architect"),
                    "hp": .number(1e25),
                    "maxHp": .number(1e25),
                    "phase": .string("shield"),
                    "startedAt": .number(1_795_899_990_000),
                    "enrageAt": .number(1_795_900_080_000),
                ]),
            ]),
            "vault": vaultObj,
            "shop": shopObj,
            "bounties": .array([
                .object([
                    "id": .string("todo-3"),
                    "progress": .number(3),
                    "target": .number(3),
                    "rewardCoins": .number(100),
                    "rewardRerolls": .number(1),
                    "claimed": .bool(false),
                ]),
            ]),
            "todoCrate": todoObj,
            "mergeCost": .object([
                "computePerTier": .number(0),
                "materialPerTier": .number(0),
                "maxTier": .number(8),
            ]),
            "pendingReport": .object([
                "from": .number(1000),
                "to": .number(2000),
                "vaultCompute": .number(800),
                "vaultXp": .number(400),
                "vaultMinutes": .number(120),
                "leveledUpFrom": .number(18),
                "leveledUpTo": .number(20),
            ]),
        ])
        let event = HostEvent.decode(from: .object([
            "type": .string("game.frame"),
            "frame": .object([
                "type": .string("state"),
                "state": stateObj,
            ]),
        ]))
        guard case .gameFrame(.state(let s)) = event else {
            Issue.record("expected game state frame")
            return
        }
        #expect(s.slotCount == 8)
        #expect(s.power == 50_000)
        #expect(s.stuck == true)
        #expect(s.stageTimeoutHpPct == 34)
        #expect(s.boss?.name == "singularity-architect")
        #expect(s.bossStartedAt == 1_795_899_990_000)
        #expect(s.vault.compute == 1240)
        #expect(s.vault.overdrive == true)
        #expect(s.vault.coinsPerHour == 312)
        #expect(s.shop.items.first?.card.salvageValue == 0)
        #expect(s.shop.freeRerolls == 2)
        #expect(s.bounties.first?.ready == true)
        #expect(s.todoCrate.offer?.choices.first?.empower?.toTier == 5)
        #expect(s.todoCrate.offer?.choices.last?.perk?.id == "hot-reload")
        #expect(s.todoCrate.offer?.choices.last?.powerGain == 7_500)
        #expect(s.todoCrate.offer?.baseCoins == 100)
        #expect(s.mergeComputePerTier == 0)
        #expect(s.mergeMaxTier == 8)
        #expect(s.pendingReport.leveledUpFrom == 18)
        #expect(s.pendingReport.leveledUpTo == 20)
    }

    private func decodedGameState(_ fields: [String: JSONValue]) -> GameStateInfo? {
        var state = fields
        state["hero"] = .object(["name": .string("Tuner")])
        let event = HostEvent.decode(from: .object([
            "type": .string("game.frame"),
            "frame": .object(["type": .string("state"), "state": .object(state)]),
        ]))
        guard case .gameFrame(.state(let decoded)) = event else { return nil }
        return decoded
    }

    @Test("Game state decodes tuning, its last roll and milestone, the tuning multiplier and pack legendary chance")
    func gameStateDecodesTuning() throws {
        let s = try #require(decodedGameState([
            "power": .object(["total": .number(500), "tuningMultiplier": .number(1.36)]),
            "packShop": .object([
                "acePity": .number(2),
                "acePityTarget": .number(4),
                "packs": .array([
                    .object(["id": .string("ace"), "legendaryPackChance": .number(31.4)]),
                    .object(["id": .string("core")]),
                ]),
            ]),
            "tuning": .object([
                "level": .number(16),
                "maxLevel": .number(20),
                "stars": .number(2),
                "starsRequired": .number(3),
                "sparks": .number(140),
                "snapshots": .number(3),
                "cost": .number(15),
                "rate": .number(26),
                "rateWithSnapshot": .number(46),
                "snapshotUsable": .bool(true),
                "pity": .number(1),
                "pityTarget": .number(4),
                "multiplier": .number(1.426),
                "nextMultiplier": .number(1.45),
                "maxMultiplier": .number(1.6),
                "todayClears": .number(7),
                "todaySparks": .number(50),
                "nextMilestone": .object(["clears": .number(12), "sparks": .number(12), "snapshots": .number(1)]),
                "lastRoll": .object([
                    "rollNo": .number(41),
                    "at": .number(1_795_900_000_000),
                    "fromLevel": .number(16),
                    "fromStars": .number(1),
                    "level": .number(16),
                    "stars": .number(2),
                    "success": .bool(true),
                    "usedSnapshot": .bool(true),
                    "guaranteed": .bool(false),
                ]),
            ]),
        ]))
        let t = try #require(s.tuning)
        #expect(t.level == 16)
        #expect(t.stars == 2)
        #expect(t.starsRequired == 3)
        #expect(t.sparks == 140)
        #expect(t.cost == 15)
        #expect(t.rate == 26)
        #expect(t.rateWithSnapshot == 46)
        #expect(t.snapshotUsable)
        #expect(t.pity == 1)
        #expect(t.pityTarget == 4)
        #expect(!t.guaranteed)
        #expect(!t.maxed)
        #expect(t.multiplier == 1.426)
        #expect(t.nextMultiplier == 1.45)
        #expect(t.maxMultiplier == 1.6)
        #expect(t.todayClears == 7)
        #expect(t.todaySparks == 50)
        #expect(t.nextMilestone?.clears == 12)
        #expect(t.nextMilestone?.snapshots == 1)
        #expect(t.lastRoll?.rollNo == 41)
        #expect(t.lastRoll?.fromStars == 1)
        #expect(t.lastRoll?.stars == 2)
        #expect(t.lastRoll?.success == true)
        #expect(t.lastRoll?.usedSnapshot == true)
        #expect(t.lastRoll?.guaranteed == false)
        #expect(s.tuningMultiplier == 1.36)
        #expect(s.packShop.acePity == 2)
        #expect(s.packShop.packs.first?.legendaryPackChance == 31.4)
        #expect(s.packShop.packs.last?.legendaryPackChance == nil)
    }

    @Test("A game service without tuning leaves it nil, the multiplier at 1 and the pack chance absent")
    func gameStateWithoutTuning() throws {
        let s = try #require(decodedGameState([
            "power": .object(["total": .number(500)]),
            "packShop": .object(["packs": .array([.object(["id": .string("ace")])])]),
        ]))
        #expect(s.tuning == nil)
        #expect(s.tuningMultiplier == 1.0)
        #expect(s.packShop.packs.first?.legendaryPackChance == nil)
    }

    @Test("Malformed tuning decodes to nil or to clamped values, never to a trap")
    func gameStateMalformedTuning() throws {
        let notAnObject = try #require(decodedGameState(["tuning": .string("+20")]))
        #expect(notAnObject.tuning == nil)

        let noLevel = try #require(decodedGameState(["tuning": .object(["sparks": .number(10)])]))
        #expect(noLevel.tuning == nil)

        let s = try #require(decodedGameState([
            "power": .object(["tuningMultiplier": .number(0.2)]),
            "packShop": .object(["packs": .array([
                .object(["id": .string("ace"), "legendaryPackChance": .number(250)]),
                .object(["id": .string("core"), "legendaryPackChance": .string("12%")]),
            ])]),
            "tuning": .object([
                "level": .number(1e30),
                "maxLevel": .number(20),
                "stars": .number(7),
                "starsRequired": .number(0),
                "sparks": .number(-5),
                "cost": .number(1e30),
                "rate": .number(180),
                "pity": .number(-1),
                "pityTarget": .number(0),
                "multiplier": .number(.infinity),
                "nextMultiplier": .number(0.5),
                "nextMilestone": .null,
                "lastRoll": .object(["level": .number(3)]),
            ]),
        ]))
        let t = try #require(s.tuning)
        #expect(t.level == 20)
        #expect(t.maxed)
        #expect(!t.guaranteed)
        #expect(t.stars == 0)
        #expect(t.sparks == 0)
        #expect(t.cost > 1_000_000_000)
        #expect(t.rate == 100)
        #expect(t.rateWithSnapshot == 100)
        #expect(!t.snapshotUsable)
        #expect(t.pity == 0)
        #expect(t.pityTarget == 1)
        #expect(t.multiplier == 1.0)
        #expect(t.nextMultiplier == 1.0)
        #expect(t.maxMultiplier == 1.6)
        #expect(t.nextMilestone == nil)
        #expect(t.lastRoll == nil)
        #expect(s.tuningMultiplier == 1.0)
        #expect(s.packShop.packs.first?.legendaryPackChance == 100)
        #expect(s.packShop.packs.last?.legendaryPackChance == nil)
    }
}
