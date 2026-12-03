import CoreGraphics
import Foundation
import PrismDesign
import SwiftUI

/// The colors of one agent's tuning looks, taken from `game-sprites.json`: the agent's palette
/// roles for its effects and the shared `tuning` palette for gold and ash.
struct TuningLook {
    let fx: SpriteRGBA
    let light: SpriteRGBA
    let deep: SpriteRGBA
    let white: SpriteRGBA
    let gold: SpriteRGBA
    let goldLight: SpriteRGBA
    let ash: SpriteRGBA
    let rainbow: [SpriteRGBA]
    let palette: [String: SpriteRGBA]

    init(style: TuningAgentStyle, atlas: GameSpriteAtlas) {
        let pal = atlas.palette(style.id)
        let shared = atlas.palette("tuning")
        let white = pal["W"] ?? shared["W"] ?? SpriteRGBA(r: 255, g: 255, b: 255)
        let fx = pal[style.fxRole] ?? white
        let light = pal[style.lightRole] ?? white
        self.fx = fx
        self.light = light
        self.deep = pal[style.deepRole] ?? fx
        self.white = white
        self.gold = shared["G"] ?? light
        self.goldLight = shared["g"] ?? light
        self.ash = shared["a"] ?? self.deep
        self.rainbow = style.rainbow ? ["R", "Y", "G", "b"].compactMap { pal[$0] } : []
        self.palette = pal
    }

    func rgba(_ tone: TuningTone) -> SpriteRGBA {
        switch tone {
        case .fx: return fx
        case .light: return light
        case .deep: return deep
        case .white: return white
        case .gold: return gold
        case .goldLight: return goldLight
        case .ash: return ash
        case .rainbow(let i): return rainbow.isEmpty ? fx : rainbow[((i % rainbow.count) + rainbow.count) % rainbow.count]
        case .role(let role): return palette[role] ?? light
        }
    }

    /// The ring color: Antigravity's blue, everyone else's effect color.
    var ringTone: TuningTone { rainbow.isEmpty ? .fx : .rainbow(3) }
}

/// Caches resolved `TuningLook` values per `(atlas, agentId)` so 24–60 fps arena and stage frames
/// avoid re-copying palette dictionaries and rainbow arrays every tick.
private final class TuningLookCache: @unchecked Sendable {
    static let shared = TuningLookCache()

    private struct Key: Hashable {
        let atlasID: ObjectIdentifier
        let styleID: String
    }

    private let lock = NSLock()
    private var cache: [Key: TuningLook] = [:]

    func look(for style: TuningAgentStyle, atlas: GameSpriteAtlas) -> TuningLook {
        let key = Key(atlasID: ObjectIdentifier(atlas), styleID: style.id)
        if let hit = lock.withLock({ cache[key] }) { return hit }
        let resolved = TuningLook(style: style, atlas: atlas)
        lock.withLock {
            if cache.count >= 64 { cache.removeAll(keepingCapacity: true) }
            cache[key] = resolved
        }
        return resolved
    }
}

/// Sprites recolored to one flat color, for outlines and afterimages, baked once per color.
final class TuningSpriteTints: @unchecked Sendable {
    static let shared = TuningSpriteTints()

    private struct Key: Hashable {
        let sprite: String
        let tint: SpriteRGBA
    }

    private let lock = NSLock()
    private var cache: [Key: BakedSprite] = [:]

    func tinted(_ base: BakedSprite, key: String, tint: SpriteRGBA) -> BakedSprite? {
        let cacheKey = Key(sprite: key, tint: tint)
        if let hit = lock.withLock({ cache[cacheKey] }) { return hit }
        let w = base.width
        let h = base.height
        let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        let rect = CGRect(x: 0, y: 0, width: w, height: h)
        ctx.interpolationQuality = .none
        ctx.draw(base.image, in: rect)
        ctx.setBlendMode(.sourceIn)
        ctx.setFillColor(
            red: CGFloat(tint.r) / 255, green: CGFloat(tint.g) / 255, blue: CGFloat(tint.b) / 255, alpha: 1
        )
        ctx.fill(rect)
        guard let image = ctx.makeImage() else { return nil }
        let baked = BakedSprite(image: image, width: w, height: h)
        lock.withLock {
            if cache.count >= 512 { cache.removeAll(keepingCapacity: true) }
            cache[cacheKey] = baked
        }
        return baked
    }
}

/// Draws in a pixel stage's own coordinates, one virtual pixel at a time, as the prototype's
/// canvas primitives do.
struct TuningPixelPainter {
    let context: GraphicsContext
    let originX: CGFloat
    let originY: CGFloat
    let px: CGFloat
    let atlas: GameSpriteAtlas
    let look: TuningLook
    /// Multiplies every alpha, so the battle arena can draw the aura quieter.
    var alphaScale: Double = 1

    func color(_ tone: TuningTone, _ alpha: Double) -> Color {
        look.rgba(tone).swiftUIColor.opacity(min(1, alpha) * alphaScale)
    }

    private func cell(_ x: Int, _ y: Int, _ w: Int = 1, _ h: Int = 1) -> CGRect {
        CGRect(
            x: originX + CGFloat(x) * px, y: originY + CGFloat(y) * px,
            width: CGFloat(w) * px, height: CGFloat(h) * px
        )
    }

    /// `Math.round`: halves round up, as the prototype's pixels do.
    static func round(_ v: Double) -> Int {
        Int((v + 0.5).rounded(.down))
    }

    func dot(_ x: Double, _ y: Double, _ tone: TuningTone, _ alpha: Double = 1, size: Int = 1) {
        guard alpha > 0 else { return }
        context.fill(Path(cell(Self.round(x), Self.round(y), size, size)), with: .color(color(tone, alpha)))
    }

    func rect(_ x: Double, _ y: Double, _ w: Double, _ h: Double, _ tone: TuningTone, _ alpha: Double = 1) {
        guard alpha > 0, w > 0, h > 0 else { return }
        context.fill(
            Path(cell(Self.round(x), Self.round(y), Self.round(w), Self.round(h))),
            with: .color(color(tone, alpha))
        )
    }

    func rect(_ x: Double, _ y: Double, _ w: Double, _ h: Double, fill: Color) {
        guard w > 0, h > 0 else { return }
        context.fill(Path(cell(Self.round(x), Self.round(y), Self.round(w), Self.round(h))), with: .color(fill))
    }

    func line(_ x0: Double, _ y0: Double, _ x1: Double, _ y1: Double, _ tone: TuningTone, _ alpha: Double = 1) {
        guard alpha > 0 else { return }
        var x = Self.round(x0)
        var y = Self.round(y0)
        let ex = Self.round(x1)
        let ey = Self.round(y1)
        let dx = abs(ex - x)
        let dy = abs(ey - y)
        let sx = x < ex ? 1 : -1
        let sy = y < ey ? 1 : -1
        var err = dx - dy
        let path = CGMutablePath()
        for _ in 0..<400 {
            path.addRect(cell(x, y))
            if x == ex && y == ey { break }
            let e2 = err * 2
            if e2 > -dy {
                err -= dy
                x += sx
            }
            if e2 < dx {
                err += dx
                y += sy
            }
        }
        context.fill(Path(path), with: .color(color(tone, alpha)))
    }

    func arc(
        _ cx: Double, _ cy: Double, _ r: Double, _ a0: Double, _ a1: Double, _ sy: Double,
        _ tone: TuningTone, _ alpha: Double = 1, dash: Int = 0
    ) {
        guard alpha > 0, r > 0 else { return }
        let steps = max(10, Int((abs(a1 - a0) * max(2, r) * 1.6).rounded(.up)))
        let path = CGMutablePath()
        var lastX = Int.min
        var lastY = Int.min
        for i in 0...steps {
            if dash > 0 && (i / dash) % 2 == 1 { continue }
            let a = a0 + (a1 - a0) * (Double(i) / Double(steps))
            let ix = Self.round(cx + cos(a) * r)
            let iy = Self.round(cy + sin(a) * r * sy)
            if ix == lastX && iy == lastY { continue }
            lastX = ix
            lastY = iy
            path.addRect(cell(ix, iy))
        }
        context.fill(Path(path), with: .color(color(tone, alpha)))
    }

    func ring(_ cx: Double, _ cy: Double, _ r: Double, _ sy: Double, _ tone: TuningTone, _ alpha: Double = 1, dash: Int = 0) {
        arc(cx, cy, r, 0, .pi * 2, sy, tone, alpha, dash: dash)
    }

    func square(_ cx: Double, _ cy: Double, _ r: Double, _ tone: TuningTone, _ alpha: Double = 1) {
        guard alpha > 0 else { return }
        let x = Self.round(cx - r)
        let y = Self.round(cy - r)
        let w = max(1, Self.round(r * 2))
        let path = CGMutablePath()
        path.addRect(cell(x, y, w, 1))
        path.addRect(cell(x, y + w, w + 1, 1))
        path.addRect(cell(x, y, 1, w))
        path.addRect(cell(x + w, y, 1, w))
        context.fill(Path(path), with: .color(color(tone, alpha)))
    }

    func diamond(_ cx: Double, _ cy: Double, _ r: Double, _ tone: TuningTone, _ alpha: Double = 1) {
        line(cx, cy - r, cx + r, cy, tone, alpha)
        line(cx + r, cy, cx, cy + r, tone, alpha)
        line(cx, cy + r, cx - r, cy, tone, alpha)
        line(cx - r, cy, cx, cy - r, tone, alpha)
    }

    /// The 7 x 4 gold crown of +15 and up.
    func crown(_ cx: Double, _ topY: Double, _ alpha: Double = 1) {
        let shape = ["#.#.#.#", "#######", "#######", ".#####."]
        let left = Self.round(cx - 3)
        let top = Self.round(topY)
        let rim = CGMutablePath()
        let body = CGMutablePath()
        for (y, row) in shape.enumerated() {
            for (x, ch) in row.enumerated() where ch == "#" {
                (y == 0 ? rim : body).addRect(cell(left + x, top + y))
            }
        }
        context.fill(Path(rim), with: .color(color(.goldLight, alpha)))
        context.fill(Path(body), with: .color(color(.gold, alpha)))
    }

    /// Draws the atlas sprite `key` with its top-left corner at `(x, y)`, optionally recolored.
    func sprite(_ key: String, _ x: Double, _ y: Double, scale: Int = 1, alpha: Double = 1, tint: TuningTone? = nil) {
        guard alpha > 0, let base = atlas.sprite(key) else { return }
        let image: BakedSprite
        if let tint {
            guard let tinted = TuningSpriteTints.shared.tinted(base, key: key, tint: look.rgba(tint)) else { return }
            image = tinted
        } else {
            image = base
        }
        let rect = cell(Self.round(x), Self.round(y), image.width * scale, image.height * scale)
        let a = min(1, alpha) * alphaScale
        if a < 0.999 {
            var faded = context
            faded.opacity = a
            faded.draw(image.swiftUIImage, in: rect)
        } else {
            context.draw(image.swiftUIImage, in: rect)
        }
    }

    /// A 1 px outline: the recolored sprite at the four neighboring offsets, looking up the tinted
    /// sprite once per call instead of locking the cache four times.
    func outline(_ key: String, _ x: Double, _ y: Double, scale: Int = 1, tint: TuningTone, alpha: Double) {
        guard alpha > 0, let base = atlas.sprite(key),
              let tinted = TuningSpriteTints.shared.tinted(base, key: key, tint: look.rgba(tint))
        else { return }
        let a = min(1, alpha) * alphaScale
        let drawTarget: (GraphicsContext) -> Void = { ctx in
            for (ox, oy) in [(-1.0, 0.0), (1.0, 0.0), (0.0, -1.0), (0.0, 1.0)] {
                let rect = cell(Self.round(x + ox), Self.round(y + oy), tinted.width * scale, tinted.height * scale)
                ctx.draw(tinted.swiftUIImage, in: rect)
            }
        }
        if a < 0.999 {
            var faded = context
            faded.opacity = a
            drawTarget(faded)
        } else {
            drawTarget(context)
        }
    }

    func fillPath(_ path: CGPath, _ tone: TuningTone, _ alpha: Double = 1) {
        guard alpha > 0, !path.isEmpty else { return }
        context.fill(Path(path), with: .color(color(tone, alpha)))
    }

    func fillPath(_ path: CGPath, fill: Color) {
        guard !path.isEmpty else { return }
        context.fill(Path(path), with: .color(fill))
    }

    func rectInGrid(_ x: Int, _ y: Int, _ w: Int = 1, _ h: Int = 1) -> CGRect {
        cell(x, y, w, h)
    }

    func spriteSize(_ key: String) -> (w: Double, h: Double) {
        guard let s = atlas.sprite(key) else { return (0, 0) }
        return (Double(s.width), Double(s.height))
    }

    // MARK: Pixel text

    /// 3 x 5 bitmap font, so callouts stay crisp at any scale; M, N, W and the star are wider.
    static let glyphs: [Character: [String]] = [
        "A": [".#.", "#.#", "###", "#.#", "#.#"], "B": ["##.", "#.#", "##.", "#.#", "##."],
        "C": [".##", "#..", "#..", "#..", ".##"], "D": ["##.", "#.#", "#.#", "#.#", "##."],
        "E": ["###", "#..", "##.", "#..", "###"], "F": ["###", "#..", "##.", "#..", "#.."],
        "G": [".##", "#..", "#.#", "#.#", ".##"], "H": ["#.#", "#.#", "###", "#.#", "#.#"],
        "I": ["###", ".#.", ".#.", ".#.", "###"], "J": ["..#", "..#", "..#", "#.#", ".#."],
        "K": ["#.#", "#.#", "##.", "#.#", "#.#"], "L": ["#..", "#..", "#..", "#..", "###"],
        "M": ["#...#", "##.##", "#.#.#", "#...#", "#...#"], "N": ["#..#", "##.#", "#.##", "#..#", "#..#"],
        "O": [".#.", "#.#", "#.#", "#.#", ".#."], "P": ["##.", "#.#", "##.", "#..", "#.."],
        "Q": [".#.", "#.#", "#.#", "##.", ".##"], "R": ["##.", "#.#", "##.", "#.#", "#.#"],
        "S": [".##", "#..", ".#.", "..#", "##."], "T": ["###", ".#.", ".#.", ".#.", ".#."],
        "U": ["#.#", "#.#", "#.#", "#.#", "###"], "V": ["#.#", "#.#", "#.#", "#.#", ".#."],
        "W": ["#...#", "#...#", "#.#.#", "##.##", "#...#"], "X": ["#.#", "#.#", ".#.", "#.#", "#.#"],
        "Y": ["#.#", "#.#", ".#.", ".#.", ".#."], "Z": ["###", "..#", ".#.", "#..", "###"],
        "0": ["###", "#.#", "#.#", "#.#", "###"], "1": [".#.", "##.", ".#.", ".#.", "###"],
        "2": ["##.", "..#", ".#.", "#..", "###"], "3": ["##.", "..#", ".#.", "..#", "##."],
        "4": ["#.#", "#.#", "###", "..#", "..#"], "5": ["###", "#..", "##.", "..#", "##."],
        "6": [".##", "#..", "###", "#.#", "###"], "7": ["###", "..#", ".#.", ".#.", ".#."],
        "8": ["###", "#.#", "###", "#.#", "###"], "9": ["###", "#.#", "###", "..#", "##."],
        "!": ["#", "#", "#", ".", "#"], "+": ["...", ".#.", "###", ".#.", "..."],
        "-": ["...", "...", "###", "...", "..."], ".": [".", ".", ".", ".", "#"],
        " ": ["..", "..", "..", "..", ".."], "*": ["..#..", ".###.", "#####", ".###.", "#...#"],
    ]

    private static func glyph(_ ch: Character) -> [String] {
        glyphs[ch] ?? glyphs[" "] ?? []
    }

    static func textWidth(_ text: String) -> Double {
        var w = 0
        for ch in text { w += (glyph(ch).first?.count ?? 2) + 1 }
        return Double(max(0, w - 1))
    }

    /// Pixel text with a 1 px drop shadow in `shadow`.
    func text(_ text: String, _ x: Double, _ y: Double, _ tone: TuningTone, _ alpha: Double, shadow: Color) {
        guard alpha > 0 else { return }
        let left = Self.round(x)
        let top = Self.round(y)
        let body = CGMutablePath()
        let drop = CGMutablePath()
        var cx = 0
        for ch in text {
            let rows = Self.glyph(ch)
            for (gy, row) in rows.enumerated() {
                for (gx, v) in row.enumerated() where v == "#" {
                    drop.addRect(cell(left + cx + gx + 1, top + gy + 1))
                    body.addRect(cell(left + cx + gx, top + gy))
                }
            }
            cx += (rows.first?.count ?? 2) + 1
        }
        let a = min(1, alpha) * alphaScale
        context.fill(Path(drop), with: .color(shadow.opacity(a)))
        context.fill(Path(body), with: .color(color(tone, alpha)))
    }
}

/// Draws the tuning duel, and the idle aura the battle arena borrows from it.
enum TuningStageRenderer {
    private typealias S = TuningStageScene

    // MARK: - Idle aura (shared with the battle arena)

    /// Where and how large an agent's idle aura is drawn.
    struct AuraFrame {
        var ax: Double
        var ay: Double
        /// The floor line the ground glow and gold points sit on.
        var floorY: Double
        var spriteHeight: Double
        /// Multiplies every radius, for the compact arena.
        var scale: Double = 1
        /// The crown's top never goes above this.
        var crownMinTop: Double = -.infinity
    }

    /// The tier's aura, which replaces the aura of the tier below instead of stacking on it.
    static func drawAura(
        _ p: TuningPixelPainter, tier: Int, frame f: AuraFrame, t: Double, spin: Double, showCrown: Bool
    ) {
        let ti = TuningVFX.clampedTier(tier)
        let m = TuningVFX.major(ofTier: ti)
        let s = f.scale
        let ring = p.look.ringTone
        let ax = f.ax
        let ay = f.ay
        if ti == 2 || ti == 3 {
            // +5 / +7: a soft ground glow under the agent.
            p.ring(ax, f.floorY, 10 * s, 0.22, .fx, 0.35)
        }
        if ti == 3 {
            // +7 Dust Trail: drifting dust motes lifting off the floor underfoot.
            for k in 0..<3 {
                let phase = (t * (1.1 + Double(k) * 0.25) * spin + Double(k) * 0.37).truncatingRemainder(dividingBy: 1)
                let spread = (Double(k) - 1) * 5.5 * s - phase * 4 * s
                let rise = phase * 5.5 * s
                let alpha = sin(phase * .pi) * 0.72
                let tone: TuningTone = k == 1 ? .light : .fx
                p.dot(ax + spread, f.floorY - rise, tone, alpha)
            }
        }
        if m == 1 {
            p.ring(ax, ay, (12 + sin(t * 4)) * s, 0.9, ring, 0.6)
        }
        if m == 2 || m == 3 {
            p.arc(ax, ay, 12 * s, t * 2 * spin, t * 2 * spin + .pi * 2, 0.9, ring, 0.6, dash: 3)
            p.arc(ax, ay, 16 * s, -t * 2.4 * spin, -t * 2.4 * spin + .pi * 2, 0.85, .light, 0.45, dash: 4)
            let half = (12 * s).rounded()
            p.rect(ax - half, f.floorY, half * 2, 1, .fx, 0.35 + sin(t * 6) * 0.15)
        }
        if m == 3 {
            // Overload: white-hot zigzag sparks hopping around the ring.
            for a in 0..<3 {
                let ang = (t * 9 * spin).rounded(.down) * 0.9 + Double(a) * 2.1
                let x1 = ax + cos(ang) * 15 * s, y1 = ay + sin(ang) * 13 * s
                let xm = ax + cos(ang + 0.3) * 19 * s, ym = ay + sin(ang + 0.3) * 15 * s
                let x2 = ax + cos(ang + 0.6) * 16 * s, y2 = ay + sin(ang + 0.6) * 14 * s
                p.line(x1, y1, xm, ym, a == 0 ? .white : .light, 0.9)
                p.line(xm, ym, x2, y2, .light, 0.8)
            }
        }
        if m >= 4 {
            p.ring(ax, ay, (13 + sin(t * 3) * 0.6) * s, 0.9, ring, 0.55)
            p.ring(ax, f.floorY, 16 * s, 0.25, .fx, 0.7)
            let floorDots = CGMutablePath()
            for k in 0..<4 {
                let a = Double(k) * .pi / 2 + t
                floorDots.addRect(p.rectInGrid(
                    TuningPixelPainter.round(ax + cos(a) * 16 * s),
                    TuningPixelPainter.round(f.floorY + sin(a) * 4 * s)
                ))
            }
            p.fillPath(floorDots, .gold, 0.9)
            if showCrown {
                let top = max(f.crownMinTop, Double(TuningPixelPainter.round(ay - f.spriteHeight / 2 - 6)))
                p.crown(ax, top)
            }
        }
        if m >= 5 {
            let tilt = 0.38
            let a0 = t * 1.6 * spin
            p.arc(ax, ay, 21 * s, a0, a0 + 2.6, tilt, .light, 0.85)
            p.arc(ax, ay, 21 * s, a0 + .pi, a0 + .pi + 2.6, tilt, p.look.rainbow.isEmpty ? .fx : .rainbow(0), 0.85)
        }
        if m >= 6 {
            // +20 halo: 8 twinkling points on a slow outer circle.
            for k in 0..<8 {
                let a = Double(k) * .pi / 4 + t * 0.5 * spin
                let twinkle = 0.4 + 0.6 * abs(sin(t * 3 + Double(k)))
                let tone: TuningTone = k % 2 == 1 ? .goldLight : (p.look.rainbow.isEmpty ? .light : .rainbow(k))
                p.dot(ax + cos(a) * 25 * s, ay + sin(a) * 17 * s, tone, twinkle)
            }
        }
    }

    /// The tier's orbiting elements.
    static func drawOrbs(_ p: TuningPixelPainter, agentId: String, tier: Int, frame f: AuraFrame, t: Double, spin: Double) {
        let ti = TuningVFX.clampedTier(tier)
        let n = TuningVFX.orbCounts[ti]
        guard n > 0 else { return }
        let m = TuningVFX.major(ofTier: ti)
        let speed = (2 + Double(m) * 0.35) * spin
        let rx = (17 + (m >= 5 ? 4 : m >= 4 ? 2 : 0)) * f.scale
        let ry = (9 + (m >= 5 ? 3 : 0)) * f.scale
        for k in 0..<n {
            let ang = t * speed + Double(k) * .pi * 2 / Double(n)
            let ox = Double(TuningPixelPainter.round(f.ax + cos(ang) * rx))
            let oy = Double(TuningPixelPainter.round(f.ay + sin(ang) * ry))
            drawOrb(p, agentId: agentId, index: k, x: ox, y: oy)
        }
    }

    private static func drawOrb(_ p: TuningPixelPainter, agentId: String, index k: Int, x ox: Double, y oy: Double) {
        switch agentId {
        case "claude-code": p.sprite("shot:cube", ox - 2, oy - 2)
        case "codex": p.sprite(k % 2 == 1 ? "shot:under" : "shot:prompt", ox - 2, oy - 2)
        case "deepseek": p.sprite("shot:drop", ox - 3, oy - 3)
        case "pi": p.sprite("shot:cell", ox - 2, oy - 2)
        case "goose": p.sprite("shot:feather", ox - 3, oy - 2)
        case "antigravity": p.dot(ox - 1, oy - 1, .rainbow(k), 1, size: 2)
        case "opencode": p.square(ox, oy, 2, .fx, 0.95)
        case "qwen":
            p.line(ox - 2, oy, ox + 2, oy, .light, 0.95)
            p.line(ox, oy - 2, ox, oy + 2, .fx, 0.95)
        case "cline":
            p.dot(ox - 1, oy, .fx)
            p.dot(ox, oy, .white)
            p.dot(ox + 1, oy, .fx)
        default: break
        }
    }

    /// The tier's outline alpha before the charge and +20 shimmer are added.
    static func outlineAlpha(tier: Int, t: Double, charging: Double) -> Double {
        let ti = TuningVFX.clampedTier(tier)
        let shimmer = TuningVFX.major(ofTier: ti) >= 6 ? 0.35 + 0.35 * max(0, sin(t * 2.1)) : 0
        return min(1, (ti >= 4 ? 0.45 : 0.3) + shimmer + charging * 0.5)
    }

    /// The battle arena's version of the aura around its agent at home: smaller radii, softer
    /// spin, plus high-tier afterimages (`+18`/`+20`) right behind the sprite outline.
    static func drawArenaAura(
        context: GraphicsContext,
        atlas: GameSpriteAtlas,
        agentId: String,
        tier: Int,
        spriteKey: String,
        topLeft: CGPoint,
        groundY: CGFloat,
        offset: CGPoint,
        px: CGFloat,
        t: Double,
        crownMinTop: Double = 0,
        layer: ArenaAuraLayer
    ) {
        guard tier > 0, let style = TuningVFX.styles[agentId], let sprite = atlas.sprite(spriteKey) else { return }
        let painter = TuningPixelPainter(
            context: context, originX: offset.x, originY: offset.y, px: px, atlas: atlas,
            look: TuningLookCache.shared.look(for: style, atlas: atlas), alphaScale: 0.88
        )
        let w = Double(sprite.width)
        let h = Double(sprite.height)
        switch layer {
        case .behind:
            let ax = Double(topLeft.x) + w / 2
            let ay = Double(topLeft.y) + h / 2
            let frame = AuraFrame(
                ax: ax, ay: ay, floorY: min(Double(groundY) - 1, ay + h / 2 + 6), spriteHeight: h,
                scale: 0.85, crownMinTop: crownMinTop
            )
            drawAura(painter, tier: tier, frame: frame, t: t, spin: 0.6, showCrown: true)
            drawOrbs(painter, agentId: agentId, tier: tier, frame: frame, t: t, spin: 0.6)
        case .outline:
            let ti = TuningVFX.clampedTier(tier)
            if TuningVFX.major(ofTier: ti) >= 5 {
                painter.sprite(spriteKey, Double(topLeft.x) - 4, Double(topLeft.y), alpha: 0.3, tint: .deep)
                painter.sprite(spriteKey, Double(topLeft.x) - 2, Double(topLeft.y), alpha: 0.4, tint: .light)
            }
            painter.outline(
                spriteKey, Double(topLeft.x), Double(topLeft.y), tint: .fx,
                alpha: outlineAlpha(tier: tier, t: t, charging: 0)
            )
        }
    }

    /// Draws the agent's 5 × 5 master emblem on the battle arena floor under the agent.
    static func drawArenaEmblem(
        context: GraphicsContext,
        atlas: GameSpriteAtlas,
        agentId: String,
        centerX: CGFloat,
        groundY: CGFloat,
        offset: CGPoint,
        px: CGFloat
    ) {
        guard let style = TuningVFX.styles[agentId] else { return }
        let painter = TuningPixelPainter(
            context: context, originX: offset.x, originY: offset.y, px: px, atlas: atlas,
            look: TuningLookCache.shared.look(for: style, atlas: atlas), alphaScale: 0.9
        )
        drawEmblem(painter, style: style, cx: Double(centerX), top: Double(groundY) + 0.5)
    }

    /// Draws an active tuning-scaled attack or finisher on the battle arena (Dynamic Island and right rail).
    static func drawArenaAttack(
        context: GraphicsContext,
        atlas: GameSpriteAtlas,
        cast: GameArenaScene.TuningArenaCast,
        spriteKey: String,
        agentCenter: CGPoint,
        targetCenter: CGPoint,
        groundY: CGFloat,
        stageWidth: CGFloat,
        offset: CGPoint,
        px: CGFloat,
        t: Double
    ) {
        guard let style = TuningVFX.styles[cast.agentId] else { return }
        let painter = TuningPixelPainter(
            context: context, originX: offset.x, originY: offset.y, px: px, atlas: atlas,
            look: TuningLookCache.shared.look(for: style, atlas: atlas)
        )
        let ax = Double(agentCenter.x)
        let ay = Double(agentCenter.y)
        if cast.isWinding {
            let k = cast.windup > 0 ? max(0, min(1, cast.age / cast.windup)) : 1
            let tone: TuningTone = style.rainbow ? .rainbow(Int((k * 8).rounded(.down))) : .light
            painter.ring(ax, ay, 14 - k * 8, 0.85, tone, 0.4 + k * 0.5, dash: 2)
            return
        }
        let resolvedKey = atlas.sprite(spriteKey) != nil ? spriteKey : cast.agentId
        let (sw, sh) = painter.spriteSize(resolvedKey)
        let attackCtx = AttackContext(
            p: painter,
            agentId: cast.agentId,
            hits: cast.hits,
            m: cast.major,
            big: cast.big,
            progress: cast.progress,
            t: t,
            ax: ax,
            ay: ay,
            tx: Double(targetCenter.x),
            ty: Double(targetCenter.y),
            ground: Double(groundY),
            stageWidth: Double(stageWidth),
            key: resolvedKey,
            sw: sw,
            sh: sh,
            reduced: false
        )
        drawAttack(attackCtx)
    }

    /// Draws the battle arena's tuning hit particles using the active agent's palette.
    static func drawArenaParticles(
        context: GraphicsContext,
        atlas: GameSpriteAtlas,
        agentId: String,
        particles: [TuningStageScene.Particle],
        offset: CGPoint,
        px: CGFloat
    ) {
        guard !particles.isEmpty, let style = TuningVFX.styles[agentId] else { return }
        let painter = TuningPixelPainter(
            context: context, originX: offset.x, originY: offset.y, px: px, atlas: atlas,
            look: TuningLookCache.shared.look(for: style, atlas: atlas)
        )
        drawParticles(painter, particles)
    }

    /// Draws the adept / high-tier finisher pixel callout centered near the top of the battle arena.
    static func drawArenaCallout(
        context: GraphicsContext,
        atlas: GameSpriteAtlas,
        agentId: String,
        callout: TuningStageScene.PixelText,
        stageWidth: CGFloat,
        offset: CGPoint,
        px: CGFloat,
        tokens: PrismTokens
    ) {
        guard let style = TuningVFX.styles[agentId] else { return }
        let painter = TuningPixelPainter(
            context: context, originX: offset.x, originY: offset.y, px: px, atlas: atlas,
            look: TuningLookCache.shared.look(for: style, atlas: atlas)
        )
        let shadow = atlas.palette("dummy")["o"]?.swiftUIColor ?? tokens.background
        let a = min(1, max(0, 1 - (callout.age - callout.life * 0.6) / max(0.01, callout.life * 0.4)))
        let w = TuningPixelPainter.textWidth(callout.text)
        painter.text(
            callout.text,
            Double(TuningPixelPainter.round((Double(stageWidth) - w) / 2)),
            2,
            callout.tone,
            a,
            shadow: shadow
        )
    }

    /// Shared Antigravity target levitation curve so live monsters lift in sync with the rainbow waves.
    static func antigravityTargetLift(major m: Int, big: Bool, progress: Double, arenaScale: Double = 1.0) -> Double {
        let maxLift: Double = (big ? (m >= 4 ? 22 : 16) : (m >= 1 ? 13 : 9)) * arenaScale
        if m >= 5 && big {
            if progress > 0.14 && progress < 0.48 {
                return Double(TuningPixelPainter.round(sin(((progress - 0.14) / 0.34) * .pi) * maxLift))
            } else if progress >= 0.52 && progress < 0.80 {
                return Double(TuningPixelPainter.round(sin(((progress - 0.52) / 0.28) * .pi) * (maxLift + 3 * arenaScale)))
            }
            return 0
        }
        guard progress > 0.16 && progress < 0.72 else { return 0 }
        let k = (progress - 0.16) / 0.56
        return k < 0.75
            ? Double(TuningPixelPainter.round(min(1, k / 0.3) * maxLift))
            : Double(TuningPixelPainter.round((1 - (k - 0.75) / 0.25) * maxLift))
    }

    enum ArenaAuraLayer {
        /// Rings, crown, halo and orbs, drawn before the hero so it stays in front.
        case behind
        /// The outline and high-tier afterimages, drawn right before the agent's sprite.
        case outline
    }

    // MARK: - Stage

    static func draw(
        context: inout GraphicsContext,
        size: CGSize,
        scene: TuningStageScene,
        tokens: PrismTokens,
        displayScale: CGFloat
    ) {
        guard let atlas = GameSpriteAtlas.loadedIfReady, size.width > 0, size.height > 0 else { return }
        let scale = max(1, displayScale)
        let fit = min(size.width / CGFloat(S.width), size.height / CGFloat(S.height))
        // Whole device pixels per stage pixel, so the art stays crisp on any display.
        let px = fit >= 1 ? max(scale, (fit * scale).rounded(.down)) / scale : fit
        let stageW = CGFloat(S.width) * px
        let stageH = CGFloat(S.height) * px
        let ox = ((size.width - stageW) / 2 * scale).rounded(.down) / scale
        let oy = ((size.height - stageH) / 2 * scale).rounded(.down) / scale
        context.clip(to: Path(CGRect(x: ox, y: oy, width: stageW, height: stageH)))

        let reduced = scene.reduced
        let ti = scene.tier
        let m = scene.major
        let t = scene.t
        let shaking = scene.shake > 0 && !reduced
        let shx: CGFloat = shaking ? (sin(t * 95) > 0 ? 1 : -1) * (m >= 5 ? 2 : 1) : 0
        let shy: CGFloat = shaking ? (cos(t * 80) > 0 ? 1 : -1) : 0

        let ground = S.ground
        let groundPainterFill = tokens.foreground
        let fallbackStyle = TuningVFX.styles["claude-code"]
        guard let style = scene.style ?? fallbackStyle else { return }
        let p = TuningPixelPainter(
            context: context, originX: ox + shx * px, originY: oy + shy * px, px: px, atlas: atlas,
            look: TuningLookCache.shared.look(for: style, atlas: atlas)
        )
        let shadow = atlas.palette("dummy")["o"]?.swiftUIColor ?? tokens.background

        p.rect(6, ground, S.width - 12, 1, fill: groundPainterFill.opacity(0.07))
        let dashPath = CGMutablePath()
        let dashY = TuningPixelPainter.round(ground + 2)
        var gx = 10
        while Double(gx) < S.width - 10 {
            dashPath.addRect(p.rectInGrid(gx, dashY, 3, 1))
            gx += 12
        }
        p.fillPath(dashPath, fill: groundPainterFill.opacity(0.05))

        let hasAgent = scene.style != nil
        if hasAgent && scene.marks.master {
            drawEmblem(p, style: style, cx: S.agentX, top: ground + 2)
        }

        let bob = Double(TuningPixelPainter.round(sin(t * 3.4) * 1.6))
        let ax = S.agentX
        let ay = S.agentY + bob
        let id = scene.agentId
        let baseH = p.spriteSize(id).h
        let auraFrame = AuraFrame(ax: ax, ay: ay, floorY: ground - 1, spriteHeight: baseH)
        let spin = reduced ? 0.5 : 1

        if hasAgent {
            // Only the +15 LTS and +20 GA sequences animate the crown dropping into place; keep the
            // earned crown visible during +18 Star Ring so it does not disappear mid-sequence.
            let seqDropsCrown = scene.seq.map { $0.kind == .lts || $0.kind == .ga } ?? false
            drawAura(p, tier: ti, frame: auraFrame, t: t, spin: spin, showCrown: !seqDropsCrown)
            drawOrbs(p, agentId: id, tier: ti, frame: auraFrame, t: t, spin: spin)
        }

        let casting = scene.isCasting
        let progress = casting ? max(0, min(1, (scene.castAge - scene.windup) / scene.castDur)) : 0
        let winding = casting && scene.castAge < scene.windup
        let big = scene.big

        var key = id
        if id == "claude-code" && Int((t * 4).rounded(.down)) % 2 == 1 { key = "claude-code:step" }
        if id == "qwen" {
            let rate = casting ? 18 : 5 + Double(m) * 2
            key = ["qwen", "qwen:30", "qwen:60", "qwen:90"][Int((t * rate).rounded(.down)) % 4]
        }
        if id == "cline" && (casting || scene.charge != nil || Int((t * 2.5).rounded(.down)) % 3 == 0) {
            key = "cline:lit"
        }
        if atlas.sprite(key) == nil { key = id }
        let (sw, sh) = p.spriteSize(key)

        let bodyLaunches = casting && !winding && (
            (id == "claude-code" && big) || (id == "deepseek" && big) || id == "qwen"
                || (id == "goose" && big) || (id == "antigravity" && big)
        )
        if hasAgent && !bodyLaunches {
            let lunge = casting && !winding && progress < 0.25
                ? Double(TuningPixelPainter.round(sin(progress * 4 * .pi) * 5)) : 0
            let squat: Double = winding || scene.charge != nil ? 1 : 0
            let bx = ax - sw / 2 + lunge
            let by = ay - sh / 2 + squat
            if m >= 5 {
                p.sprite(key, bx - 4, by, alpha: 0.3, tint: .deep)
                p.sprite(key, bx - 2, by, alpha: 0.4, tint: .light)
            }
            if ti >= 1 {
                let charging = scene.charge.map { min(1, $0.age / $0.dur) } ?? 0
                p.outline(key, bx, by, tint: .fx, alpha: outlineAlpha(tier: ti, t: t, charging: charging))
            }
            p.sprite(key, bx, by)
        }

        // The target dummy, lifted by Antigravity.
        let lift = casting && !winding && id == "antigravity"
            ? antigravityTargetLift(major: m, big: big, progress: progress)
            : 0.0
        let knock: Double = scene.hitFlash > 0 && !reduced ? 3 : 0
        let dBob = Double(TuningPixelPainter.round(sin(t * 3.1) * 0.8))
        let dx = S.targetX - 9 + knock
        let dy = ground - 16 + dBob - lift
        p.sprite("dummy", dx, dy)
        if scene.hitFlash > 0 {
            p.sprite(
                "dummy", dx, dy, alpha: reduced ? 0.35 : min(1, scene.hitFlash * 5),
                tint: reduced ? .fx : .white
            )
        }

        if hasAgent {
            if winding {
                let k = scene.castAge / scene.windup
                let tone: TuningTone = style.rainbow ? .rainbow(Int((k * 8).rounded(.down))) : .light
                p.ring(ax, ay, 16 - k * 10, 0.85, tone, 0.4 + k * 0.5, dash: 2)
            }
            if let charge = scene.charge {
                drawCharge(p, charge: charge, major: m, rainbow: style.rainbow, ax: ax, ay: ay, reduced: reduced)
            }
            if casting && !winding {
                let ctx = AttackContext(
                    p: p, agentId: id, hits: scene.hits, m: m, big: big, progress: progress, t: t,
                    ax: ax, ay: ay, tx: S.targetX, ty: S.targetY, ground: S.ground, stageWidth: S.width,
                    key: key, sw: sw, sh: sh, reduced: reduced
                )
                drawAttack(ctx)
            }
        }

        drawParticles(p, scene.particles)

        if hasAgent, let seq = scene.seq {
            drawSequence(p, seq: seq, agentId: id, rainbow: style.rainbow, ax: ax, ay: ay, baseH: baseH, reduced: reduced, tokens: tokens)
        }

        if let d = scene.dmgPop {
            let a = max(0, 1 - d.age / d.life)
            let w = TuningPixelPainter.textWidth(d.text)
            p.text(d.text, max(70, S.targetX - 14 - w), max(7, 19 - d.age * 10), d.tone, a, shadow: shadow)
        }
        if let c = scene.callout {
            let a = min(1, max(0, 1 - (c.age - c.life * 0.6) / (c.life * 0.4)))
            let w = TuningPixelPainter.textWidth(c.text)
            p.text(c.text, Double(TuningPixelPainter.round((S.width - w) / 2)), 2, c.tone, a, shadow: shadow)
        }
    }

    /// The master mark: the agent's 5 x 5 emblem on a floor plate under it, batched by tone.
    private static func drawEmblem(_ p: TuningPixelPainter, style: TuningAgentStyle, cx: Double, top: Double) {
        p.ring(cx, top + 2, 9, 0.36, .deep, 0.7)
        let left = TuningPixelPainter.round(cx - 2)
        let topInt = TuningPixelPainter.round(top)
        let shadowPath = CGMutablePath()
        var bodyByTone: [TuningTone: CGMutablePath] = [:]
        for (y, row) in style.emblem.enumerated() {
            let tone: TuningTone = style.rainbow ? .rainbow(y) : .fx
            for (x, ch) in row.enumerated() where ch == "#" {
                shadowPath.addRect(p.rectInGrid(left + x + 1, topInt + y + 1))
                let path = bodyByTone[tone] ?? CGMutablePath()
                bodyByTone[tone] = path
                path.addRect(p.rectInGrid(left + x, topInt + y))
            }
        }
        p.fillPath(shadowPath, .deep, 0.8)
        for (tone, path) in bodyByTone {
            p.fillPath(path, tone, 0.95)
        }
    }

    private static func drawParticles(_ p: TuningPixelPainter, _ particles: [S.Particle]) {
        guard !particles.isEmpty else { return }
        struct Bucket: Hashable {
            let tone: TuningTone
            let alphaStep: Int
        }
        var buckets: [Bucket: CGMutablePath] = [:]
        for pt in particles {
            let a = max(0, 1 - pt.age / pt.life)
            if let sprite = pt.sprite {
                p.sprite("shot:\(sprite)", pt.x, pt.y, alpha: a)
                continue
            }
            let step = Int((a * 8).rounded())
            guard step > 0 else { continue }
            let key = Bucket(tone: pt.tone, alphaStep: step)
            let path = buckets[key] ?? CGMutablePath()
            buckets[key] = path
            let x = TuningPixelPainter.round(pt.x)
            let y = TuningPixelPainter.round(pt.y)
            path.addRect(CGRect(
                x: p.originX + CGFloat(x) * p.px, y: p.originY + CGFloat(y) * p.px,
                width: CGFloat(pt.size) * p.px, height: CGFloat(pt.size) * p.px
            ))
        }
        for (key, path) in buckets {
            p.context.fill(Path(path), with: .color(p.color(key.tone, Double(key.alphaStep) / 8)))
        }
    }

    private static func drawCharge(
        _ p: TuningPixelPainter, charge: S.Charge, major m: Int, rainbow: Bool, ax: Double, ay: Double, reduced: Bool
    ) {
        let k = min(1, charge.age / charge.dur)
        // From +13 the ring beats like a heart, faster as the charge fills.
        let beat = m >= 3 && !reduced ? abs(sin(charge.age * (6 + k * 10))) : 0.5
        let tone: TuningTone = rainbow ? .rainbow(Int((charge.age * 12).rounded(.down))) : .fx
        p.ring(ax, ay, 18 - k * 6 + beat * 1.5, 0.85, tone, 0.35 + k * 0.5)
        if m >= 3 { p.ring(ax, ay, 22 - k * 6, 0.85, .light, 0.2 + beat * 0.4, dash: 3) }
        p.rect(ax - 14, S.ground - 1, Double(TuningPixelPainter.round(28 * k)), 1, .fx, 0.25 + k * 0.5)
    }

    private static func drawSequence(
        _ p: TuningPixelPainter, seq s: S.Sequence, agentId: String, rainbow: Bool, ax: Double, ay: Double,
        baseH: Double, reduced: Bool, tokens: PrismTokens
    ) {
        let k = s.age / s.dur
        let peak = abs(k - 0.5) < 0.04
        let ceremonial = s.kind == .lts || s.kind == .ga
        let wide = s.kind == .star || s.kind == .ga
        if (ceremonial || wide) && !reduced {
            let dim = (s.kind == .ga ? 0.55 : 0.4) * sin(min(1, k) * .pi)
            p.rect(-4, -4, S.width + 8, S.height + 8, fill: tokens.background.opacity(max(0, dim)))
            // Redraw the agent above the dim so it stays the subject.
            let (w, h) = p.spriteSize(agentId)
            p.outline(agentId, ax - w / 2, ay - h / 2, tint: .fx, alpha: 0.8)
            p.sprite(agentId, ax - w / 2, ay - h / 2)
        }
        if k < 0.5 {
            let tone: TuningTone = rainbow ? .rainbow(Int((k * 16).rounded(.down))) : .light
            p.ring(ax, ay, 26 * (1 - k * 2) + 4, 0.8, tone, 0.4 + k)
        } else {
            let rk = (k - 0.5) * 2
            let reach: Double = wide ? 90 : (s.kind == .lts ? 40 : 26)
            p.ring(ax, ay, 6 + rk * reach, 0.7, ceremonial ? .gold : .fx, 1 - rk)
            if wide { p.ring(ax, ay, 4 + rk * reach * 0.7, 0.4, .light, 1 - rk) }
        }
        if ceremonial {
            // The crown drops onto the agent and locks at the peak.
            let ck = min(1, k / 0.5)
            let head = Double(TuningPixelPainter.round(ay - baseH / 2 - 6))
            p.crown(ax, Double(TuningPixelPainter.round(-6 + (head + 6) * ck * ck)))
        }
        if peak && !reduced && s.kind != .minor {
            p.rect(-4, -4, S.width + 8, S.height + 8, .white, 0.55)
        }
    }

    // MARK: - Attacks

    private struct AttackContext {
        let p: TuningPixelPainter
        let agentId: String
        let hits: [S.Hit]
        let m: Int
        let big: Bool
        let progress: Double
        let t: Double
        let ax: Double
        let ay: Double
        let tx: Double
        let ty: Double
        let ground: Double
        let stageWidth: Double
        /// The agent's current sprite frame and its size.
        let key: String
        let sw: Double
        let sh: Double
        let reduced: Bool

        var hot: TuningTone { m >= 3 ? .white : .light }
        var lastHit: Double { hits.last?.p ?? 0.5 }
        var firstHit: Double { hits.first?.p ?? 0.5 }

        /// The shared finisher: from +15 one gold ring, from +18 it spans the whole stage.
        func finisher(_ atP: Double) {
            guard big, m >= 4, progress >= atP else { return }
            let rk = min(1, (progress - atP) / 0.3)
            p.ring(tx, ground - 1, 4 + rk * (m >= 5 ? 100 : 34), 0.3, .gold, 1 - rk)
            if m >= 5 { p.ring(tx, ty - 4, 4 + rk * 70, 0.55, .light, (1 - rk) * 0.8) }
        }
    }

    private static func drawAttack(_ c: AttackContext) {
        switch c.agentId {
        case "claude-code": drawClaude(c)
        case "codex": drawCodex(c)
        case "antigravity": drawAntigravity(c)
        case "deepseek": drawDeepSeek(c)
        case "opencode": drawOpenCode(c)
        case "pi": drawPi(c)
        case "qwen": drawQwen(c)
        case "goose": drawGoose(c)
        case "cline": drawCline(c)
        default: break
        }
    }

    private static func drawClaude(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty, ground = c.ground
        if !c.big {
            let n = m >= 1 ? 4 : 3
            for i in 0..<n {
                let k = pr * 1.9 - Double(i) * 0.14
                guard k > 0 && k < 1 else { continue }
                let x = ax + 10 + (tx - ax - 14) * k
                let y = ay - sin(k * .pi) * (9 + Double(i) * 2.5)
                if m >= 1 { p.sprite("shot:cube", x - 4, y + 1, alpha: 0.35, tint: .fx) }
                p.sprite("shot:cube", x, y)
            }
            if m >= 2 && pr >= c.firstHit && pr < c.firstHit + 0.36 {
                let k = (pr - c.firstHit) / 0.36
                for (dx, dy) in [(1.0, -1.0), (-1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)] {
                    p.sprite("shot:cube", tx + dx * k * 14, ty - 4 + dy * k * 9, alpha: 1 - k * 0.7)
                }
            }
            return
        }
        let n = m >= 5 ? 3 : (m >= 4 ? 2 : 1)
        let seg = 0.72 / Double(n)
        if pr < 0.72 {
            let si = min(n - 1, Int((pr / seg).rounded(.down)))
            let k = (pr - Double(si) * seg) / seg
            let sx = si == 0 ? ax : tx - 26
            let x = sx + (tx - 14 - sx) * k
            let y = ay - sin(k * .pi) * (24 + Double(si) * 4) + (ty - 14 - ay) * k
            if m >= 5 { p.sprite(c.key, x - 6, y - 3, scale: 2, alpha: 0.35, tint: .deep) }
            p.sprite(c.key, x, y, scale: 2)
        } else {
            let bk = (pr - 0.72) / 0.28
            p.sprite(
                c.key, tx - 14 + (ax - c.sw / 2 - (tx - 14)) * bk,
                ty - 14 - sin(bk * .pi) * 12 + (ay - c.sh / 2 - (ty - 14)) * bk
            )
        }
        // One shockwave per landing.
        for i in 0..<n {
            let land = Double(i + 1) * seg
            guard pr >= land else { continue }
            let rk = min(1, (pr - land) / 0.3)
            p.ring(tx, ground - 1, 4 + rk * (20 + Double(m) * 3), 0.32, .fx, 1 - rk * 0.8)
            if m >= 3 { p.line(tx - 16 * rk, ground - 1, tx + 16 * rk, ground - 1, c.hot, 1 - rk * 0.7) }
        }
        if m >= 4 && pr >= seg && pr < 0.86 {
            for k in 0..<4 {
                let ang = c.t * 5 + Double(k) * .pi / 2
                p.sprite("shot:cube", tx + cos(ang) * 16, ty - 6 + sin(ang) * 8)
            }
        }
        c.finisher(c.lastHit)
    }

    private static func drawCodex(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty, ground = c.ground
        if !c.big {
            let n = m >= 1 ? 3 : 2
            for i in 0..<n {
                let k = pr * 1.9 - Double(i) * 0.16
                guard k > 0 && k < 1 else { continue }
                let x = ax + 12 + (tx - ax - 16) * k
                let y = ay - 4 + Double(i) * 4
                let shot = i % 2 == 1 ? "shot:under" : "shot:prompt"
                p.sprite(shot, x - 4, y, alpha: 0.35)
                p.sprite(shot, x, y)
            }
            if m >= 2 && pr > 0.2 && pr < 0.85 {
                p.square(tx, ty - 6, 11, .fx, 0.65)
                // Two columns of micro code rain inside the terminal frame.
                for col in 0..<2 {
                    for j in 0..<3 {
                        let yy = ty - 16 + (pr * 60 + Double(j) * 7 + Double(col) * 3).truncatingRemainder(dividingBy: 20)
                        p.dot(tx - 5 + Double(col) * 9, yy, j == 0 ? .white : .light, 0.9)
                        p.dot(tx - 4 + Double(col) * 9, yy, .light, 0.6)
                    }
                }
            }
            if m >= 3 && pr > c.firstHit && pr < c.firstHit + 0.2 && Int((c.t * 20).rounded(.down)) % 2 == 0 {
                p.square(tx, ty - 6, 12, .white, 0.8)
            }
            return
        }
        let rainN = [7, 9, 10, 12, 16, 22, 22][min(m, 6)]
        let cloudY = pr < 0.18 ? -10 + (pr / 0.18) * 14 : 4
        p.sprite("codex", tx - 9, cloudY)
        let spread = m >= 5 ? max(42, Int(c.stageWidth) - 18) : (m >= 4 ? 42 : 24)
        for i in 0..<rainN {
            let k = pr * 1.85 - Double(i % 7) * 0.09
            guard k > 0 && k < 1 else { continue }
            let rx = m >= 5 ? 10 + Double((i * 37) % spread) : tx - Double(spread) / 2 + Double((i * 7) % spread)
            let ry = 8 + k * (ground - 12)
            let tint: TuningTone? = m >= 3 && i % 4 == 0 ? c.hot : (m >= 1 && i % 3 == 0 ? .light : nil)
            p.sprite(i % 2 == 1 ? "shot:under" : "shot:prompt", rx, ry, tint: tint)
        }
        c.finisher(c.lastHit)
    }

    private static func drawAntigravity(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty, ground = c.ground, t = c.t
        func rc(_ i: Int) -> TuningTone { .rainbow(i) }
        if c.big {
            let hx = pr < 0.22 ? ax + (tx - 9 - ax) * (pr / 0.22)
                : (pr > 0.82 ? tx - 9 + (ax - (tx - 9)) * ((pr - 0.82) / 0.18) : tx - 9)
            let hy = pr < 0.22 ? ay + (2 - ay) * (pr / 0.22)
                : (pr > 0.82 ? 2 + (ay - 2) * ((pr - 0.82) / 0.18) : 2)
            if m >= 4 { p.ring(hx + 8, hy + 8, 12, 0.5, rc(Int((t * 8).rounded(.down))), 0.75) }
            p.sprite(c.key, hx, hy)
        }
        let waves = m >= 1 ? 2 : 1
        for w in 0..<waves {
            let wk = pr * 2.1 - Double(w) * 0.2
            guard wk > 0 && wk < 1 else { continue }
            let x = ax + 10 + (tx - ax - 10) * wk
            let y = ay + (ty - ay) * wk
            let r = 4 + wk * (c.big ? 11 : 7)
            for i in 0..<4 {
                p.arc(x - Double(i), y, max(1, r - Double(i)), -1.1, 1.1, 1, rc(i), 0.95)
            }
        }
        if (c.big || m >= 2) && pr > 0.16 && pr < 0.74 {
            if m >= 2 { p.diamond(tx, ty - 14, 12, rc(Int((t * 10).rounded(.down))), 0.8) }
            if m >= 3 {
                for i in 0..<4 { p.rect(tx - 6 + Double(i) * 3, 12, 2, ground - 12, rc(i), 0.5) }
            }
        }
        for h in c.hits where h.main && pr >= h.p {
            let rk = min(1, (pr - h.p) / 0.3)
            p.ring(tx, ground - 1, 3 + rk * (18 + Double(m) * 3), 0.35, rc(3), 1 - rk)
            if m >= 3 { p.ring(tx, ground - 1, 2 + rk * (12 + Double(m) * 2), 0.35, .white, 1 - rk) }
            if m >= 5 && c.big { p.ring(tx, ty - 4, 4 + rk * 90, 0.5, rc(Int((rk * 8).rounded(.down))), 1 - rk) }
        }
        c.finisher(c.lastHit)
    }

    private static func drawDeepSeek(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty, ground = c.ground, t = c.t
        let c5: TuningTone = .role("5")
        let c4: TuningTone = .role("4")
        if !c.big {
            if pr < 0.36 {
                let g = Double(TuningPixelPainter.round(sin((pr / 0.36) * .pi) * 9))
                p.dot(ax + 4, ay - 9 - g, c5)
                p.rect(ax + 4, ay - 9 - g, 1, g, c5)
                p.rect(ax + 2, ay - 9 - g, 5, 1, c5)
            }
            let n = m >= 1 ? 2 : 1
            for i in 0..<n {
                let k = pr * 1.9 - Double(i) * 0.18
                guard k > 0 && k < 1 else { continue }
                let x = ax + 8 + (tx - ax - 12) * k
                let y = ay - 6 - sin(k * .pi) * (15 + Double(i) * 3) + (ty - ay) * k
                if m >= 1 {
                    for b in 1...3 {
                        let bd = Double(b)
                        p.dot(x - bd * 4, y + 3 + sin(t * 9 + bd) * 1.5, c5, 0.7 - bd * 0.15)
                    }
                }
                p.sprite("shot:drop", x, y)
            }
            if m >= 2 && pr >= c.firstHit && pr < c.firstHit + 0.36 {
                let gk = (pr - c.firstHit) / 0.36
                let gh = Double(TuningPixelPainter.round(sin(gk * .pi) * 20))
                p.rect(tx - 3, ground - gh, 6, gh, c4)
                p.rect(tx - 1, ground - gh, 2, gh, m >= 3 ? .white : c5)
            }
            return
        }
        let n = m >= 5 ? 2 : 1
        let seg = 0.72 / Double(n)
        if pr < 0.72 {
            let ri = min(n - 1, Int((pr / seg).rounded(.down)))
            let k = (pr - Double(ri) * seg) / seg
            let x = ax + (tx - 16 - ax) * k
            let y = ay + sin(k * .pi) * (ri == 0 ? 7 : -12)
            if m >= 1 {
                for b in 1...4 {
                    let bd = Double(b)
                    p.dot(x - bd * 5, y + 8 + sin(t * 8 + bd) * 2, c5, 0.75 - bd * 0.15)
                }
            }
            if m >= 3 {
                // Deep vortex around the whale while it rushes.
                p.arc(x + 12, y + 9, 15, t * 8, t * 8 + 3.6, 0.6, .light, 0.75, dash: 2)
                p.arc(x + 12, y + 9, 11, -t * 8, -t * 8 + 3.6, 0.6, .white, 0.6, dash: 2)
            }
            if m >= 5 { p.sprite(c.key, x - 14, y, alpha: 0.3, tint: .deep) }
            p.sprite(c.key, x, y)
        } else {
            let bk = (pr - 0.72) / 0.28
            p.sprite(c.key, tx - 16 + (ax - c.sw / 2 - (tx - 16)) * bk, ay - c.sh / 2)
        }
        for h in c.hits where pr >= h.p {
            let wk = min(1, (pr - h.p) / 0.35)
            p.ring(tx, ty, 3 + wk * 22, 0.65, c4, 1 - wk * 0.7)
            if m >= 3 { p.ring(tx, ty, 2 + wk * 16, 0.65, .white, 1 - wk) }
            if m >= 2 {
                let gh = Double(TuningPixelPainter.round(sin(min(1, wk) * .pi) * 18))
                p.rect(tx - 3, ground - gh, 6, gh, c4)
            }
        }
        if m >= 4 && pr >= c.firstHit {
            let wk = min(1, (pr - c.firstHit) / 0.4)
            let span = max(135, c.stageWidth - 26)
            for w in 0..<3 {
                let wx = 18 + wk * span - Double(w) * 14
                p.arc(wx, ground - 4, 9 + Double(w) * 2, -2.2, 0.3, 1.1, w == 0 ? .white : c5, 0.85 * (1 - wk * 0.5))
            }
        }
        c.finisher(c.lastHit)
    }

    private static func drawOpenCode(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty, ground = c.ground
        if !c.big {
            let n = m >= 1 ? 4 : 3
            for i in 0..<n {
                let k = pr * 1.9 - Double(i) * 0.14
                guard k > 0 && k < 1 else { continue }
                p.square(ax + 10 + (tx - ax - 10) * k, ay, 2 + k * 6, k < 0.5 ? .fx : .deep, 1 - k * 0.4)
            }
            if m >= 1 {
                for h in c.hits where pr >= h.p && pr <= h.p + 0.2 {
                    let rk = (pr - h.p) / 0.2
                    p.square(tx, ty - 4, 4 + rk * 8, .light, 1 - rk)
                }
            }
            if m >= 2 && pr >= c.firstHit && pr < 0.9 {
                p.square(tx, ty - 4, 12, m >= 3 ? .white : .fx, 0.85)
            }
            return
        }
        let n = m >= 5 ? 2 : 1
        let seg = 0.72 / Double(n)
        let di = min(n - 1, Int((pr / seg).rounded(.down)))
        let dk = min(1, (pr - Double(di) * seg) / (seg * 0.55))
        let sy = -22 + dk * (ground - 26 + 22)
        if m >= 5 { p.sprite(c.key, tx - 14, sy - 6, scale: 2, alpha: 0.3, tint: .deep) }
        p.sprite(c.key, tx - 10, sy, scale: 2)
        for h in c.hits where pr >= h.p {
            let rk = min(1, (pr - h.p) / 0.4)
            let rings = m >= 4 ? 3 : (m >= 3 ? 2 : 1)
            for r in 0..<rings {
                let tone: TuningTone = r == 0 ? .light : (m >= 3 ? .white : .deep)
                p.square(tx, ty - 2, 5 + rk * ((m >= 5 ? 60 : 18) + Double(r) * 7), tone, max(0, 1 - rk))
            }
        }
        c.finisher(c.lastHit)
    }

    private static func drawPi(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, big = c.big, sw = c.sw, sh = c.sh, tx = c.tx, ground = c.ground
        let n = big ? (m >= 4 ? 4 : 3) : (m >= 1 ? 2 : 1)
        for i in 0..<n {
            let start = Double(i) * (big ? 0.14 : 0.22)
            let k = (pr - start) / 0.30
            guard k > 0 && k < 1.35 else { continue }
            let isLast = big && i == n - 1
            let sc = isLast ? 2 : 1
            let scd = Double(sc)
            let fk = min(1, k * k)
            let bx = tx - (sw * scd) / 2 + (isLast ? 0 : (i % 2 == 0 ? -4 : 4))
            let by = -16 + fk * (ground - sh * scd + 16)
            if m >= 2 && k < 1 {
                let streak: TuningTone = m >= 3 ? .white : .deep
                p.line(bx + 4, max(0, by - 14), bx + 4, by, streak, 0.55)
                p.line(bx + sw * scd - 4, max(0, by - 14), bx + sw * scd - 4, by, streak, 0.55)
                if k < 0.8 { p.square(bx + (sw * scd) / 2, ground - 4, 5 + scd * 2, .light, 0.4 + 0.4 * sin(c.t * 30)) }
            }
            if isLast && m >= 4 { p.outline(c.key, bx, by, scale: sc, tint: .gold, alpha: 0.9) }
            p.sprite(c.key, bx, by, scale: sc)
        }
        if big && pr >= c.lastHit {
            let lk = (pr - c.lastHit) / (1 - c.lastHit)
            let bands = m >= 5 ? 3 : (m >= 4 ? 2 : 1)
            for b in 0..<bands {
                let tone: TuningTone = b == 0 ? .white : (b == 1 ? .light : .fx)
                p.rect(0, ground - 4 - Double(b) * 5, c.stageWidth, 3, tone, max(0, 1 - lk))
            }
            c.finisher(c.lastHit)
        }
    }

    private static func drawQwen(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty
        let go = pr < 0.5 ? pr / 0.5 : 1 - (pr - 0.5) / 0.5
        let x = ax + (tx - 10 - ax) * go
        let y = ay - sin(go * .pi) * (pr < 0.5 ? 12 : -8)
        let sc = c.big ? 2 : 1
        let bx = x - (c.sw * Double(sc)) / 2
        let by = y - (c.sh * Double(sc)) / 2
        let trailDir: Double = pr < 0.5 ? -1 : 1
        if m >= 1 { p.sprite(c.key, bx + trailDir * 5, by, scale: sc, alpha: 0.3, tint: .fx) }
        if m >= 5 { p.sprite(c.key, bx + trailDir * 10, by, scale: sc, alpha: 0.25, tint: .deep) }
        p.sprite(c.key, bx, by, scale: sc)
        if m >= 4 && c.big {
            p.sprite(c.key, x - 6, y - 14, alpha: 0.9, tint: .light)
            p.sprite(c.key, x - 6, y + 12, alpha: 0.9, tint: .light)
        }
        for h in c.hits where pr >= h.p - 0.06 && pr <= h.p + 0.2 {
            let len = (c.big ? 12 : 7) + Double(m) * 1.5
            let second = h.p > 0.6
            p.line(tx - len, ty - 4 - len, tx + len, ty - 4 + len, .white, 0.95)
            p.line(tx - len, ty - 4 + len, tx + len, ty - 4 - len, second ? c.hot : .fx, 0.95)
            if m >= 2 {
                p.line(tx - len, ty - 4, tx + len, ty - 4, .light, 0.85)
                p.line(tx, ty - 4 - len, tx, ty - 4 + len, .light, 0.85)
            }
        }
        if m >= 5 && c.big && pr > c.lastHit {
            let rk = min(1, (pr - c.lastHit) / 0.3)
            for k in 0..<8 {
                let a = Double(k) * .pi / 4
                p.line(
                    tx + cos(a) * rk * 10, ty - 4 + sin(a) * rk * 10,
                    tx + cos(a) * (10 + rk * 80), ty - 4 + sin(a) * (10 + rk * 80) * 0.5,
                    k % 2 == 1 ? .light : .white, 1 - rk
                )
            }
        }
        c.finisher(c.lastHit)
    }

    private static func drawGoose(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty
        if !c.big {
            let n = m >= 1 ? 4 : 3
            for i in 0..<n {
                let k = pr * 1.9 - Double(i) * 0.14
                guard k > 0 && k < 1 else { continue }
                let x = ax + 12 + (tx - ax - 14) * k
                let r = 3 + k * (7 + Double(m))
                p.arc(x, ay, r, -1.0, 1.0, 1, .white, 1 - k * 0.5)
                p.arc(x - 2, ay, r, -0.9, 0.9, 1, .deep, 0.8 - k * 0.4)
            }
            if m >= 1 && pr >= c.firstHit && pr < c.firstHit + 0.4 {
                // Feather whirl spinning up around the target.
                let k = (pr - c.firstHit) / 0.4
                for f in 0..<3 {
                    let a = k * 9 + Double(f) * 2.1
                    p.sprite("shot:feather", tx - 3 + cos(a) * 10, ty - 6 - k * 14 + sin(a) * 3, alpha: 1 - k * 0.6)
                }
            }
            if m >= 2 && pr >= c.firstHit && pr < c.firstHit + 0.3 {
                let k = (pr - c.firstHit) / 0.3
                // Note sparks and a pair of wing arcs.
                for nn in 0..<3 {
                    let nx = tx - 12 + Double(nn) * 12
                    let ny = ty - 14 - k * 10 - Double(nn % 2) * 4
                    p.dot(nx, ny, .white, 1 - k)
                    p.dot(nx, ny - 1, .white, 1 - k)
                    p.dot(nx, ny - 2, .white, 1 - k)
                    p.dot(nx + 1, ny - 2, .light, 1 - k)
                    p.dot(nx - 1, ny + 1, .white, 1 - k)
                }
                p.arc(tx - 6, ty - 6, 8 + k * 6, .pi * 0.6, .pi * 1.4, 1, .fx, 1 - k)
                p.arc(tx + 6, ty - 6, 8 + k * 6, -.pi * 0.4, .pi * 0.4, 1, .fx, 1 - k)
            }
            return
        }
        let passes = m >= 5 ? 3 : 1
        let seg = 0.75 / Double(passes)
        if pr < 0.75 {
            let pass = min(passes - 1, Int((pr / seg).rounded(.down)))
            let k = (pr - Double(pass) * seg) / seg
            let fwd = pass % 2 == 0
            let x = fwd ? (ax + (tx - 14 - ax) * k) : (tx - 14 - (tx - 14 - ax) * k)
            let y = ay + sin(k * .pi) * (fwd ? 6 : -10)
            if m >= 3 { p.sprite(c.key, x - (fwd ? 6 : -6), y, alpha: 0.4, tint: m >= 5 ? .deep : .white) }
            p.sprite(c.key, x, y)
        } else {
            let bk = (pr - 0.75) / 0.25
            p.sprite(c.key, tx - 14 + (ax - c.sw / 2 - (tx - 14)) * bk, ay)
        }
        if m >= 4 && pr > 0.22 && pr < 0.88 {
            let k = (pr - 0.22) / 0.66
            let reach = max(115, tx - ax + 18)
            for s in 0..<5 {
                let sd = Double(s)
                p.arc(ax + 16 + k * reach - sd * 10, ty - 6, 6 + sd * 2, -1.1, 1.1, 1, s % 2 == 1 ? .light : .white, max(0, 1 - k))
            }
        }
        if m >= 5 && pr > c.lastHit {
            let rk = min(1, (pr - c.lastHit) / 0.3)
            p.arc(tx, ty - 6, 6 + rk * 90, -1.2, 1.2, 1, .white, 1 - rk)
            p.arc(tx, ty - 6, 6 + rk * 90, .pi - 1.2, .pi + 1.2, 1, .white, 1 - rk)
        }
        c.finisher(c.lastHit)
    }

    private static func drawCline(_ c: AttackContext) {
        let p = c.p, m = c.m, pr = c.progress, ax = c.ax, ay = c.ay, tx = c.tx, ty = c.ty, ground = c.ground, t = c.t
        let eyes = [(ax + 2, ay - 1), (ax + 6, ay - 1)]
        if m >= 2 && pr < 0.22 {
            p.square(tx, ty - 4, 11 - pr * 20, .light, 0.9)
            p.line(tx - 8, ty - 4, tx + 8, ty - 4, .light, 0.6)
            p.line(tx, ty - 12, tx, ty + 4, .light, 0.6)
        }
        if pr >= 0.16 && pr < 0.82 {
            let sweep = c.big && !c.reduced ? Double(TuningPixelPainter.round(sin(t * 24) * (3 + Double(m) * 0.6))) : 0
            let th = (c.big ? 2 : 1) + (m >= 1 ? 1 : 0) + (m >= 4 ? 1 : 0)
            let flicker = m >= 3 && Int((t * 24).rounded(.down)) % 2 == 0
            for (ex, ey) in eyes {
                for d in -th...th {
                    let ad = abs(d)
                    let tone: TuningTone = ad == 0 ? .white : (ad == 1 ? .light : (ad == th && flicker ? .white : .fx))
                    let dd = Double(d)
                    p.line(ex, ey + dd, tx + 4, ty - 5 + sweep + dd, tone, ad == th ? 0.7 : 0.95)
                }
            }
            if m >= 5 && c.big && pr > 0.35 {
                p.ring(tx, 6, 10, 0.35, .light, 0.9)
                for dx in -3...3 {
                    let tone: TuningTone = dx == 0 ? .white : (abs(dx) == 1 ? .light : .fx)
                    p.line(tx + Double(dx), 6, tx + Double(dx), ground, tone, 0.9)
                }
                p.ring(tx, ty - 4, 10 + sin(t * 30) * 3, 0.9, .white, 0.85)
            }
        }
        c.finisher(c.lastHit)
    }
}
