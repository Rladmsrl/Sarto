import CoreGraphics
import Foundation
import Observation
import PrismDesign
import SartoProtocol
import SwiftUI

/// RGBA pixel color decoded from `game-sprites.json` (never hardcoded in Swift).
struct SpriteRGBA: Sendable, Hashable {
    var r: UInt8
    var g: UInt8
    var b: UInt8
    var a: UInt8

    init(r: UInt8, g: UInt8, b: UInt8, a: UInt8 = 255) {
        self.r = r
        self.g = g
        self.b = b
        self.a = a
    }

    init?(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        if s.count == 3 {
            let chars = Array(s)
            s = String([chars[0], chars[0], chars[1], chars[1], chars[2], chars[2]])
        }
        guard s.count == 6, let val = UInt32(s, radix: 16) else { return nil }
        self.r = UInt8((val >> 16) & 0xFF)
        self.g = UInt8((val >> 8) & 0xFF)
        self.b = UInt8(val & 0xFF)
        self.a = 255
    }

    var swiftUIColor: Color {
        Color(
            .sRGB,
            red: Double(r) / 255.0,
            green: Double(g) / 255.0,
            blue: Double(b) / 255.0,
            opacity: Double(a) / 255.0
        )
    }
}

/// Pre-rasterized 1:1 pixel sprite backed by an immutable `CGImage` and cached SwiftUI `Image`
/// so high-frequency canvas draws avoid re-wrapping `Image(decorative:)` every frame.
struct BakedSprite: @unchecked Sendable {
    let image: CGImage
    let swiftUIImage: Image
    let width: Int
    let height: Int

    init(image: CGImage, width: Int, height: Int) {
        self.image = image
        self.swiftUIImage = Image(decorative: image, scale: 1.0).interpolation(.none)
        self.width = width
        self.height = height
    }

    var size: CGSize { CGSize(width: width, height: height) }
}

/// Visual choreography family for each whitelisted agent fighter (matches `sprites/agents/arena.cjs`).
enum GameAttackKind: Sendable {
    case clawd
    case cloud
    case lift
    case whale
    case shield
    case drop
    case spinner
    case honk
    case laser
}

/// Positioning and choreography spec for an agent companion in the battle stage.
struct GameWeaponSpec: Sendable {
    let id: String
    let home: CGPoint
    let kind: GameAttackKind
    let floatAmp: CGFloat
    let phaseIndex: Double
}

/// Animation and placement metadata for each pixel-art enemy archetype.
struct GameEnemySpec: Sendable {
    let id: String
    let spriteKey: String
    let altSpriteKey: String
    let paletteId: String
    /// Logical pixel elevation above the arena floor (`0` for grounded mobs).
    let hoverY: CGFloat
    /// Vertical idle bob amplitude in logical pixels.
    let bobAmp: CGFloat
    /// Two-frame idle animation toggle cadence in Hz.
    let animFPS: Double
    /// Natively-sized Boss sprites render at 1:1 integer pixel scale.
    let isBoss: Bool
}

/// Loads `game-sprites.json` off the MainActor via `preloadIfNeeded()` and bakes only the
/// sprite variants actually rendered (`:glow` for fighters, `:flash` for enemies, plus shots).
final class GameSpriteAtlas: @unchecked Sendable {
    private final class SharedBox: @unchecked Sendable {
        private let lock = NSLock()
        private var atlas: GameSpriteAtlas?
        private var preloadStarted = false

        func claimPreload() -> Bool {
            lock.withLock {
                guard !preloadStarted && atlas == nil else { return false }
                preloadStarted = true
                return true
            }
        }

        func storeIfEmpty(_ loaded: GameSpriteAtlas) -> GameSpriteAtlas {
            lock.withLock {
                if let existing = atlas { return existing }
                atlas = loaded
                return loaded
            }
        }

        func existing() -> GameSpriteAtlas? {
            lock.withLock { atlas }
        }
    }

    /// MainActor-observable readiness signal so SwiftUI views re-render once background baking finishes
    /// without ever performing synchronous disk I/O or CGImage baking on `@MainActor`.
    @MainActor
    @Observable
    final class Readiness {
        static let shared = Readiness()
        var isLoaded = false
    }

    private static let sharedBox = SharedBox()

    /// Triggers background JSON decode & CGImage baking off the MainActor.
    static func preloadIfNeeded() {
        guard sharedBox.claimPreload() else { return }
        Task.detached(priority: .utility) {
            let loaded = Self.load()
            _ = sharedBox.storeIfEmpty(loaded)
            await MainActor.run {
                Readiness.shared.isLoaded = true
            }
        }
    }

    /// Non-blocking accessor for `@MainActor` views and canvases; triggers background preload if needed.
    static var loadedIfReady: GameSpriteAtlas? {
        if let existing = sharedBox.existing() { return existing }
        preloadIfNeeded()
        return nil
    }

    static var shared: GameSpriteAtlas {
        if let existing = sharedBox.existing() { return existing }
        let loaded = sharedBox.storeIfEmpty(Self.load())
        Task { @MainActor in Readiness.shared.isLoaded = true }
        return loaded
    }

    static let weaponSpecs: [String: GameWeaponSpec] = {
        let list: [GameWeaponSpec] = [
            GameWeaponSpec(id: "claude-code", home: CGPoint(x: 25, y: 35), kind: .clawd, floatAmp: 0, phaseIndex: 0),
            GameWeaponSpec(id: "codex", home: CGPoint(x: 23, y: 5), kind: .cloud, floatAmp: 1, phaseIndex: 1),
            GameWeaponSpec(id: "antigravity", home: CGPoint(x: 26, y: 6), kind: .lift, floatAmp: 1, phaseIndex: 2),
            GameWeaponSpec(id: "deepseek", home: CGPoint(x: 24, y: 12), kind: .whale, floatAmp: 1.5, phaseIndex: 3),
            GameWeaponSpec(id: "opencode", home: CGPoint(x: 21, y: 27), kind: .shield, floatAmp: 0, phaseIndex: 4),
            GameWeaponSpec(id: "pi", home: CGPoint(x: 27, y: 10), kind: .drop, floatAmp: 1, phaseIndex: 5),
            GameWeaponSpec(id: "qwen", home: CGPoint(x: 26, y: 21), kind: .spinner, floatAmp: 1, phaseIndex: 6),
            GameWeaponSpec(id: "goose", home: CGPoint(x: 27, y: 0), kind: .honk, floatAmp: 2, phaseIndex: 7),
            GameWeaponSpec(id: "cline", home: CGPoint(x: 26, y: 8), kind: .laser, floatAmp: 1, phaseIndex: 8),
        ]
        var dict: [String: GameWeaponSpec] = [:]
        for item in list { dict[item.id] = item }
        return dict
    }()

    static let enemySpecs: [String: GameEnemySpec] = {
        let list: [GameEnemySpec] = [
            GameEnemySpec(id: "null-pointer", spriteKey: "enemy:null-pointer", altSpriteKey: "enemy:null-pointer:2", paletteId: "enemy-slime", hoverY: 0, bobAmp: 0.4, animFPS: 2.6, isBoss: false),
            GameEnemySpec(id: "infinite-loop", spriteKey: "enemy:infinite-loop", altSpriteKey: "enemy:infinite-loop:2", paletteId: "enemy-bat", hoverY: 5, bobAmp: 1.5, animFPS: 5.5, isBoss: false),
            GameEnemySpec(id: "hallucination", spriteKey: "enemy:hallucination", altSpriteKey: "enemy:hallucination:2", paletteId: "enemy-bullet", hoverY: 3.5, bobAmp: 1.1, animFPS: 3.0, isBoss: false),
            GameEnemySpec(id: "prompt-injection", spriteKey: "enemy:prompt-injection", altSpriteKey: "enemy:prompt-injection:2", paletteId: "enemy-ghost", hoverY: 3.5, bobAmp: 1.3, animFPS: 4.2, isBoss: false),
            GameEnemySpec(id: "rate-limit-429", spriteKey: "enemy:rate-limit-429", altSpriteKey: "enemy:rate-limit-429:2", paletteId: "enemy-beetle", hoverY: 0, bobAmp: 0.4, animFPS: 4.0, isBoss: false),
            GameEnemySpec(id: "context-truncation", spriteKey: "enemy:context-truncation", altSpriteKey: "enemy:context-truncation:2", paletteId: "enemy-golem", hoverY: 0, bobAmp: 0.5, animFPS: 2.2, isBoss: false),
            GameEnemySpec(id: "memory-leak", spriteKey: "enemy:memory-leak", altSpriteKey: "enemy:memory-leak:2", paletteId: "enemy-iron-slime", hoverY: 0, bobAmp: 0.4, animFPS: 2.4, isBoss: false),
            GameEnemySpec(id: "flaky-test", spriteKey: "enemy:flaky-test", altSpriteKey: "enemy:flaky-test:2", paletteId: "enemy-volt", hoverY: 3.5, bobAmp: 1.1, animFPS: 4.8, isBoss: false),
            GameEnemySpec(id: "merge-conflict-hydra", spriteKey: "enemy:merge-conflict-hydra", altSpriteKey: "enemy:merge-conflict-hydra:2", paletteId: "enemy-dragon", hoverY: 0, bobAmp: 0.6, animFPS: 2.6, isBoss: true),
            GameEnemySpec(id: "429-colossus", spriteKey: "enemy:429-colossus", altSpriteKey: "enemy:429-colossus:2", paletteId: "enemy-colossus", hoverY: 0, bobAmp: 0.5, animFPS: 2.2, isBoss: true),
            GameEnemySpec(id: "token-vampire", spriteKey: "enemy:token-vampire", altSpriteKey: "enemy:token-vampire:2", paletteId: "enemy-vampire", hoverY: 5, bobAmp: 1.5, animFPS: 5.5, isBoss: false),
            GameEnemySpec(id: "cache-miss", spriteKey: "enemy:cache-miss", altSpriteKey: "enemy:cache-miss:2", paletteId: "enemy-cache-miss", hoverY: 3.5, bobAmp: 1.3, animFPS: 4.0, isBoss: false),
            GameEnemySpec(id: "deadlock-crab", spriteKey: "enemy:deadlock-crab", altSpriteKey: "enemy:deadlock-crab:2", paletteId: "enemy-deadlock", hoverY: 0, bobAmp: 0.4, animFPS: 3.8, isBoss: false),
            GameEnemySpec(id: "dependency-ghost", spriteKey: "enemy:dependency-ghost", altSpriteKey: "enemy:dependency-ghost:2", paletteId: "enemy-dep-ghost", hoverY: 3.5, bobAmp: 1.4, animFPS: 4.2, isBoss: false),
            GameEnemySpec(id: "circular-import", spriteKey: "enemy:circular-import", altSpriteKey: "enemy:circular-import:2", paletteId: "enemy-circular", hoverY: 3.5, bobAmp: 1.2, animFPS: 5.0, isBoss: false),
            GameEnemySpec(id: "race-condition", spriteKey: "enemy:race-condition", altSpriteKey: "enemy:race-condition:2", paletteId: "enemy-race", hoverY: 3.5, bobAmp: 1.2, animFPS: 4.5, isBoss: false),
            GameEnemySpec(id: "oom-slime", spriteKey: "enemy:oom-slime", altSpriteKey: "enemy:oom-slime:2", paletteId: "enemy-oom", hoverY: 0, bobAmp: 0.45, animFPS: 2.4, isBoss: false),
            GameEnemySpec(id: "hallucination-warden", spriteKey: "enemy:hallucination-warden", altSpriteKey: "enemy:hallucination-warden:2", paletteId: "enemy-warden", hoverY: 3.5, bobAmp: 1.1, animFPS: 3.2, isBoss: false),
            GameEnemySpec(id: "prod-outage", spriteKey: "enemy:prod-outage", altSpriteKey: "enemy:prod-outage:2", paletteId: "enemy-outage", hoverY: 0, bobAmp: 0.5, animFPS: 2.4, isBoss: false),
            GameEnemySpec(id: "rollback-golem", spriteKey: "enemy:rollback-golem", altSpriteKey: "enemy:rollback-golem:2", paletteId: "enemy-rollback", hoverY: 0, bobAmp: 0.5, animFPS: 2.2, isBoss: false),
            GameEnemySpec(id: "kernel-panic", spriteKey: "enemy:kernel-panic", altSpriteKey: "enemy:kernel-panic:2", paletteId: "enemy-panic", hoverY: 3.5, bobAmp: 1.3, animFPS: 5.2, isBoss: false),
            GameEnemySpec(id: "dependency-leviathan", spriteKey: "enemy:dependency-leviathan", altSpriteKey: "enemy:dependency-leviathan:2", paletteId: "enemy-leviathan", hoverY: 0, bobAmp: 0.6, animFPS: 2.6, isBoss: true),
            GameEnemySpec(id: "race-condition-phantom", spriteKey: "enemy:race-condition-phantom", altSpriteKey: "enemy:race-condition-phantom:2", paletteId: "enemy-phantom-boss", hoverY: 0, bobAmp: 0.7, animFPS: 3.0, isBoss: true),
            GameEnemySpec(id: "context-blackhole", spriteKey: "enemy:context-blackhole", altSpriteKey: "enemy:context-blackhole:2", paletteId: "enemy-blackhole", hoverY: 0, bobAmp: 0.6, animFPS: 2.4, isBoss: true),
            GameEnemySpec(id: "friday-deploy-titan", spriteKey: "enemy:friday-deploy-titan", altSpriteKey: "enemy:friday-deploy-titan:2", paletteId: "enemy-titan", hoverY: 0, bobAmp: 0.6, animFPS: 2.6, isBoss: true),
            GameEnemySpec(id: "singularity-architect", spriteKey: "enemy:singularity-architect", altSpriteKey: "enemy:singularity-architect:2", paletteId: "enemy-architect", hoverY: 0, bobAmp: 0.7, animFPS: 2.8, isBoss: true),
        ]
        var dict: [String: GameEnemySpec] = [:]
        for item in list { dict[item.id] = item }
        return dict
    }()

    private let palettes: [String: [String: SpriteRGBA]]
    private let spritePaletteIds: [String: String]
    private let baked: [String: BakedSprite]
    private let customLock = NSLock()
    private var lastCustomAvatar: GameHeroAvatar?
    private var lastCustomSprite: BakedSprite?
    private var customHeroes: [GameHeroAvatar: BakedSprite] = [:]

    private init(
        palettes: [String: [String: SpriteRGBA]],
        spritePaletteIds: [String: String],
        baked: [String: BakedSprite]
    ) {
        self.palettes = palettes
        self.spritePaletteIds = spritePaletteIds
        self.baked = baked
    }

    var isLoaded: Bool { !baked.isEmpty }

    func sprite(_ key: String) -> BakedSprite? {
        baked[key]
    }

    /// Returns the player's baked 16x22 pixel hero sprite, with an O(1) fast-path for the active avatar.
    func heroSprite(for avatar: GameHeroAvatar?) -> BakedSprite? {
        guard let avatar else { return baked["hero"] }
        customLock.lock()
        if let last = lastCustomAvatar, last == avatar, let cached = lastCustomSprite {
            customLock.unlock()
            return cached
        }
        if let cached = customHeroes[avatar] {
            lastCustomAvatar = avatar
            lastCustomSprite = cached
            customLock.unlock()
            return cached
        }
        customLock.unlock()

        guard let bakedHero = Self.bakeCustomHero(avatar) else {
            return baked["hero"]
        }
        customLock.lock()
        if customHeroes.count >= 16 {
            customHeroes.removeAll(keepingCapacity: true)
        }
        customHeroes[avatar] = bakedHero
        lastCustomAvatar = avatar
        lastCustomSprite = bakedHero
        customLock.unlock()
        return bakedHero
    }

    private static func makeCGImage(bytes: [UInt8], width: Int, height: Int) -> BakedSprite? {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
        let data = Data(bytes)
        guard let provider = CGDataProvider(data: data as CFData),
              let image = CGImage(
                  width: width,
                  height: height,
                  bitsPerComponent: 8,
                  bitsPerPixel: 32,
                  bytesPerRow: width * 4,
                  space: colorSpace,
                  bitmapInfo: CGBitmapInfo(rawValue: bitmapInfo),
                  provider: provider,
                  decode: nil,
                  shouldInterpolate: false,
                  intent: .defaultIntent
              )
        else { return nil }
        return BakedSprite(image: image, width: width, height: height)
    }

    private static func bakeCustomHero(_ avatar: GameHeroAvatar) -> BakedSprite? {
        let w = avatar.w
        let h = avatar.h
        guard w == 16, h == 22, avatar.pixels.count == w * h else { return nil }
        let colors = avatar.palette.map { SpriteRGBA(hex: $0) }
        var bytes = [UInt8](repeating: 0, count: w * h * 4)
        var i = 0
        for ch in avatar.pixels {
            defer { i += 1 }
            guard ch != ".", let idx = Int(String(ch), radix: 16),
                  idx >= 0, idx < colors.count, let c = colors[idx]
            else { continue }
            let offset = i * 4
            bytes[offset] = c.r
            bytes[offset + 1] = c.g
            bytes[offset + 2] = c.b
            bytes[offset + 3] = c.a
        }
        return makeCGImage(bytes: bytes, width: w, height: h)
    }

    func paletteColor(sprite spriteId: String, role: String) -> SpriteRGBA? {
        guard let palId = spritePaletteIds[spriteId] ?? palettes[spriteId].map({ _ in spriteId }) else {
            return nil
        }
        return palettes[palId]?[role]
    }

    func palette(_ paletteId: String) -> [String: SpriteRGBA] {
        palettes[paletteId] ?? [:]
    }

    static func enemySpec(for monsterName: String?) -> GameEnemySpec? {
        guard let raw = monsterName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !raw.isEmpty
        else { return nil }
        return enemySpecs[raw]
    }

    /// Resolves the active pixel sprite (normal or white hit-flash, with 2-frame idle animation)
    /// for a given monster id, falling back cleanly to `dummy` for unknown ids.
    func enemySprite(
        for monsterName: String?,
        flash: Bool,
        animated: Bool,
        time: Double
    ) -> BakedSprite? {
        let baseKey: String
        if let spec = Self.enemySpec(for: monsterName) {
            let useAlt = animated && Int(floor(time * spec.animFPS)) % 2 == 1
            let candidate = useAlt ? spec.altSpriteKey : spec.spriteKey
            baseKey = baked[candidate] != nil ? candidate : (baked[spec.spriteKey] != nil ? spec.spriteKey : "dummy")
        } else {
            baseKey = "dummy"
        }
        if flash {
            return baked["\(baseKey):flash"] ?? baked["dummy:flash"] ?? baked[baseKey] ?? baked["dummy"]
        }
        return baked[baseKey] ?? baked["dummy"]
    }

    /// Returns the monster's palette (for matching kill-burst particles), falling back to `dummy`.
    func enemyPalette(for monsterName: String?) -> [String: SpriteRGBA] {
        if let spec = Self.enemySpec(for: monsterName), let pal = palettes[spec.paletteId] {
            return pal
        }
        return palettes["dummy"] ?? [:]
    }

    /// Normalizes a harness string (stripping `~profile` suffixes and known aliases) to a known fighter id.
    static func canonicalHarness(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let base = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .split(separator: "~", maxSplits: 1)
            .first
            .map(String.init) ?? ""
        switch base {
        case "claude", "claude-code": return "claude-code"
        case "codex": return "codex"
        case "antigravity": return "antigravity"
        case "deepseek": return "deepseek"
        case "opencode": return "opencode"
        case "pi": return "pi"
        case "qwen", "qwen-code": return "qwen"
        case "goose": return "goose"
        case "cline": return "cline"
        default: return nil
        }
    }

    func weaponSpec(for harness: String?) -> GameWeaponSpec? {
        guard let id = Self.canonicalHarness(harness) else { return nil }
        return Self.weaponSpecs[id]
    }

    static func accentColor(for harness: String?, tokens: PrismTokens) -> Color {
        switch canonicalHarness(harness) {
        case "claude-code": return tokens.prismAmber
        case "codex": return tokens.prismCobalt
        case "antigravity": return tokens.prismIris
        case "deepseek", "opencode": return tokens.success
        case "pi", "qwen", "goose", "cline": return tokens.prismCoral
        default: return tokens.prismCobalt
        }
    }

    // MARK: - Loading & Baking

    private struct RawAtlas: Decodable {
        struct Entry: Decodable {
            let p: String
            let r: [String]
        }

        let pal: [String: [String: String]]
        let spr: [String: Entry]
        let shot: [String: Entry]
    }

    private static func load() -> GameSpriteAtlas {
        guard let url = Bundle.main.url(forResource: "game-sprites", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let raw = try? JSONDecoder().decode(RawAtlas.self, from: data)
        else {
            return GameSpriteAtlas(palettes: [:], spritePaletteIds: [:], baked: [:])
        }

        var parsedPalettes: [String: [String: SpriteRGBA]] = [:]
        for (palId, table) in raw.pal {
            var colors: [String: SpriteRGBA] = [:]
            for (role, hex) in table {
                if let rgba = SpriteRGBA(hex: hex) {
                    colors[role] = rgba
                }
            }
            parsedPalettes[palId] = colors
        }

        let white = SpriteRGBA(r: 255, g: 255, b: 255, a: 255)
        var spritePalIds: [String: String] = [:]
        var baked: [String: BakedSprite] = [:]

        for (key, entry) in raw.spr {
            spritePalIds[key] = entry.p
            let pal = parsedPalettes[entry.p] ?? [:]
            if let normal = bake(rows: entry.r, palette: pal, tint: nil, keepEdge: false) {
                baked[key] = normal
            }
            // Only fighters draw `:glow` wind-ups, and only `dummy` draws hit `:flash`.
            let baseKey = key.split(separator: ":", maxSplits: 1).first.map(String.init) ?? key
            if weaponSpecs[baseKey] != nil {
                let glowColor = pal["g"] ?? pal["W"] ?? white
                if let glow = bake(rows: entry.r, palette: pal, tint: glowColor, keepEdge: false) {
                    baked["\(key):glow"] = glow
                }
            }
            if key == "dummy" || key.hasPrefix("enemy:") {
                let flashColor = pal["W"] ?? white
                if let flash = bake(rows: entry.r, palette: pal, tint: flashColor, keepEdge: true) {
                    baked["\(key):flash"] = flash
                }
            }
        }

        for (key, entry) in raw.shot {
            let pal = parsedPalettes[entry.p] ?? [:]
            if let img = bake(rows: entry.r, palette: pal, tint: nil, keepEdge: false) {
                baked["shot:\(key)"] = img
            }
        }

        return GameSpriteAtlas(palettes: parsedPalettes, spritePaletteIds: spritePalIds, baked: baked)
    }

    private static func bake(
        rows: [String],
        palette: [String: SpriteRGBA],
        tint: SpriteRGBA?,
        keepEdge: Bool
    ) -> BakedSprite? {
        guard let first = rows.first, !first.isEmpty else { return nil }
        let width = first.count
        let height = rows.count
        var bytes = [UInt8](repeating: 0, count: width * height * 4)

        for (y, row) in rows.enumerated() {
            var x = 0
            for ch in row {
                defer { x += 1 }
                guard x < width, ch != "." else { continue }
                let key = String(ch)
                let color: SpriteRGBA?
                if let tint, !(keepEdge && ch == "o") {
                    color = tint
                } else {
                    color = palette[key]
                }
                guard let c = color else { continue }
                let idx = (y * width + x) * 4
                bytes[idx] = c.r
                bytes[idx + 1] = c.g
                bytes[idx + 2] = c.b
                bytes[idx + 3] = c.a
            }
        }

        return makeCGImage(bytes: bytes, width: width, height: height)
    }
}

/// Crisp nearest-neighbor SwiftUI preview of the player's 16x22 pixel hero (custom or equipped skin).
struct GameHeroSpriteView: View {
    @Environment(\.prismTokens) private var tokens

    let avatar: GameHeroAvatar?
    var boxSize: CGFloat = 44
    var overrideSkin: GameHeroSkinId? = nil
    var respectEquippedSkin: Bool = true

    var body: some View {
        let _ = GameSpriteAtlas.Readiness.shared.isLoaded
        let resolved = GameCosmeticStore.shared.resolvedHeroAvatar(
            serverAvatar: avatar,
            overrideSkin: overrideSkin,
            respectEquippedSkin: respectEquippedSkin
        )
        if let baked = GameSpriteAtlas.loadedIfReady?.heroSprite(for: resolved) {
            baked.swiftUIImage
                .resizable()
                .aspectRatio(contentMode: .fit)
                .frame(width: boxSize, height: boxSize)
        } else {
            Image(systemName: "person.fill")
                .font(.system(size: boxSize * 0.45, weight: .semibold))
                .foregroundStyle(tokens.prismIris)
                .frame(width: boxSize, height: boxSize)
        }
    }
}

/// Crisp nearest-neighbor SwiftUI preview of a single agent weapon sprite for armory lists and badges.
struct GameSpriteBadge: View {
    @Environment(\.prismTokens) private var tokens

    let harness: String?
    var boxSize: CGFloat = 24

    var body: some View {
        let _ = GameSpriteAtlas.Readiness.shared.isLoaded
        let spriteKey = GameSpriteAtlas.canonicalHarness(harness)
        if let spriteKey, let baked = GameSpriteAtlas.loadedIfReady?.sprite(spriteKey) {
            baked.swiftUIImage
                .resizable()
                .aspectRatio(contentMode: .fit)
                .frame(width: boxSize, height: boxSize)
        } else {
            Circle()
                .fill(GameSpriteAtlas.accentColor(for: harness, tokens: tokens))
                .frame(width: min(8, boxSize * 0.4), height: min(8, boxSize * 0.4))
                .frame(width: boxSize, height: boxSize)
        }
    }
}

/// Crisp nearest-neighbor SwiftUI preview of a monster sprite for HUD badges and target headers.
struct GameEnemySpriteView: View {
    @Environment(\.prismTokens) private var tokens

    let monsterName: String?
    var boxSize: CGFloat = 20

    var body: some View {
        let _ = GameSpriteAtlas.Readiness.shared.isLoaded
        if let baked = GameSpriteAtlas.loadedIfReady?.enemySprite(
            for: monsterName,
            flash: false,
            animated: false,
            time: 0
        ) {
            baked.swiftUIImage
                .resizable()
                .aspectRatio(contentMode: .fit)
                .frame(width: boxSize, height: boxSize)
        } else {
            Circle()
                .fill(tokens.danger)
                .frame(width: min(8, boxSize * 0.4), height: min(8, boxSize * 0.4))
                .frame(width: boxSize, height: boxSize)
        }
    }
}
