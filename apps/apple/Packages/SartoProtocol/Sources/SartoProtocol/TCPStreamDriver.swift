import Foundation
import Network
import Synchronization

/// 2-byte big-endian length-prefixed Noise message framing over TCP, matching
/// `src/remote-host/stream-transport.ts` and `src/remote-host/direct-listener.ts`.
public enum TCPNoiseFraming {
    public static let headerBytes = 2

    public static func frame(_ payload: Data) throws -> Data {
        guard payload.count <= NoiseConstants.maxMessage else {
            throw RelayClientError.unexpectedFrame
        }
        var out = Data(capacity: headerBytes + payload.count)
        let len = UInt16(payload.count)
        out.append(UInt8(len >> 8))
        out.append(UInt8(len & 0xff))
        out.append(payload)
        return out
    }

    public static func decodeLength(_ header: Data) -> Int? {
        guard header.count == headerBytes else { return nil }
        let b0 = Int(header[header.startIndex])
        let b1 = Int(header[header.index(after: header.startIndex)])
        return (b0 << 8) | b1
    }
}

/// Direct TCP driver over Apple's `Network` framework implementing `ChannelWebSocketDriver` with
/// 2-byte big-endian length framing so `SartoRelayClient` and `EncryptedChannelTransport` can run
/// Noise_IK directly against a Sarto host's LAN/VPN `DirectListener`.
public final class TCPStreamDriver: ChannelWebSocketDriver, @unchecked Sendable {
    private struct State {
        var started = false
        var closed = false
        var ready = false
        var connectContinuation: CheckedContinuation<Void, Error>?
    }

    public let address: DirectAddress
    private let connection: NWConnection
    private let queue: DispatchQueue
    private let state = Mutex(State())

    public init(address: DirectAddress) throws {
        guard address.port >= 1 && address.port <= 65535,
              let nwPort = NWEndpoint.Port(rawValue: UInt16(address.port)),
              !address.host.isEmpty else {
            throw RelayClientError.invalidURL
        }
        self.address = address
        self.queue = DispatchQueue(label: "dev.sarto.tcp-direct.\(address.host).\(address.port)")

        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.noDelay = true
        tcpOptions.enableKeepalive = true
        tcpOptions.keepaliveIdle = 30
        let params = NWParameters(tls: nil, tcp: tcpOptions)
        self.connection = NWConnection(
            host: NWEndpoint.Host(address.host),
            port: nwPort,
            using: params
        )
    }

    deinit {
        let shouldCancel = state.withLock { s in
            if s.closed { return false }
            s.closed = true
            return true
        }
        if shouldCancel {
            let conn = connection
            queue.async {
                conn.stateUpdateHandler = nil
                conn.cancel()
            }
        }
    }

    /// Connects the TCP socket within `timeout` seconds, cancelling cleanly on timeout or failure.
    public func connect(timeout: TimeInterval) async throws {
        let safeTimeout = timeout.isFinite ? timeout : 2.0
        let clampedTimeout = min(max(0.2, safeTimeout), 30.0)
        let timerTask = Task.detached { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(clampedTimeout * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.failConnectIfPending(RelayClientError.timedOut)
        }
        defer { timerTask.cancel() }

        enum ConnectAction {
            case alreadyReady
            case fail(Error, shouldCancel: Bool)
            case start
        }

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                let action: ConnectAction = state.withLock { s in
                    if Task.isCancelled {
                        if !s.closed {
                            s.closed = true
                            return .fail(CancellationError(), shouldCancel: true)
                        }
                        return .fail(CancellationError(), shouldCancel: false)
                    }
                    if s.closed {
                        return .fail(HostRPCError.disconnected("Direct connection closed"), shouldCancel: false)
                    }
                    if s.ready {
                        return .alreadyReady
                    }
                    if s.started {
                        return .fail(
                            HostRPCError.disconnected("Direct connection already connecting"),
                            shouldCancel: false
                        )
                    }
                    s.started = true
                    s.connectContinuation = cont
                    return .start
                }

                switch action {
                case .alreadyReady:
                    cont.resume()
                    return
                case .fail(let error, let shouldCancel):
                    if shouldCancel {
                        cancelConnectionOnQueue()
                    }
                    cont.resume(throwing: error)
                    return
                case .start:
                    break
                }

                // Serialize NWConnection handler installation and start on `queue` so cancel()
                // can never race stateUpdateHandler or let start(queue:) execute after cancel().
                queue.async { [weak self] in
                    guard let self else { return }
                    let shouldStart = self.state.withLock { !$0.closed && !$0.ready }
                    guard shouldStart else { return }
                    self.connection.stateUpdateHandler = { [weak self] newState in
                        guard let self else { return }
                        switch newState {
                        case .ready:
                            self.succeedConnectIfPending()
                        case .failed(let err):
                            self.handleConnectionTermination(err)
                        case .waiting(let err):
                            // Fail fast only on explicit transport rejections (e.g. closed port).
                            // Transient waiting states (including iOS's first-time Local Network
                            // permission prompt) are allowed to stay pending until `.ready` or
                            // `connect(timeout:)` expires.
                            if Self.isTerminalWaitingError(err) {
                                self.failConnectIfPending(err)
                            }
                        case .cancelled:
                            self.handleConnectionTermination(
                                HostRPCError.disconnected("Direct connection cancelled")
                            )
                        default:
                            break
                        }
                    }
                    self.connection.start(queue: self.queue)
                }
            }
        } onCancel: { [weak self] in
            self?.failConnectIfPending(CancellationError())
        }
    }

    private static func isTerminalWaitingError(_ error: NWError) -> Bool {
        guard case .posix(let code) = error else { return false }
        switch code {
        case .ECONNREFUSED, .ECONNRESET, .ETIMEDOUT:
            return true
        default:
            return false
        }
    }

    private func cancelConnectionOnQueue() {
        let conn = connection
        queue.async {
            conn.stateUpdateHandler = nil
            conn.cancel()
        }
    }

    private func succeedConnectIfPending() {
        let cont: CheckedContinuation<Void, Error>? = state.withLock { s in
            guard !s.closed else { return nil }
            s.ready = true
            let pending = s.connectContinuation
            s.connectContinuation = nil
            return pending
        }
        cont?.resume()
    }

    private func failConnectIfPending(_ error: Error) {
        let (cont, shouldCancel): (CheckedContinuation<Void, Error>?, Bool) = state.withLock { s in
            let pending = s.connectContinuation
            s.connectContinuation = nil
            if !s.ready && !s.closed {
                s.closed = true
                return (pending, true)
            }
            return (pending, false)
        }
        if shouldCancel {
            cancelConnectionOnQueue()
        }
        cont?.resume(throwing: error)
    }

    private func handleConnectionTermination(_ error: Error) {
        let (cont, shouldCancel): (CheckedContinuation<Void, Error>?, Bool) = state.withLock { s in
            let pending = s.connectContinuation
            s.connectContinuation = nil
            if !s.closed {
                s.closed = true
                return (pending, true)
            }
            return (pending, false)
        }
        if shouldCancel {
            cancelConnectionOnQueue()
        }
        cont?.resume(throwing: error)
    }

    public func send(_ message: URLSessionWebSocketTask.Message) async throws {
        guard case .data(let payload) = message else {
            throw RelayClientError.unexpectedFrame
        }
        let framed = try TCPNoiseFraming.frame(payload)
        let isReadyAndOpen = state.withLock { $0.ready && !$0.closed }
        guard isReadyAndOpen else {
            throw HostRPCError.disconnected("Direct connection closed")
        }

        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            connection.send(content: framed, completion: .contentProcessed { error in
                if let error {
                    cont.resume(throwing: error)
                } else {
                    cont.resume()
                }
            })
        }
    }

    public func receive() async throws -> URLSessionWebSocketTask.Message {
        let header = try await receiveExact(TCPNoiseFraming.headerBytes)
        guard let length = TCPNoiseFraming.decodeLength(header) else {
            throw RelayClientError.unexpectedFrame
        }
        if length == 0 {
            return .data(Data())
        }
        let payload = try await receiveExact(length)
        return .data(payload)
    }

    private func receiveExact(_ count: Int) async throws -> Data {
        guard count > 0 else { return Data() }
        var buffer = Data(capacity: count)
        while buffer.count < count {
            let isReadyAndOpen = state.withLock { $0.ready && !$0.closed }
            guard isReadyAndOpen else {
                throw HostRPCError.disconnected("Direct connection closed")
            }
            let remaining = count - buffer.count
            let (chunk, isComplete) = try await receiveChunk(maxLength: remaining)
            if !chunk.isEmpty {
                buffer.append(chunk)
            }
            if buffer.count == count {
                return buffer
            }
            if isComplete || chunk.isEmpty {
                throw HostRPCError.disconnected("Direct connection closed")
            }
        }
        return buffer
    }

    private func receiveChunk(maxLength: Int) async throws -> (Data, Bool) {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<(Data, Bool), Error>) in
            connection.receive(minimumIncompleteLength: 1, maximumLength: maxLength) { data, _, isComplete, error in
                if let error {
                    cont.resume(throwing: error)
                    return
                }
                cont.resume(returning: (data ?? Data(), isComplete))
            }
        }
    }

    public func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        let (pending, shouldCancel): (CheckedContinuation<Void, Error>?, Bool) = state.withLock { s in
            let cont = s.connectContinuation
            s.connectContinuation = nil
            if s.closed { return (cont, false) }
            s.closed = true
            return (cont, true)
        }
        if shouldCancel {
            cancelConnectionOnQueue()
        }
        pending?.resume(throwing: HostRPCError.disconnected("Direct connection closed"))
    }
}

public extension SartoRelayClient {
    /// Connects directly over TCP (`src/remote-host/direct-listener.ts`, 2-byte big-endian framed
    /// Noise_IK) to a host's LAN or VPN address.
    func connectDirectTCP(
        address: DirectAddress,
        localStaticKey: NoiseKeyPair,
        hostStaticPublicKey: Data,
        psk: Data? = nil,
        timeout: TimeInterval = 2.0
    ) async throws -> (driver: TCPStreamDriver, channel: SartoChannel) {
        let driver = try TCPStreamDriver(address: address)
        do {
            try await driver.connect(timeout: timeout)
            let channel = try await Self.connectDirectDriver(
                driver: driver,
                localStaticKey: localStaticKey,
                hostStaticPublicKey: hostStaticPublicKey,
                psk: psk,
                timeout: timeout
            )
            return (driver, channel)
        } catch {
            driver.cancel(with: .goingAway, reason: nil)
            throw error
        }
    }
}
