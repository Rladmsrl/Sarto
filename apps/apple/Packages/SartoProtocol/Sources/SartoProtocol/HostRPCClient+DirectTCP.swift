import Foundation

extension EncryptedChannelTransport {
    /// Direct TCP (2-byte big-endian length-framed Noise_IK) transport initializer for LAN/VPN routes.
    public init(
        tcpDriver: TCPStreamDriver,
        channel: SartoChannel,
        hello: HelloMessage,
        welcomeTimeout: TimeInterval? = nil,
        confirmDiscoveryCode: (@Sendable (String) async -> Bool)? = nil
    ) async throws {
        try await self.init(
            driver: tcpDriver,
            channel: channel,
            hello: hello,
            keepaliveInterval: Self.defaultKeepaliveInterval,
            keepaliveTimeout: Self.defaultKeepaliveTimeout,
            welcomeTimeout: welcomeTimeout,
            confirmDiscoveryCode: confirmDiscoveryCode
        )
    }
}
