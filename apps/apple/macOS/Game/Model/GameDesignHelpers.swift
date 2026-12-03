import PrismDesign
import SartoProtocol
import SwiftUI

/// Contrast-safe ink helpers for spectrum fills (`prismAmber`, `prismCobalt`, `danger`, `prismIris`, `success`)
/// so text stays legible across all 4 palettes (Obsidian, Warm, Crystal, Alabaster) × 6 accents.
enum GameInk {
    /// High-contrast ink over saturated fills (`prismCobalt`, `prismIris`, gradients): dark ink on
    /// bright accents in dark palettes (>= 5.1:1), white on deep accents in light palettes (>= 4.6:1).
    static func onSolid(_ tokens: PrismTokens) -> Color {
        tokens.palette.isDark ? tokens.background : .white
    }

    /// High-contrast ink over `prismAmber` fills: >= 10.3:1 on Obsidian/Warm, 6.59:1 on Crystal,
    /// and 5.15:1 on Alabaster (where `tokens.foreground` drops to 4.39:1 on #B46D1E).
    static func onAmber(_ tokens: PrismTokens) -> Color {
        tokens.palette.isDark ? tokens.background : tokens.island.onPrimaryButton
    }

    /// High-contrast ink over `danger`: dark ink on bright coral in dark palettes (e.g. Warm), white on deep crimson in light palettes.
    static func onDanger(_ tokens: PrismTokens) -> Color {
        tokens.palette.isDark ? tokens.background : .white
    }

    /// High-contrast ink over `success`: dark background ink on bright emerald in dark palettes, white in light palettes.
    static func onSuccess(_ tokens: PrismTokens) -> Color {
        tokens.palette.isDark ? tokens.background : .white
    }
}

/// Shared localization, formatting, local power simulation and merge/order helpers for the Pixel Arcade UI.
enum GameFormatting {
    static let allSchools = ["review", "search", "rewrite", "orchestrate"]
    static let allMaterials = ["log", "index", "patch", "pipeline"]

    struct MergeCandidate: Equatable, Sendable {
        let school: String
        let tier: Int
        let cardIds: [String]
        let needCompute: Int
        let needMaterial: Int
        let materialKey: String
        var canAfford: Bool
        /// Simulated power change of the merge, after the game service refills the freed slots.
        var powerDelta: Int = 0
    }

    struct EquipDeltaSimulation: Sendable {
        let delta: Int
        let targetSlot: Int
    }

    struct OptimalOrderResult: Sendable {
        let gain: Int
        let order: [String?]
    }

    private struct MainCardSpec {
        let rarity: String
        let kind: String
        let baseVal: Double
        let frontChipsBonus: Double
        let distinctChipsScale: Double
        let startChipsPct: Double
        let edgeMultBonus: Double
        let rightmostBonus: Double
        let leftmostBonus: Double
        let centerBonus: Double
        let flushBonus: Double
        let sameSchoolScale: Double
        let distinctSchoolScale: Double
        let coatedScale: Double
        let polyScale: Double
        let setScale: Double
        let bankScale: Double
        let bountyCoins: Int
        let hasteBonus: Double
        let bossBonus: Double
        let critRateBonus: Double
        let critDamageBonus: Double
        let packRebate: Double

        var isProtectedMechanic: Bool {
            rarity == "legendary" || rarity == "epic"
                || kind == "copyRight" || kind == "retrigger" || kind == "mirrorBoth"
                || bountyCoins > 0 || hasteBonus > 0 || bossBonus > 0
                || critRateBonus > 0 || coatedScale > 0 || bankScale > 0
                || polyScale > 0 || setScale > 0 || packRebate > 0
        }

        init(
            rarity: String = "common",
            kind: String,
            baseVal: Double,
            frontChipsBonus: Double = 0,
            distinctChipsScale: Double = 0,
            startChipsPct: Double = 0,
            edgeMultBonus: Double = 0,
            rightmostBonus: Double = 0,
            leftmostBonus: Double = 0,
            centerBonus: Double = 0,
            flushBonus: Double = 0,
            sameSchoolScale: Double = 0,
            distinctSchoolScale: Double = 0,
            coatedScale: Double = 0,
            polyScale: Double = 0,
            setScale: Double = 0,
            bankScale: Double = 0,
            bountyCoins: Int = 0,
            hasteBonus: Double = 0,
            bossBonus: Double = 0,
            critRateBonus: Double = 0,
            critDamageBonus: Double = 0,
            packRebate: Double = 0
        ) {
            self.rarity = rarity
            self.kind = kind
            self.baseVal = baseVal
            self.frontChipsBonus = frontChipsBonus
            self.distinctChipsScale = distinctChipsScale
            self.startChipsPct = startChipsPct
            self.edgeMultBonus = edgeMultBonus
            self.rightmostBonus = rightmostBonus
            self.leftmostBonus = leftmostBonus
            self.centerBonus = centerBonus
            self.flushBonus = flushBonus
            self.sameSchoolScale = sameSchoolScale
            self.distinctSchoolScale = distinctSchoolScale
            self.coatedScale = coatedScale
            self.polyScale = polyScale
            self.setScale = setScale
            self.bankScale = bankScale
            self.bountyCoins = bountyCoins
            self.hasteBonus = hasteBonus
            self.bossBonus = bossBonus
            self.critRateBonus = critRateBonus
            self.critDamageBonus = critDamageBonus
            self.packRebate = packRebate
        }
    }

    private static let mainCardSpecs: [String: MainCardSpec] = [
        // Common (8)
        "search-rag": MainCardSpec(rarity: "common", kind: "chips", baseVal: 26, frontChipsBonus: 0.15),
        "orch-pipe": MainCardSpec(rarity: "common", kind: "chips", baseVal: 22, distinctChipsScale: 0.06),
        "review-shield": MainCardSpec(rarity: "common", kind: "mult", baseVal: 1.35, startChipsPct: 0.12),
        "search-index": MainCardSpec(rarity: "common", kind: "mult", baseVal: 1.45, critRateBonus: 0.04),
        "rewrite-spark": MainCardSpec(rarity: "common", kind: "mult", baseVal: 1.5, edgeMultBonus: 0.55),
        "review-bounty": MainCardSpec(rarity: "common", kind: "mult", baseVal: 1.25, bountyCoins: 2),
        "orch-pair": MainCardSpec(rarity: "common", kind: "xmult", baseVal: 1.11, rightmostBonus: 0.22),
        "search-crit": MainCardSpec(rarity: "common", kind: "xmult", baseVal: 1.12, leftmostBonus: 0.22),
        // Rare (9)
        "rewrite-overdrive": MainCardSpec(rarity: "rare", kind: "chips", baseVal: 21, hasteBonus: 0.1),
        "review-combo": MainCardSpec(rarity: "rare", kind: "mult", baseVal: 1.6),
        "orch-swarm": MainCardSpec(rarity: "rare", kind: "xmult", baseVal: 1.09, sameSchoolScale: 0.09),
        "search-spectrum": MainCardSpec(rarity: "rare", kind: "xmult", baseVal: 1.1, distinctSchoolScale: 0.1),
        "review-monolith": MainCardSpec(rarity: "rare", kind: "xmult", baseVal: 1.1, flushBonus: 0.2),
        "rewrite-railgun": MainCardSpec(rarity: "rare", kind: "xmult", baseVal: 1.11, centerBonus: 0.24),
        "review-shatter": MainCardSpec(rarity: "rare", kind: "xmult", baseVal: 1.11, bossBonus: 0.3),
        "search-sniper": MainCardSpec(rarity: "rare", kind: "xmult", baseVal: 1.08, critRateBonus: 0.08, critDamageBonus: 0.55),
        "rewrite-clock": MainCardSpec(rarity: "rare", kind: "xmult", baseVal: 1.08, hasteBonus: 0.16),
        // Epic (7)
        "orch-nexus": MainCardSpec(rarity: "epic", kind: "xmult", baseVal: 1.1, coatedScale: 0.06),
        "review-vaultlord": MainCardSpec(rarity: "epic", kind: "xmult", baseVal: 1.09, bankScale: 0.015, bountyCoins: 3),
        "search-overload": MainCardSpec(rarity: "epic", kind: "xmult", baseVal: 1.09, critRateBonus: 0.12, critDamageBonus: 0.35),
        "orch-tax": MainCardSpec(rarity: "epic", kind: "chips", baseVal: 19, packRebate: 0.08),
        "rewrite-turbo": MainCardSpec(rarity: "epic", kind: "xmult", baseVal: 1.14),
        "search-prism-core": MainCardSpec(rarity: "epic", kind: "xmult", baseVal: 1.12, polyScale: 0.09),
        "review-catalyst": MainCardSpec(rarity: "epic", kind: "xmult", baseVal: 1.1, setScale: 0.16),
        // Legendary (4)
        "joker-blueprint": MainCardSpec(rarity: "legendary", kind: "copyRight", baseVal: 0),
        "rewrite-echo": MainCardSpec(rarity: "legendary", kind: "retrigger", baseVal: 1.0),
        "rewrite-cascade": MainCardSpec(rarity: "legendary", kind: "retrigger", baseVal: 1.0, hasteBonus: 0.08),
        "orch-mirror": MainCardSpec(rarity: "legendary", kind: "mirrorBoth", baseVal: 0.55),
    ]

    private static let defaultDefBySchool: [String: String] = [
        "review": "review-shield",
        "search": "search-rag",
        "rewrite": "rewrite-turbo",
        "orchestrate": "orch-pipe",
    ]

    static func openRegistration(store: GameStore, palette: PrismPalette, l10n: PrismL10n) {
        let theme = palette.rawValue
        let lang = l10n.resolvedCode.hasPrefix("zh") ? "zh-CN" : "en"
        Task { await store.openRegistration(theme: theme, lang: lang) }
    }

    /// A chip's tier as the badges show it, such as `T3`.
    static func tierLabel(_ tier: Int, l10n: PrismL10n) -> String {
        l10n.tr("game.card.tierShort", "\(tier)")
    }

    static func schoolName(_ key: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.school.\(key)") ?? key
    }

    static func schoolColor(_ key: String, tokens: PrismTokens) -> Color {
        switch key {
        case "review": tokens.prismAmber
        case "search": tokens.prismCobalt
        case "rewrite": tokens.prismCoral
        default: tokens.prismIris
        }
    }

    /// Contrast-safe foreground ink for a school label on light and dark surfaces.
    static func schoolTextColor(_ key: String, tokens: PrismTokens) -> Color {
        key == "review" ? tokens.prismAmberInk : schoolColor(key, tokens: tokens)
    }

    static func materialKey(for school: String) -> String {
        switch school {
        case "review": "log"
        case "search": "index"
        case "rewrite": "patch"
        default: "pipeline"
        }
    }

    static func accountStateColor(_ value: String, tokens: PrismTokens) -> Color {
        switch value {
        case "active": tokens.success
        case "inactive": tokens.warning
        default: tokens.mutedForeground
        }
    }

    // MARK: - Domain Localization

    static func cardName(_ card: GameCardInfo, l10n: PrismL10n) -> String {
        if let def = card.def, let hit = l10n.lookup("game.card.\(def).name") {
            return hit
        }
        return card.name ?? schoolName(card.school, l10n: l10n)
    }

    static func cardDefName(_ defId: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.card.\(defId).name") ?? defId
    }

    static func cardDesc(_ card: GameCardInfo, l10n: PrismL10n) -> String {
        if let def = card.def, let hit = l10n.lookup("game.card.\(def).desc") {
            return hit
        }
        return card.desc ?? ""
    }

    static func buildHandName(_ hand: GameBuildHandInfo, l10n: PrismL10n) -> String {
        l10n.lookup("game.hand.\(hand.id).name") ?? hand.name
    }

    static func buildHandDesc(_ hand: GameBuildHandInfo, l10n: PrismL10n) -> String {
        l10n.lookup("game.hand.\(hand.id).desc") ?? hand.desc
    }

    static func perkName(_ perk: GamePerkInfo, l10n: PrismL10n) -> String {
        l10n.lookup("game.perk.\(perk.id).name") ?? perk.name
    }

    static func perkDesc(_ perk: GamePerkInfo, l10n: PrismL10n) -> String {
        l10n.lookup("game.perk.\(perk.id).desc") ?? perk.desc
    }

    static func curseName(_ curse: GameCurseInfo, l10n: PrismL10n) -> String {
        l10n.lookup("game.curse.\(curse.id).name") ?? curse.name
    }

    static func curseDesc(_ curse: GameCurseInfo, l10n: PrismL10n) -> String {
        l10n.lookup("game.curse.\(curse.id).desc") ?? curse.desc
    }

    static func arcadeSynergyLabel(_ key: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.arcade.synergy.\(key)") ?? key
    }

    static func arcadeDifficultyLabel(_ envId: Int, fallback: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.arcade.env.\(envId)") ?? fallback
    }

    static func canonicalAgentDisplayName(_ raw: String) -> String {
        switch raw.lowercased() {
        case "claude", "claude-code": "Claude Code"
        case "codex": "Codex"
        case "antigravity", "agy": "Antigravity"
        case "deepseek": "DeepSeek"
        case "opencode": "OpenCode"
        case "pi": "Pi"
        case "qwen", "qwen-code": "Qwen"
        case "goose": "Goose"
        case "cline": "Cline"
        default: raw
        }
    }

    static func titleDisplayName(_ title: String, l10n: PrismL10n) -> String {
        if let hit = l10n.lookup("game.title.\(title)") { return hit }
        if title.hasPrefix("chapter-"), title.hasSuffix("-clear") {
            let num = title.dropFirst("chapter-".count).dropLast("-clear".count)
            return l10n.tr("game.title.chapterClear", String(num))
        }
        if title.hasSuffix("-ascended") {
            let agent = canonicalAgentDisplayName(String(title.dropLast("-ascended".count)))
            return l10n.tr("game.title.weaponAscended", agent)
        }
        if title.hasSuffix("-master") {
            let agent = canonicalAgentDisplayName(String(title.dropLast("-master".count)))
            return l10n.tr("game.title.weaponMaster", agent)
        }
        if title.hasSuffix("-adept") {
            let agent = canonicalAgentDisplayName(String(title.dropLast("-adept".count)))
            return l10n.tr("game.title.weaponAdept", agent)
        }
        return title
    }

    static func attackVfxName(_ id: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.vfx.\(id).name") ?? id
    }

    static func attackVfxDesc(_ id: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.vfx.\(id).desc") ?? ""
    }

    static func attackVfxAccent(_ id: String, tokens: PrismTokens) -> Color {
        switch id {
        case "prism-beam": tokens.prismIris
        case "meteor-rain": tokens.prismAmber
        case "cyber-lightning": tokens.prismCobalt
        case "void-nova": tokens.prismCoral
        case "pixel-confetti": tokens.success
        case "sakura-blade": tokens.prismCoral
        case "frost-shard": tokens.prismCobalt
        case "binary-matrix": tokens.success
        case "solar-flare": tokens.prismAmber
        case "aurora-ribbon": tokens.prismIris
        case "chrono-glitch": tokens.danger
        default: tokens.secondaryForeground
        }
    }

    static func attackVfxSwatches(_ id: String, tokens: PrismTokens) -> [Color] {
        switch id {
        case "prism-beam": [tokens.prismCobalt, tokens.prismIris, tokens.prismAmber]
        case "meteor-rain": [tokens.prismAmber, tokens.prismCoral, tokens.danger]
        case "cyber-lightning": [tokens.prismCobalt, tokens.prismIris, tokens.success]
        case "void-nova": [tokens.prismIris, tokens.prismCobalt, tokens.prismCoral]
        case "pixel-confetti": [tokens.success, tokens.prismAmber, tokens.prismCoral, tokens.prismIris]
        case "sakura-blade": [tokens.prismCoral, tokens.prismIris, tokens.foreground]
        case "frost-shard": [tokens.prismCobalt, tokens.foreground, tokens.prismIris]
        case "binary-matrix": [tokens.success, tokens.prismCobalt, tokens.foreground]
        case "solar-flare": [tokens.prismAmber, tokens.prismCoral, tokens.foreground]
        case "aurora-ribbon": [tokens.success, tokens.prismCobalt, tokens.prismIris]
        case "chrono-glitch": [tokens.prismCobalt, tokens.danger, tokens.foreground]
        default: [tokens.secondaryForeground, tokens.prismCobalt, tokens.prismAmber]
        }
    }

    static func arenaThemeName(_ id: GameArenaThemeId, l10n: PrismL10n) -> String {
        l10n.tr("game.theme.\(id.rawValue).name")
    }

    static func arenaThemeDesc(_ id: GameArenaThemeId, l10n: PrismL10n) -> String {
        l10n.tr("game.theme.\(id.rawValue).desc")
    }

    static func arenaThemeAccent(_ id: GameArenaThemeId, tokens: PrismTokens) -> Color {
        switch id {
        case .classicTerminal: tokens.secondaryForeground
        case .neonArcade: tokens.prismCobalt
        case .cyberMatrix: tokens.success
        case .starlightObservatory: tokens.prismIris
        case .sakuraShrine: tokens.prismCoral
        case .singularityHorizon: tokens.prismAmber
        }
    }

    static func heroSkinName(_ id: GameHeroSkinId, l10n: PrismL10n) -> String {
        l10n.tr("game.heroSkin.\(id.rawValue).name")
    }

    static func heroSkinDesc(_ id: GameHeroSkinId, l10n: PrismL10n) -> String {
        l10n.tr("game.heroSkin.\(id.rawValue).desc")
    }

    static func achievementRarityColor(_ rarity: GameAchievementRarity, tokens: PrismTokens) -> Color {
        switch rarity {
        case .common: tokens.secondaryForeground
        case .rare: tokens.prismCobalt
        case .epic: tokens.prismIris
        case .legendary: tokens.prismAmberInk
        case .secret: tokens.prismCoral
        }
    }

    static func achievementRarityLabel(_ rarity: GameAchievementRarity, l10n: PrismL10n) -> String {
        switch rarity {
        case .common: l10n.tr("game.ach.rarity.common")
        case .rare: l10n.tr("game.ach.rarity.rare")
        case .epic: l10n.tr("game.ach.rarity.epic")
        case .legendary: l10n.tr("game.ach.rarity.legendary")
        case .secret: l10n.tr("game.ach.rarity.secret")
        }
    }

    static func achievementCategoryLabel(_ cat: GameAchievementCategory, l10n: PrismL10n) -> String {
        switch cat {
        case .all: l10n.tr("game.ach.cat.all")
        case .bosses: l10n.tr("game.ach.cat.bosses")
        case .plans: l10n.tr("game.ach.cat.plans")
        case .fleet: l10n.tr("game.ach.cat.fleet")
        case .wingmen: l10n.tr("game.ach.cat.wingmen")
        case .eggs: l10n.tr("game.ach.cat.eggs")
        }
    }

    /// Clean multiplier formatting that never falls back to scientific notation for values >= 100.
    static func formatMult(_ value: Double) -> String {
        guard value.isFinite else { return "0" }
        if abs(value) >= 100 {
            return String(format: "%.1f", value)
        }
        let s = String(format: "%.2f", value)
        if s.hasSuffix(".00") { return String(s.dropLast(3)) }
        if s.hasSuffix("0") { return String(s.dropLast(1)) }
        return s
    }

    private static func safeRoundInt(_ value: Double) -> Int {
        guard value.isFinite else { return 0 }
        let clamped = min(Double(Int.max) - 1024.0, max(Double(Int.min), value.rounded()))
        return Int(clamped)
    }

    static func scoringStepLabel(_ step: GameScoringStepInfo, l10n: PrismL10n) -> String {
        guard let source = step.source else { return step.label }
        if source == "empty" {
            let lower = step.label.lowercased()
            if lower.contains("sides") {
                return l10n.tr("game.step.emptySides")
            }
            if lower.contains("left") {
                return l10n.tr("game.step.emptyLeft")
            }
            return l10n.tr("game.step.emptyRight")
        }
        let val = step.value ?? 0
        let intVal = formatCompact(safeRoundInt(val))
        let multVal = formatMult(val)
        let xVal = String(format: "%.2f", val)

        if source == "edition", let ed = step.edition {
            switch ed {
            case "foil": return l10n.tr("game.step.foil", intVal)
            case "holo": return l10n.tr("game.step.holo", multVal)
            case "poly": return l10n.tr("game.step.poly", xVal)
            default: break
            }
        }
        if source == "mirror" {
            switch step.kind {
            case "chips": return l10n.tr("game.step.mirrorChips", intVal)
            case "mult": return l10n.tr("game.step.mirrorMult", multVal)
            case "xmult": return l10n.tr("game.step.mirrorXMult", xVal)
            default: return step.label
            }
        }
        if source == "retrigger" {
            switch step.kind {
            case "chips": return l10n.tr("game.step.retriggerChips", intVal)
            case "mult": return l10n.tr("game.step.retriggerMult", multVal)
            case "xmult": return l10n.tr("game.step.retriggerXMult", xVal)
            default: return step.label
            }
        }
        let isClone = source == "blueprint"
        switch step.kind {
        case "chips":
            return isClone ? l10n.tr("game.step.bpChips", intVal) : l10n.tr("game.step.chips", intVal)
        case "mult":
            return isClone ? l10n.tr("game.step.bpMult", multVal) : l10n.tr("game.step.mult", multVal)
        case "xmult":
            return isClone ? l10n.tr("game.step.bpXMult", xVal) : l10n.tr("game.step.xmult", xVal)
        default:
            return step.label
        }
    }

    static func powerBreakdownText(_ state: GameStateInfo, l10n: PrismL10n) -> String {
        let prof = String(format: "%.2f", 1 + state.proficiencyBonus)
        let mult = formatMult(state.mult)
        let baseStr = formatCompact(state.basePower)
        let chipsStr = formatCompact(state.chips)
        let powerStr = formatCompact(state.power)
        var text: String
        if state.chapter >= 2 {
            let relicPct = "\((state.chapter - 1) * 15)"
            text = l10n.tr("game.power.breakdownRelic", baseStr, prof, chipsStr, mult, relicPct, powerStr)
        } else {
            text = l10n.tr("game.power.breakdown", baseStr, prof, chipsStr, mult, powerStr)
        }
        if state.codexMultiplier > 1.001 {
            let codexPart = l10n.tr(
                "game.codex.summary",
                "\(state.codex.discoveredCount)",
                "\(state.codex.totalCards)",
                String(format: "%.2f", state.codexMultiplier)
            )
            text += " · \(codexPart)"
        }
        if state.tuningMultiplier > 1.001 {
            let tuningPart = l10n.tr(
                "game.power.tuningPart",
                GameTuning.formatMultiplier(state.tuningMultiplier)
            )
            text += " · \(tuningPart)"
        }
        return text
    }

    // MARK: - Chip & Coating Visuals

    static func effectPillText(_ card: GameCardInfo, l10n: PrismL10n) -> String {
        let spec = resolveSpec(for: card)
        let kind = card.effectKind ?? spec.kind
        if kind == "copyRight" {
            let scale = card.effectValue ?? cloneTierScale(card.tier)
            if abs(scale - 1.0) > 0.01 {
                return l10n.tr("game.balatro.effectCopyScaled", String(format: "%.2f", scale))
            }
            return l10n.tr("game.balatro.effectCopy")
        }
        if kind == "retrigger" {
            if card.def == "a-retrigger" {
                return l10n.tr("game.balatro.effectRetrigger")
            }
            let scale = card.effectValue ?? retriggerTierScale(for: card)
            if abs(scale - 1.0) > 0.01 {
                return l10n.tr("game.balatro.effectRetriggerLeftScaled", String(format: "%.2f", scale))
            }
            return l10n.tr("game.balatro.effectRetriggerLeft")
        }
        if kind == "mirrorBoth" {
            let scale = card.effectValue ?? mirrorTierScale(card.tier)
            return l10n.tr("game.balatro.effectMirrorScaled", String(format: "%.2f", scale))
        }
        let val = card.effectValue ?? spec.baseVal
        if kind == "chips" { return l10n.tr("game.balatro.effectChips", formatCompact(safeRoundInt(val))) }
        let formatted = formatMult(val)
        if kind == "mult" { return l10n.tr("game.balatro.effectMult", formatted) }
        return l10n.tr("game.balatro.effectXMult", String(format: "%.2f", val))
    }

    static func effectPillFill(_ card: GameCardInfo, tokens: PrismTokens) -> AnyShapeStyle {
        switch card.effectKind {
        case "mult":
            AnyShapeStyle(tokens.danger)
        case "xmult":
            AnyShapeStyle(LinearGradient(colors: [tokens.prismAmber, tokens.danger], startPoint: .leading, endPoint: .trailing))
        case "copyRight", "mirrorBoth":
            AnyShapeStyle(LinearGradient(colors: [tokens.prismCobalt, tokens.prismIris], startPoint: .leading, endPoint: .trailing))
        case "retrigger":
            AnyShapeStyle(LinearGradient(colors: [tokens.prismIris, tokens.prismCoral], startPoint: .leading, endPoint: .trailing))
        default:
            AnyShapeStyle(tokens.prismCobalt)
        }
    }

    static func stepBubbleColor(_ kind: String, tokens: PrismTokens) -> Color {
        switch kind {
        case "chips": tokens.prismCobalt
        case "mult": tokens.danger
        default: tokens.prismAmber
        }
    }

    static func stepBubbleInk(_ kind: String, tokens: PrismTokens) -> Color {
        switch kind {
        case "chips": GameInk.onSolid(tokens)
        case "mult": GameInk.onDanger(tokens)
        default: GameInk.onAmber(tokens)
        }
    }

    static func nextEdition(_ current: String) -> String? {
        switch current {
        case "none": "foil"
        case "foil": "holo"
        case "holo": "poly"
        default: nil
        }
    }

    static func editionLabel(_ edition: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.balatro.edition.\(edition)") ?? edition
    }

    static func editionShortName(_ edition: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.edition.short.\(edition)") ?? edition
    }

    /// A coating's symbol, drawn in the tag's own colour rather than as an emoji.
    static func editionSymbol(_ edition: String) -> String? {
        switch edition {
        case "foil": "sparkle"
        case "holo": "rainbow"
        case "poly": "diamond.fill"
        default: nil
        }
    }

    /// A coating's tag text with its symbol inline.
    static func editionText(_ edition: String, short: Bool, l10n: PrismL10n) -> Text {
        let label = short ? editionShortName(edition, l10n: l10n) : editionLabel(edition, l10n: l10n)
        guard let symbol = editionSymbol(edition) else { return Text(label) }
        return Text("\(Image(systemName: symbol)) \(label)")
    }

    static func editionBadgeFill(_ edition: String, tokens: PrismTokens) -> AnyShapeStyle {
        switch edition {
        case "foil":
            AnyShapeStyle(tokens.prismCobalt)
        case "holo":
            AnyShapeStyle(LinearGradient(colors: [tokens.prismIris, tokens.prismCoral], startPoint: .leading, endPoint: .trailing))
        case "poly":
            AnyShapeStyle(LinearGradient(colors: [tokens.prismAmber, tokens.prismCoral, tokens.prismIris], startPoint: .leading, endPoint: .trailing))
        default:
            AnyShapeStyle(tokens.surface3)
        }
    }

    /// Frame rate for a one-shot burst: none when motion is off, 30 at most on subtle, else what the
    /// energy policy allows a widget-sized interactive effect.
    @MainActor
    static func burstFPS(motionTier: PrismMotionTier, reduceMotion: Bool) -> Int {
        guard !reduceMotion, motionTier != .off else { return 0 }
        let policy = PrismEnergyPolicy.framesPerSecond(
            for: .interactive,
            surface: .widget,
            displayMaxFPS: 60,
            conditions: PrismEnergyMonitor.shared.conditions
        )
        guard policy > 0 else { return 0 }
        return motionTier == .subtle ? min(30, policy) : policy
    }

    /// Foreground text colour of a chip's effect kind: chips cobalt, mult red, xMult amber ink, Clone/Echo/Mirror iris.
    static func statColor(_ effectKind: String?, tokens: PrismTokens) -> Color {
        switch effectKind {
        case "mult": tokens.danger
        case "xmult": tokens.prismAmberInk
        case "copyRight", "retrigger", "mirrorBoth": tokens.prismIris
        default: tokens.prismCobalt
        }
    }

    // MARK: - 4-Tier Chip Rarity & Blind Pack Helpers (strictly PrismTokens)

    static let cardRarityDisplayOrder = ["legendary", "epic", "rare", "common"]

    static func cardRarityRank(_ rarity: String) -> Int {
        switch rarity {
        case "legendary": 3
        case "epic": 2
        case "rare": 1
        default: 0
        }
    }

    /// Resolves a chip's rarity, falling back to local catalog metadata when connected to an older
    /// server that omitted `card.rarity` (which decodes as `"common"`).
    static func resolvedRarity(for card: GameCardInfo) -> String {
        if card.rarity == "common", let def = card.def, let spec = mainCardSpecs[def], spec.rarity != "common" {
            return spec.rarity
        }
        return card.rarity
    }

    static func cardRarityLabel(_ rarity: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.cardRarity.\(rarity)") ?? rarity
    }

    static func cardRarityCode(_ rarity: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.cardRarity.code.\(rarity)") ?? rarity
    }

    static func cardRarityAuraHint(_ rarity: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.cardRarity.aura.\(rarity)") ?? rarity
    }

    static func cardRarityStarBonusPercent(_ rarity: String) -> String {
        switch rarity {
        case "legendary": "2.0"
        case "epic": "1.5"
        case "rare": "1.2"
        default: "1.0"
        }
    }

    static func cardRarityColor(_ rarity: String, tokens: PrismTokens) -> Color {
        switch rarity {
        case "legendary": tokens.prismAmber
        case "epic": tokens.prismIris
        case "rare": tokens.prismCobalt
        default: tokens.mutedForeground
        }
    }

    static func cardRarityTextColor(_ rarity: String, tokens: PrismTokens) -> Color {
        switch rarity {
        case "legendary": tokens.prismAmberInk
        case "epic": tokens.prismIris
        case "rare": tokens.prismCobalt
        default: tokens.mutedForeground
        }
    }

    static func cardRarityBadgeBackground(_ rarity: String, tokens: PrismTokens) -> AnyShapeStyle {
        switch rarity {
        case "legendary":
            AnyShapeStyle(LinearGradient(colors: [tokens.prismAmber, tokens.prismCoral], startPoint: .leading, endPoint: .trailing))
        case "epic":
            AnyShapeStyle(tokens.prismIris.opacity(0.15))
        case "rare":
            AnyShapeStyle(tokens.prismCobalt.opacity(0.14))
        default:
            AnyShapeStyle(tokens.surface2)
        }
    }

    static func cardRarityBadgeInk(_ rarity: String, tokens: PrismTokens) -> Color {
        rarity == "legendary" ? GameInk.onAmber(tokens) : cardRarityTextColor(rarity, tokens: tokens)
    }

    static func packName(_ packId: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.pack.\(packId).name") ?? packId
    }

    static func packBadge(_ packId: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.pack.\(packId).badge") ?? ""
    }

    static func packSubtitle(_ packId: String, l10n: PrismL10n) -> String {
        l10n.lookup("game.pack.\(packId).sub") ?? ""
    }

    static func packSymbol(_ packId: String) -> String {
        switch packId {
        case "core": "cube.box.fill"
        case "synergy": "bolt.fill"
        case "econ": "scope"
        default: "sparkles"
        }
    }

    static func packAccentColor(_ packId: String, tokens: PrismTokens) -> Color {
        switch packId {
        case "core": tokens.prismCobalt
        case "synergy": tokens.prismAmber
        case "econ": tokens.success
        default: tokens.prismIris
        }
    }

    static func packButtonInk(_ packId: String, tokens: PrismTokens) -> Color {
        switch packId {
        case "synergy": GameInk.onAmber(tokens)
        case "econ": GameInk.onSuccess(tokens)
        default: GameInk.onSolid(tokens)
        }
    }

    /// A coating's accent for fills, borders and dots, or `uncoated` for a chip without one.
    static func editionAccent(_ edition: String, uncoated: Color, tokens: PrismTokens) -> Color {
        switch edition {
        case "foil": tokens.prismCobalt
        case "holo": tokens.prismIris
        case "poly": tokens.prismAmber
        default: uncoated
        }
    }

    /// Contrast-safe foreground ink for a coating's badge text on light and dark surfaces.
    static func editionTextColor(_ edition: String, uncoated: Color, tokens: PrismTokens) -> Color {
        edition == "poly" ? tokens.prismAmberInk : editionAccent(edition, uncoated: uncoated, tokens: tokens)
    }

    static func editionBorderColor(_ edition: String, fallback: Color, tokens: PrismTokens) -> Color {
        switch edition {
        case "foil": tokens.prismCobalt
        case "holo": tokens.prismIris
        case "poly": tokens.prismAmber
        default: fallback.opacity(0.6)
        }
    }

    static func cardBackgroundGradient(edition: String, accent: Color, tokens: PrismTokens) -> LinearGradient {
        let topTint: Color
        switch edition {
        case "foil": topTint = tokens.prismCobalt.opacity(0.22)
        case "holo": topTint = tokens.prismIris.opacity(0.24)
        case "poly": topTint = tokens.prismAmber.opacity(0.24)
        default: topTint = accent.opacity(0.14)
        }
        return LinearGradient(colors: [topTint, tokens.surface2], startPoint: .topLeading, endPoint: .bottomTrailing)
    }

    // MARK: - Local Mainline Power Simulation (exact parity with game server)

    private static func resolveSpec(for card: GameCardInfo) -> MainCardSpec {
        if let def = card.def, let spec = mainCardSpecs[def] {
            return spec
        }
        // Respect server-sent effectKind/effectValue for unknown future cards before school fallback.
        if let kind = card.effectKind {
            return MainCardSpec(
                rarity: card.rarity,
                kind: kind,
                baseVal: card.effectValue ?? (kind == "xmult" ? 1.1 : 1.0),
                rightmostBonus: card.rightmostBonus ?? 0,
                leftmostBonus: card.leftmostBonus ?? 0,
                bountyCoins: card.bountyCoins ?? 0,
                hasteBonus: card.hasteBonus ?? 0,
                bossBonus: card.bossBonus ?? 0,
                packRebate: card.packRebate ?? 0
            )
        }
        if let fallbackDef = defaultDefBySchool[card.school], let spec = mainCardSpecs[fallbackDef] {
            return spec
        }
        return MainCardSpec(kind: "chips", baseVal: 3.5, rightmostBonus: 0)
    }

    private static func tierScale(_ tier: Int) -> Double {
        let table = [1.0, 1.55, 2.2, 2.95, 3.8, 4.75, 5.8, 7.0, 8.4, 10.0]
        return table[min(table.count - 1, max(0, tier - 1))]
    }

    private static func xMultTierScale(_ tier: Int) -> Double {
        let table = [1.0, 1.45, 1.95, 2.5, 3.1, 3.75, 4.45, 5.2, 6.0, 6.85]
        return table[min(table.count - 1, max(0, tier - 1))]
    }

    private static func cloneTierScale(_ tier: Int) -> Double {
        let table = [0.85, 0.91, 0.97, 1.03, 1.09, 1.15, 1.21, 1.27, 1.33, 1.39]
        return table[min(table.count - 1, max(0, tier - 1))]
    }

    private static func retriggerTierScale(for card: GameCardInfo) -> Double {
        let base = cloneTierScale(card.tier)
        let factor = card.def == "rewrite-cascade" ? 0.85 : 1.0
        return (base * factor * 100.0).rounded() / 100.0
    }

    private static func mirrorTierScale(_ tier: Int) -> Double {
        (cloneTierScale(tier) * 0.55 * 100.0).rounded() / 100.0
    }

    static func patchMaxTier(in state: GameStateInfo) -> Int {
        max(2, state.mergeMaxTier - 1)
    }

    static func chapterRelicMultiplier(chapter: Int) -> Double {
        1.0 + Double(max(0, chapter - 1)) * 0.15
    }

    static func chapterThemeName(_ chapter: Int, l10n: PrismL10n) -> String {
        let idx = chapter <= 7 ? max(1, chapter) : (2 + (chapter - 2) % 6)
        return l10n.lookup("game.chapter.theme.\(idx)") ?? l10n.tr("game.stage.chapterShort", "\(chapter)")
    }

    static func formatCompact(_ value: Int) -> String {
        let mag = Double(value.magnitude)
        let sign = value < 0 ? "-" : ""
        if mag >= 1_000_000_000 {
            return String(format: "%@%.2fB", sign, mag / 1_000_000_000.0)
        }
        if mag >= 1_000_000 {
            return String(format: "%@%.2fM", sign, mag / 1_000_000.0)
        }
        if mag >= 10_000 {
            return String(format: "%@%.1fK", sign, mag / 1_000.0)
        }
        return "\(value)"
    }

    fileprivate enum SimKind: UInt8, Hashable, Sendable {
        case chips
        case mult
        case xmult
        case copyRight
        case retrigger
        case mirrorBoth
        case other

        var isMeta: Bool {
            self == .copyRight || self == .retrigger || self == .mirrorBoth
        }
    }

    fileprivate enum SimEdition: UInt8, Hashable, Sendable {
        case none
        case foil
        case holo
        case poly
    }

    fileprivate struct SchoolQuad: Equatable, Hashable, Sendable {
        var review: Int = 0
        var search: Int = 0
        var rewrite: Int = 0
        var orchestrate: Int = 0
        var other: Int = 0

        mutating func add(_ idx: Int8) {
            switch idx {
            case 0: review += 1
            case 1: search += 1
            case 2: rewrite += 1
            case 3: orchestrate += 1
            default: other += 1
            }
        }

        func count(for idx: Int8) -> Int {
            switch idx {
            case 0: review
            case 1: search
            case 2: rewrite
            case 3: orchestrate
            default: other
            }
        }

        var distinctCount: Int {
            (review > 0 ? 1 : 0)
                + (search > 0 ? 1 : 0)
                + (rewrite > 0 ? 1 : 0)
                + (orchestrate > 0 ? 1 : 0)
                + (other > 0 ? 1 : 0)
        }
    }

    private static func schoolIndex(_ school: String) -> Int8 {
        switch school {
        case "review": 0
        case "search": 1
        case "rewrite": 2
        case "orchestrate": 3
        default: 4
        }
    }

    /// Pre-resolved stack value for fast zero-allocation simulation loops.
    struct SimCard: Sendable {
        struct Signature: Hashable, Sendable {
            let schoolIndex: Int8
            let kind: UInt8
            let edition: UInt8
            let isWild: Bool
            let rawChipsBase: Double
            let rawMultBase: Double
            let xMultBase: Double
            let frontChipsBonus: Double
            let distinctChipsScale: Double
            let startChipsPct: Double
            let edgeMultBonus: Double
            let rightmostBonus: Double
            let leftmostBonus: Double
            let centerBonus: Double
            let flushBonus: Double
            let sameSchoolScale: Double
            let distinctSchoolScale: Double
            let coatedScale: Double
            let polyScale: Double
            let setScale: Double
            let bankScale: Double
            let hasteScaled: Double
            let critRateBonus: Double
            let critDamageBonus: Double
            let copyScale: Double
        }

        fileprivate let schoolIndex: Int8
        fileprivate let kind: SimKind
        fileprivate let edition: SimEdition
        fileprivate let isWild: Bool
        fileprivate let rawChipsBase: Double
        fileprivate let rawMultBase: Double
        fileprivate let xMultBase: Double
        fileprivate let frontChipsBonus: Double
        fileprivate let distinctChipsScale: Double
        fileprivate let startChipsPct: Double
        fileprivate let edgeMultBonus: Double
        fileprivate let rightmostBonus: Double
        fileprivate let leftmostBonus: Double
        fileprivate let centerBonus: Double
        fileprivate let flushBonus: Double
        fileprivate let sameSchoolScale: Double
        fileprivate let distinctSchoolScale: Double
        fileprivate let coatedScale: Double
        fileprivate let polyScale: Double
        fileprivate let setScale: Double
        fileprivate let bankScale: Double
        fileprivate let hasteScaled: Double
        fileprivate let critRateBonus: Double
        fileprivate let critDamageBonus: Double
        fileprivate let copyScale: Double
        let signature: Signature
    }

    /// Reusable per-state simulation context: precomputes baseline power, perk school counts,
    /// and resolved equipped chips once so bench/shop/order analyses never repeat baseline work.
    struct MainSimContext: Sendable {
        let count: Int
        let chapter: Int
        let baseTotal: Double
        let chipScale: Double
        let foilChips: Int
        let relicMult: Double
        let codexMult: Double
        /// Tuning's multiplier, which the service applies next to the relic and codex ones.
        let tuningMult: Double
        let activeFamilySets: Int
        let bankDivisor: Int
        let defaultBankBucket: Int
        fileprivate let perkSchools: SchoolQuad
        fileprivate let currentSlots: [SimCard?]
        fileprivate let currentSlotIds: [String?]
        fileprivate let curCombat: Double
        fileprivate let baseEffectiveRatio: Double
        private(set) var curPower: Int = 0

        init(state: GameStateInfo) {
            let count = max(1, min(8, state.slotCount))
            self.count = count
            self.chapter = state.chapter
            let baseTotal = Double(state.basePower) * (1.0 + state.proficiencyBonus)
            self.baseTotal = baseTotal
            let chipScale = max(1.0, baseTotal / 100.0)
            self.chipScale = chipScale
            self.foilChips = max(1, GameFormatting.safeRoundInt(12.0 * chipScale))
            self.relicMult = state.relicMultiplier > 1.0 ? state.relicMultiplier : GameFormatting.chapterRelicMultiplier(chapter: state.chapter)
            self.codexMult = max(1.0, state.codexMultiplier)
            self.tuningMult = max(1.0, state.tuningMultiplier)
            let bankDivisor = 200 * max(1, state.chapter)
            self.bankDivisor = bankDivisor
            let defaultBankBucket = max(0, state.compute) / bankDivisor
            self.defaultBankBucket = defaultBankBucket

            // Mirror battle.ts: perks (including monorepo wildcard) count toward 3-piece school & family sets.
            var perkSchools = SchoolQuad()
            var familyCounts: [String: Int] = [:]
            for perk in state.perks {
                familyCounts[perk.family, default: 0] += 1
                if perk.id == "monorepo" {
                    perkSchools.review += 1
                    perkSchools.search += 1
                    perkSchools.rewrite += 1
                    perkSchools.orchestrate += 1
                } else {
                    perkSchools.add(GameFormatting.schoolIndex(perk.school))
                }
            }
            self.perkSchools = perkSchools
            self.activeFamilySets = familyCounts.values.filter { $0 >= 3 }.count

            var currentSlots: [SimCard?] = []
            var currentSlotIds: [String?] = []
            currentSlots.reserveCapacity(count)
            currentSlotIds.reserveCapacity(count)
            for idx in 0..<count {
                if idx < state.slots.count, let card = state.slots[idx] {
                    currentSlots.append(GameFormatting.makeSimCard(card, chipScale: chipScale))
                    currentSlotIds.append(card.id)
                } else {
                    currentSlots.append(nil)
                    currentSlotIds.append(nil)
                }
            }
            self.currentSlots = currentSlots
            self.currentSlotIds = currentSlotIds

            let curEquipped = currentSlots.compactMap { $0 }
            let curHand = GameFormatting.evaluateHandBonusSim(curEquipped)
            let curSchoolCounts = GameFormatting.resolveSchoolCounts(slots: currentSlots)
            self.curCombat = GameFormatting.cardCombatFactorSim(
                equipped: curEquipped,
                handSpeedBonus: curHand.speedBonus,
                schoolCounts: curSchoolCounts,
                perkSchools: perkSchools
            )
            self.baseEffectiveRatio = (state.totalPower > 0 && state.power > 0)
                ? Double(state.power) / Double(state.totalPower)
                : 1.0
            self.curPower = 0
            self.curPower = simulatePower(slots: currentSlots, bankBucket: defaultBankBucket)
        }

        private func activeSetsCount(schoolCounts: SchoolQuad) -> Int {
            var total = activeFamilySets
            if schoolCounts.review + perkSchools.review >= 3 { total += 1 }
            if schoolCounts.search + perkSchools.search >= 3 { total += 1 }
            if schoolCounts.rewrite + perkSchools.rewrite >= 3 { total += 1 }
            if schoolCounts.orchestrate + perkSchools.orchestrate >= 3 { total += 1 }
            return total
        }

        func simCard(for card: GameCardInfo) -> SimCard {
            GameFormatting.makeSimCard(card, chipScale: chipScale)
        }

        func bankBucket(for computeOverride: Int?) -> Int {
            guard let computeOverride else { return defaultBankBucket }
            return max(0, computeOverride) / bankDivisor
        }

        private struct PrecomputedNoCopy {
            let schoolCounts: SchoolQuad
            let distinctSchools: Int
            let coatedCount: Int
            let polyCount: Int
            let activeSets: Int
            let adjustedEffectiveRatio: Double
            let startChips: Int
            let startMult: Double
        }

        private func makePrecomputedNoCopy(
            equipped: [SimCard],
            hand: (chips: Int, mult: Double, speedBonus: Double, isFlush: Bool)
        ) -> PrecomputedNoCopy {
            var schoolCounts = SchoolQuad()
            var coatedCount = 0
            var polyCount = 0
            var startChipsBonus = 1.0
            for c in equipped {
                schoolCounts.add(c.schoolIndex)
                if c.edition != .none { coatedCount += 1 }
                if c.edition == .poly { polyCount += 1 }
                if c.startChipsPct > 0 { startChipsBonus += c.startChipsPct }
            }
            let candCombat = GameFormatting.cardCombatFactorSim(
                equipped: equipped,
                handSpeedBonus: hand.speedBonus,
                schoolCounts: schoolCounts,
                perkSchools: perkSchools
            )
            let ratio = baseEffectiveRatio * (candCombat / max(0.1, curCombat))
            let startChips = GameFormatting.safeRoundInt((baseTotal * 0.5 + Double(hand.chips) * chipScale) * startChipsBonus)
            let startMult = ((2.0 + hand.mult) * 100.0).rounded() / 100.0
            return PrecomputedNoCopy(
                schoolCounts: schoolCounts,
                distinctSchools: schoolCounts.distinctCount,
                coatedCount: coatedCount,
                polyCount: polyCount,
                activeSets: activeSetsCount(schoolCounts: schoolCounts),
                adjustedEffectiveRatio: ratio,
                startChips: startChips,
                startMult: startMult
            )
        }

        fileprivate func simulatePower(slots activeSlots: [SimCard?], bankBucket: Int) -> Int {
            let equipped = activeSlots.compactMap { $0 }
            let candHand = GameFormatting.evaluateHandBonusSim(equipped)
            let schoolCounts = GameFormatting.resolveSchoolCounts(slots: activeSlots)
            let candCombat = GameFormatting.cardCombatFactorSim(
                equipped: equipped,
                handSpeedBonus: candHand.speedBonus,
                schoolCounts: schoolCounts,
                perkSchools: perkSchools
            )
            let adjustedEffectiveRatio = baseEffectiveRatio * (candCombat / max(0.1, curCombat))

            if equipped.isEmpty {
                return GameFormatting.safeRoundInt(baseTotal * relicMult * codexMult * tuningMult * adjustedEffectiveRatio)
            }

            let distinctSchools = schoolCounts.distinctCount
            var coatedCount = 0
            var polyCount = 0
            var startChipsBonus = 1.0
            for c in equipped {
                if c.edition != .none { coatedCount += 1 }
                if c.edition == .poly { polyCount += 1 }
                if c.startChipsPct > 0 { startChipsBonus += c.startChipsPct }
            }
            let activeSets = activeSetsCount(schoolCounts: schoolCounts)
            var chips = GameFormatting.safeRoundInt((baseTotal * 0.5 + Double(candHand.chips) * chipScale) * startChipsBonus)
            var mult = ((2.0 + candHand.mult) * 100.0).rounded() / 100.0

            func applyEdition(_ card: SimCard) {
                switch card.edition {
                case .foil:
                    chips += foilChips
                case .holo:
                    mult = ((mult + 0.85) * 100.0).rounded() / 100.0
                case .poly:
                    mult = (mult * 1.15 * 100.0).rounded() / 100.0
                case .none:
                    break
                }
            }

            func applyCard(_ card: SimCard, sourceSlot: Int, scale: Double, isCopy: Bool) {
                if card.kind == .copyRight {
                    var nextSlot = sourceSlot + 1
                    let ownScale = scale * card.copyScale
                    var target: SimCard? = nil
                    var targetSlot = -1
                    while nextSlot < activeSlots.count {
                        guard let cand = activeSlots[nextSlot] else { break }
                        if cand.kind.isMeta {
                            nextSlot += 1
                            continue
                        }
                        target = cand
                        targetSlot = nextSlot
                        break
                    }
                    if let target, targetSlot >= 0 {
                        applyCard(target, sourceSlot: targetSlot, scale: ownScale, isCopy: true)
                    }
                    if !isCopy { applyEdition(card) }
                    return
                }

                if card.kind == .retrigger {
                    var prevSlot = sourceSlot - 1
                    var target: SimCard? = nil
                    var targetSlot = -1
                    while prevSlot >= 0 {
                        guard let cand = activeSlots[prevSlot] else { break }
                        if cand.kind.isMeta {
                            prevSlot -= 1
                            continue
                        }
                        target = cand
                        targetSlot = prevSlot
                        break
                    }
                    if let target, targetSlot >= 0 {
                        applyCard(target, sourceSlot: targetSlot, scale: scale * card.copyScale, isCopy: true)
                    }
                    if !isCopy { applyEdition(card) }
                    return
                }

                if card.kind == .mirrorBoth {
                    let ownScale = scale * card.copyScale
                    if sourceSlot > 0, let left = activeSlots[sourceSlot - 1], !left.kind.isMeta {
                        applyCard(left, sourceSlot: sourceSlot - 1, scale: ownScale, isCopy: true)
                    }
                    if sourceSlot + 1 < activeSlots.count, let right = activeSlots[sourceSlot + 1], !right.kind.isMeta {
                        applyCard(right, sourceSlot: sourceSlot + 1, scale: ownScale, isCopy: true)
                    }
                    if !isCopy { applyEdition(card) }
                    return
                }

                let isRightmost = sourceSlot == count - 1
                let isLeftmost = sourceSlot == 0
                let isFrontTwo = sourceSlot <= 1
                let isEdge = isLeftmost || isRightmost
                let isCenter = count >= 3 && sourceSlot == count / 2
                let otherSameSchool = max(0, schoolCounts.count(for: card.schoolIndex) - 1)
                switch card.kind {
                case .chips:
                    var rawDouble = card.rawChipsBase
                    if card.frontChipsBonus > 0 && isFrontTwo { rawDouble *= (1.0 + card.frontChipsBonus) }
                    if card.distinctChipsScale > 0 && distinctSchools > 0 {
                        rawDouble *= (1.0 + card.distinctChipsScale * Double(distinctSchools))
                    }
                    let raw = max(1, GameFormatting.safeRoundInt(rawDouble))
                    chips += isCopy ? max(1, GameFormatting.safeRoundInt(Double(raw) * scale)) : raw
                case .mult:
                    var raw = card.rawMultBase
                    if card.edgeMultBonus > 0 && isEdge { raw += card.edgeMultBonus }
                    raw = (raw * 100.0).rounded() / 100.0
                    let val = isCopy ? (raw * scale * 100.0).rounded() / 100.0 : raw
                    mult = ((mult + val) * 100.0).rounded() / 100.0
                case .xmult:
                    var raw = card.xMultBase
                    if card.rightmostBonus > 0 && isRightmost { raw += card.rightmostBonus }
                    if card.leftmostBonus > 0 && isLeftmost { raw += card.leftmostBonus }
                    if card.centerBonus > 0 && isCenter { raw += card.centerBonus }
                    if card.flushBonus > 0 && candHand.isFlush { raw += card.flushBonus }
                    if card.sameSchoolScale > 0 && otherSameSchool > 0 {
                        raw += card.sameSchoolScale * Double(otherSameSchool)
                    }
                    if card.distinctSchoolScale > 0 && distinctSchools > 0 {
                        raw += card.distinctSchoolScale * Double(distinctSchools)
                    }
                    if card.coatedScale > 0 && coatedCount > 0 {
                        raw += card.coatedScale * Double(coatedCount)
                    }
                    if card.polyScale > 0 && polyCount > 0 {
                        raw += card.polyScale * Double(polyCount)
                    }
                    if card.setScale > 0 && activeSets > 0 {
                        raw += card.setScale * Double(activeSets)
                    }
                    if card.bankScale > 0 && bankBucket > 0 {
                        raw += min(0.36, Double(bankBucket) * card.bankScale)
                    }
                    raw = (raw * 100.0).rounded() / 100.0
                    let val = isCopy ? ((1.0 + (raw - 1.0) * scale) * 100.0).rounded() / 100.0 : raw
                    mult = (mult * val * 100.0).rounded() / 100.0
                case .copyRight, .retrigger, .mirrorBoth, .other:
                    break
                }
                if !isCopy {
                    applyEdition(card)
                }
            }

            for idx in 0..<activeSlots.count {
                guard let card = activeSlots[idx] else { continue }
                applyCard(card, sourceSlot: idx, scale: 1.0, isCopy: false)
            }

            let total = Double(chips) * mult * relicMult * codexMult * tuningMult
            return GameFormatting.safeRoundInt(total * adjustedEffectiveRatio)
        }

        /// Evaluates a contiguous slice of `cards` placed at `offset ..< offset + cards.count`
        /// with zero intermediate slot-array allocations.
        private func simulatePowerContiguous(
            cards: [SimCard],
            offset: Int,
            bankBucket: Int,
            hand: (chips: Int, mult: Double, speedBonus: Double, isFlush: Bool),
            precomputedNoCopy: PrecomputedNoCopy?
        ) -> Int {
            let schoolCounts: SchoolQuad
            let distinctSchools: Int
            let coatedCount: Int
            let polyCount: Int
            let activeSets: Int
            let adjustedEffectiveRatio: Double
            var chips: Int
            var mult: Double

            if let pre = precomputedNoCopy {
                schoolCounts = pre.schoolCounts
                distinctSchools = pre.distinctSchools
                coatedCount = pre.coatedCount
                polyCount = pre.polyCount
                activeSets = pre.activeSets
                adjustedEffectiveRatio = pre.adjustedEffectiveRatio
                chips = pre.startChips
                mult = pre.startMult
            } else {
                schoolCounts = GameFormatting.resolveSchoolCounts(contiguous: cards)
                distinctSchools = schoolCounts.distinctCount
                var coated = 0
                var poly = 0
                var startChipsBonus = 1.0
                for c in cards {
                    if c.edition != .none { coated += 1 }
                    if c.edition == .poly { poly += 1 }
                    if c.startChipsPct > 0 { startChipsBonus += c.startChipsPct }
                }
                coatedCount = coated
                polyCount = poly
                activeSets = activeSetsCount(schoolCounts: schoolCounts)
                let candCombat = GameFormatting.cardCombatFactorSim(
                    equipped: cards,
                    handSpeedBonus: hand.speedBonus,
                    schoolCounts: schoolCounts,
                    perkSchools: perkSchools
                )
                adjustedEffectiveRatio = baseEffectiveRatio * (candCombat / max(0.1, curCombat))
                chips = GameFormatting.safeRoundInt((baseTotal * 0.5 + Double(hand.chips) * chipScale) * startChipsBonus)
                mult = ((2.0 + hand.mult) * 100.0).rounded() / 100.0
            }

            let n = cards.count

            func applyEdition(_ card: SimCard) {
                switch card.edition {
                case .foil:
                    chips += foilChips
                case .holo:
                    mult = ((mult + 0.85) * 100.0).rounded() / 100.0
                case .poly:
                    mult = (mult * 1.15 * 100.0).rounded() / 100.0
                case .none:
                    break
                }
            }

            func applyCard(_ card: SimCard, pos: Int, scale: Double, isCopy: Bool) {
                if card.kind == .copyRight {
                    var nextPos = pos + 1
                    let ownScale = scale * card.copyScale
                    var targetPos = -1
                    while nextPos < n {
                        let cand = cards[nextPos]
                        if cand.kind.isMeta {
                            nextPos += 1
                            continue
                        }
                        targetPos = nextPos
                        break
                    }
                    if targetPos >= 0 {
                        applyCard(cards[targetPos], pos: targetPos, scale: ownScale, isCopy: true)
                    }
                    if !isCopy { applyEdition(card) }
                    return
                }

                if card.kind == .retrigger {
                    var prevPos = pos - 1
                    var targetPos = -1
                    while prevPos >= 0 {
                        let cand = cards[prevPos]
                        if cand.kind.isMeta {
                            prevPos -= 1
                            continue
                        }
                        targetPos = prevPos
                        break
                    }
                    if targetPos >= 0 {
                        applyCard(cards[targetPos], pos: targetPos, scale: scale * card.copyScale, isCopy: true)
                    }
                    if !isCopy { applyEdition(card) }
                    return
                }

                if card.kind == .mirrorBoth {
                    let ownScale = scale * card.copyScale
                    if pos > 0, !cards[pos - 1].kind.isMeta {
                        applyCard(cards[pos - 1], pos: pos - 1, scale: ownScale, isCopy: true)
                    }
                    if pos + 1 < n, !cards[pos + 1].kind.isMeta {
                        applyCard(cards[pos + 1], pos: pos + 1, scale: ownScale, isCopy: true)
                    }
                    if !isCopy { applyEdition(card) }
                    return
                }

                let sourceSlot = offset + pos
                let isRightmost = sourceSlot == count - 1
                let isLeftmost = sourceSlot == 0
                let isFrontTwo = sourceSlot <= 1
                let isEdge = isLeftmost || isRightmost
                let isCenter = count >= 3 && sourceSlot == count / 2
                let otherSameSchool = max(0, schoolCounts.count(for: card.schoolIndex) - 1)
                switch card.kind {
                case .chips:
                    var rawDouble = card.rawChipsBase
                    if card.frontChipsBonus > 0 && isFrontTwo { rawDouble *= (1.0 + card.frontChipsBonus) }
                    if card.distinctChipsScale > 0 && distinctSchools > 0 {
                        rawDouble *= (1.0 + card.distinctChipsScale * Double(distinctSchools))
                    }
                    let raw = max(1, GameFormatting.safeRoundInt(rawDouble))
                    chips += isCopy ? max(1, GameFormatting.safeRoundInt(Double(raw) * scale)) : raw
                case .mult:
                    var raw = card.rawMultBase
                    if card.edgeMultBonus > 0 && isEdge { raw += card.edgeMultBonus }
                    raw = (raw * 100.0).rounded() / 100.0
                    let val = isCopy ? (raw * scale * 100.0).rounded() / 100.0 : raw
                    mult = ((mult + val) * 100.0).rounded() / 100.0
                case .xmult:
                    var raw = card.xMultBase
                    if card.rightmostBonus > 0 && isRightmost { raw += card.rightmostBonus }
                    if card.leftmostBonus > 0 && isLeftmost { raw += card.leftmostBonus }
                    if card.centerBonus > 0 && isCenter { raw += card.centerBonus }
                    if card.flushBonus > 0 && hand.isFlush { raw += card.flushBonus }
                    if card.sameSchoolScale > 0 && otherSameSchool > 0 {
                        raw += card.sameSchoolScale * Double(otherSameSchool)
                    }
                    if card.distinctSchoolScale > 0 && distinctSchools > 0 {
                        raw += card.distinctSchoolScale * Double(distinctSchools)
                    }
                    if card.coatedScale > 0 && coatedCount > 0 {
                        raw += card.coatedScale * Double(coatedCount)
                    }
                    if card.polyScale > 0 && polyCount > 0 {
                        raw += card.polyScale * Double(polyCount)
                    }
                    if card.setScale > 0 && activeSets > 0 {
                        raw += card.setScale * Double(activeSets)
                    }
                    if card.bankScale > 0 && bankBucket > 0 {
                        raw += min(0.36, Double(bankBucket) * card.bankScale)
                    }
                    raw = (raw * 100.0).rounded() / 100.0
                    let val = isCopy ? ((1.0 + (raw - 1.0) * scale) * 100.0).rounded() / 100.0 : raw
                    mult = (mult * val * 100.0).rounded() / 100.0
                case .copyRight, .retrigger, .mirrorBoth, .other:
                    break
                }
                if !isCopy {
                    applyEdition(card)
                }
            }

            for pos in 0..<n {
                applyCard(cards[pos], pos: pos, scale: 1.0, isCopy: false)
            }

            let total = Double(chips) * mult * relicMult * codexMult * tuningMult
            return GameFormatting.safeRoundInt(total * adjustedEffectiveRatio)
        }

        private struct OrderProfile {
            let hasCopyRight: Bool
            let hasRetrigger: Bool
            let hasMirror: Bool
            let hasPositional: Bool
            let hasRightmost: Bool
            let hasCenter: Bool
            let hasAddMult: Bool
            let mulMultCount: Int
            let allMulSame: Bool

            var isCompletelyOrderInvariant: Bool {
                !hasCopyRight && !hasRetrigger && !hasMirror && !hasPositional
                    && (mulMultCount == 0 || (!hasAddMult && (mulMultCount <= 1 || allMulSame)))
            }

            var hasNoMetaOrPosition: Bool {
                !hasCopyRight && !hasRetrigger && !hasMirror && !hasPositional
            }
        }

        private func classifyOrder(_ occupied: [SimCard]) -> OrderProfile {
            var hasCopyRight = false
            var hasRetrigger = false
            var hasMirror = false
            var hasPositional = false
            var hasRightmost = false
            var hasCenter = false
            var hasAddMult = false
            var mulMultCount = 0
            var firstMulSig: SimCard.Signature? = nil
            var allMulSame = true

            for c in occupied {
                if c.kind == .copyRight { hasCopyRight = true }
                if c.kind == .retrigger { hasRetrigger = true }
                if c.kind == .mirrorBoth { hasMirror = true }
                if c.leftmostBonus > 0 || c.rightmostBonus > 0 || c.frontChipsBonus > 0 || c.edgeMultBonus > 0 || c.centerBonus > 0 {
                    hasPositional = true
                }
                if c.rightmostBonus > 0 || c.edgeMultBonus > 0 { hasRightmost = true }
                if c.centerBonus > 0 { hasCenter = true }
                if c.kind == .mult || c.edition == .holo { hasAddMult = true }
                if c.kind == .xmult || c.edition == .poly {
                    mulMultCount += 1
                    if let first = firstMulSig {
                        if c.signature != first { allMulSame = false }
                    } else {
                        firstMulSig = c.signature
                    }
                }
            }
            return OrderProfile(
                hasCopyRight: hasCopyRight,
                hasRetrigger: hasRetrigger,
                hasMirror: hasMirror,
                hasPositional: hasPositional,
                hasRightmost: hasRightmost,
                hasCenter: hasCenter,
                hasAddMult: hasAddMult,
                mulMultCount: mulMultCount,
                allMulSame: allMulSame
            )
        }

        private func candidateOffsets(for k: Int, profile: OrderProfile) -> [Int] {
            var offsets: [Int] = [0]
            guard k < count else { return offsets }
            let rightOffset = count - k
            if profile.hasRightmost && rightOffset > 0 {
                offsets.append(rightOffset)
            }
            if profile.hasCenter && count >= 3 {
                let center = count / 2
                let lo = max(0, center - k + 1)
                let hi = min(rightOffset, center)
                if lo <= hi {
                    for off in lo...hi where !offsets.contains(off) {
                        offsets.append(off)
                    }
                }
            }
            return offsets
        }

        private struct MulOp {
            let kind: SimKind
            let edition: SimEdition
            let rawMult: Double
            let fixedXVal: Double
            let rank: Int
            let originalIndex: Int
        }

        private func fixedXMultValue(
            for card: SimCard,
            schoolCounts: SchoolQuad,
            distinctSchools: Int,
            coatedCount: Int,
            polyCount: Int,
            activeSets: Int,
            isFlush: Bool,
            bankBucket: Int
        ) -> Double {
            var raw = card.xMultBase
            let otherSameSchool = max(0, schoolCounts.count(for: card.schoolIndex) - 1)
            if card.flushBonus > 0 && isFlush { raw += card.flushBonus }
            if card.sameSchoolScale > 0 && otherSameSchool > 0 {
                raw += card.sameSchoolScale * Double(otherSameSchool)
            }
            if card.distinctSchoolScale > 0 && distinctSchools > 0 {
                raw += card.distinctSchoolScale * Double(distinctSchools)
            }
            if card.coatedScale > 0 && coatedCount > 0 {
                raw += card.coatedScale * Double(coatedCount)
            }
            if card.polyScale > 0 && polyCount > 0 {
                raw += card.polyScale * Double(polyCount)
            }
            if card.setScale > 0 && activeSets > 0 {
                raw += card.setScale * Double(activeSets)
            }
            if card.bankScale > 0 && bankBucket > 0 {
                raw += min(0.36, Double(bankBucket) * card.bankScale)
            }
            return (raw * 100.0).rounded() / 100.0
        }

        /// Fast path when no meta (`copyRight`/`retrigger`/`mirrorBoth`) or positional chips exist:
        /// pure chips and pure +Mult collapse to constants and only multiplicative chips permute.
        /// Returns nil if any custom xMult < 1.02 requires falling back to general permutation.
        private func bestNoMetaNoPosOrder(
            occupied: [SimCard],
            bankBucket: Int,
            hand: (chips: Int, mult: Double, speedBonus: Double, isFlush: Bool)
        ) -> (power: Int, orderedIndices: [Int])? {
            let pre = makePrecomputedNoCopy(equipped: occupied, hand: hand)
            var baseChips = pre.startChips
            var baseMult = pre.startMult

            var pureChipIndices: [Int] = []
            var pureAddIndices: [Int] = []
            var mulOps: [MulOp] = []
            var sigRanks: [SimCard.Signature: Int] = [:]
            var nextRank = 0
            var minAddMult = Double.infinity
            var minMulFactor = Double.infinity

            for idx in 0..<occupied.count {
                let c = occupied[idx]
                let isMul = c.kind == .xmult || c.edition == .poly
                let chipsAdd: Int = {
                    guard c.kind == .chips else { return 0 }
                    var d = c.rawChipsBase
                    if c.distinctChipsScale > 0 && pre.distinctSchools > 0 {
                        d *= (1.0 + c.distinctChipsScale * Double(pre.distinctSchools))
                    }
                    return max(1, GameFormatting.safeRoundInt(d))
                }()
                let roundedMult = c.kind == .mult ? (c.rawMultBase * 100.0).rounded() / 100.0 : 0.0
                if !isMul {
                    let isAdd = c.kind == .mult || c.edition == .holo
                    if isAdd {
                        pureAddIndices.append(idx)
                        baseChips += chipsAdd
                        if c.edition == .foil { baseChips += foilChips }
                        var added = 0.0
                        if c.kind == .mult {
                            baseMult = ((baseMult + roundedMult) * 100.0).rounded() / 100.0
                            added += roundedMult
                        }
                        if c.edition == .holo {
                            baseMult = ((baseMult + 0.85) * 100.0).rounded() / 100.0
                            added += 0.85
                        }
                        if added < minAddMult { minAddMult = added }
                    } else {
                        pureChipIndices.append(idx)
                        baseChips += chipsAdd
                        if c.edition == .foil { baseChips += foilChips }
                    }
                } else {
                    baseChips += chipsAdd
                    if c.edition == .foil { baseChips += foilChips }
                    let xVal = c.kind == .xmult
                        ? fixedXMultValue(
                            for: c,
                            schoolCounts: pre.schoolCounts,
                            distinctSchools: pre.distinctSchools,
                            coatedCount: pre.coatedCount,
                            polyCount: pre.polyCount,
                            activeSets: pre.activeSets,
                            isFlush: hand.isFlush,
                            bankBucket: bankBucket
                        )
                        : 1.0
                    let factor = (c.kind == .xmult ? xVal : 1.0) * (c.edition == .poly ? 1.15 : 1.0)
                    if factor < minMulFactor { minMulFactor = factor }
                    let rank: Int
                    if let existing = sigRanks[c.signature] {
                        rank = existing
                    } else {
                        rank = nextRank
                        sigRanks[c.signature] = rank
                        nextRank += 1
                    }
                    mulOps.append(MulOp(
                        kind: c.kind,
                        edition: c.edition,
                        rawMult: roundedMult,
                        fixedXVal: xVal,
                        rank: rank,
                        originalIndex: idx
                    ))
                }
            }

            // Ensure putting +Mult ahead of xMult strictly dominates 0.01 rounding noise.
            if !pureAddIndices.isEmpty && !mulOps.isEmpty && (minAddMult < 0.5 || minMulFactor < 1.05) {
                return nil
            }

            func evalMulOps(_ ops: [MulOp]) -> Double {
                var m = baseMult
                for op in ops {
                    switch op.kind {
                    case .mult:
                        m = ((m + op.rawMult) * 100.0).rounded() / 100.0
                    case .xmult:
                        m = (m * op.fixedXVal * 100.0).rounded() / 100.0
                    case .chips, .copyRight, .retrigger, .mirrorBoth, .other:
                        break
                    }
                    switch op.edition {
                    case .holo:
                        m = ((m + 0.85) * 100.0).rounded() / 100.0
                    case .poly:
                        m = (m * 1.15 * 100.0).rounded() / 100.0
                    case .none, .foil:
                        break
                    }
                }
                return m
            }

            var bestMult = -1.0
            var bestMulOrder: [Int] = []
            if mulOps.count <= 1 {
                bestMult = evalMulOps(mulOps)
                bestMulOrder = mulOps.map(\.originalIndex)
            } else {
                mulOps.sort { $0.rank < $1.rank }
                while true {
                    let m = evalMulOps(mulOps)
                    if m > bestMult {
                        bestMult = m
                        bestMulOrder = mulOps.map(\.originalIndex)
                    }
                    if !GameFormatting.nextUniquePermutation(&mulOps, rank: \.rank) { break }
                }
            }

            let power = GameFormatting.safeRoundInt(Double(baseChips) * bestMult * relicMult * codexMult * tuningMult * pre.adjustedEffectiveRatio)
            var fullOrder: [Int] = []
            fullOrder.reserveCapacity(occupied.count)
            fullOrder.append(contentsOf: pureChipIndices)
            fullOrder.append(contentsOf: pureAddIndices)
            fullOrder.append(contentsOf: bestMulOrder)
            return (power, fullOrder)
        }

        private func bestPermutedPower(slots: [SimCard?], bankBucket: Int) -> Int {
            var best = simulatePower(slots: slots, bankBucket: bankBucket)
            let occupied = slots.compactMap { $0 }
            let k = occupied.count
            guard k >= 2, k <= 5 else { return best }

            let profile = classifyOrder(occupied)
            if profile.isCompletelyOrderInvariant {
                return best
            }

            let hand = GameFormatting.evaluateHandBonusSim(occupied)
            if profile.hasNoMetaOrPosition,
               let fast = bestNoMetaNoPosOrder(occupied: occupied, bankBucket: bankBucket, hand: hand)
            {
                return max(best, fast.power)
            }

            let preNoCopy: PrecomputedNoCopy? = profile.hasCopyRight
                ? nil
                : makePrecomputedNoCopy(equipped: occupied, hand: hand)
            let offsets = candidateOffsets(for: k, profile: profile)

            var sigRanks: [SimCard.Signature: Int] = [:]
            var nextRank = 0
            var items: [(rank: Int, card: SimCard)] = []
            items.reserveCapacity(k)
            for c in occupied {
                let r: Int
                if let existing = sigRanks[c.signature] {
                    r = existing
                } else {
                    r = nextRank
                    sigRanks[c.signature] = r
                    nextRank += 1
                }
                items.append((r, c))
            }
            items.sort { $0.rank < $1.rank }

            var buffer: [SimCard] = items.map(\.card)
            while true {
                for i in 0..<k { buffer[i] = items[i].card }
                for off in offsets {
                    let p = simulatePowerContiguous(
                        cards: buffer,
                        offset: off,
                        bankBucket: bankBucket,
                        hand: hand,
                        precomputedNoCopy: preNoCopy
                    )
                    if p > best { best = p }
                }
                if !GameFormatting.nextUniquePermutation(&items, rank: \.rank) { break }
            }
            return best
        }

        func simulateEquipDelta(card: SimCard, bankBucketOverride: Int? = nil) -> EquipDeltaSimulation {
            let bucket = bankBucketOverride ?? defaultBankBucket
            if let emptyIdx = currentSlots.firstIndex(where: { $0 == nil }) {
                var next = currentSlots
                next[emptyIdx] = card
                let nextPower = bestPermutedPower(slots: next, bankBucket: bucket)
                return EquipDeltaSimulation(delta: nextPower - curPower, targetSlot: emptyIdx)
            }

            var bestDelta = Int.min
            var bestSlot = 0
            for idx in 0..<count {
                var next = currentSlots
                next[idx] = card
                let delta = bestPermutedPower(slots: next, bankBucket: bucket) - curPower
                if delta > bestDelta {
                    bestDelta = delta
                    bestSlot = idx
                }
            }
            return EquipDeltaSimulation(delta: bestDelta == Int.min ? 0 : bestDelta, targetSlot: bestSlot)
        }

        func bestOptimalOrder() -> OptimalOrderResult? {
            var occupied: [SimCard] = []
            var occupiedIds: [String] = []
            occupied.reserveCapacity(count)
            occupiedIds.reserveCapacity(count)
            for idx in 0..<count {
                if let card = currentSlots[idx], let id = currentSlotIds[idx] {
                    occupied.append(card)
                    occupiedIds.append(id)
                }
            }
            let k = occupied.count
            guard k >= 2, k <= 5 else { return nil }

            let profile = classifyOrder(occupied)
            if profile.isCompletelyOrderInvariant {
                return nil
            }

            let hand = GameFormatting.evaluateHandBonusSim(occupied)
            if profile.hasNoMetaOrPosition,
               let fast = bestNoMetaNoPosOrder(occupied: occupied, bankBucket: defaultBankBucket, hand: hand)
            {
                guard fast.power > curPower else { return nil }
                var order = Array<String?>(repeating: nil, count: count)
                for (pos, origIdx) in fast.orderedIndices.enumerated() {
                    order[pos] = occupiedIds[origIdx]
                }
                return OptimalOrderResult(gain: fast.power - curPower, order: order)
            }

            let preNoCopy: PrecomputedNoCopy? = profile.hasCopyRight
                ? nil
                : makePrecomputedNoCopy(equipped: occupied, hand: hand)
            let offsets = candidateOffsets(for: k, profile: profile)

            var sigRanks: [SimCard.Signature: Int] = [:]
            var nextRank = 0
            var items: [(rank: Int, card: SimCard, id: String)] = []
            items.reserveCapacity(k)
            for idx in 0..<k {
                let c = occupied[idx]
                let r: Int
                if let existing = sigRanks[c.signature] {
                    r = existing
                } else {
                    r = nextRank
                    sigRanks[c.signature] = r
                    nextRank += 1
                }
                items.append((r, c, occupiedIds[idx]))
            }
            items.sort { $0.rank < $1.rank }

            var bestPower = curPower
            var bestIds: [String]? = nil
            var bestOffset = 0
            var buffer: [SimCard] = items.map(\.card)

            while true {
                for i in 0..<k { buffer[i] = items[i].card }
                for off in offsets {
                    let p = simulatePowerContiguous(
                        cards: buffer,
                        offset: off,
                        bankBucket: defaultBankBucket,
                        hand: hand,
                        precomputedNoCopy: preNoCopy
                    )
                    if p > bestPower {
                        bestPower = p
                        bestIds = items.map(\.id)
                        bestOffset = off
                    }
                }
                if !GameFormatting.nextUniquePermutation(&items, rank: \.rank) { break }
            }

            guard let bestIds, bestPower > curPower else { return nil }
            var order = Array<String?>(repeating: nil, count: count)
            for (pos, id) in bestIds.enumerated() {
                order[bestOffset + pos] = id
            }
            return OptimalOrderResult(gain: bestPower - curPower, order: order)
        }
    }

    private static func makeSimCard(_ card: GameCardInfo, chipScale: Double) -> SimCard {
        let spec = resolveSpec(for: card)
        let kind: SimKind = {
            switch spec.kind {
            case "chips": .chips
            case "mult": .mult
            case "xmult": .xmult
            case "copyRight": .copyRight
            case "retrigger": .retrigger
            case "mirrorBoth": .mirrorBoth
            default: .other
            }
        }()
        let edition: SimEdition = {
            switch card.edition {
            case "foil": .foil
            case "holo": .holo
            case "poly": .poly
            default: .none
            }
        }()
        let ownStarMult = 1.0 + Double(max(0, min(5, card.codexStars))) * 0.03
        let tScale = tierScale(card.tier)
        let rawChipsBase = kind == .chips ? spec.baseVal * tScale * chipScale * ownStarMult : 0.0
        let rawMultBase = kind == .mult ? spec.baseVal * tScale * ownStarMult : 0.0
        let xMultBase = kind == .xmult ? 1.0 + (spec.baseVal - 1.0) * xMultTierScale(card.tier) * ownStarMult : 0
        let copyScale: Double = {
            if kind == .copyRight { return cloneTierScale(card.tier) }
            if kind == .retrigger { return retriggerTierScale(for: card) }
            if kind == .mirrorBoth { return mirrorTierScale(card.tier) }
            return 1.0
        }()
        let hasteScaled = spec.hasteBonus > 0
            ? spec.hasteBonus * (1.0 + Double(max(0, card.tier - 1)) * 0.05)
            : 0
        let sIdx = schoolIndex(card.school)
        let isWild = card.def == "joker-blueprint" || card.def == "a-clone"
        let sig = SimCard.Signature(
            schoolIndex: sIdx,
            kind: kind.rawValue,
            edition: edition.rawValue,
            isWild: isWild,
            rawChipsBase: rawChipsBase,
            rawMultBase: rawMultBase,
            xMultBase: xMultBase,
            frontChipsBonus: spec.frontChipsBonus,
            distinctChipsScale: spec.distinctChipsScale,
            startChipsPct: spec.startChipsPct,
            edgeMultBonus: spec.edgeMultBonus,
            rightmostBonus: spec.rightmostBonus,
            leftmostBonus: spec.leftmostBonus,
            centerBonus: spec.centerBonus,
            flushBonus: spec.flushBonus,
            sameSchoolScale: spec.sameSchoolScale,
            distinctSchoolScale: spec.distinctSchoolScale,
            coatedScale: spec.coatedScale,
            polyScale: spec.polyScale,
            setScale: spec.setScale,
            bankScale: spec.bankScale,
            hasteScaled: hasteScaled,
            critRateBonus: spec.critRateBonus,
            critDamageBonus: spec.critDamageBonus,
            copyScale: copyScale
        )
        return SimCard(
            schoolIndex: sIdx,
            kind: kind,
            edition: edition,
            isWild: isWild,
            rawChipsBase: rawChipsBase,
            rawMultBase: rawMultBase,
            xMultBase: xMultBase,
            frontChipsBonus: spec.frontChipsBonus,
            distinctChipsScale: spec.distinctChipsScale,
            startChipsPct: spec.startChipsPct,
            edgeMultBonus: spec.edgeMultBonus,
            rightmostBonus: spec.rightmostBonus,
            leftmostBonus: spec.leftmostBonus,
            centerBonus: spec.centerBonus,
            flushBonus: spec.flushBonus,
            sameSchoolScale: spec.sameSchoolScale,
            distinctSchoolScale: spec.distinctSchoolScale,
            coatedScale: spec.coatedScale,
            polyScale: spec.polyScale,
            setScale: spec.setScale,
            bankScale: spec.bankScale,
            hasteScaled: hasteScaled,
            critRateBonus: spec.critRateBonus,
            critDamageBonus: spec.critDamageBonus,
            copyScale: copyScale,
            signature: sig
        )
    }

    private static func evaluateHandBonusSim(_ equipped: [SimCard]) -> (chips: Int, mult: Double, speedBonus: Double, isFlush: Bool) {
        let n = equipped.count
        if n == 0 { return (0, 0, 0, false) }
        var wildCount = 0
        var counts = SchoolQuad()
        for c in equipped {
            if c.isWild {
                wildCount += 1
            } else {
                counts.add(c.schoolIndex)
            }
        }
        var top1 = 0
        var top2 = 0
        var nonZero = 0
        for v in [counts.review, counts.search, counts.rewrite, counts.orchestrate, counts.other] {
            if v > 0 { nonZero += 1 }
            if v >= top1 {
                top2 = top1
                top1 = v
            } else if v > top2 {
                top2 = v
            }
        }
        let maxSame = top1 + wildCount
        let canFullHouse = n >= 5 && (max(0, 3 - top1) + max(0, 2 - top2) <= wildCount)
        let canTwoPair = n >= 4 && (max(0, 2 - top1) + max(0, 2 - top2) <= wildCount)
        let distinct = min(4, nonZero + wildCount)
        if n >= 5 && maxSame >= 5 { return (18, 1.6, 0.16, true) }
        if canFullHouse { return (13, 1.1, 0.10, true) }
        if n >= 4 && maxSame >= 4 { return (12, 1.0, 0.10, true) }
        if n >= 4 && distinct >= 4 { return (16, 1.3, 0.08, false) }
        if canTwoPair { return (8, 0.7, 0.06, false) }
        if maxSame >= 3 { return (7, 0.6, 0.06, true) }
        if distinct >= 3 { return (8, 0.5, 0.04, false) }
        if maxSame == 2 { return (4, 0.3, 0.05, false) }
        if n >= 2 { return (4, 0.2, 0, false) }
        return (2, 0.1, 0, false)
    }

    /// Mirrors server `equippedSchools`: Clone Chip adopts the school of the card to its right (or dominant school).
    private static func resolveSchoolCounts(slots activeSlots: [SimCard?]) -> SchoolQuad {
        var nonWild = SchoolQuad()
        var dominant: Int8? = nil
        var dominantCount = 0
        for c in activeSlots {
            guard let c, c.kind != .copyRight else { continue }
            nonWild.add(c.schoolIndex)
            let next = nonWild.count(for: c.schoolIndex)
            if next > dominantCount {
                dominantCount = next
                dominant = c.schoolIndex
            }
        }
        var out = SchoolQuad()
        for i in 0..<activeSlots.count {
            guard let c = activeSlots[i] else { continue }
            if c.kind != .copyRight {
                out.add(c.schoolIndex)
                continue
            }
            var copiedSchool: Int8? = nil
            var j = i + 1
            while j < activeSlots.count {
                guard let right = activeSlots[j] else { break }
                if right.kind != .copyRight {
                    copiedSchool = right.schoolIndex
                    break
                }
                j += 1
            }
            out.add(copiedSchool ?? dominant ?? c.schoolIndex)
        }
        return out
    }

    private static func resolveSchoolCounts(contiguous cards: [SimCard]) -> SchoolQuad {
        var nonWild = SchoolQuad()
        var dominant: Int8? = nil
        var dominantCount = 0
        for c in cards where c.kind != .copyRight {
            nonWild.add(c.schoolIndex)
            let next = nonWild.count(for: c.schoolIndex)
            if next > dominantCount {
                dominantCount = next
                dominant = c.schoolIndex
            }
        }
        var out = SchoolQuad()
        let n = cards.count
        for i in 0..<n {
            let c = cards[i]
            if c.kind != .copyRight {
                out.add(c.schoolIndex)
                continue
            }
            var copiedSchool: Int8? = nil
            var j = i + 1
            while j < n {
                let right = cards[j]
                if right.kind != .copyRight {
                    copiedSchool = right.schoolIndex
                    break
                }
                j += 1
            }
            out.add(copiedSchool ?? dominant ?? c.schoolIndex)
        }
        return out
    }

    /// Estimates the card-driven effective DPS multiplier (crit + fire rate + 3-piece school haste/crit),
    /// including owned perks in school counts to match server battle.ts.
    private static func cardCombatFactorSim(
        equipped: [SimCard],
        handSpeedBonus: Double,
        schoolCounts: SchoolQuad,
        perkSchools: SchoolQuad
    ) -> Double {
        var critRate = 0.10
        var critMult = 2.0
        var speed = handSpeedBonus
        if schoolCounts.search + perkSchools.search >= 3 { critRate += 0.10 }
        if schoolCounts.rewrite + perkSchools.rewrite >= 3 { speed += 0.15 }
        for card in equipped {
            if card.hasteScaled > 0 { speed += card.hasteScaled }
            critRate += card.critRateBonus
            critMult += card.critDamageBonus
        }
        let critFactor = 1.0 + min(1.0, critRate) * max(0, critMult - 1.0)
        return critFactor * (1.0 + speed)
    }

    /// In-place Pandita next lexicographic multiset permutation (skips duplicate ranks, zero allocations).
    private static func nextUniquePermutation<T>(_ items: inout [T], rank: (T) -> Int) -> Bool {
        let n = items.count
        guard n >= 2 else { return false }
        var i = n - 2
        while i >= 0 && rank(items[i]) >= rank(items[i + 1]) {
            i -= 1
        }
        guard i >= 0 else { return false }
        let pivotRank = rank(items[i])
        var j = n - 1
        while rank(items[j]) <= pivotRank {
            j -= 1
        }
        items.swapAt(i, j)
        var left = i + 1
        var right = n - 1
        while left < right {
            items.swapAt(left, right)
            left += 1
            right -= 1
        }
        return true
    }

    static func simulateMainEffectivePower(
        in state: GameStateInfo,
        slotsOverride: [GameCardInfo?],
        computeOverride: Int? = nil
    ) -> Int {
        let ctx = MainSimContext(state: state)
        let activeSlots: [SimCard?] = (0..<ctx.count).map { idx in
            guard idx < slotsOverride.count, let card = slotsOverride[idx] else { return nil }
            return ctx.simCard(for: card)
        }
        return ctx.simulatePower(slots: activeSlots, bankBucket: ctx.bankBucket(for: computeOverride))
    }

    static func simulateEquipDelta(
        in state: GameStateInfo,
        card: GameCardInfo,
        computeOverride: Int? = nil,
        context: MainSimContext? = nil
    ) -> EquipDeltaSimulation {
        let ctx = context ?? MainSimContext(state: state)
        return ctx.simulateEquipDelta(
            card: ctx.simCard(for: card),
            bankBucketOverride: computeOverride.map { ctx.bankBucket(for: $0) }
        )
    }

    /// Simulates what a lower-tier or uncoated chip would yield once upgraded to match the player's
    /// current active tier & coating, so hidden high-ceiling mechanism chips stand out in the shop.
    static func simulatePotentialDelta(
        in state: GameStateInfo,
        card: GameCardInfo,
        computeOverride: Int? = nil,
        context: MainSimContext? = nil
    ) -> Int {
        let equipped = state.slots.prefix(state.slotCount).compactMap { $0 }
        guard !equipped.isEmpty else { return 0 }
        let targetTier = min(patchMaxTier(in: state), equipped.map(\.tier).max() ?? 1)
        let bestEdRank = equipped.map { editionRank($0.edition) }.max() ?? 0
        let targetEd: String = bestEdRank >= 3 ? "poly" : (bestEdRank == 2 ? "holo" : (bestEdRank == 1 ? "foil" : "none"))
        guard card.tier < targetTier || editionRank(card.edition) < bestEdRank else { return 0 }
        var upgraded = card
        upgraded.tier = max(card.tier, targetTier)
        if editionRank(card.edition) < bestEdRank {
            upgraded.edition = targetEd
        }
        return simulateEquipDelta(in: state, card: upgraded, computeOverride: computeOverride, context: context).delta
    }

    static func wouldCompleteMerge(
        buying card: GameCardInfo,
        in state: GameStateInfo,
        bucketCounts: [String: Int]? = nil
    ) -> Bool {
        guard card.tier < state.mergeMaxTier else { return false }
        let owned: Int
        if let bucketCounts {
            owned = bucketCounts[mergeBucketKey(school: card.school, tier: card.tier)] ?? 0
        } else {
            owned = state.cards.filter { $0.school == card.school && $0.tier == card.tier }.count
        }
        return owned == 2
    }

    static func bestOptimalMainOrder(
        in state: GameStateInfo,
        context: MainSimContext? = nil
    ) -> OptimalOrderResult? {
        let ctx = context ?? MainSimContext(state: state)
        return ctx.bestOptimalOrder()
    }

    static func simulateTierUpgradeDelta(
        in state: GameStateInfo,
        slot: Int,
        targetTier: Int? = nil,
        computeOverride: Int? = nil
    ) -> Int {
        let count = max(1, min(8, state.slotCount))
        guard slot >= 0, slot < count, slot < state.slots.count, var card = state.slots[slot] else { return 0 }
        let nextTier = targetTier ?? (card.tier + 1)
        if targetTier == nil, card.tier >= patchMaxTier(in: state) { return 0 }
        guard nextTier > card.tier else { return 0 }
        let ctx = MainSimContext(state: state)
        card.tier = nextTier
        var next = ctx.currentSlots
        next[slot] = ctx.simCard(for: card)
        return max(0, ctx.simulatePower(slots: next, bankBucket: ctx.bankBucket(for: computeOverride)) - ctx.curPower)
    }

    static func simulateEditionUpgradeDelta(
        in state: GameStateInfo,
        slot: Int,
        computeOverride: Int? = nil
    ) -> Int {
        let count = max(1, min(8, state.slotCount))
        guard slot >= 0, slot < count, slot < state.slots.count, var card = state.slots[slot],
              let nextEd = nextEdition(card.edition)
        else { return 0 }
        let ctx = MainSimContext(state: state)
        card.edition = nextEd
        var next = ctx.currentSlots
        next[slot] = ctx.simCard(for: card)
        return max(0, ctx.simulatePower(slots: next, bankBucket: ctx.bankBucket(for: computeOverride)) - ctx.curPower)
    }

    // MARK: - 3-to-1 Merge Selection

    private static func editionRank(_ edition: String) -> Int {
        switch edition {
        case "poly": 3
        case "holo": 2
        case "foil": 1
        default: 0
        }
    }

    static func forgedMergeEdition(for cards: [GameCardInfo]) -> String {
        let best = cards.max { editionRank($0.edition) < editionRank($1.edition) }?.edition ?? "none"
        return nextEdition(best) ?? best
    }

    /// Computes all mergeable (school, tier) groups sorted by tier descending then school ascending,
    /// with power deltas precomputed. Affordability is resolved live in O(1) via `resolveBestMergeCandidate`.
    static func findAllMergeCandidates(
        in state: GameStateInfo,
        context: MainSimContext? = nil
    ) -> [MergeCandidate] {
        let equippedIds = Set(state.slots.compactMap { $0?.id })
        var buckets: [String: [GameCardInfo]] = [:]
        for card in state.cards where card.tier < state.mergeMaxTier {
            buckets[mergeBucketKey(school: card.school, tier: card.tier), default: []].append(card)
        }
        let ctx = context ?? MainSimContext(state: state)
        return buckets.values
            .filter { $0.count >= 3 }
            .compactMap { list -> MergeCandidate? in
                guard let first = list.first else { return nil }
                let ordered = list.sorted { a, b in
                    let aEq = equippedIds.contains(a.id) ? 1 : 0
                    let bEq = equippedIds.contains(b.id) ? 1 : 0
                    if aEq != bEq { return aEq < bEq }
                    let aSpec = resolveSpec(for: a)
                    let bSpec = resolveSpec(for: b)
                    let aRarity = cardRarityRank(aSpec.rarity)
                    let bRarity = cardRarityRank(bSpec.rarity)
                    if aRarity != bRarity { return aRarity < bRarity }
                    let aRare = (aSpec.kind == "copyRight" || aSpec.kind == "retrigger" || aSpec.kind == "mirrorBoth") ? 1 : 0
                    let bRare = (bSpec.kind == "copyRight" || bSpec.kind == "retrigger" || bSpec.kind == "mirrorBoth") ? 1 : 0
                    if aRare != bRare { return aRare < bRare }
                    let aEd = editionRank(a.edition)
                    let bEd = editionRank(b.edition)
                    if aEd != bEd { return aEd < bEd }
                    return a.id < b.id
                }
                let cardIds = ordered.prefix(3).map(\.id)
                let needCompute = state.mergeComputePerTier * first.tier
                let needMat = state.mergeMaterialPerTier * first.tier
                let matKey = materialKey(for: first.school)
                let affordable = state.compute >= needCompute
                    && (needMat == 0 || (state.materials[matKey] ?? 0) >= needMat)
                let delta = simulateMergeDelta(in: state, cardIds: cardIds, context: ctx)
                return MergeCandidate(
                    school: first.school,
                    tier: first.tier,
                    cardIds: cardIds,
                    needCompute: needCompute,
                    needMaterial: needMat,
                    materialKey: matKey,
                    canAfford: affordable,
                    powerDelta: delta
                )
            }
            .sorted { lhs, rhs in
                if lhs.tier != rhs.tier { return lhs.tier > rhs.tier }
                return lhs.school < rhs.school
            }
    }

    /// Picks the highest-priority merge candidate against live coins and materials in O(K) (K <= ~3).
    static func resolveBestMergeCandidate(
        from candidates: [MergeCandidate],
        compute: Int,
        materials: [String: Int]
    ) -> MergeCandidate? {
        guard !candidates.isEmpty else { return nil }
        for var cand in candidates {
            let affordable = compute >= cand.needCompute
                && (cand.needMaterial == 0 || (materials[cand.materialKey] ?? 0) >= cand.needMaterial)
            if affordable {
                cand.canAfford = true
                return cand
            }
        }
        var fallback = candidates[0]
        fallback.canAfford = false
        return fallback
    }

    static func findMergeCandidate(in state: GameStateInfo) -> MergeCandidate? {
        let all = findAllMergeCandidates(in: state)
        return resolveBestMergeCandidate(from: all, compute: state.compute, materials: state.materials)
    }

    /// Mirrors the game service's merge: deducts compute cost, places the forged card in the first
    /// slot the three held, and fills each other freed slot with the bench card that raises power most.
    static func simulateMergeDelta(
        in state: GameStateInfo,
        cardIds: [String],
        context: MainSimContext? = nil
    ) -> Int {
        let merged = cardIds.compactMap { id in state.cards.first { $0.id == id } }
        guard merged.count == 3, let first = merged.first else { return 0 }
        let ctx = context ?? MainSimContext(state: state)
        let before = ctx.curPower
        let needCompute = state.mergeComputePerTier * first.tier
        let afterBucket = ctx.bankBucket(for: max(0, state.compute - needCompute))

        let preferred = merged.sorted { a, b in
            let ra = cardRarityRank(resolveSpec(for: a).rarity)
            let rb = cardRarityRank(resolveSpec(for: b).rarity)
            if ra != rb { return ra > rb }
            let ka = resolveSpec(for: a).kind
            let kb = resolveSpec(for: b).kind
            let kra = (ka == "copyRight" || ka == "retrigger" || ka == "mirrorBoth") ? 3 : (ka == "xmult" ? 2 : (ka == "mult" ? 1 : 0))
            let krb = (kb == "copyRight" || kb == "retrigger" || kb == "mirrorBoth") ? 3 : (kb == "xmult" ? 2 : (kb == "mult" ? 1 : 0))
            return kra > krb
        }.first ?? first
        let bestEdition = merged.max { editionRank($0.edition) < editionRank($1.edition) }?.edition ?? "none"
        var forged = preferred
        forged.id = "merge-preview"
        forged.tier = first.tier + 1
        forged.edition = nextEdition(bestEdition) ?? bestEdition

        let mergedIdSet = Set(cardIds)
        var slots = ctx.currentSlots
        var slotIds = ctx.currentSlotIds
        let freed = slotIds.indices.filter { idx in
            guard let id = slotIds[idx] else { return false }
            return mergedIdSet.contains(id)
        }
        guard let firstFreed = freed.first else {
            return ctx.simulatePower(slots: ctx.currentSlots, bankBucket: afterBucket) - before
        }
        for idx in freed {
            slots[idx] = nil
            slotIds[idx] = nil
        }
        slots[firstFreed] = ctx.simCard(for: forged)
        slotIds[firstFreed] = forged.id

        for idx in freed.dropFirst() {
            let equipped = Set(slotIds.compactMap { $0 })
            var bestCard: SimCard? = nil
            var bestCardId: String? = nil
            var bestPower = ctx.simulatePower(slots: slots, bankBucket: afterBucket)
            var seenSignatures: Set<SimCard.Signature> = []
            for card in state.cards where !equipped.contains(card.id) && !mergedIdSet.contains(card.id) {
                let sc = ctx.simCard(for: card)
                guard seenSignatures.insert(sc.signature).inserted else { continue }
                var next = slots
                next[idx] = sc
                let power = ctx.simulatePower(slots: next, bankBucket: afterBucket)
                if power > bestPower {
                    bestPower = power
                    bestCard = sc
                    bestCardId = card.id
                }
            }
            slots[idx] = bestCard
            slotIds[idx] = bestCardId
        }
        return ctx.simulatePower(slots: slots, bankBucket: afterBucket) - before
    }

    static func mergeBucketKey(school: String, tier: Int) -> String {
        "\(school):\(tier)"
    }

    /// Computes merge-eligible `(school, tier)` card counts in a single O(N) pass.
    static func mergeBucketCounts(in state: GameStateInfo) -> [String: Int] {
        var counts: [String: Int] = [:]
        counts.reserveCapacity(min(32, state.cards.count))
        for card in state.cards where card.tier < state.mergeMaxTier {
            counts[mergeBucketKey(school: card.school, tier: card.tier), default: 0] += 1
        }
        return counts
    }

    static func mergeBucketCount(for card: GameCardInfo, maxTier: Int, bucketCounts: [String: Int]) -> Int {
        guard card.tier < maxTier else { return 1 }
        return bucketCounts[mergeBucketKey(school: card.school, tier: card.tier)] ?? 0
    }

    /// Returns how many chips of the same (school, tier) the player currently owns,
    /// used to display helpful `2/3` merge progress badges on bench chips.
    static func mergeBucketCount(for card: GameCardInfo, in state: GameStateInfo) -> Int {
        guard card.tier < state.mergeMaxTier else { return 1 }
        return state.cards.filter { $0.school == card.school && $0.tier == card.tier }.count
    }

    /// Selects safe low-tier uncoated bench chips for one-click bulk salvage (sent in 64-card batches):
    /// cleans chips strictly below the player's minimum active tier (T1 in Ch.1, T1..T(min-1) in later chapters)
    /// while protecting coated chips, positive power upgrades, rare mechanics, and 2/3+ merge pairs.
    static func bulkSalvageableCards(
        in state: GameStateInfo,
        precomputedDeltas: [String: Int]? = nil,
        bucketCounts: [String: Int]? = nil
    ) -> [GameCardInfo] {
        let counts = bucketCounts ?? mergeBucketCounts(in: state)
        let equipped = state.slots.prefix(state.slotCount).compactMap { $0 }
        let equippedIds = Set(equipped.map(\.id))
        let minActiveTier = max(2, equipped.map(\.tier).min() ?? 1)
        let ctx: MainSimContext? = precomputedDeltas == nil ? MainSimContext(state: state) : nil
        return state.cards.filter { card in
            guard !equippedIds.contains(card.id) else { return false }
            guard card.tier < minActiveTier, card.edition == "none" else { return false }
            guard !resolveSpec(for: card).isProtectedMechanic else { return false }
            guard mergeBucketCount(for: card, maxTier: state.mergeMaxTier, bucketCounts: counts) < 2 else {
                return false
            }
            let delta = precomputedDeltas?[card.id] ?? simulateEquipDelta(in: state, card: card, context: ctx).delta
            return delta <= 0
        }
    }

    /// Compact duration label for the Idle Vault (e.g. `3h20m` or `45m`).
    static func formatVaultMinutes(_ minutes: Int, l10n: PrismL10n) -> String {
        if minutes < 60 {
            return l10n.tr("game.vault.minsShort", "\(max(0, minutes))")
        }
        let h = minutes / 60
        let m = minutes % 60
        if m == 0 {
            return l10n.tr("game.vault.hoursShort", "\(h)")
        }
        return l10n.tr("game.vault.hoursMinsShort", "\(h)", "\(m)")
    }
}

// MARK: - Reusable Surfaces & Controls

struct GameSectionCard<Content: View>: View {
    @Environment(\.prismTokens) private var tokens
    var borderColor: Color? = nil
    @ViewBuilder var content: () -> Content

    var body: some View {
        content()
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(tokens.surface1))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(borderColor ?? tokens.borderEtched, lineWidth: 1)
            )
    }
}

struct GameActionButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let title: String
    let prominent: Bool
    /// Blocks clicks without changing the look, for the moment a command is in flight; dimming on
    /// every round trip would make the button flicker.
    let disabled: Bool
    /// The action cannot happen in this state (too few coins, not connected): drawn as an outline
    /// with muted text instead of a filled button, so it does not look clickable.
    var unavailable: Bool = false
    let action: () -> Void

    @State private var hovered = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        Button(action: action) {
            Text(title)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(unavailable ? tokens.mutedForeground : (prominent ? tokens.onPrimary : tokens.foreground))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(shape.fill(unavailable ? Color.clear : backgroundFill))
                .overlay {
                    if unavailable {
                        shape.strokeBorder(tokens.border, style: StrokeStyle(lineWidth: 0.8, dash: [3, 3]))
                    } else {
                        shape.strokeBorder(prominent ? Color.clear : (hovered ? tokens.primaryBorder : tokens.border), lineWidth: 0.8)
                    }
                }
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled || unavailable)
        .onHover { isHovering in
            withAnimation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                hovered = isHovering && !disabled && !unavailable
            }
        }
    }

    private var backgroundFill: Color {
        if prominent {
            return hovered ? tokens.primary.opacity(0.88) : tokens.primary
        }
        return hovered ? tokens.surface3 : tokens.surface2
    }
}

/// Press and hover feedback for the game's custom buttons. Disabled buttons get neither; the style
/// does not dim them itself, since most disable only for one command round trip and would flicker.
struct GamePressableButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        PressableBody(configuration: configuration)
    }

    private struct PressableBody: View {
        let configuration: ButtonStyleConfiguration
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.prismTokens) private var tokens
        @Environment(\.prismMotionTier) private var motionTier
        @Environment(\.accessibilityReduceMotion) private var reduceMotion
        @State private var hovered = false

        var body: some View {
            let pressed = configuration.isPressed && isEnabled
            let lift = hovered && isEnabled && !pressed
            configuration.label
                .brightness(lift ? (tokens.palette.isDark ? 0.06 : -0.03) : 0)
                .scaleEffect(pressed ? 0.97 : 1.0)
                .opacity(pressed ? 0.88 : 1.0)
                .onHover { hovered = $0 }
                .animation(
                    PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion),
                    value: pressed
                )
                .animation(
                    PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion),
                    value: lift
                )
        }
    }
}

/// Wrapping flow layout for badges, perk pills, titles and difficulty buttons so narrow windows never overflow.
struct GameFlowLayout: Layout {
    var spacing: CGFloat = 6
    var lineSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxW = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowH: CGFloat = 0
        var usedW: CGFloat = 0

        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxW {
                x = 0
                y += rowH + lineSpacing
                rowH = 0
            }
            usedW = max(usedW, x + size.width)
            x += size.width + spacing
            rowH = max(rowH, size.height)
        }
        return CGSize(width: usedW, height: y + rowH)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowH: CGFloat = 0

        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowH + lineSpacing
                rowH = 0
            }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowH = max(rowH, size.height)
        }
    }
}

struct GamePerkChoiceButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let perk: GamePerkInfo
    let recommended: Bool
    var priceTag: String? = nil
    var disabled: Bool = false
    let action: () -> Void

    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(GameFormatting.perkName(perk, l10n: l10n))
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(tokens.foreground)
                    Spacer()
                    if recommended {
                        Text("★")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(tokens.prismAmberInk)
                    }
                    if let priceTag {
                        Text(priceTag)
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(tokens.prismAmberInk)
                    }
                }
                Text("\(GameFormatting.schoolName(perk.school, l10n: l10n)) · \(l10n.lookup("game.rarity.\(perk.rarity)") ?? perk.rarity)")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(GameFormatting.schoolTextColor(perk.school, tokens: tokens))
                Text(GameFormatting.perkDesc(perk, l10n: l10n))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(2)
                if let curse = perk.curse {
                    Text(l10n.tr("game.curse.line", GameFormatting.curseName(curse, l10n: l10n), GameFormatting.curseDesc(curse, l10n: l10n)))
                        .font(.system(size: 10))
                        .foregroundStyle(tokens.danger)
                        .lineLimit(1)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(hovered ? tokens.surface3 : tokens.surface2))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(hovered ? tokens.primaryBorder : tokens.border, lineWidth: 1)
            )
        }
        .buttonStyle(GamePressableButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
        .onHover { isHovering in
            withAnimation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                hovered = isHovering && !disabled
            }
        }
    }
}

// MARK: - Blind Pack "Dust All" Target

/// Where the `dustPack` command's consolation goes, worked out the way the game server picks it, so
/// the button can say which chip gains shards before the player gives up the pack.
enum GamePackDustTarget: Equatable {
    /// Bonus Codex shards for one chip; `fromPack` is false when all three pulled chips were already
    /// five-star and the server falls back to the whole Codex.
    case shards(defId: String, stars: Int, shards: Int, shardsNeeded: Int, fromPack: Bool)
    /// The whole Codex is five-star, so the server refunds a few coins instead.
    case refund(coins: Int)

    static let bonusShards = 2
    static let maxStars = 5

    static func predict(pending: GamePendingPackInfo, state: GameStateInfo) -> GamePackDustTarget {
        let entries = state.packShopCodexEntriesById
        struct Candidate {
            let defId: String
            let stars: Int
            let shards: Int
            let need: Int
            let rank: Int
            let order: Int
        }
        func best(_ candidates: [Candidate]) -> Candidate? {
            // Server: fewest shards left to the next star, then the rarer chip, then its own order.
            candidates.min { a, b in
                let ra = max(0, a.need - a.shards)
                let rb = max(0, b.need - b.shards)
                if ra != rb { return ra < rb }
                if a.rank != b.rank { return a.rank > b.rank }
                return a.order < b.order
            }
        }

        let pulled: [Candidate] = pending.slots.enumerated().compactMap { order, slot in
            guard let card = slot.card, let defId = card.def else { return nil }
            let entry = entries[defId]
            let stars = entry?.stars ?? slot.newStars
            guard stars < maxStars else { return nil }
            return Candidate(
                defId: defId,
                stars: stars,
                shards: entry?.shards ?? slot.newShards,
                need: entry?.shardsNeeded ?? slot.shardsNeeded,
                rank: GameFormatting.cardRarityRank(slot.rarity ?? GameFormatting.resolvedRarity(for: card)),
                order: order
            )
        }
        if let hit = best(pulled) {
            return .shards(defId: hit.defId, stars: hit.stars, shards: hit.shards, shardsNeeded: hit.need, fromPack: true)
        }

        let codex: [Candidate] = state.codex.entries.enumerated().compactMap { order, entry in
            guard entry.discovered, let defId = entry.def, entry.stars < maxStars else { return nil }
            return Candidate(
                defId: defId,
                stars: entry.stars,
                shards: entry.shards,
                need: entry.shardsNeeded,
                rank: GameFormatting.cardRarityRank(entry.rarity),
                order: order
            )
        }
        if let hit = best(codex) {
            return .shards(defId: hit.defId, stars: hit.stars, shards: hit.shards, shardsNeeded: hit.need, fromPack: false)
        }

        let corePrice = state.packShop.packs.first(where: { $0.id == "core" })?.price ?? 0
        return .refund(coins: min(50, corePrice / 4))
    }
}

/// What a finished `dustPack` actually did, read from the Codex before and after it.
enum GamePackDustResult: Equatable {
    case shards(defId: String, stars: Int, starUps: Int, shards: Int, shardsNeeded: Int)
    case refund(coins: Int)

    static func diff(before: GameStateInfo, after: GameStateInfo, predicted: GamePackDustTarget) -> GamePackDustResult? {
        let old = before.packShopCodexEntriesById
        for entry in after.codex.entries {
            guard entry.discovered, let defId = entry.def, let prev = old[defId] else { continue }
            guard entry.stars != prev.stars || entry.shards != prev.shards else { continue }
            return .shards(
                defId: defId,
                stars: entry.stars,
                starUps: max(0, entry.stars - prev.stars),
                shards: entry.shards,
                shardsNeeded: entry.shardsNeeded
            )
        }
        let gainedCoins = max(0, after.compute - before.compute)
        switch predicted {
        case .refund(let coins):
            let actual = gainedCoins > 0 ? min(gainedCoins, max(coins, 50)) : coins
            return actual > 0 ? .refund(coins: actual) : nil
        case .shards:
            return gainedCoins > 0 ? .refund(coins: gainedCoins) : nil
        }
    }
}

extension GameStateInfo {
    /// Discovered Codex entries keyed by chip definition id.
    var packShopCodexEntriesById: [String: GameCodexEntryInfo] {
        var map: [String: GameCodexEntryInfo] = [:]
        for entry in codex.entries where entry.discovered {
            if let def = entry.def { map[def] = entry }
        }
        return map
    }
}
