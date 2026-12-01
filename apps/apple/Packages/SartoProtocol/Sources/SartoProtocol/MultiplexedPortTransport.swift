import Foundation
import Synchronization

/// Multiplexes a single remote encrypted Noise_IK channel (`EncryptedChannelTransport`) into
/// independent `agent` and `terminal` transports matching `src/remote-host/server.ts` &
/// `src/remote-host/device-terminal.ts`.
///
/// Design invariants:
/// - Agent requests keep their local positive integer IDs untouched (`1 ..< terminalIDOffset`), so
///   large agent responses (snapshots, diffs, binary streams) pass through zero-copy without
///   re-serializing JSON.
/// - Terminal requests are offset onto disjoint positive safe wire IDs (`>= terminalIDOffset`),
///   preventing collisions with `SartoHostSession`'s independent ID counter.
/// - Inbound `event` envelopes whose `event.type` starts with `"terminal."` route exclusively to
///   the terminal transport; all other events route to the agent transport.
/// - `terminals.restarted` control frames translate into synthetic `terminal.removed` events for
///   each affected terminal ID, and `terminal` access toggles publish on `terminalAccessUpdates`.
public final class MultiplexedPortTransport: Sendable {
    static let terminalIDOffset = 1_000_000_000

    private let router: Router
    public let agent: any SartoBinaryPortTransport
    public let terminal: any SartoPortTransport
    public let terminalAccessUpdates: AsyncStream<Bool>

    public init(underlying: any SartoBinaryPortTransport) {
        var agentCont: AsyncThrowingStream<PortInboundMessage, Error>.Continuation!
        let agentStream = AsyncThrowingStream<PortInboundMessage, Error> { agentCont = $0 }

        var termCont: AsyncThrowingStream<Data, Error>.Continuation!
        let termStream = AsyncThrowingStream<Data, Error> { termCont = $0 }

        var accessCont: AsyncStream<Bool>.Continuation!
        let accessStream = AsyncStream<Bool> { accessCont = $0 }

        let router = Router(
            underlying: underlying,
            agentContinuation: agentCont,
            terminalContinuation: termCont,
            accessContinuation: accessCont
        )
        self.router = router
        self.agent = AgentEndpoint(router: router, inboundStream: agentStream)
        self.terminal = TerminalEndpoint(router: router, messageStream: termStream)
        self.terminalAccessUpdates = accessStream

        Task {
            await router.start()
        }
    }

    public func close() async {
        await router.closeAll()
    }

    // MARK: - Child Endpoints

    private final class AgentEndpoint: SartoBinaryPortTransport, Sendable {
        private let router: Router
        private let stream: AsyncThrowingStream<PortInboundMessage, Error>
        private let legacyMessages = Mutex<AsyncThrowingStream<Data, Error>?>(nil)

        init(router: Router, inboundStream: AsyncThrowingStream<PortInboundMessage, Error>) {
            self.router = router
            self.stream = inboundStream
        }

        var inboundMessages: AsyncThrowingStream<PortInboundMessage, Error> {
            stream
        }

        var messages: AsyncThrowingStream<Data, Error> {
            legacyMessages.withLock { cached in
                if let cached { return cached }
                let s = PortInboundSource.inlined(stream)
                cached = s
                return s
            }
        }

        func sendJSON(_ data: Data) async throws {
            try await router.sendAgentJSON(data, buffers: [])
        }

        func sendJSON(_ data: Data, buffers: [PortBuffer]) async throws {
            try await router.sendAgentJSON(data, buffers: buffers)
        }

        func close() async {
            await router.closeAll()
        }
    }

    private final class TerminalEndpoint: SartoPortTransport, Sendable {
        private let router: Router
        private let stream: AsyncThrowingStream<Data, Error>

        init(router: Router, messageStream: AsyncThrowingStream<Data, Error>) {
            self.router = router
            self.stream = messageStream
        }

        var messages: AsyncThrowingStream<Data, Error> {
            stream
        }

        func sendJSON(_ data: Data) async throws {
            try await router.sendTerminalJSON(data)
        }

        func close() async {
            await router.closeTerminalOnly()
        }
    }

    // MARK: - Demux Router Actor

    private actor Router {
        private struct ControlEnvelope: Decodable {
            let type: String?
            let id: Double?
            let allowed: Bool?
            let ids: [String]?
        }

        private struct EventTypeEnvelope: Decodable {
            struct Inner: Decodable {
                let type: String?
            }
            let event: Inner?
        }

        private let underlying: any SartoBinaryPortTransport
        private let agentContinuation: AsyncThrowingStream<PortInboundMessage, Error>.Continuation
        private let terminalContinuation: AsyncThrowingStream<Data, Error>.Continuation
        private let accessContinuation: AsyncStream<Bool>.Continuation

        private var readerTask: Task<Void, Never>?
        private var isClosed = false
        private var isTerminalClosed = false
        private var nextTerminalWireID = MultiplexedPortTransport.terminalIDOffset + 1
        /// Maps wire ID -> local terminal request ID for every in-flight terminal request.
        private var pendingTerminalWireIDs: [Int: Int] = [:]

        init(
            underlying: any SartoBinaryPortTransport,
            agentContinuation: AsyncThrowingStream<PortInboundMessage, Error>.Continuation,
            terminalContinuation: AsyncThrowingStream<Data, Error>.Continuation,
            accessContinuation: AsyncStream<Bool>.Continuation
        ) {
            self.underlying = underlying
            self.agentContinuation = agentContinuation
            self.terminalContinuation = terminalContinuation
            self.accessContinuation = accessContinuation
        }

        deinit {
            readerTask?.cancel()
            agentContinuation.finish()
            terminalContinuation.finish()
            accessContinuation.finish()
        }

        func start() {
            guard !isClosed, readerTask == nil else { return }
            let source = PortInboundSource(underlying)
            readerTask = Task.detached { [weak self] in
                do {
                    try await source.forEach { message in
                        guard let router = self else { return false }
                        await router.routeInbound(message)
                        return true
                    }
                    await self?.finishAll(error: nil)
                } catch {
                    await self?.finishAll(error: error)
                }
            }
        }

        func sendAgentJSON(_ data: Data, buffers: [PortBuffer]) async throws {
            guard !isClosed else { throw HostRPCError.disconnected() }
            if buffers.isEmpty {
                try await underlying.sendJSON(data)
            } else {
                try await underlying.sendJSON(data, buffers: buffers)
            }
        }

        func sendTerminalJSON(_ data: Data) async throws {
            guard !isClosed, !isTerminalClosed else {
                throw HostRPCError.disconnected("Terminal disconnected")
            }
            guard var obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                try await underlying.sendJSON(data)
                return
            }
            var assignedWireID: Int?
            if let num = obj["id"] as? NSNumber {
                let localID = num.intValue
                let wireID = nextTerminalWireID
                nextTerminalWireID += 1
                obj["id"] = wireID
                pendingTerminalWireIDs[wireID] = localID
                assignedWireID = wireID
            }
            let rewritten = try JSONSerialization.data(withJSONObject: obj)
            do {
                try await underlying.sendJSON(rewritten)
            } catch {
                if let assignedWireID {
                    pendingTerminalWireIDs.removeValue(forKey: assignedWireID)
                }
                throw error
            }
        }

        func closeTerminalOnly() {
            guard !isTerminalClosed else { return }
            isTerminalClosed = true
            pendingTerminalWireIDs.removeAll()
            terminalContinuation.finish()
        }

        func closeAll() async {
            guard !isClosed else { return }
            isClosed = true
            isTerminalClosed = true
            readerTask?.cancel()
            readerTask = nil
            pendingTerminalWireIDs.removeAll()
            await underlying.close()
            agentContinuation.finish()
            terminalContinuation.finish()
            accessContinuation.finish()
        }

        private func finishAll(error: Error?) {
            guard !isClosed else { return }
            isClosed = true
            isTerminalClosed = true
            pendingTerminalWireIDs.removeAll()
            if let error {
                agentContinuation.finish(throwing: error)
                terminalContinuation.finish(throwing: error)
            } else {
                agentContinuation.finish()
                terminalContinuation.finish()
            }
            accessContinuation.finish()
        }

        private func routeInbound(_ message: PortInboundMessage) {
            let data = message.json
            let type: String
            var id: Int?
            if let sniffed = PortEnvelopeSniffer.header(data) {
                type = sniffed.type
                id = sniffed.id
            } else if let probe = try? JSONDecoder().decode(ControlEnvelope.self, from: data),
                      let parsedType = probe.type {
                type = parsedType
                id = probe.id.flatMap { Int(exactly: $0) }
            } else {
                agentContinuation.yield(message)
                return
            }

            switch type {
            case "response", "error":
                let resolvedID = id ?? (try? JSONDecoder().decode(ControlEnvelope.self, from: data))
                    .flatMap { $0.id.flatMap { Int(exactly: $0) } }
                if let wireID = resolvedID, let localID = pendingTerminalWireIDs.removeValue(forKey: wireID) {
                    guard !isTerminalClosed else { return }
                    let payload = (try? message.inlinedJSON()) ?? data
                    if let restored = Self.replaceTopLevelID(in: payload, with: localID) {
                        terminalContinuation.yield(restored)
                    } else {
                        terminalContinuation.yield(payload)
                    }
                    return
                }
                agentContinuation.yield(message)

            case "event":
                if Self.isTerminalEventEnvelope(data) {
                    guard !isTerminalClosed else { return }
                    let payload = (try? message.inlinedJSON()) ?? data
                    terminalContinuation.yield(payload)
                } else {
                    agentContinuation.yield(message)
                }

            case "terminal":
                if let probe = try? JSONDecoder().decode(ControlEnvelope.self, from: data),
                   let allowed = probe.allowed {
                    accessContinuation.yield(allowed)
                }

            case "terminals.restarted":
                guard !isTerminalClosed else { return }
                if let probe = try? JSONDecoder().decode(ControlEnvelope.self, from: data),
                   let ids = probe.ids {
                    for tid in ids {
                        let synth: [String: Any] = [
                            "type": "event",
                            "event": [
                                "type": "terminal.removed",
                                "id": tid,
                            ],
                        ]
                        if let encoded = try? JSONSerialization.data(withJSONObject: synth) {
                            terminalContinuation.yield(encoded)
                        }
                    }
                }

            default:
                agentContinuation.yield(message)
            }
        }

        private static func isTerminalEventEnvelope(_ data: Data) -> Bool {
            // Fast path before decoding: most agent events never contain `"terminal.`.
            guard data.range(of: Data("\"terminal.".utf8)) != nil else { return false }
            guard let env = try? JSONDecoder().decode(EventTypeEnvelope.self, from: data),
                  let eventType = env.event?.type
            else { return false }
            return eventType.hasPrefix("terminal.")
        }

        private static func replaceTopLevelID(in data: Data, with newID: Int) -> Data? {
            guard var obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                return nil
            }
            obj["id"] = newID
            return try? JSONSerialization.data(withJSONObject: obj)
        }
    }
}
