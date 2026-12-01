import Foundation
import Network
import Synchronization
import Testing
@testable import SartoProtocol

@Suite("Direct TCP framing, terminal secret metadata & folder settings")
struct TCPDirectTransportTests {
    @Test("TCPNoiseFraming encodes and decodes 2-byte big-endian message lengths")
    func framesNoiseMessages() throws {
        let payload = Data([0x01, 0x02, 0x03, 0x04, 0x05])
        let framed = try TCPNoiseFraming.frame(payload)
        #expect(framed.count == 7)
        #expect(framed[0] == 0x00)
        #expect(framed[1] == 0x05)
        #expect(TCPNoiseFraming.decodeLength(Data(framed.prefix(2))) == 5)
        #expect(Data(framed.dropFirst(2)) == payload)

        let emptyFramed = try TCPNoiseFraming.frame(Data())
        #expect(emptyFramed == Data([0x00, 0x00]))
        #expect(TCPNoiseFraming.decodeLength(emptyFramed) == 0)

        let oversized = Data(repeating: 0xAA, count: NoiseConstants.maxMessage + 1)
        #expect(throws: RelayClientError.self) {
            _ = try TCPNoiseFraming.frame(oversized)
        }
    }

    @Test("TCPStreamDriver rejects invalid ports and empty hosts before connecting")
    func validatesDirectAddress() {
        #expect(throws: RelayClientError.self) {
            _ = try TCPStreamDriver(address: DirectAddress(host: "", port: 47821))
        }
        #expect(throws: RelayClientError.self) {
            _ = try TCPStreamDriver(address: DirectAddress(host: "192.168.1.10", port: 0))
        }
        #expect(throws: RelayClientError.self) {
            _ = try TCPStreamDriver(address: DirectAddress(host: "192.168.1.10", port: 70000))
        }
    }

    @Test("TCPStreamDriver rejects send and receive before connect completes")
    func rejectsIOBeforeConnect() async throws {
        let driver = try TCPStreamDriver(address: DirectAddress(host: "127.0.0.1", port: 47821))
        defer { driver.cancel(with: .goingAway, reason: nil) }

        await #expect(throws: HostRPCError.self) {
            try await driver.send(.data(Data([1, 2, 3])))
        }
        await #expect(throws: HostRPCError.self) {
            _ = try await driver.receive()
        }
    }

    @Test("TCPStreamDriver reassembles fragmented 64 KiB frame across short TCP reads")
    func reassemblesFragmentedTCPFrame() async throws {
        let queue = DispatchQueue(label: "dev.sarto.test.tcp-fragmented")
        let tcpOpts = NWProtocolTCP.Options()
        tcpOpts.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOpts)
        let listener = try NWListener(using: params, on: .any)
        defer { listener.cancel() }

        let payload1 = Data((0..<64_000).map { UInt8($0 & 0xFF) })
        let payload2 = Data("second-frame-ok".utf8)
        let framed1 = try TCPNoiseFraming.frame(payload1)
        let framed2 = try TCPNoiseFraming.frame(payload2)

        let serverConnectionBox = Mutex<NWConnection?>(nil)
        defer { serverConnectionBox.withLock { $0?.cancel() } }

        let port: UInt16 = try await withCheckedThrowingContinuation { cont in
            let resumed = Mutex(false)
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let assigned = listener.port?.rawValue,
                       resumed.withLock({ let was = $0; $0 = true; return !was }) {
                        cont.resume(returning: assigned)
                    }
                case .failed(let error):
                    if resumed.withLock({ let was = $0; $0 = true; return !was }) {
                        cont.resume(throwing: error)
                    }
                default:
                    break
                }
            }
            listener.newConnectionHandler = { conn in
                serverConnectionBox.withLock { $0 = conn }
                conn.start(queue: queue)

                // Deliver the 2-byte header split 1 byte at a time, then stream the 64 KiB payload
                // in small chunks so NWConnection.receive sees multiple short reads before completion.
                var builtChunks: [Data] = []
                builtChunks.append(Data(framed1[0..<1]))
                builtChunks.append(Data(framed1[1..<2]))
                var offset = 2
                while offset < framed1.count {
                    let end = min(framed1.count, offset + 512)
                    builtChunks.append(Data(framed1[offset..<end]))
                    offset = end
                }
                builtChunks.append(framed2)
                let chunks = builtChunks

                @Sendable func sendNext(_ index: Int) {
                    guard index < chunks.count else { return }
                    let delayMs: Int = index < 5 ? 2 : 0
                    let work: @Sendable () -> Void = {
                        conn.send(content: chunks[index], completion: .contentProcessed { error in
                            guard error == nil else { return }
                            sendNext(index + 1)
                        })
                    }
                    if delayMs > 0 {
                        queue.asyncAfter(deadline: .now() + .milliseconds(delayMs), execute: work)
                    } else {
                        work()
                    }
                }
                sendNext(0)
            }
            listener.start(queue: queue)
        }

        let driver = try TCPStreamDriver(address: DirectAddress(host: "127.0.0.1", port: Int(port)))
        defer { driver.cancel(with: .normalClosure, reason: nil) }

        try await driver.connect(timeout: 5.0)
        let first = try await driver.receive()
        guard case .data(let received1) = first else {
            Issue.record("Expected binary data frame for first message")
            return
        }
        #expect(received1.count == payload1.count)
        #expect(received1 == payload1)

        let second = try await driver.receive()
        guard case .data(let received2) = second else {
            Issue.record("Expected binary data frame for second message")
            return
        }
        #expect(received2 == payload2)
    }

    @Test("TCPStreamDriver throws disconnected on truncated EOF mid-frame")
    func throwsDisconnectedOnTruncatedEOF() async throws {
        let queue = DispatchQueue(label: "dev.sarto.test.tcp-eof")
        let listener = try NWListener(using: .tcp, on: .any)
        defer { listener.cancel() }

        let serverConnBox = Mutex<NWConnection?>(nil)
        defer { serverConnBox.withLock { $0?.cancel() } }

        let port: UInt16 = try await withCheckedThrowingContinuation { cont in
            let resumed = Mutex(false)
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let assigned = listener.port?.rawValue,
                       resumed.withLock({ let was = $0; $0 = true; return !was }) {
                        cont.resume(returning: assigned)
                    }
                case .failed(let error):
                    if resumed.withLock({ let was = $0; $0 = true; return !was }) {
                        cont.resume(throwing: error)
                    }
                default:
                    break
                }
            }
            listener.newConnectionHandler = { conn in
                serverConnBox.withLock { $0 = conn }
                conn.start(queue: queue)
                // Advertise a 100-byte payload, send only 10 bytes, then close cleanly (FIN).
                let truncated = Data([0x00, 0x64]) + Data(repeating: 0xAB, count: 10)
                conn.send(content: truncated, isComplete: true, completion: .contentProcessed { _ in
                    conn.cancel()
                })
            }
            listener.start(queue: queue)
        }

        let driver = try TCPStreamDriver(address: DirectAddress(host: "127.0.0.1", port: Int(port)))
        defer { driver.cancel(with: .normalClosure, reason: nil) }

        try await driver.connect(timeout: 5.0)
        await #expect(throws: Error.self) {
            _ = try await driver.receive()
        }
    }

    @Test("TCPStreamDriver handles rapid cancel during connect without crashing or hanging")
    func rapidCancelDuringConnect() async throws {
        let queue = DispatchQueue(label: "dev.sarto.test.tcp-cancel")
        let listener = try NWListener(using: .tcp, on: .any)
        defer { listener.cancel() }

        let port: UInt16 = try await withCheckedThrowingContinuation { cont in
            let resumed = Mutex(false)
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let assigned = listener.port?.rawValue,
                       resumed.withLock({ let was = $0; $0 = true; return !was }) {
                        cont.resume(returning: assigned)
                    }
                case .failed(let error):
                    if resumed.withLock({ let was = $0; $0 = true; return !was }) {
                        cont.resume(throwing: error)
                    }
                default:
                    break
                }
            }
            listener.newConnectionHandler = { conn in
                conn.cancel()
            }
            listener.start(queue: queue)
        }

        // Exercise rapid cancellation both via Task cancellation and explicit driver.cancel()
        // across iterations to catch connect()/cancel() races.
        for i in 0..<20 {
            let driver = try TCPStreamDriver(address: DirectAddress(host: "127.0.0.1", port: Int(port)))
            let task = Task {
                try await driver.connect(timeout: 5.0)
            }
            if i.isMultiple(of: 2) {
                task.cancel()
            } else {
                driver.cancel(with: .goingAway, reason: nil)
            }
            do {
                try await task.value
                driver.cancel(with: .goingAway, reason: nil)
            } catch {
                // Expected cancellation or disconnect error; must return promptly without hanging.
            }
        }
    }

    @Test("TerminalInfo decodes waitingPrompt and waitingContext and tolerates older daemons")
    func terminalSecretMetadata() throws {
        let json = """
        {
          "id": "t1",
          "projectPath": "/work/app",
          "shell": "zsh",
          "title": "sudo",
          "busy": true,
          "waiting": "password",
          "waitingPrompt": "[sudo] password for me:",
          "waitingContext": ["Sandbox setup", "Enter your key."]
        }
        """
        let info = try JSONDecoder().decode(TerminalInfo.self, from: Data(json.utf8))
        #expect(info.isWaitingForPassword)
        #expect(info.waitingPrompt == "[sudo] password for me:")
        #expect(info.waitingContext == ["Sandbox setup", "Enter your key."])

        let legacyJSON = """
        {"id":"t2","projectPath":"/work/app","waiting":"password"}
        """
        let legacy = try JSONDecoder().decode(TerminalInfo.self, from: Data(legacyJSON.utf8))
        #expect(legacy.isWaitingForPassword)
        #expect(legacy.waitingPrompt == nil)
        #expect(legacy.waitingContext == nil)
    }

    @Test("ProjectMcpEntryPayload decodes merged folder settings items, files, selfRun and notice")
    func folderSettingsPayload() throws {
        let json = """
        {
          "kind": "project_mcp",
          "id": "e1",
          "servers": [{"name": "db", "target": "npx db-mcp"}],
          "items": [{"kind": "hook", "target": ".claude/settings.json"}, {"kind": "env", "target": "FOO"}],
          "files": [".mcp.json", ".claude/settings.json"],
          "selfRun": ["builtin-mcp"],
          "notice": false,
          "decision": null
        }
        """
        let entry = try JSONDecoder().decode(ThreadEntry.self, from: Data(json.utf8))
        guard case .projectMcp(let payload) = entry else {
            Issue.record("Expected projectMcp entry")
            return
        }
        #expect(payload.awaitsAnswer)
        #expect(payload.servers.count == 1)
        #expect(payload.items.count == 2)
        #expect(payload.files == [".mcp.json", ".claude/settings.json"])
        #expect(payload.selfRun == ["builtin-mcp"])

        let noticeJSON = """
        {"kind":"project_mcp","id":"e2","servers":[],"items":[{"kind":"hook","target":"h"}],"notice":true}
        """
        let noticeEntry = try JSONDecoder().decode(ThreadEntry.self, from: Data(noticeJSON.utf8))
        guard case .projectMcp(let noticePayload) = noticeEntry else {
            Issue.record("Expected notice projectMcp entry")
            return
        }
        #expect(noticePayload.notice)
        #expect(!noticePayload.awaitsAnswer)
    }

    @Test("EncryptedChannelTransport cancels stalled hello send immediately on task cancellation")
    func cancelsStalledHelloSendOnTaskCancellation() async throws {
        final class BlockingSendDriver: ChannelWebSocketDriver, @unchecked Sendable {
            private struct State {
                var cancelled = false
                var sendContinuation: CheckedContinuation<Void, Error>?
                var sendEnteredContinuation: CheckedContinuation<Void, Never>?
                var didEnterSend = false
            }

            private let state = Mutex(State())

            var isCancelled: Bool {
                state.withLock { $0.cancelled }
            }

            func waitForSendToStart() async {
                await withCheckedContinuation { cont in
                    let alreadyEntered = state.withLock { s -> Bool in
                        if s.didEnterSend { return true }
                        s.sendEnteredContinuation = cont
                        return false
                    }
                    if alreadyEntered {
                        cont.resume()
                    }
                }
            }

            func send(_ message: URLSessionWebSocketTask.Message) async throws {
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                    let (alreadyCancelled, enteredCont) = state.withLock { s -> (Bool, CheckedContinuation<Void, Never>?) in
                        s.didEnterSend = true
                        let waiter = s.sendEnteredContinuation
                        s.sendEnteredContinuation = nil
                        if s.cancelled { return (true, waiter) }
                        s.sendContinuation = cont
                        return (false, waiter)
                    }
                    enteredCont?.resume()
                    if alreadyCancelled {
                        cont.resume(throwing: HostRPCError.disconnected("cancelled"))
                    }
                }
            }

            func receive() async throws -> URLSessionWebSocketTask.Message {
                throw HostRPCError.disconnected("unused")
            }

            func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
                let pending = state.withLock { s -> CheckedContinuation<Void, Error>? in
                    s.cancelled = true
                    let cont = s.sendContinuation
                    s.sendContinuation = nil
                    return cont
                }
                pending?.resume(throwing: HostRPCError.disconnected("cancelled"))
            }
        }

        let clientKey = NoiseKeyPair()
        let hostKey = NoiseKeyPair()
        let initiator = try NoiseHandshake(
            pattern: .ik,
            role: .initiator,
            staticKey: clientKey,
            remoteStaticKey: hostKey.publicKeyData
        )
        let responder = try NoiseHandshake(
            pattern: .ik,
            role: .responder,
            staticKey: hostKey
        )
        let msg1 = try initiator.writeMessage()
        _ = try responder.readMessage(msg1)
        let msg2 = try responder.writeMessage()
        _ = try initiator.readMessage(msg2)
        let clientChannel = SartoChannel(ciphers: try initiator.split(), handshakeHash: try initiator.handshakeHash)

        let driver = BlockingSendDriver()
        let hello = HelloMessage(
            client: HelloClientInfo(kind: "ios", version: "0.3.1", platform: "ios"),
            features: ["bytes"]
        )

        let start = Date()
        let connectTask = Task {
            try await EncryptedChannelTransport(
                driver: driver,
                channel: clientChannel,
                hello: hello,
                welcomeTimeout: 10.0
            )
        }
        await driver.waitForSendToStart()
        connectTask.cancel()
        await #expect(throws: Error.self) {
            _ = try await connectTask.value
        }
        #expect(driver.isCancelled)
        #expect(Date().timeIntervalSince(start) < 2.0)
    }
}
