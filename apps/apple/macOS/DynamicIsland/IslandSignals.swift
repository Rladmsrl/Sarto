import AppKit
import PrismDesign
import QuartzCore
import SwiftUI

// MARK: - Brand Emblem & Official Agent Marks

/// Sarto N-01 Spectrum Core mark shown when the Dynamic Island is calm/idle.
struct SartoEmblem: View {
    var size: CGFloat = IslandMetrics.wingMark
    var active: Bool = false

    var body: some View {
        SartoSpectrumEmblem(size: size, active: active)
    }
}

/// Renders Antigravity's official swoosh mark natively in SwiftUI without CoreSVG filter latency.
struct AntigravityMarkShape: View {
    var size: CGFloat

    var body: some View {
        AntigravitySwooshPath()
            .fill(
                LinearGradient(
                    colors: PrismProviderBrand.antigravitySwoosh,
                    startPoint: .bottomLeading,
                    endPoint: .topTrailing
                )
            )
            .frame(width: size, height: size)
    }
}

private struct AntigravitySwooshPath: Shape {
    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 16.0
        let sy = rect.height / 16.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }
        var p = Path()
        p.move(to: pt(14.1452, 14.6818))
        p.addCurve(to: pt(15.0997, 13.7273), control1: pt(14.9937, 15.3182), control2: pt(16.2664, 14.894))
        p.addCurve(to: pt(7.99366, 1.0), control1: pt(11.5998, 10.3333), control2: pt(12.3421, 1.0))
        p.addCurve(to: pt(0.887603, 13.7273), control1: pt(3.64518, 1.0), control2: pt(4.3876, 10.3333))
        p.addCurve(to: pt(1.84215, 14.6818), control1: pt(-0.385123, 15.0), control2: pt(0.993664, 15.3182))
        p.addCurve(to: pt(7.99366, 8.5303), control1: pt(5.13002, 12.4545), control2: pt(4.9179, 8.5303))
        p.addCurve(to: pt(14.1452, 14.6818), control1: pt(11.0694, 8.5303), control2: pt(10.8573, 12.4545))
        p.closeSubpath()
        return p
    }
}

/// Thread-safe cache for CoreSVG-rasterized Sarto agent harness marks.
enum IslandMarkImageCache {
    private final class Store: @unchecked Sendable {
        private let lock = NSLock()
        private var cache: [String: NSImage] = [:]
        private var haloCache: [String: NSImage] = [:]

        func get(_ key: String) -> NSImage? {
            lock.lock()
            defer { lock.unlock() }
            return cache[key]
        }

        func set(_ image: NSImage, for key: String) {
            lock.lock()
            defer { lock.unlock() }
            cache[key] = image
        }

        func getHalo(_ key: String) -> NSImage? {
            lock.lock()
            defer { lock.unlock() }
            return haloCache[key]
        }

        func setHalo(_ image: NSImage, for key: String) {
            lock.lock()
            defer { lock.unlock() }
            haloCache[key] = image
        }
    }

    private static let store = Store()

    @MainActor
    static func image(for harness: String) -> NSImage? {
        if let hit = store.get(harness) { return hit }
        guard let svg = IslandAssets.markSVG[harness],
              let data = svg.data(using: .utf8),
              let image = NSImage(data: data),
              image.isValid
        else { return nil }
        store.set(image, for: harness)
        return image
    }

    /// Shape-hugging dilated silhouette of a mark's alpha channel, drawn once per harness and size
    /// so stacked marks can punch a crisp transparent breathing gap through the layer behind.
    @MainActor
    static func silhouette(for harness: String, size: CGFloat, halo: CGFloat) -> NSImage? {
        let key = "\(harness)@\(Int((size * 10).rounded()))/\(Int((halo * 100).rounded()))"
        if let hit = store.getHalo(key) { return hit }
        guard let source = image(for: harness) else { return nil }
        let canvas = size + 2 * halo
        let scale: CGFloat = 3
        let px = max(1, Int(ceil(canvas * scale)))
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: px,
            pixelsHigh: px,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else { return nil }
        rep.size = NSSize(width: canvas, height: canvas)
        guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ctx
        ctx.imageInterpolation = .high
        let aspect = source.size.height > 0 ? source.size.width / source.size.height : 1
        let drawW = aspect >= 1 ? size : size * aspect
        let drawH = aspect >= 1 ? size / max(aspect, 0.001) : size
        let baseX = halo + (size - drawW) / 2
        let baseY = halo + (size - drawH) / 2
        let steps = 12
        for i in 0..<steps {
            let angle = (2 * CGFloat.pi * CGFloat(i)) / CGFloat(steps)
            let rect = NSRect(
                x: baseX + cos(angle) * halo,
                y: baseY + sin(angle) * halo,
                width: drawW,
                height: drawH
            )
            source.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1)
        }
        source.draw(
            in: NSRect(x: baseX, y: baseY, width: drawW, height: drawH),
            from: .zero,
            operation: .sourceOver,
            fraction: 1
        )
        // Fill the combined alpha footprint solid so `destinationOut` erases cleanly at full opacity.
        NSColor.black.setFill()
        NSRect(x: 0, y: 0, width: canvas, height: canvas).fill(using: .sourceIn)
        NSGraphicsContext.restoreGraphicsState()
        let result = NSImage(size: NSSize(width: canvas, height: canvas))
        result.addRepresentation(rep)
        store.setHalo(result, for: key)
        return result
    }

    /// Pre-warms CoreSVG on the main actor during startup idle time without cross-thread
    /// `NSGraphicsContext` races so the first island animation stays smooth.
    @MainActor
    static func warmUp() {
        for harness in ["claude-code", "codex"] {
            _ = image(for: harness)
        }
    }
}

struct IslandMarkView: View {
    let agent: IslandAgentIdentity
    let size: CGFloat

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if agent.harness == "antigravity" || agent.id == "antigravity" {
                    AntigravityMarkShape(size: size)
                } else if let nsImage = IslandMarkImageCache.image(for: agent.harness) {
                    Image(nsImage: nsImage)
                        .resizable()
                        .interpolation(.high)
                        .aspectRatio(contentMode: .fit)
                } else {
                    RoundedRectangle(cornerRadius: size * 0.28, style: .continuous)
                        .fill(IslandTheme.card)
                        .overlay(
                            Text(String(agent.name.prefix(1)).uppercased())
                                .font(IslandFonts.ui(size * 0.55, .semibold))
                                .foregroundStyle(IslandTheme.text)
                        )
                }
            }
            .frame(width: size, height: size)

            if let colorName = agent.color, let hex = IslandAssets.agentDotHex[colorName] {
                let diameter = max(3, min(7, (size / 4).rounded()))
                let ring = min(1.5, diameter / 4)
                Circle()
                    .fill(Color(hex: hex))
                    .frame(width: diameter, height: diameter)
                    .background(
                        Circle()
                            .fill(IslandTheme.surface)
                            .frame(width: diameter + 2 * ring, height: diameter + 2 * ring)
                    )
                    .offset(x: ring, y: ring)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Up to three agent marks overlapping tightly with a frameless shape-hugging cutout around each
/// foreground glyph (no opaque square tiles, transparent over any row or island surface).
struct IslandMarkStack: View {
    let agents: [IslandAgentIdentity]
    var size: CGFloat = IslandMetrics.wingMark
    var overlap: CGFloat = IslandMetrics.markOverlap
    var halo: CGFloat = IslandMetrics.markHaloRadius

    var body: some View {
        let items = Array(agents.prefix(3))
        if items.count <= 1, let first = items.first {
            IslandMarkView(agent: first, size: size)
        } else if !items.isEmpty {
            let step = max(4, size - overlap)
            let totalWidth = size + CGFloat(items.count - 1) * step
            let pad = halo + 2
            ZStack(alignment: .leading) {
                // Draw back-to-front so the leading (most urgent) agent sits on top and punches a
                // crisp silhouette gap into the marks behind it.
                ForEach(Array(items.indices.reversed()), id: \.self) { index in
                    let x = CGFloat(index) * step
                    if index < items.count - 1 {
                        IslandMarkSilhouetteCutout(agent: items[index], size: size, halo: halo)
                            .offset(x: x)
                            .blendMode(.destinationOut)
                    }
                    IslandMarkView(agent: items[index], size: size)
                        .offset(x: x)
                }
            }
            .frame(width: totalWidth, height: size, alignment: .leading)
            // Give the offscreen compositing group room for the dilated halo and account color dot.
            .padding(pad)
            .compositingGroup()
            .padding(-pad)
        }
    }
}

/// Alpha footprint of a mark plus its optional account color dot, used with `destinationOut` to
/// carve a shape-hugging breathing gap out of the marks stacked behind it.
private struct IslandMarkSilhouetteCutout: View {
    let agent: IslandAgentIdentity
    let size: CGFloat
    let halo: CGFloat

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if agent.harness == "antigravity" || agent.id == "antigravity" {
                    ZStack {
                        AntigravitySwooshPath()
                            .fill(Color.black)
                        AntigravitySwooshPath()
                            .stroke(
                                Color.black,
                                style: StrokeStyle(lineWidth: halo * 2, lineCap: .round, lineJoin: .round)
                            )
                    }
                    .frame(width: size, height: size)
                } else if let mask = IslandMarkImageCache.silhouette(for: agent.harness, size: size, halo: halo) {
                    Image(nsImage: mask)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: size + 2 * halo, height: size + 2 * halo)
                } else {
                    RoundedRectangle(cornerRadius: size * 0.28 + halo, style: .continuous)
                        .fill(Color.black)
                        .frame(width: size + 2 * halo, height: size + 2 * halo)
                }
            }
            .frame(width: size, height: size)

            if let colorName = agent.color, IslandAssets.agentDotHex[colorName] != nil {
                let diameter = max(3, min(7, (size / 4).rounded()))
                let ring = min(1.5, diameter / 4)
                let cutout = diameter + 2 * halo
                Circle()
                    .fill(Color.black)
                    .frame(width: cutout, height: cutout)
                    .offset(x: ring + halo, y: ring + halo)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

// MARK: - Zero-CPU Core Animation 9-Dot Turn Matrix (Prism Accent)

struct IslandTurnDots: NSViewRepresentable {
    enum Pattern: String, Equatable, Sendable {
        case chase, think, read, search, edit, fetch, compact, write

        init(phase: String?) {
            switch phase {
            case "think", "thinking": self = .think
            case "read": self = .read
            case "search": self = .search
            case "edit": self = .edit
            case "fetch": self = .fetch
            case "compact", "compacting": self = .compact
            case "write", "writing": self = .write
            default: self = .chase
            }
        }
    }

    let pattern: Pattern
    var size: CGFloat = 12
    let reduceMotion: Bool
    var paused: Bool = false

    func makeNSView(context: Context) -> IslandDotsNSView { IslandDotsNSView() }

    func updateNSView(_ view: IslandDotsNSView, context: Context) {
        view.configure(pattern: pattern, size: size, reduceMotion: reduceMotion, paused: paused)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: IslandDotsNSView, context: Context) -> CGSize? {
        CGSize(width: size, height: size)
    }
}

final class IslandDotsNSView: NSView {
    private var shown: (IslandTurnDots.Pattern, CGFloat, Bool)?
    private var isPaused = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { nil }

    override var isFlipped: Bool { true }

    private struct Keys {
        let times: [Double]
        let values: [Double]
    }

    private static let trail = Keys(times: [0, 0.4, 1], values: [1, 0.22, 0.22])
    private static let twinkle = Keys(times: [0, 0.15, 0.3, 1], values: [0.22, 1, 0.22, 0.22])
    private static let swap = Keys(times: [0, 0.5, 1], values: [0.22, 1, 0.22])
    private static let sweepEdge = Keys(
        times: [0, 0.125, 0.25, 0.75, 0.875, 1],
        values: [1, 0.74, 0.22, 0.22, 0.74, 1]
    )
    private static let sweepMid = Keys(
        times: [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1],
        values: [0.22, 0.36, 1, 0.36, 0.22, 0.36, 1, 0.36, 0.22]
    )
    private static let fill = Keys(times: [0, 0.55, 0.62, 1], values: [1, 1, 0.22, 0.22])

    private static let ring = [0, 1, 2, 7, -1, 3, 6, 5, 4]
    private static let twinkles = [0, 0.53, 0.21, 0.78, 0.37, 0.91, 0.12, 0.66, 0.45]

    // Subtle Obsidian Prism cobalt → iris diagonal tint across the 3x3 dot matrix.
    private static let prismDotColors: [NSColor] = [
        NSColor(srgbRed: 0.30, green: 0.55, blue: 0.96, alpha: 1),
        NSColor(srgbRed: 0.40, green: 0.52, blue: 0.94, alpha: 1),
        NSColor(srgbRed: 0.52, green: 0.48, blue: 0.88, alpha: 1),
        NSColor(srgbRed: 0.36, green: 0.53, blue: 0.95, alpha: 1),
        NSColor(srgbRed: 0.48, green: 0.50, blue: 0.90, alpha: 1),
        NSColor(srgbRed: 0.61, green: 0.45, blue: 0.80, alpha: 1),
        NSColor(srgbRed: 0.44, green: 0.51, blue: 0.92, alpha: 1),
        NSColor(srgbRed: 0.56, green: 0.47, blue: 0.84, alpha: 1),
        NSColor(srgbRed: 0.72, green: 0.44, blue: 0.68, alpha: 1),
    ]

    private static func loop(_ pattern: IslandTurnDots.Pattern) -> (
        seconds: Double, eases: Bool, dot: (Int, Int) -> (Keys, Double)?
    ) {
        let centre = { (x: Int, y: Int) in hypot(Double(x) - 1, Double(y) - 1) }
        switch pattern {
        case .chase:
            return (
                0.96, false,
                { x, y in
                    let place = ring[y * 3 + x]
                    return place < 0 ? nil : (trail, Double(place) / 8)
                }
            )
        case .think:
            return (2.0, true, { x, y in (twinkle, (1 - twinkles[y * 3 + x]).truncatingRemainder(dividingBy: 1)) })
        case .read:
            return (1.5, false, { x, y in (trail, (Double(y) * 1.2 + Double(x) * 0.3) / 3.6) })
        case .search:
            return (1.6, false, { x, _ in x == 1 ? (sweepMid, 0) : (sweepEdge, Double(x) / 4) })
        case .edit:
            return (1.4, true, { x, y in (swap, (x + y) % 2 == 1 ? 0.5 : 0) })
        case .fetch:
            return (1.2, false, { x, y in (trail, centre(x, y) / 2.6) })
        case .compact:
            return (1.2, false, { x, y in (trail, (2.0.squareRoot() - centre(x, y)) / 2.6) })
        case .write:
            return (1.8, false, { x, y in (fill, Double(y * 3 + x) * 0.05) })
        }
    }

    private static func value(_ keys: Keys, at phase: Double) -> Double {
        for i in 1..<keys.times.count where phase <= keys.times[i] {
            let t0 = keys.times[i - 1]
            let t1 = keys.times[i]
            let f = t1 > t0 ? (phase - t0) / (t1 - t0) : 0
            return keys.values[i - 1] + (keys.values[i] - keys.values[i - 1]) * f
        }
        return keys.values.last ?? 0.22
    }

    func configure(pattern: IslandTurnDots.Pattern, size: CGFloat, reduceMotion: Bool, paused: Bool = false) {
        let needsRebuild = shown.map { $0.0 != pattern || $0.1 != size || $0.2 != reduceMotion } ?? true
        if !needsRebuild {
            setPaused(paused)
            return
        }
        shown = (pattern, size, reduceMotion)
        for dot in layer?.sublayers ?? [] { dot.removeFromSuperlayer() }
        let unit = size / 12
        let loop = Self.loop(pattern)
        for index in 0..<9 {
            let x = index % 3
            let y = index / 3
            let dot = CALayer()
            let radius = 1.4 * unit
            dot.frame = CGRect(
                x: (2 + CGFloat(x) * 4) * unit - radius,
                y: (2 + CGFloat(y) * 4) * unit - radius,
                width: radius * 2,
                height: radius * 2
            )
            dot.cornerRadius = radius
            dot.backgroundColor = Self.prismDotColors[index].cgColor
            dot.opacity = 0.22
            if let (keys, at) = loop.dot(x, y) {
                let start = (1 - at).truncatingRemainder(dividingBy: 1)
                if reduceMotion {
                    dot.opacity = Float(Self.value(keys, at: start))
                } else {
                    let animation = CAKeyframeAnimation(keyPath: "opacity")
                    animation.values = keys.values
                    animation.keyTimes = keys.times.map { NSNumber(value: $0) }
                    animation.duration = loop.seconds
                    animation.repeatCount = .infinity
                    animation.timeOffset = start * loop.seconds
                    animation.calculationMode = .linear
                    if loop.eases {
                        animation.timingFunctions = Array(
                            repeating: CAMediaTimingFunction(name: .easeInEaseOut),
                            count: keys.values.count - 1
                        )
                    }
                    animation.isRemovedOnCompletion = false
                    dot.add(animation, forKey: "opacity")
                }
            }
            layer?.addSublayer(dot)
        }
        // The new dots start on a running clock; a root layer left paused would freeze them.
        if let rootLayer = layer {
            rootLayer.speed = 1
            rootLayer.timeOffset = 0
            rootLayer.beginTime = 0
        }
        isPaused = false
        setPaused(paused)
    }

    private func setPaused(_ paused: Bool) {
        guard isPaused != paused, let rootLayer = layer else { return }
        isPaused = paused
        if paused {
            let pausedTime = rootLayer.convertTime(CACurrentMediaTime(), from: nil)
            rootLayer.speed = 0
            rootLayer.timeOffset = pausedTime
        } else {
            let pausedTime = rootLayer.timeOffset
            rootLayer.speed = 1
            rootLayer.timeOffset = 0
            rootLayer.beginTime = 0
            let timeSincePause = rootLayer.convertTime(CACurrentMediaTime(), from: nil) - pausedTime
            rootLayer.beginTime = timeSincePause
        }
    }
}

// MARK: - Subtle Obsidian Prism Static Optical Rim (0% CPU)

/// Draws a restrained static optical rim along the Dynamic Island silhouette, driven by the active
/// Sarto 4-palette theme (`PrismTokens`). Intentionally avoids animated SwiftUI gradients
/// (which force per-frame CoreGraphics CPU software rasterization).
struct IslandOpticalRim: View {
    let radius: CGFloat
    let shoulderWidth: CGFloat
    let aura: IslandAuraState
    let tokens: PrismTokens
    let isOpen: Bool

    var body: some View {
        let shape = IslandShape(radius: radius, shoulders: true, shoulderWidth: shoulderWidth)
        ZStack {
            // Base etched optical bevel synced to active palette warmth
            shape
                .stroke(isOpen ? tokens.island.rimOpen : tokens.island.rim, lineWidth: isOpen ? 1.0 : 0.75)

            switch aura {
            case .calm, .running:
                if isOpen {
                    shape
                        .stroke(
                            LinearGradient(
                                colors: [
                                    tokens.island.accent.opacity(0.28),
                                    tokens.island.iris.opacity(0.20),
                                    Color.clear,
                                ],
                                startPoint: .bottomLeading,
                                endPoint: .topTrailing
                            ),
                            lineWidth: 1.0
                        )
                }

            case .waiting:
                shape
                    .stroke(IslandTheme.attention.opacity(0.72), lineWidth: 1.15)

            case .failed:
                shape
                    .stroke(IslandTheme.danger.opacity(0.75), lineWidth: 1.15)

            case .done:
                shape
                    .stroke(IslandTheme.success.opacity(0.56), lineWidth: 1.0)
            }
        }
        .allowsHitTesting(false)
    }
}

// MARK: - Status Signals & Progress Rings

enum IslandSignal: Equatable, Sendable {
    case waiting
    case failed
    case running(IslandTurnDots.Pattern)
    case stuck
    case limited
    case unread
}

struct IslandWaitingDot: View {
    var size: CGFloat = 8
    var frameSize: CGFloat = 14

    var body: some View {
        Circle()
            .fill(IslandTheme.attentionDot)
            .frame(width: size, height: size)
            .background(
                Circle()
                    .fill(IslandTheme.attentionDot.opacity(0.24))
                    .frame(width: size + (size >= 8 ? 6 : 4.5), height: size + (size >= 8 ? 6 : 4.5))
            )
            .frame(width: frameSize, height: frameSize)
    }
}

struct IslandLimitRing: View {
    var size: CGFloat = 13
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        IslandMeterRing(
            progress: 1,
            color: tokens.island.danger,
            lineWidth: size * 0.17,
            showsTrack: false,
            discOpacity: 0.22,
            inset: size * 0.065
        )
        .frame(width: size, height: size)
    }
}

struct IslandSignalView: View {
    let signal: IslandSignal
    var size: CGFloat = 14
    let reduceMotion: Bool
    var paused: Bool = false

    var body: some View {
        switch signal {
        case .waiting:
            IslandWaitingDot(size: size >= 14 ? 8 : 6.5, frameSize: size)
        case .failed:
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: max(10, size - 2), weight: .medium))
                .foregroundStyle(IslandTheme.danger)
                .frame(width: size, height: size)
        case .running(let pattern):
            let dots = size >= 14 ? 12 : min(11, size)
            IslandTurnDots(pattern: pattern, size: dots, reduceMotion: reduceMotion, paused: paused)
                .frame(width: size, height: size)
        case .stuck:
            Image(systemName: "clock")
                .font(.system(size: max(10, size - 1.5), weight: .medium))
                .foregroundStyle(IslandTheme.warning)
                .frame(width: size, height: size)
        case .limited:
            IslandLimitRing(size: max(11, size - 1))
                .frame(width: size, height: size)
        case .unread:
            let dot: CGFloat = size >= 14 ? 7 : 6.5
            Circle()
                .fill(IslandTheme.unread)
                .frame(width: dot, height: dot)
                .background(
                    Circle()
                        .fill(IslandTheme.unread.opacity(0.2))
                        .frame(width: dot + 4.5, height: dot + 4.5)
                )
                .frame(width: size, height: size)
        }
    }
}

struct IslandPlanRing: View {
    let done: Int
    let total: Int
    var size: CGFloat = 13
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        IslandMeterRing(progress: total > 0 ? Double(done) / Double(total) : 0, color: tokens.island.planDone)
            .frame(width: size, height: size)
    }
}

struct IslandCacheRing: View {
    let share: Double
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        IslandMeterRing(progress: share, color: tokens.island.warning, lineWidth: 1.6)
            .frame(width: 12.6, height: 12.6)
    }
}

struct IslandUsageRing: View {
    let percent: Double
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        IslandMeterRing(progress: percent / 100, color: tokens.island.danger, showsTrack: false, discOpacity: 0.18)
            .frame(width: 12, height: 12)
    }
}

// MARK: - Kinetic Pixel-Strike Running Animation (Agent Sprite -> Pixel Stream -> App Icon)

struct IslandPixelCell: Sendable {
    let gx: Int
    let gy: Int
    let r: Double
    let g: Double
    let b: Double

    var color: Color {
        Color(red: r, green: g, blue: b)
    }

    var luminance: Double { 0.299 * r + 0.587 * g + 0.114 * b }
    var saturation: Double { max(r, g, b) - min(r, g, b) }

    func distance(to other: IslandPixelCell) -> Double {
        let dr = r - other.r, dg = g - other.g, db = b - other.b
        return dr * dr + dg * dg + db * db
    }
}

struct IslandPixelColorBatch: Sendable {
    let color: Color
    /// Pre-merged normalized grid rectangles (`0...gridSize`) sharing the same color.
    let path: Path
}

struct IslandPixelSprite: Sendable {
    let gridSize: Int
    let cells: [IslandPixelCell]
    let palette: [Color]
    /// Indices into `cells` on the launch edge of the icon used as pixel emitters.
    let launchIndices: [Int]
    /// Pre-merged paths grouped by quantized color so each sprite renders in a handful of draw calls.
    let colorBatches: [IslandPixelColorBatch]
    /// Single merged silhouette path of all cells for 1-call hit flashes.
    let silhouettePath: Path
    /// Per-row merged paths for bottom-up charge overlays (`appSprite` only).
    let litRowPaths: [Path]
    let dimRowPaths: [Path]

    static func make(
        gridSize: Int,
        cells: [IslandPixelCell],
        palette: [Color],
        launchIndices: [Int],
        includeRowPaths: Bool = false
    ) -> IslandPixelSprite {
        var order: [Int] = []
        var colorsByKey: [Int: Color] = [:]
        var pathsByKey: [Int: Path] = [:]
        var silhouette = Path()
        var litRows = includeRowPaths ? Array(repeating: Path(), count: gridSize) : []
        var dimRows = includeRowPaths ? Array(repeating: Path(), count: gridSize) : []

        for cell in cells {
            let rect = CGRect(x: CGFloat(cell.gx) + 0.05, y: CGFloat(cell.gy) + 0.05, width: 0.90, height: 0.90)
            silhouette.addRect(rect)

            // Quantize to 6-bit RGB buckets so subtle gradients collapse into compact draw batches.
            let rq = Int((max(0, min(1, cell.r)) * 63).rounded())
            let gq = Int((max(0, min(1, cell.g)) * 63).rounded())
            let bq = Int((max(0, min(1, cell.b)) * 63).rounded())
            let key = (rq << 12) | (gq << 6) | bq
            if pathsByKey[key] == nil {
                order.append(key)
                colorsByKey[key] = cell.color
                pathsByKey[key] = Path()
            }
            pathsByKey[key]?.addRect(rect)

            if includeRowPaths && cell.gy > 0 && cell.gy < gridSize - 1 {
                if cell.luminance > 0.4 {
                    litRows[cell.gy].addRect(rect)
                } else {
                    dimRows[cell.gy].addRect(rect)
                }
            }
        }

        let batches = order.compactMap { key -> IslandPixelColorBatch? in
            guard let color = colorsByKey[key], let path = pathsByKey[key] else { return nil }
            return IslandPixelColorBatch(color: color, path: path)
        }
        return IslandPixelSprite(
            gridSize: gridSize,
            cells: cells,
            palette: palette,
            launchIndices: launchIndices,
            colorBatches: batches,
            silhouettePath: silhouette,
            litRowPaths: litRows,
            dimRowPaths: dimRows
        )
    }
}

@MainActor
enum IslandPixelSpriteCache {
    private static var cache: [String: IslandPixelSprite] = [:]
    /// Cells per side. Marks are drawn 16-20 pt tall, so a cell lands near 1.2 pt: fine enough to
    /// keep a mark recognisable, coarse enough to read as pixel art.
    static let gridSize = 14

    static func sprite(for agent: IslandAgentIdentity) -> IslandPixelSprite {
        let key = "\(agent.harness)|\(agent.color ?? "")|\(agent.name.prefix(1))"
        if let hit = cache[key] { return hit }
        let built = buildAgentSprite(agent: agent)
        cache[key] = built
        return built
    }

    /// Sarto's app icon as pixel art: a dark tile whose dot matrix grows and brightens toward the
    /// lower right, closing into a solid quarter, as on the real icon.
    static let appSprite: IslandPixelSprite = {
        let n = gridSize
        var grid = Array(repeating: Array(repeating: -1.0, count: n), count: n)
        let inner = Double(n - 3)
        for gy in stride(from: 1, to: n - 1, by: 2) {
            for gx in stride(from: 1, to: n - 1, by: 2) {
                let u = Double(gx - 1) / inner
                let v = Double(gy - 1) / inner
                let reach = (u + v) / 2
                guard reach > 0.30, !(u > 0.9 && v < 0.12) else { continue }
                let t = min(1, max(0, (reach - 0.30) / 0.62))
                grid[gy][gx] = t
                let arc = (1 - u) * (1 - u) + (1 - v) * (1 - v)
                if arc < 0.45 {
                    for (dx, dy) in [(1, 0), (0, 1), (1, 1)] where gx + dx < n - 1 && gy + dy < n - 1 {
                        grid[gy + dy][gx + dx] = max(grid[gy + dy][gx + dx], t)
                    }
                }
            }
        }
        var cells: [IslandPixelCell] = []
        for gy in 0..<n {
            for gx in 0..<n {
                if (gx == 0 || gx == n - 1) && (gy == 0 || gy == n - 1) { continue }
                let edge = gx == 0 || gy == 0 || gx == n - 1 || gy == n - 1
                let t = grid[gy][gx]
                if t >= 0 {
                    cells.append(IslandPixelCell(gx: gx, gy: gy, r: 0.88 - 0.64 * t, g: 0.94 - 0.42 * t, b: 1.0 - 0.03 * t))
                } else if edge {
                    cells.append(IslandPixelCell(gx: gx, gy: gy, r: 0.16, g: 0.24, b: 0.38))
                } else {
                    let shade = Double(gx + gy) / Double(2 * n)
                    cells.append(IslandPixelCell(gx: gx, gy: gy, r: 0.06 + 0.02 * shade, g: 0.09 + 0.03 * shade, b: 0.16 + 0.06 * shade))
                }
            }
        }
        let lit = cells.indices.filter { cells[$0].luminance > 0.4 }
        return IslandPixelSprite.make(
            gridSize: n,
            cells: cells,
            palette: [Color(hex: 0x86C5FF), Color(hex: 0x3B82F6), Color.white],
            launchIndices: lit,
            includeRowPaths: true
        )
    }()

    private static func buildAgentSprite(agent: IslandAgentIdentity) -> IslandPixelSprite {
        let cells: [IslandPixelCell]
        if agent.harness == "antigravity" || agent.id == "antigravity" {
            cells = pixelize(colors: 5, liftDark: false, draw: drawAntigravity)
        } else if let image = IslandMarkImageCache.image(for: agent.harness) {
            cells = pixelize(colors: 4, liftDark: true) { ctx, side in
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
                let pad = side * 0.04
                image.draw(
                    in: NSRect(x: pad, y: pad, width: side - 2 * pad, height: side - 2 * pad),
                    from: .zero,
                    operation: .sourceOver,
                    fraction: 1
                )
                NSGraphicsContext.restoreGraphicsState()
            }
        } else {
            cells = []
        }
        guard !cells.isEmpty else { return fallbackSprite(agent: agent) }

        var palette: [Color] = []
        var seen: [IslandPixelCell] = []
        for cell in cells where cell.saturation > 0.18 || cell.luminance > 0.55 {
            if !seen.contains(where: { $0.distance(to: cell) < 0.05 }) && seen.count < 6 {
                seen.append(cell)
                palette.append(cell.color)
            }
        }
        if palette.isEmpty {
            palette = [agentDot(agent) ?? IslandTheme.prismCobalt, IslandTheme.prismIris]
        }
        let n = gridSize
        let leftHalf = cells.indices.filter { cells[$0].gx < n / 2 }
        return IslandPixelSprite.make(
            gridSize: n,
            cells: cells,
            palette: palette,
            launchIndices: leftHalf.isEmpty ? Array(cells.indices) : leftHalf
        )
    }

    /// Draws a mark at 8x the grid, keeps each cell at least 42% covered, and snaps the cells to at
    /// most `colors` shared colors, so edges stay crisp instead of averaging into grey. A dark,
    /// colorless mark (a black logo) is drawn light, since the island is black.
    private static func pixelize(
        colors k: Int,
        liftDark: Bool,
        draw: (CGContext, CGFloat) -> Void
    ) -> [IslandPixelCell] {
        let n = gridSize
        let ss = 8
        let px = n * ss
        var buffer = [UInt8](repeating: 0, count: px * px * 4)
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: &buffer,
                  width: px,
                  height: px,
                  bitsPerComponent: 8,
                  bytesPerRow: px * 4,
                  space: space,
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              )
        else { return [] }
        ctx.interpolationQuality = .high
        draw(ctx, CGFloat(px))

        var raw: [IslandPixelCell] = []
        for gy in 0..<n {
            for gx in 0..<n {
                var a = 0.0, r = 0.0, g = 0.0, b = 0.0
                for sy in 0..<ss {
                    let row = px - 1 - (gy * ss + sy)
                    for sx in 0..<ss {
                        let o = (row * px + gx * ss + sx) * 4
                        a += Double(buffer[o + 3]) / 255
                        r += Double(buffer[o]) / 255
                        g += Double(buffer[o + 1]) / 255
                        b += Double(buffer[o + 2]) / 255
                    }
                }
                guard a / Double(ss * ss) >= 0.42 else { continue }
                raw.append(IslandPixelCell(gx: gx, gy: gy, r: min(1, r / a), g: min(1, g / a), b: min(1, b / a)))
            }
        }
        guard !raw.isEmpty else { return [] }

        var centres: [IslandPixelCell] = []
        for cell in raw.sorted(by: { $0.luminance < $1.luminance }) where centres.count < k {
            if !centres.contains(where: { $0.distance(to: cell) < 0.04 }) { centres.append(cell) }
        }
        for _ in 0..<8 {
            var sums = Array(repeating: (r: 0.0, g: 0.0, b: 0.0, n: 0.0), count: centres.count)
            for cell in raw {
                let i = nearest(cell, in: centres)
                sums[i].r += cell.r
                sums[i].g += cell.g
                sums[i].b += cell.b
                sums[i].n += 1
            }
            for i in centres.indices where sums[i].n > 0 {
                centres[i] = IslandPixelCell(gx: 0, gy: 0, r: sums[i].r / sums[i].n, g: sums[i].g / sums[i].n, b: sums[i].b / sums[i].n)
            }
        }
        return raw.map { cell in
            var c = centres[nearest(cell, in: centres)]
            if liftDark && c.luminance < 0.2 && c.saturation < 0.15 {
                c = IslandPixelCell(gx: 0, gy: 0, r: 0.90, g: 0.90, b: 0.93)
            }
            return IslandPixelCell(gx: cell.gx, gy: cell.gy, r: c.r, g: c.g, b: c.b)
        }
    }

    private static func nearest(_ cell: IslandPixelCell, in centres: [IslandPixelCell]) -> Int {
        var best = 0
        var bestDistance = Double.infinity
        for (i, centre) in centres.enumerated() {
            let d = centre.distance(to: cell)
            if d < bestDistance {
                bestDistance = d
                best = i
            }
        }
        return best
    }

    private static func drawAntigravity(_ ctx: CGContext, _ side: CGFloat) {
        let path = AntigravitySwooshPath().path(in: CGRect(x: 0, y: 0, width: side, height: side))
        ctx.saveGState()
        ctx.addPath(path.cgPath)
        ctx.clip()
        let hexes: [Int] = [0x34A853, 0x4285F4, 0x9B72CB, 0xEA4335, 0xFBBC05]
        let colors: [CGColor] = hexes.map { hex in
            let r = CGFloat((hex >> 16) & 0xFF) / 255.0
            let g = CGFloat((hex >> 8) & 0xFF) / 255.0
            let b = CGFloat(hex & 0xFF) / 255.0
            return CGColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
        }
        if let space = CGColorSpace(name: CGColorSpace.sRGB),
           let gradient = CGGradient(colorsSpace: space, colors: colors as CFArray, locations: [0, 0.28, 0.54, 0.78, 1])
        {
            ctx.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: side, y: side), options: [])
        }
        ctx.restoreGState()
    }

    private static func agentDot(_ agent: IslandAgentIdentity) -> Color? {
        agent.color.flatMap { IslandAssets.agentDotHex[$0] }.map { Color(hex: $0) }
    }

    /// A rounded tile in the agent's color carrying its initial, for a harness with no mark.
    private static func fallbackSprite(agent: IslandAgentIdentity) -> IslandPixelSprite {
        let n = gridSize
        let hex = agent.color.flatMap { IslandAssets.agentDotHex[$0] } ?? 0x4C8DF6
        let base = IslandPixelCell(
            gx: 0,
            gy: 0,
            r: Double((hex >> 16) & 0xFF) / 255,
            g: Double((hex >> 8) & 0xFF) / 255,
            b: Double(hex & 0xFF) / 255
        )
        let letter = pixelize(colors: 1, liftDark: false) { ctx, side in
            let text = String(agent.name.prefix(1)).uppercased() as NSString
            let font = NSFont.systemFont(ofSize: side * 0.62, weight: .heavy)
            let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.white]
            let size = text.size(withAttributes: attributes)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
            text.draw(at: NSPoint(x: (side - size.width) / 2, y: (side - size.height) / 2), withAttributes: attributes)
            NSGraphicsContext.restoreGraphicsState()
        }
        // Text lands upside down in this unflipped context, unlike an image: turn its rows over.
        let glyph = Set(letter.map { (n - 1 - $0.gy) * n + $0.gx })
        var cells: [IslandPixelCell] = []
        for gy in 1..<(n - 1) {
            for gx in 1..<(n - 1) {
                let corner = (gx == 1 || gx == n - 2) && (gy == 1 || gy == n - 2)
                if corner { continue }
                if glyph.contains(gy * n + gx) {
                    cells.append(IslandPixelCell(gx: gx, gy: gy, r: 0.97, g: 0.97, b: 0.99))
                } else {
                    let edge = gx == 1 || gx == n - 2 || gy == 1 || gy == n - 2
                    let k = edge ? 1.0 : 0.62
                    cells.append(IslandPixelCell(gx: gx, gy: gy, r: base.r * k, g: base.g * k, b: base.b * k))
                }
            }
        }
        let launch = cells.indices.filter { cells[$0].gx < n / 2 }
        return IslandPixelSprite.make(
            gridSize: n,
            cells: cells,
            palette: [base.color, IslandTheme.prismCobalt, IslandTheme.prismIris],
            launchIndices: launch.isEmpty ? Array(cells.indices) : launch
        )
    }
}
