import Darwin
import Foundation
import PrismDesign
import SartoProtocol
import SwiftUI

/// How the daemon reaches a computer, as the sidebar and Settings › My Devices show it.
enum HostRoute: Equatable {
    case thisMac
    /// Directly, at an address on a local network.
    case lan(String)
    /// Directly, at another address, such as a Tailscale one or a forwarded port.
    case direct(String)
    /// Through the SSH tunnel the host was added over.
    case ssh
    /// Through the relay; `lanMissed` while the host is on this computer's local network, so a
    /// direct connection should have worked.
    case relay(lanMissed: Bool)
    case connecting
    case offline

    @MainActor
    static func of(_ host: UnifiedHostSnapshot) -> HostRoute {
        if host.isLocal { return .thisMac }
        if host.isOnline {
            guard let address = host.directAddress else {
                let lanMissed = host.addresses.contains { LocalNetworks.shared.contains($0.host) }
                return .relay(lanMissed: lanMissed)
            }
            if HostAddressKind.isLoopback(address.host) { return .ssh }
            let text = HostAddressKind.text(address)
            return HostAddressKind.isLAN(address.host) ? .lan(text) : .direct(text)
        }
        return host.isConnecting ? .connecting : .offline
    }

    var isDirect: Bool {
        switch self {
        case .lan, .direct, .ssh: return true
        default: return false
        }
    }

    var symbolName: String? {
        switch self {
        case .lan: return "wifi"
        case .direct: return "point.3.connected.trianglepath.dotted"
        case .ssh: return "terminal"
        case .relay: return "cloud"
        case .thisMac, .connecting, .offline: return nil
        }
    }

    func label(_ l10n: PrismL10n, compact: Bool = false) -> String {
        switch self {
        case .thisMac: return l10n.tr("sidebar.host.thisMac")
        case .lan: return l10n.tr(compact ? "host.route.lanShort" : "host.route.lan")
        case .direct: return l10n.tr("sidebar.host.direct")
        case .ssh: return l10n.tr("host.route.ssh")
        case .relay: return l10n.tr("sidebar.host.relay")
        case .connecting: return l10n.tr("sidebar.host.connecting")
        case .offline: return l10n.tr("sidebar.host.offline")
        }
    }

    func help(_ l10n: PrismL10n) -> String {
        switch self {
        case let .lan(address): return l10n.tr("host.route.lanHelp", address)
        case let .direct(address): return l10n.tr("host.route.directHelp", address)
        case .ssh: return l10n.tr("host.route.sshHelp")
        case let .relay(lanMissed):
            return l10n.tr(lanMissed ? "host.route.relayLanMissedHelp" : "host.route.relayHelp")
        default: return label(l10n)
        }
    }
}

/// The route as an icon and a word, with a warning dot when the relay stands in for the local network.
struct HostRouteLabel: View {
    let route: HostRoute
    var compact: Bool = false
    var fontSize: CGFloat = 10.5
    /// One quiet color for every route, where the row's dot already carries the state.
    var quiet: Bool = false

    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    private var color: Color {
        if quiet { return tokens.placeholder }
        switch route {
        case .lan, .direct: return tokens.prismCobalt
        case .ssh, .relay, .thisMac: return tokens.mutedForeground
        case .connecting: return tokens.warning
        case .offline: return tokens.placeholder
        }
    }

    var body: some View {
        HStack(spacing: 3) {
            if let symbol = route.symbolName {
                Image(systemName: symbol)
                    .font(.system(size: fontSize - 1, weight: .semibold))
            }
            Text(route.label(l10n, compact: compact))
            if case .relay(lanMissed: true) = route {
                Circle()
                    .fill(tokens.warning)
                    .frame(width: 5, height: 5)
                    .accessibilityHidden(true)
            }
        }
        .foregroundStyle(color)
        .lineLimit(1)
        .help(route.help(l10n))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(route.help(l10n))
    }
}

/// What kind of network an address belongs to.
enum HostAddressKind {
    /// A private, link-local or unique local address, or a `.local` name; Tailscale's 100.64/10 is
    /// left out, since its peers may be anywhere.
    static func isLAN(_ host: String) -> Bool {
        if let v4 = ipv4(host) {
            let a = v4 >> 24, b = (v4 >> 16) & 0xff
            return a == 10 || (a == 172 && (16...31).contains(b)) || (a == 192 && b == 168)
                || (a == 169 && b == 254)
        }
        if let bytes = ipv6(host) {
            return (bytes[0] & 0xfe) == 0xfc || (bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80)
        }
        return host.lowercased().hasSuffix(".local")
    }

    static func isLoopback(_ host: String) -> Bool {
        if let v4 = ipv4(host) { return v4 >> 24 == 127 }
        let lower = host.lowercased()
        return lower == "::1" || lower == "localhost"
    }

    static func text(_ address: DirectAddress) -> String {
        address.host.contains(":") ? "[\(address.host)]:\(address.port)" : "\(address.host):\(address.port)"
    }

    static func ipv4(_ host: String) -> UInt32? {
        var addr = in_addr()
        guard inet_pton(AF_INET, host, &addr) == 1 else { return nil }
        return UInt32(bigEndian: addr.s_addr)
    }

    static func ipv6(_ host: String) -> [UInt8]? {
        var addr = in6_addr()
        guard inet_pton(AF_INET6, host, &addr) == 1 else { return nil }
        return withUnsafeBytes(of: addr) { Array($0) }
    }
}

/// The networks this Mac's interfaces are on, read again at most every few seconds.
@MainActor
final class LocalNetworks {
    static let shared = LocalNetworks()

    private struct Snapshot {
        var v4: [(address: UInt32, mask: UInt32)] = []
        /// The /64 prefixes of the IPv6 addresses.
        var v6: Set<[UInt8]> = []
    }

    private var snapshot = Snapshot()
    private var readAt: Date = .distantPast
    private static let maxAge: TimeInterval = 5

    /// Whether `host`, an IP address, is on one of the networks this Mac is on.
    func contains(_ host: String) -> Bool {
        guard HostAddressKind.isLAN(host) else { return false }
        refreshIfStale()
        if let v4 = HostAddressKind.ipv4(host) {
            return snapshot.v4.contains { v4 & $0.mask == $0.address & $0.mask }
        }
        if let v6 = HostAddressKind.ipv6(host) {
            return snapshot.v6.contains(Array(v6.prefix(8)))
        }
        return false
    }

    private func refreshIfStale() {
        let now = Date()
        guard now.timeIntervalSince(readAt) > Self.maxAge else { return }
        readAt = now
        snapshot = Self.read()
    }

    private static let virtualInterfacePrefixes = [
        "utun", "bridge", "vmnet", "docker", "veth", "virbr", "awdl", "llw", "anpi", "lo", "gif", "stf", "feth",
    ]

    private static func isVirtualInterface(_ name: String) -> Bool {
        let lower = name.lowercased()
        return virtualInterfacePrefixes.contains { lower.hasPrefix($0) }
    }

    /// Reads an IPv4 netmask from a BSD `ifa_netmask` whose `sa_len` may be trimmed below `sockaddr_in`.
    private static func ipv4Mask(from mask: UnsafePointer<sockaddr>) -> UInt32 {
        let len = Int(mask.pointee.sa_len)
        guard len > 4 else { return 0 }
        let raw = UnsafeRawPointer(mask)
        let available = min(4, len - 4)
        var bytes: [UInt8] = [0, 0, 0, 0]
        for i in 0..<available {
            bytes[i] = raw.load(fromByteOffset: 4 + i, as: UInt8.self)
        }
        return (UInt32(bytes[0]) << 24)
            | (UInt32(bytes[1]) << 16)
            | (UInt32(bytes[2]) << 8)
            | UInt32(bytes[3])
    }

    /// getifaddrs reads the kernel's interface table without I/O, so it is cheap on the main actor.
    private static func read() -> Snapshot {
        var result = Snapshot()
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0, let first = head else { return result }
        defer { freeifaddrs(head) }
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let entry = cursor?.pointee {
            defer { cursor = entry.ifa_next }
            let flags = Int32(entry.ifa_flags)
            guard flags & IFF_UP != 0,
                  flags & IFF_LOOPBACK == 0,
                  flags & IFF_POINTOPOINT == 0,
                  let addr = entry.ifa_addr,
                  let mask = entry.ifa_netmask else { continue }
            if let namePtr = entry.ifa_name, isVirtualInterface(String(cString: namePtr)) {
                continue
            }
            switch Int32(addr.pointee.sa_family) {
            case AF_INET:
                guard Int(addr.pointee.sa_len) >= MemoryLayout<sockaddr_in>.size else { continue }
                let m = ipv4Mask(from: mask)
                guard m != 0 else { continue }
                let a = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr.s_addr }
                result.v4.append((UInt32(bigEndian: a), m))
            case AF_INET6:
                guard Int(addr.pointee.sa_len) >= MemoryLayout<sockaddr_in6>.size else { continue }
                let bytes = addr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) {
                    withUnsafeBytes(of: $0.pointee.sin6_addr) { Array($0) }
                }
                // Exclude link-local fe80::/10 which shares a single /64 prefix across unrelated networks.
                if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80 { continue }
                result.v6.insert(Array(bytes.prefix(8)))
            default:
                continue
            }
        }
        return result
    }
}
