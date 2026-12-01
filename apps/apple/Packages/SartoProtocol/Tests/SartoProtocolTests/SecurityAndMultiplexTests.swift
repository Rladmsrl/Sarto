import Foundation
import Testing
@testable import SartoProtocol

@Suite("Security Hardening and Channel Multiplexing")
struct SecurityAndMultiplexTests {
    @Test("SyncVaultStore saves with 0600 permissions and excludes sync-vault.json from backups")
    func syncVaultExcludesBackupAndRestrictsPermissions() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sarto-sync-vault-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fileURL = dir.appendingPathComponent("sync-vault.json")
        let store = SyncVaultStore(fileURL: fileURL)

        var state = store.loadOrCreate()
        state.accountId = "acct-1"
        state.masterKeyBase64URL = BaseEncoding.base64URLEncode(Data(repeating: 0x42, count: 32))
        state.keyEpoch = 1
        store.save(state)

        let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        #expect(perms == 0o600)

        let resourceValues = try fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey])
        #expect(resourceValues.isExcludedFromBackup == true)

        // Retroactively hardens an existing vault file whose backup-exclusion flag was cleared.
        var resetValues = URLResourceValues()
        resetValues.isExcludedFromBackup = false
        var mutableURL = fileURL
        try mutableURL.setResourceValues(resetValues)
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: fileURL.path)

        let reloaded = store.loadOrCreate()
        #expect(reloaded.masterKeyBase64URL == state.masterKeyBase64URL)
        let hardenedPerms = (try FileManager.default.attributesOfItem(atPath: fileURL.path)[.posixPermissions] as? NSNumber)?.intValue
        #expect(hardenedPerms == 0o600)
        #expect((try fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup) == true)
    }

    @Test("MultiplexedPortTransport isolates agent and terminal RPC IDs, routes events, and handles restarts")
    func multiplexedPortTransportRoutesAgentAndTerminalIndependently() async throws {
        actor FakeBinaryTransport: SartoBinaryPortTransport {
            let inboundStream: AsyncThrowingStream<PortInboundMessage, Error>
            let inboundCont: AsyncThrowingStream<PortInboundMessage, Error>.Continuation
            var sentMethodsByID: [Int: String] = [:]
            var closed = false

            init() {
                var cont: AsyncThrowingStream<PortInboundMessage, Error>.Continuation!
                self.inboundStream = AsyncThrowingStream { cont = $0 }
                self.inboundCont = cont
            }

            nonisolated var inboundMessages: AsyncThrowingStream<PortInboundMessage, Error> { inboundStream }
            nonisolated var messages: AsyncThrowingStream<Data, Error> { PortInboundSource.inlined(inboundStream) }

            func sendJSON(_ data: Data) async throws {
                let obj = (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
                guard let id = (obj["id"] as? NSNumber)?.intValue,
                      let method = obj["method"] as? String
                else { return }
                sentMethodsByID[id] = method

                if method == "terminals.list" {
                    let resp: [String: Any] = [
                        "type": "response",
                        "id": id,
                        "result": [[
                            "id": "term-1",
                            "projectPath": "/tmp/proj",
                            "shell": "zsh",
                            "title": "zsh",
                            "busy": false,
                            "createdAt": 1,
                        ]],
                    ]
                    inboundCont.yield(PortInboundMessage(json: try JSONSerialization.data(withJSONObject: resp)))
                } else if method == "sessions.list" {
                    let resp: [String: Any] = [
                        "type": "response",
                        "id": id,
                        "result": [],
                    ]
                    inboundCont.yield(PortInboundMessage(json: try JSONSerialization.data(withJSONObject: resp)))
                }
            }

            func inject(_ obj: [String: Any]) throws {
                inboundCont.yield(PortInboundMessage(json: try JSONSerialization.data(withJSONObject: obj)))
            }

            func close() async {
                closed = true
                inboundCont.finish()
            }
        }

        let wire = FakeBinaryTransport()
        let mux = MultiplexedPortTransport(underlying: wire)
        let host = SartoHostSession(transport: mux.agent)
        let term = SartoTerminalSession(transport: mux.terminal)

        // Both clients start at local ID = 1; multiplexer must keep their wire IDs disjoint.
        async let sessionsReq = host.listSessions()
        async let terminalsReq = term.listTerminals()
        let (sessions, terminals) = try await (sessionsReq, terminalsReq)
        #expect(sessions.isEmpty)
        #expect(terminals.count == 1)
        #expect(terminals.first?.id == "term-1")

        let sent = await wire.sentMethodsByID
        #expect(sent.count == 2)
        #expect(sent[1] == "sessions.list")
        #expect(sent.keys.contains(where: { $0 >= MultiplexedPortTransport.terminalIDOffset }))

        // Route terminal.data exclusively to terminal, and terminals.restarted -> terminal.removed.
        let termEventsTask = Task<[TerminalEvent], Never> {
            var collected: [TerminalEvent] = []
            for await ev in term.events {
                collected.append(ev)
                if collected.count == 2 { break }
            }
            return collected
        }
        let accessTask = Task<Bool?, Never> {
            for await allowed in mux.terminalAccessUpdates {
                return allowed
            }
            return nil
        }

        try await wire.inject([
            "type": "event",
            "event": ["type": "terminal.data", "id": "term-1", "data": "hi"],
        ])
        try await wire.inject([
            "type": "terminals.restarted",
            "ids": ["term-1"],
        ])
        try await wire.inject([
            "type": "terminal",
            "allowed": false,
        ])

        let receivedTermEvents = await termEventsTask.value
        #expect(receivedTermEvents.count == 2)
        if case .data(let tid, let text) = receivedTermEvents[0] {
            #expect(tid == "term-1")
            #expect(text == "hi")
        } else {
            Issue.record("Expected terminal.data event first")
        }
        if case .removed(let tid) = receivedTermEvents[1] {
            #expect(tid == "term-1")
        } else {
            Issue.record("Expected synthetic terminal.removed event from terminals.restarted")
        }
        #expect(await accessTask.value == false)

        await host.close()
        #expect(await wire.closed == true)
    }
}
