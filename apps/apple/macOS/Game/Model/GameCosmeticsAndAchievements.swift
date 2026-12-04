import Foundation
import Observation
import PrismDesign
import SartoProtocol
import SwiftUI

// MARK: - Attack Barrage VFX Catalog (12 Distinct Styles)

struct GameAttackVfxEntry: Identifiable, Sendable {
    let id: String
    let requiredPlans: Int
    /// Original 6 VFX are synced to the game server via `equipAttackVfx`;
    /// the extended 6 unlock from `plansCompleted` and persist client-side (forward-compatible if the server adds them).
    let serverSynced: Bool
    let symbol: String
}

// MARK: - Arena Stage Theme Catalog (6 Pixel-Art Worlds)

enum GameArenaThemeId: String, CaseIterable, Identifiable, Sendable {
    case classicTerminal = "classic-terminal"
    case neonArcade = "neon-arcade"
    case cyberMatrix = "cyber-matrix"
    case starlightObservatory = "starlight-observatory"
    case sakuraShrine = "sakura-shrine"
    case singularityHorizon = "singularity-horizon"

    var id: String { rawValue }
}

struct GameArenaThemeEntry: Identifiable, Sendable {
    let theme: GameArenaThemeId
    let symbol: String
    let unlockKind: UnlockCondition

    var id: String { theme.rawValue }

    enum UnlockCondition: Sendable {
        case free
        case chapter(Int)
        case plans(Int)
        case bossTitle(String, chapter: Int)
    }

    func isUnlocked(state: GameStateInfo) -> Bool {
        switch unlockKind {
        case .free:
            return true
        case .chapter(let ch):
            return state.chapter > ch
                || (state.chapter == ch && state.bossDefeated)
                || state.titles.contains("chapter-\(ch)-clear")
        case .plans(let n):
            return state.cosmetics.plansCompleted >= n
        case .bossTitle(let title, let ch):
            return state.titles.contains(title)
                || state.chapter > ch
                || (state.chapter == ch && state.bossDefeated)
        }
    }

    func unlockLabel(l10n: PrismL10n) -> String {
        switch unlockKind {
        case .free:
            return l10n.tr("game.cosmetic.unlock.free")
        case .chapter(let ch):
            return l10n.tr("game.cosmetic.unlock.chapter", "\(ch)")
        case .plans(let n):
            return l10n.tr("game.cosmetic.unlock.plans", "\(n)")
        case .bossTitle(_, let ch):
            return l10n.tr("game.cosmetic.unlock.boss", "\(ch)")
        }
    }
}

// MARK: - Hero Avatar Skin Catalog (8 16x22 Pixel Outfits)

enum GameHeroSkinId: String, CaseIterable, Identifiable, Sendable {
    case custom = "custom"
    case cyberHacker = "cyber-hacker"
    case pixelKnight = "pixel-knight"
    case neonNinja = "neon-ninja"
    case astroPilot = "astro-pilot"
    case arcadeMage = "arcade-mage"
    case rubberDuck = "rubber-duck"
    case singularityMech = "singularity-mech"

    var id: String { rawValue }
}

struct GameHeroSkinEntry: Identifiable, Sendable {
    let skin: GameHeroSkinId
    let unlockKind: UnlockCondition
    let presetAvatar: GameHeroAvatar?

    var id: String { skin.rawValue }

    enum UnlockCondition: Sendable {
        case free
        case bossTitle(String, chapter: Int)
        case chapter(Int)
        case plans(Int)
        case codexCount(Int)
        case eggOrPlans(Int)
    }

    func isUnlocked(state: GameStateInfo) -> Bool {
        switch unlockKind {
        case .free:
            return true
        case .bossTitle(let title, let ch):
            return state.titles.contains(title)
                || state.chapter > ch
                || (state.chapter == ch && state.bossDefeated)
        case .chapter(let ch):
            return state.chapter > ch
                || (state.chapter == ch && state.bossDefeated)
                || state.titles.contains("chapter-\(ch)-clear")
        case .plans(let n):
            return state.cosmetics.plansCompleted >= n
        case .codexCount(let n):
            return state.codex.discoveredCount >= n
        case .eggOrPlans(let n):
            let eggs: Set<String> = ["night-owl", "first-commit-of-the-day", "clean-sweep", "rubber-duck"]
            return state.cosmetics.plansCompleted >= n || state.titles.contains { eggs.contains($0) }
        }
    }

    func unlockLabel(l10n: PrismL10n) -> String {
        switch unlockKind {
        case .free:
            return l10n.tr("game.cosmetic.unlock.free")
        case .bossTitle(_, let ch):
            return l10n.tr("game.cosmetic.unlock.boss", "\(ch)")
        case .chapter(let ch):
            return l10n.tr("game.cosmetic.unlock.chapter", "\(ch)")
        case .plans(let n):
            return l10n.tr("game.cosmetic.unlock.plans", "\(n)")
        case .codexCount(let n):
            return l10n.tr("game.cosmetic.unlock.codex", "\(n)")
        case .eggOrPlans(let n):
            return l10n.tr("game.cosmetic.unlock.eggOrPlans", "\(n)")
        }
    }
}

// MARK: - Achievement & Badge Handbook Catalog

enum GameAchievementCategory: String, CaseIterable, Identifiable, Sendable {
    case all
    case bosses
    case plans
    case fleet
    case wingmen
    case eggs

    var id: String { rawValue }
}

enum GameAchievementRarity: Int, CaseIterable, Comparable, Sendable {
    case common = 0
    case rare = 1
    case epic = 2
    case legendary = 3
    case secret = 4

    static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
}

struct GameAchievementEntry: Identifiable, Sendable {
    let id: String
    let category: GameAchievementCategory
    let rarity: GameAchievementRarity
    let symbol: String
    let title: String
    let condition: String
    let earned: Bool
    let progressCurrent: Int?
    let progressTarget: Int?
    let progressUnit: String?
    let agentHarness: String?

    var progressFraction: Double {
        if earned { return 1.0 }
        guard let cur = progressCurrent, let target = progressTarget, target > 0 else { return 0 }
        return min(1.0, max(0.0, Double(cur) / Double(target)))
    }
}

// MARK: - Static Catalogs & Pixel Hero Art

enum GameCosmeticsCatalog {
    static let attackVfx: [GameAttackVfxEntry] = [
        GameAttackVfxEntry(id: "default", requiredPlans: 0, serverSynced: true, symbol: "dot.radiowaves.right"),
        GameAttackVfxEntry(id: "prism-beam", requiredPlans: 1, serverSynced: true, symbol: "rays"),
        GameAttackVfxEntry(id: "meteor-rain", requiredPlans: 3, serverSynced: true, symbol: "flame.fill"),
        GameAttackVfxEntry(id: "cyber-lightning", requiredPlans: 6, serverSynced: true, symbol: "bolt.fill"),
        GameAttackVfxEntry(id: "void-nova", requiredPlans: 12, serverSynced: true, symbol: "hurricane"),
        GameAttackVfxEntry(id: "pixel-confetti", requiredPlans: 20, serverSynced: true, symbol: "party.popper.fill"),
        GameAttackVfxEntry(id: "sakura-blade", requiredPlans: 35, serverSynced: false, symbol: "leaf.fill"),
        GameAttackVfxEntry(id: "frost-shard", requiredPlans: 50, serverSynced: false, symbol: "snowflake"),
        GameAttackVfxEntry(id: "binary-matrix", requiredPlans: 75, serverSynced: false, symbol: "chevron.left.forwardslash.chevron.right"),
        GameAttackVfxEntry(id: "solar-flare", requiredPlans: 100, serverSynced: false, symbol: "sun.max.fill"),
        GameAttackVfxEntry(id: "aurora-ribbon", requiredPlans: 130, serverSynced: false, symbol: "wind"),
        GameAttackVfxEntry(id: "chrono-glitch", requiredPlans: 160, serverSynced: false, symbol: "waveform.path.ecg"),
    ]

    static let serverSyncedVfxIDs: Set<String> = Set(attackVfx.filter(\.serverSynced).map(\.id))

    static func vfxEntry(for id: String) -> GameAttackVfxEntry? {
        attackVfx.first { $0.id == id }
    }

    static func isVfxUnlocked(_ entry: GameAttackVfxEntry, state: GameStateInfo) -> Bool {
        if entry.requiredPlans <= 0 { return true }
        if state.cosmetics.unlockedAttackVfx.contains(entry.id) { return true }
        return state.cosmetics.plansCompleted >= entry.requiredPlans
    }

    static let arenaThemes: [GameArenaThemeEntry] = [
        GameArenaThemeEntry(theme: .classicTerminal, symbol: "terminal.fill", unlockKind: .free),
        GameArenaThemeEntry(theme: .neonArcade, symbol: "building.2.fill", unlockKind: .chapter(2)),
        GameArenaThemeEntry(theme: .cyberMatrix, symbol: "number.square.fill", unlockKind: .plans(10)),
        GameArenaThemeEntry(theme: .starlightObservatory, symbol: "sparkles", unlockKind: .chapter(5)),
        GameArenaThemeEntry(theme: .sakuraShrine, symbol: "camera.macro", unlockKind: .plans(40)),
        GameArenaThemeEntry(theme: .singularityHorizon, symbol: "circle.hexagongrid.fill", unlockKind: .bossTitle("week1-champion", chapter: 7)),
    ]

    static let heroSkins: [GameHeroSkinEntry] = [
        GameHeroSkinEntry(skin: .custom, unlockKind: .free, presetAvatar: nil),
        GameHeroSkinEntry(skin: .cyberHacker, unlockKind: .free, presetAvatar: heroSkinCyberHacker),
        GameHeroSkinEntry(skin: .pixelKnight, unlockKind: .bossTitle("hydra-slayer", chapter: 1), presetAvatar: heroSkinPixelKnight),
        GameHeroSkinEntry(skin: .neonNinja, unlockKind: .plans(15), presetAvatar: heroSkinNeonNinja),
        GameHeroSkinEntry(skin: .astroPilot, unlockKind: .chapter(4), presetAvatar: heroSkinAstroPilot),
        GameHeroSkinEntry(skin: .arcadeMage, unlockKind: .codexCount(15), presetAvatar: heroSkinArcadeMage),
        GameHeroSkinEntry(skin: .rubberDuck, unlockKind: .eggOrPlans(60), presetAvatar: heroSkinRubberDuck),
        GameHeroSkinEntry(skin: .singularityMech, unlockKind: .bossTitle("week1-champion", chapter: 7), presetAvatar: heroSkinSingularityMech),
    ]

    static func heroSkinEntry(for id: GameHeroSkinId) -> GameHeroSkinEntry {
        heroSkins.first { $0.skin == id } ?? heroSkins[0]
    }

    static func arenaThemeEntry(for id: GameArenaThemeId) -> GameArenaThemeEntry {
        arenaThemes.first { $0.theme == id } ?? arenaThemes[0]
    }

    // MARK: - Handcrafted 16x22 Pixel Hero Outfits

    private static func makeHeroAvatar(palette: [String], rows: [String]) -> GameHeroAvatar {
        let joined = rows.joined()
        assert(rows.count == 22 && rows.allSatisfy { $0.count == 16 }, "Hero skin must be exactly 16x22")
        return GameHeroAvatar(v: 1, w: 16, h: 22, palette: palette, pixels: joined)
    }

    /// Cyber Hacker: dark hood, glowing cyan AR visor, iris hoodie trim.
    private static let heroSkinCyberHacker = makeHeroAvatar(
        palette: [
            "#1b1726", "#1c2338", "#2d3a5c", "#00e5ff",
            "#b2f7ff", "#f1c3a0", "#c48466", "#232b44",
            "#7c4dff", "#161a29", "#2a324d", "#e8edf4",
            "#00c8ff",
        ],
        rows: [
            ".....000000.....",
            "...0011221100...",
            "..011222221110..",
            ".01122111112110.",
            ".01110000000110.",
            ".01103344333010.",
            ".01103433343010.",
            ".01100000000010.",
            "..010655555600..",
            "....00555560....",
            "...0880660880...",
            "..077887788770..",
            ".07727777772770.",
            ".07777788775570.",
            ".0777777770660..",
            "..07777777770...",
            "..08888888880...",
            "...099999990....",
            "...0a9900a90....",
            "...0a9900a90....",
            "...0bbb00bbb0...",
            "...0ccc00ccc0...",
        ]
    )

    /// Pixel Knight: steel helm with crimson plume, cobalt cape and gold trim.
    private static let heroSkinPixelKnight = makeHeroAvatar(
        palette: [
            "#1b1726", "#e04f5f", "#ff8fa3", "#9aa8be",
            "#dce5f4", "#232a3b", "#2851a3", "#4c82e8",
            "#f0c040", "#68748a", "#b7c4d8",
        ],
        rows: [
            ".....0000.......",
            "....0122100.....",
            "...0111034400...",
            "....0003444430..",
            "...03444444430..",
            "...03405555500..",
            "...03405555500..",
            "...0330444440...",
            "....033444430...",
            ".....0033300....",
            "..0608888880....",
            ".067067777660...",
            ".0660677876630..",
            ".0660677876440..",
            ".0660666666330..",
            ".066088888800...",
            "..0606666660....",
            "...099999990....",
            "...0a9900a90....",
            "...0a9900a90....",
            "...0343003430...",
            "...0999009990...",
        ]
    )

    /// Neon Ninja: shadow hood, glowing amber eye slit, flowing crimson scarf.
    private static let heroSkinNeonNinja = makeHeroAvatar(
        palette: [
            "#1b1726", "#241e38", "#3d3160", "#f1c3a0",
            "#ffb703", "#e63946", "#ff758f", "#181426",
            "#635094", "#94a3b8",
        ],
        rows: [
            ".....000000.....",
            "...0011221100...",
            "..011222211110..",
            "..011111111110..",
            "..011000000000..",
            "..010334334330..",
            "..010333333330..",
            "..011000000000..",
            ".056505555550...",
            "0565056655650...",
            "0550011221110...",
            ".00.0122111110..",
            "...012118811330.",
            "...011118811030.",
            "...01111111100..",
            "...0888888880...",
            "...0111111110...",
            "...0777777770...",
            "...0277002770...",
            "...0277002770...",
            "...0999009990...",
            "...0777007770...",
        ]
    )

    /// Astro Pilot: rounded white helmet, gold visor glint, orange mission pack.
    private static let heroSkinAstroPilot = makeHeroAvatar(
        palette: [
            "#1b1726", "#eef2f7", "#c4cedc", "#f59e0b",
            "#fde68a", "#ea580c", "#fb923c", "#475569",
            "#38bdf8",
        ],
        rows: [
            "....00000000....",
            "...0111111110...",
            "..011111111110..",
            "..011000000010..",
            "..010344333300..",
            "..010343333300..",
            "..010333333300..",
            "..011000000010..",
            "...0211111120...",
            "....00777700....",
            ".056011111110...",
            ".0560118811110..",
            ".05501111115110.",
            ".05501155115220.",
            ".0550211111200..",
            "..00077777770...",
            "...0211111120...",
            "...0222222220...",
            "...0122001220...",
            "...0122001220...",
            "...0565005650...",
            "...0777007770...",
        ]
    )

    /// Arcade Mage: star-banded pointed wizard hat, iris robes, arcane gem.
    private static let heroSkinArcadeMage = makeHeroAvatar(
        palette: [
            "#1b1726", "#4c2a85", "#7c4dff", "#fbbf24",
            "#f1c3a0", "#c48466", "#38bdf8", "#2e1a54",
            "#e2e8f0",
        ],
        rows: [
            ".......00.......",
            "......0220......",
            ".....012210.....",
            "....01232110....",
            "...0112221110...",
            "..033333333330..",
            ".01111111111110.",
            "..000054444000..",
            "....054044040...",
            "....054444440...",
            ".....0054500....",
            "...01223632210..",
            "..0122113112210.",
            "..0121113111440.",
            "..0111113111050.",
            "..071111311170..",
            "..071113331170..",
            "..071111111170..",
            "..077111111770..",
            "...0888008880...",
            "...0777007770...",
            "................",
        ]
    )

    /// Rubber Duck Hoodie: cozy duck-billed yellow onesie & orange duck slippers.
    private static let heroSkinRubberDuck = makeHeroAvatar(
        palette: [
            "#1b1726", "#facc15", "#fef08a", "#eab308",
            "#f97316", "#fb923c", "#f1c3a0", "#c48466",
            "#38bdf8", "#334155",
        ],
        rows: [
            ".....000000.....",
            "...0012221100...",
            "..012210112210..",
            "..0111111111450.",
            "..0110000000440.",
            "..010766666000..",
            "..01066066060...",
            "..01066666660...",
            "...007666670....",
            "....01188110....",
            "...0121881210...",
            "..012211112210..",
            "..0121111111660.",
            "..0111111111070.",
            "..031111111130..",
            "..033333333330..",
            "...0999999990...",
            "...0999009990...",
            "...0999009990...",
            "..045540045540..",
            "..044440044440..",
            "................",
        ]
    )

    /// Singularity Mech: gold-trimmed dark mech armor with glowing cyan reactor core.
    private static let heroSkinSingularityMech = makeHeroAvatar(
        palette: [
            "#1b1726", "#1e293b", "#334155", "#f59e0b",
            "#fde047", "#22d3ee", "#a5f3fc", "#6366f1",
            "#64748b",
        ],
        rows: [
            "......0340......",
            "....00344300....",
            "...0122222210...",
            "..031222222130..",
            "..010566555010..",
            "..010555555010..",
            "..011000000110..",
            "...0122332210...",
            "....00111100....",
            "..073034430370..",
            ".07710122101770.",
            ".01210156101210.",
            ".01210155101340.",
            ".01110122101110.",
            "..000034430000..",
            "...0122222210...",
            "...0111111110...",
            "...0211002110...",
            "...0341003410...",
            "...0211002110...",
            "...0888008880...",
            "...0555005550...",
        ]
    )

    // MARK: - Complete Achievement & Badge Handbook Builder

    static let officialAgents: [String] = [
        "claude-code", "codex", "antigravity", "deepseek", "opencode", "pi", "qwen", "goose", "cline",
    ]

    private static let bossAchievementIDs: [String] = [
        "hydra-slayer", "colossus-breaker", "abyss-purger", "lock-master",
        "horizon-walker", "zero-downtime", "week1-champion",
    ]
    private static let planAchievementThresholds: [(id: String, count: Int)] = [
        ("plan-finisher", 1), ("milestone-crusher", 5),
        ("sprint-legend", 15), ("zero-backlog", 30),
    ]
    private static let fleetAchievementIDs: [String] = [
        "dual-runtime", "polyglot-orchestrator", "full-fleet",
    ]
    private static let eggAchievementIDs: [String] = [
        "night-owl", "first-commit-of-the-day", "clean-sweep", "rubber-duck",
    ]
    private static let staticKnownAchievementIDs: Set<String> = {
        var ids = Set<String>()
        ids.formUnion(bossAchievementIDs)
        for ch in 2...7 { ids.insert("chapter-\(ch)-clear") }
        for p in planAchievementThresholds { ids.insert(p.id) }
        ids.formUnion(fleetAchievementIDs)
        for agent in officialAgents {
            ids.insert("\(agent)-adept")
            ids.insert("\(agent)-master")
            ids.insert("\(agent)-ascended")
        }
        ids.formUnion(eggAchievementIDs)
        return ids
    }()

    private static func canonicalWeaponMap(from weapons: [GameWeaponInfo]) -> [String: GameWeaponInfo] {
        var map: [String: GameWeaponInfo] = [:]
        map.reserveCapacity(weapons.count)
        for w in weapons {
            let key = GameSpriteAtlas.canonicalHarness(w.harness) ?? w.harness
            if let existing = map[key] {
                if w.level > existing.level || (w.level == existing.level && w.minutes > existing.minutes) {
                    map[key] = w
                }
            } else {
                map[key] = w
            }
        }
        return map
    }

    /// Lightweight achievement counter for sidebar badges without building ~50 localized entries.
    static func achievementCounts(state: GameStateInfo) -> (earned: Int, total: Int) {
        let earnedSet = Set(state.titles)
        let plansDone = state.cosmetics.plansCompleted
        let tuningLv = state.tuning?.level ?? 0
        let weaponMap = canonicalWeaponMap(from: state.weapons)

        var earned = 0
        for id in bossAchievementIDs where earnedSet.contains(id) { earned += 1 }
        for ch in 2...7 where earnedSet.contains("chapter-\(ch)-clear") { earned += 1 }
        for p in planAchievementThresholds where earnedSet.contains(p.id) || plansDone >= p.count { earned += 1 }
        for id in fleetAchievementIDs where earnedSet.contains(id) { earned += 1 }
        for agent in officialAgents {
            if earnedSet.contains("\(agent)-adept") { earned += 1 }
            if earnedSet.contains("\(agent)-master") { earned += 1 }
            let wLv = weaponMap[agent]?.level ?? 0
            if earnedSet.contains("\(agent)-ascended") || (tuningLv >= 20 && wLv >= GameTuning.masterLevel) {
                earned += 1
            }
        }
        for id in eggAchievementIDs where earnedSet.contains(id) { earned += 1 }

        let extraEarned = earnedSet.subtracting(staticKnownAchievementIDs).count
        return (earned: earned + extraEarned, total: staticKnownAchievementIDs.count + extraEarned)
    }

    static func buildAchievements(state: GameStateInfo, l10n: PrismL10n) -> [GameAchievementEntry] {
        let earnedSet = Set(state.titles)
        var list: [GameAchievementEntry] = []
        var knownIDs = Set<String>()

        func appendEntry(_ entry: GameAchievementEntry) {
            knownIDs.insert(entry.id)
            list.append(entry)
        }

        // 1. Campaign Bosses (Chapters 1..7)
        let bossSpecs: [(id: String, ch: Int, rarity: GameAchievementRarity, symbol: String)] = [
            ("hydra-slayer", 1, .rare, "shield.lefthalf.filled"),
            ("colossus-breaker", 2, .rare, "bolt.shield.fill"),
            ("abyss-purger", 3, .epic, "tornado"),
            ("lock-master", 4, .epic, "lock.open.fill"),
            ("horizon-walker", 5, .epic, "moon.stars.fill"),
            ("zero-downtime", 6, .legendary, "checkmark.shield.fill"),
            ("week1-champion", 7, .legendary, "crown.fill"),
        ]
        for b in bossSpecs {
            let earned = earnedSet.contains(b.id)
            appendEntry(GameAchievementEntry(
                id: b.id,
                category: .bosses,
                rarity: b.rarity,
                symbol: b.symbol,
                title: GameFormatting.titleDisplayName(b.id, l10n: l10n),
                condition: l10n.tr("game.ach.cond.boss.\(b.ch)"),
                earned: earned,
                progressCurrent: earned ? 1 : (state.chapter >= b.ch ? 0 : nil),
                progressTarget: earned ? 1 : (state.chapter >= b.ch ? 1 : nil),
                progressUnit: nil,
                agentHarness: nil
            ))
        }

        // Chapter clear milestones (Chapters 2..7 + any earned endless chapter >= 8)
        let extraChapters = Set(state.titles.compactMap { t -> Int? in
            guard t.hasPrefix("chapter-"), t.hasSuffix("-clear") else { return nil }
            let raw = String(t.dropFirst("chapter-".count).dropLast("-clear".count))
            return Int(raw)
        }.filter { $0 >= 8 }).sorted()
        let chapters = Array(2...7) + extraChapters
        for ch in chapters {
            let id = "chapter-\(ch)-clear"
            let earned = earnedSet.contains(id)
            let rarity: GameAchievementRarity = ch >= 8 ? .legendary : (ch >= 5 ? .epic : (ch >= 4 ? .rare : .common))
            appendEntry(GameAchievementEntry(
                id: id,
                category: .bosses,
                rarity: rarity,
                symbol: ch >= 8 ? "infinity.circle.fill" : "flag.checkered",
                title: GameFormatting.titleDisplayName(id, l10n: l10n),
                condition: l10n.tr("game.ach.cond.chapterClear", "\(ch)"),
                earned: earned,
                progressCurrent: earned ? 10 : (state.chapter == ch ? min(10, state.stage) : (state.chapter > ch ? 10 : 0)),
                progressTarget: 10,
                progressUnit: l10n.tr("game.ach.unit.stages"),
                agentHarness: nil
            ))
        }

        // 2. Multi-step Todo Plan Milestones
        let plansDone = state.cosmetics.plansCompleted
        let planSpecs: [(id: String, count: Int, rarity: GameAchievementRarity, symbol: String)] = [
            ("plan-finisher", 1, .common, "checklist.checked"),
            ("milestone-crusher", 5, .rare, "flame.fill"),
            ("sprint-legend", 15, .epic, "hare.fill"),
            ("zero-backlog", 30, .legendary, "sparkles"),
        ]
        for p in planSpecs {
            let earned = earnedSet.contains(p.id) || plansDone >= p.count
            appendEntry(GameAchievementEntry(
                id: p.id,
                category: .plans,
                rarity: p.rarity,
                symbol: p.symbol,
                title: GameFormatting.titleDisplayName(p.id, l10n: l10n),
                condition: l10n.tr("game.ach.cond.plans", "\(p.count)"),
                earned: earned,
                progressCurrent: min(plansDone, p.count),
                progressTarget: p.count,
                progressUnit: l10n.tr("game.ach.unit.plans"),
                agentHarness: nil
            ))
        }

        // 3. Multi-Agent Fleet Collaboration
        let qualifiedAgents = state.weapons.filter { $0.minutes >= 30 }.count
        let fleetSpecs: [(id: String, count: Int, rarity: GameAchievementRarity, symbol: String)] = [
            ("dual-runtime", 2, .common, "person.2.fill"),
            ("polyglot-orchestrator", 3, .rare, "person.3.fill"),
            ("full-fleet", 4, .epic, "airplane.circle.fill"),
        ]
        for f in fleetSpecs {
            let earned = earnedSet.contains(f.id)
            appendEntry(GameAchievementEntry(
                id: f.id,
                category: .fleet,
                rarity: f.rarity,
                symbol: f.symbol,
                title: GameFormatting.titleDisplayName(f.id, l10n: l10n),
                condition: l10n.tr("game.ach.cond.fleet", "\(f.count)"),
                earned: earned,
                progressCurrent: earned ? f.count : min(qualifiedAgents, f.count),
                progressTarget: f.count,
                progressUnit: l10n.tr("game.ach.unit.agents"),
                agentHarness: nil
            ))
        }

        // 4. Agent Wingman Mastery (Adept Lv.6, Master Lv.17, Ascended +20 & Master)
        let weaponMap = canonicalWeaponMap(from: state.weapons)
        let orderedAgents = officialAgents.sorted { a, b in
            let la = weaponMap[a]?.level ?? -1
            let lb = weaponMap[b]?.level ?? -1
            if la != lb { return la > lb }
            return (officialAgents.firstIndex(of: a) ?? 99) < (officialAgents.firstIndex(of: b) ?? 99)
        }
        let tuningLv = state.tuning?.level ?? 0
        for agent in orderedAgents {
            let wLv = weaponMap[agent]?.level ?? 0
            let name = GameFormatting.canonicalAgentDisplayName(agent)

            let adeptID = "\(agent)-adept"
            let adeptEarned = earnedSet.contains(adeptID)
            appendEntry(GameAchievementEntry(
                id: adeptID,
                category: .wingmen,
                rarity: .common,
                symbol: "star.leadinghalf.filled",
                title: GameFormatting.titleDisplayName(adeptID, l10n: l10n),
                condition: l10n.tr("game.ach.cond.adept", name, "\(GameTuning.adeptLevel)"),
                earned: adeptEarned,
                progressCurrent: adeptEarned ? GameTuning.adeptLevel : min(wLv, GameTuning.adeptLevel),
                progressTarget: GameTuning.adeptLevel,
                progressUnit: l10n.tr("game.ach.unit.level"),
                agentHarness: agent
            ))

            let masterID = "\(agent)-master"
            let masterEarned = earnedSet.contains(masterID)
            appendEntry(GameAchievementEntry(
                id: masterID,
                category: .wingmen,
                rarity: .epic,
                symbol: "star.circle.fill",
                title: GameFormatting.titleDisplayName(masterID, l10n: l10n),
                condition: l10n.tr("game.ach.cond.master", name, "\(GameTuning.masterLevel)"),
                earned: masterEarned,
                progressCurrent: masterEarned ? GameTuning.masterLevel : min(wLv, GameTuning.masterLevel),
                progressTarget: GameTuning.masterLevel,
                progressUnit: l10n.tr("game.ach.unit.level"),
                agentHarness: agent
            ))

            let ascID = "\(agent)-ascended"
            let ascEarned = earnedSet.contains(ascID) || (tuningLv >= 20 && wLv >= GameTuning.masterLevel)
            let ascSteps = min(tuningLv, 20) + min(wLv, GameTuning.masterLevel)
            let ascTotal = 20 + GameTuning.masterLevel
            appendEntry(GameAchievementEntry(
                id: ascID,
                category: .wingmen,
                rarity: .legendary,
                symbol: "laurel.leading",
                title: GameFormatting.titleDisplayName(ascID, l10n: l10n),
                condition: l10n.tr("game.ach.cond.ascended", name, "\(GameTuning.masterLevel)"),
                earned: ascEarned,
                progressCurrent: ascEarned ? ascTotal : ascSteps,
                progressTarget: ascTotal,
                progressUnit: nil,
                agentHarness: agent
            ))
        }

        // 5. Secret Easter Egg Badges
        let eggSpecs: [(id: String, symbol: String)] = [
            ("night-owl", "moon.zzz.fill"),
            ("first-commit-of-the-day", "sunrise.fill"),
            ("clean-sweep", "wind.snow"),
            ("rubber-duck", "bubble.left.and.exclamationmark.bubble.right.fill"),
        ]
        for e in eggSpecs {
            let earned = earnedSet.contains(e.id)
            appendEntry(GameAchievementEntry(
                id: e.id,
                category: .eggs,
                rarity: .secret,
                symbol: e.symbol,
                title: GameFormatting.titleDisplayName(e.id, l10n: l10n),
                condition: l10n.tr("game.ach.cond.egg.\(e.id)"),
                earned: earned,
                progressCurrent: nil,
                progressTarget: nil,
                progressUnit: nil,
                agentHarness: nil
            ))
        }

        // 6. Any unknown future server title earned by the player so nothing earned is ever hidden.
        for raw in state.titles where !knownIDs.contains(raw) {
            appendEntry(GameAchievementEntry(
                id: raw,
                category: .eggs,
                rarity: .epic,
                symbol: "seal.fill",
                title: GameFormatting.titleDisplayName(raw, l10n: l10n),
                condition: l10n.tr("game.ach.cond.special"),
                earned: true,
                progressCurrent: nil,
                progressTarget: nil,
                progressUnit: nil,
                agentHarness: nil
            ))
        }

        return list
    }
}

// MARK: - Observable Cosmetic & Showcase Store

@Observable
@MainActor
final class GameCosmeticStore {
    static let shared = GameCosmeticStore()

    private enum Keys {
        static let localVfx = "sarto.game.cosmetic.localAttackVfx"
        static let arenaTheme = "sarto.game.cosmetic.arenaTheme"
        static let heroSkin = "sarto.game.cosmetic.heroSkin"
        static let pinnedBadges = "sarto.game.cosmetic.pinnedBadges"
    }

    var localAttackVfx: String? {
        didSet {
            if let v = localAttackVfx {
                UserDefaults.standard.set(v, forKey: Keys.localVfx)
            } else {
                UserDefaults.standard.removeObject(forKey: Keys.localVfx)
            }
        }
    }

    var arenaTheme: GameArenaThemeId {
        didSet {
            UserDefaults.standard.set(arenaTheme.rawValue, forKey: Keys.arenaTheme)
        }
    }

    var heroSkin: GameHeroSkinId {
        didSet {
            UserDefaults.standard.set(heroSkin.rawValue, forKey: Keys.heroSkin)
        }
    }

    var pinnedBadges: [String] {
        didSet {
            UserDefaults.standard.set(pinnedBadges, forKey: Keys.pinnedBadges)
        }
    }

    private init() {
        localAttackVfx = UserDefaults.standard.string(forKey: Keys.localVfx)
        if let rawTheme = UserDefaults.standard.string(forKey: Keys.arenaTheme),
           let parsed = GameArenaThemeId(rawValue: rawTheme)
        {
            arenaTheme = parsed
        } else {
            arenaTheme = .classicTerminal
        }
        if let rawSkin = UserDefaults.standard.string(forKey: Keys.heroSkin),
           let parsed = GameHeroSkinId(rawValue: rawSkin)
        {
            heroSkin = parsed
        } else {
            heroSkin = .custom
        }
        pinnedBadges = UserDefaults.standard.stringArray(forKey: Keys.pinnedBadges) ?? []
    }

    /// Unlocked cosmetics for the currently signed-in game account, so switching accounts on the
    /// same Mac never renders locked skins/themes while preserving saved preferences per account.
    private(set) var unlockedArenaThemes: Set<GameArenaThemeId>? = nil
    private(set) var unlockedHeroSkins: Set<GameHeroSkinId>? = nil

    func syncUnlockedCosmetics(for state: GameStateInfo?) {
        guard let state else {
            unlockedArenaThemes = nil
            unlockedHeroSkins = nil
            return
        }
        let nextThemes = Set(
            GameCosmeticsCatalog.arenaThemes.filter { $0.isUnlocked(state: state) }.map(\.theme)
        )
        if unlockedArenaThemes != nextThemes {
            unlockedArenaThemes = nextThemes
        }
        let nextSkins = Set(
            GameCosmeticsCatalog.heroSkins.filter { $0.isUnlocked(state: state) }.map(\.skin)
        )
        if unlockedHeroSkins != nextSkins {
            unlockedHeroSkins = nextSkins
        }
    }

    var effectiveArenaTheme: GameArenaThemeId {
        if let unlocked = unlockedArenaThemes, !unlocked.contains(arenaTheme) {
            return .classicTerminal
        }
        return arenaTheme
    }

    var effectiveHeroSkin: GameHeroSkinId {
        if let unlocked = unlockedHeroSkins, !unlocked.contains(heroSkin) {
            return .custom
        }
        return heroSkin
    }

    /// Resolves the active Attack VFX id: honors an unlocked client-extended override if set, otherwise server's equipped VFX.
    func effectiveAttackVfx(for state: GameStateInfo?) -> String {
        guard let state else { return "default" }
        if let local = localAttackVfx,
           let entry = GameCosmeticsCatalog.vfxEntry(for: local),
           GameCosmeticsCatalog.isVfxUnlocked(entry, state: state)
        {
            return local
        }
        let serverVfx = state.cosmetics.attackVfx
        return serverVfx.isEmpty ? "default" : serverVfx
    }

    /// Resolves the pixel hero avatar, applying the equipped Hero Skin unless `.custom` is selected.
    func resolvedHeroAvatar(
        serverAvatar: GameHeroAvatar?,
        overrideSkin: GameHeroSkinId? = nil,
        respectEquippedSkin: Bool = true
    ) -> GameHeroAvatar? {
        let active = overrideSkin ?? (respectEquippedSkin ? effectiveHeroSkin : .custom)
        if active == .custom { return serverAvatar }
        return GameCosmeticsCatalog.heroSkinEntry(for: active).presetAvatar ?? serverAvatar
    }

    /// Returns up to 3 featured badges for display on the Wingmen showcase strip.
    func showcaseBadges(from achievements: [GameAchievementEntry]) -> [GameAchievementEntry] {
        let earnedByID = Dictionary(
            achievements.filter(\.earned).map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        var out: [GameAchievementEntry] = []
        for id in pinnedBadges {
            if let hit = earnedByID[id] { out.append(hit) }
            if out.count >= 3 { return out }
        }
        // Fill remaining slots with highest rarity earned medals.
        let remaining = achievements
            .filter { item in item.earned && !out.contains(where: { $0.id == item.id }) }
            .sorted { a, b in
                if a.rarity != b.rarity { return a.rarity > b.rarity }
                return a.id < b.id
            }
        for item in remaining {
            out.append(item)
            if out.count >= 3 { break }
        }
        return out
    }

    func togglePinnedBadge(_ id: String) {
        if let idx = pinnedBadges.firstIndex(of: id) {
            pinnedBadges.remove(at: idx)
        } else {
            var next = pinnedBadges
            if next.count >= 3 { next.removeFirst() }
            next.append(id)
            pinnedBadges = next
        }
    }

    func isBadgePinned(_ id: String) -> Bool {
        pinnedBadges.contains(id)
    }
}
