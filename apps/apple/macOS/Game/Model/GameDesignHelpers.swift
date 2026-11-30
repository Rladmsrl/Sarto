import PrismDesign
import SartoProtocol
import SwiftUI

/// Contrast-safe ink helpers for spectrum fills (`prismAmber`, `prismCobalt`, `danger`, `prismIris`, `success`)
/// so text stays legible across all 4 palettes (Obsidian, Warm, Crystal, Alabaster) × 6 accents.
enum GameInk {
    /// Crisp ink over saturated mid-dark fills (`prismCobalt`, `danger`, `prismIris`, gradients into `danger`/`prismIris`).
    static func onSolid(_ tokens: PrismTokens) -> Color {
        _ = tokens
        return .white
    }

    /// High-contrast ink over `prismAmber`: dark ink in both dark and light palettes (≥5.8:1 AA on Crystal/Alabaster).
    static func onAmber(_ tokens: PrismTokens) -> Color {
        tokens.palette.isDark ? tokens.background : tokens.foreground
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

    struct MergeCandidate: Equatable {
        let school: String
        let tier: Int
        let cardIds: [String]
        let needCompute: Int
        let needMaterial: Int
        let materialKey: String
        let canAfford: Bool
        /// Simulated power change of the merge, after the game service refills the freed slots.
        var powerDelta: Int = 0
    }

    struct EquipDeltaSimulation {
        let delta: Int
        let targetSlot: Int
    }

    struct OptimalOrderResult {
        let gain: Int
        let order: [String?]
    }

    private struct MainCardSpec {
        let kind: String
        let baseVal: Double
        let rightmostBonus: Double
        let leftmostBonus: Double
        let sameSchoolScale: Double
        let distinctSchoolScale: Double
        let coatedScale: Double
        let bankScale: Double
        let bountyCoins: Int
        let hasteBonus: Double
        let bossBonus: Double
        let critRateBonus: Double
        let critDamageBonus: Double

        var isProtectedMechanic: Bool {
            kind == "copyRight" || kind == "retrigger"
                || bountyCoins > 0 || hasteBonus > 0 || bossBonus > 0
                || critRateBonus > 0 || coatedScale > 0 || bankScale > 0
        }

        init(
            kind: String,
            baseVal: Double,
            rightmostBonus: Double = 0,
            leftmostBonus: Double = 0,
            sameSchoolScale: Double = 0,
            distinctSchoolScale: Double = 0,
            coatedScale: Double = 0,
            bankScale: Double = 0,
            bountyCoins: Int = 0,
            hasteBonus: Double = 0,
            bossBonus: Double = 0,
            critRateBonus: Double = 0,
            critDamageBonus: Double = 0
        ) {
            self.kind = kind
            self.baseVal = baseVal
            self.rightmostBonus = rightmostBonus
            self.leftmostBonus = leftmostBonus
            self.sameSchoolScale = sameSchoolScale
            self.distinctSchoolScale = distinctSchoolScale
            self.coatedScale = coatedScale
            self.bankScale = bankScale
            self.bountyCoins = bountyCoins
            self.hasteBonus = hasteBonus
            self.bossBonus = bossBonus
            self.critRateBonus = critRateBonus
            self.critDamageBonus = critDamageBonus
        }
    }

    private static let mainCardSpecs: [String: MainCardSpec] = [
        "orch-pipe": MainCardSpec(kind: "chips", baseVal: 22),
        "orch-pair": MainCardSpec(kind: "xmult", baseVal: 1.11, rightmostBonus: 0.22),
        "orch-swarm": MainCardSpec(kind: "xmult", baseVal: 1.09, sameSchoolScale: 0.09),
        "orch-nexus": MainCardSpec(kind: "xmult", baseVal: 1.1, coatedScale: 0.06),
        "review-shield": MainCardSpec(kind: "mult", baseVal: 1.35),
        "review-combo": MainCardSpec(kind: "mult", baseVal: 1.6),
        "review-bounty": MainCardSpec(kind: "mult", baseVal: 1.25, bountyCoins: 2),
        "review-shatter": MainCardSpec(kind: "xmult", baseVal: 1.11, bossBonus: 0.3),
        "review-vaultlord": MainCardSpec(kind: "xmult", baseVal: 1.09, bankScale: 0.015, bountyCoins: 3),
        "search-rag": MainCardSpec(kind: "chips", baseVal: 26),
        "search-index": MainCardSpec(kind: "mult", baseVal: 1.45),
        "search-crit": MainCardSpec(kind: "xmult", baseVal: 1.12, leftmostBonus: 0.22),
        "search-spectrum": MainCardSpec(kind: "xmult", baseVal: 1.1, distinctSchoolScale: 0.1),
        "search-overload": MainCardSpec(kind: "xmult", baseVal: 1.09, critRateBonus: 0.12, critDamageBonus: 0.35),
        "rewrite-spark": MainCardSpec(kind: "mult", baseVal: 1.5),
        "rewrite-turbo": MainCardSpec(kind: "xmult", baseVal: 1.14),
        "rewrite-overdrive": MainCardSpec(kind: "chips", baseVal: 21, hasteBonus: 0.1),
        "rewrite-echo": MainCardSpec(kind: "retrigger", baseVal: 1.0),
        "rewrite-cascade": MainCardSpec(kind: "retrigger", baseVal: 1.0, hasteBonus: 0.08),
        "joker-blueprint": MainCardSpec(kind: "copyRight", baseVal: 0),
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

    static func titleDisplayName(_ title: String, l10n: PrismL10n) -> String {
        if let hit = l10n.lookup("game.title.\(title)") { return hit }
        if title.hasPrefix("chapter-"), title.hasSuffix("-clear") {
            let num = title.dropFirst("chapter-".count).dropLast("-clear".count)
            return l10n.tr("game.title.chapterClear", String(num))
        }
        if title.hasSuffix("-master") {
            let agent = String(title.dropLast("-master".count))
            return l10n.tr("game.title.weaponMaster", agent)
        }
        if title.hasSuffix("-adept") {
            let agent = String(title.dropLast("-adept".count))
            return l10n.tr("game.title.weaponAdept", agent)
        }
        return title
    }

    struct AttackVfxEntry: Identifiable {
        let id: String
        let requiredPlans: Int
    }

    static let attackVfxCatalog: [AttackVfxEntry] = [
        AttackVfxEntry(id: "default", requiredPlans: 0),
        AttackVfxEntry(id: "prism-beam", requiredPlans: 1),
        AttackVfxEntry(id: "meteor-rain", requiredPlans: 3),
        AttackVfxEntry(id: "cyber-lightning", requiredPlans: 6),
        AttackVfxEntry(id: "void-nova", requiredPlans: 12),
        AttackVfxEntry(id: "pixel-confetti", requiredPlans: 20),
    ]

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
        default: tokens.secondaryForeground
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
            if step.label.lowercased().contains("left") {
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
        if state.chapter >= 2 {
            let relicPct = "\((state.chapter - 1) * 15)"
            return l10n.tr("game.power.breakdownRelic", baseStr, prof, chipsStr, mult, relicPct, powerStr)
        }
        return l10n.tr("game.power.breakdown", baseStr, prof, chipsStr, mult, powerStr)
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
        case "copyRight":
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

    /// The colour of a chip's effect kind: chips cobalt, mult red, xMult amber, Clone and Echo iris.
    static func statColor(_ effectKind: String?, tokens: PrismTokens) -> Color {
        switch effectKind {
        case "mult": tokens.danger
        case "xmult": tokens.prismAmber
        case "copyRight", "retrigger": tokens.prismIris
        default: tokens.prismCobalt
        }
    }

    /// A coating's accent, or `uncoated` for a chip without one.
    static func editionAccent(_ edition: String, uncoated: Color, tokens: PrismTokens) -> Color {
        switch edition {
        case "foil": tokens.prismCobalt
        case "holo": tokens.prismIris
        case "poly": tokens.prismAmber
        default: uncoated
        }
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

    // MARK: - Local Mainline & Arcade Power Simulation (exact parity with game server)

    private static func resolveSpec(for card: GameCardInfo) -> MainCardSpec {
        if let def = card.def, let spec = mainCardSpecs[def] {
            return spec
        }
        // Respect server-sent effectKind/effectValue for unknown future cards before school fallback.
        if let kind = card.effectKind {
            return MainCardSpec(
                kind: kind,
                baseVal: card.effectValue ?? (kind == "xmult" ? 1.1 : 1.0),
                rightmostBonus: card.rightmostBonus ?? 0,
                leftmostBonus: card.leftmostBonus ?? 0,
                bountyCoins: card.bountyCoins ?? 0,
                hasteBonus: card.hasteBonus ?? 0,
                bossBonus: card.bossBonus ?? 0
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

    private static func evaluateHandBonus(_ equipped: [GameCardInfo]) -> (chips: Int, mult: Double, speedBonus: Double) {
        let n = equipped.count
        if n == 0 { return (0, 0, 0) }
        let wildCount = equipped.filter { $0.def == "joker-blueprint" || $0.def == "a-clone" }.count
        var counts: [String: Int] = ["review": 0, "search": 0, "rewrite": 0, "orchestrate": 0]
        for c in equipped where c.def != "joker-blueprint" && c.def != "a-clone" {
            counts[c.school, default: 0] += 1
        }
        let sorted = counts.values.sorted(by: >)
        let top1 = sorted.first ?? 0
        let top2 = sorted.count > 1 ? sorted[1] : 0
        let maxSame = top1 + wildCount
        let canFullHouse = n >= 5 && (max(0, 3 - top1) + max(0, 2 - top2) <= wildCount)
        let canTwoPair = n >= 4 && (max(0, 2 - top1) + max(0, 2 - top2) <= wildCount)
        let distinct = min(4, counts.values.filter { $0 > 0 }.count + wildCount)
        if n >= 5 && maxSame >= 5 { return (18, 1.6, 0.16) }
        if canFullHouse { return (13, 1.1, 0.10) }
        if n >= 4 && maxSame >= 4 { return (12, 1.0, 0.10) }
        if n >= 4 && distinct >= 4 { return (16, 1.3, 0.08) }
        if canTwoPair { return (8, 0.7, 0.06) }
        if maxSame >= 3 { return (7, 0.6, 0.06) }
        if distinct >= 3 { return (8, 0.5, 0.04) }
        if maxSame == 2 { return (4, 0.3, 0.05) }
        if n >= 2 { return (4, 0.2, 0) }
        return (2, 0.1, 0)
    }

    /// Mirrors server `equippedSchools`: Clone Chip adopts the school of the card to its right (or dominant school).
    private static func resolvedEffectiveSchools(_ activeSlots: [GameCardInfo?]) -> [String] {
        var nonWildCounts: [String: Int] = [:]
        var dominant: String? = nil
        var dominantCount = 0
        for c in activeSlots {
            guard let c, resolveSpec(for: c).kind != "copyRight" else { continue }
            let next = (nonWildCounts[c.school] ?? 0) + 1
            nonWildCounts[c.school] = next
            if next > dominantCount {
                dominantCount = next
                dominant = c.school
            }
        }
        var out: [String] = []
        for (i, c) in activeSlots.enumerated() {
            guard let c else { continue }
            if resolveSpec(for: c).kind != "copyRight" {
                out.append(c.school)
                continue
            }
            var copiedSchool: String? = nil
            var j = i + 1
            while j < activeSlots.count {
                guard let right = activeSlots[j] else { break }
                if resolveSpec(for: right).kind != "copyRight" {
                    copiedSchool = right.school
                    break
                }
                j += 1
            }
            out.append(copiedSchool ?? dominant ?? c.school)
        }
        return out
    }

    /// Estimates the card-driven effective DPS multiplier (crit + fire rate + 3-piece school haste/crit)
    /// so previewing haste/crit chips (`search-overload`, `rewrite-overdrive`, `rewrite-cascade`) reflects real DPS.
    private static func cardCombatFactor(slots: [GameCardInfo?], handSpeedBonus: Double, resolvedSchools: [String]) -> Double {
        let equipped = slots.compactMap { $0 }
        var critRate = 0.10
        var critMult = 2.0
        var speed = handSpeedBonus
        var schoolCounts: [String: Int] = [:]
        for s in resolvedSchools { schoolCounts[s, default: 0] += 1 }
        if (schoolCounts["search"] ?? 0) >= 3 { critRate += 0.10 }
        if (schoolCounts["rewrite"] ?? 0) >= 3 { speed += 0.15 }
        for card in equipped {
            let spec = resolveSpec(for: card)
            if spec.hasteBonus > 0 {
                speed += spec.hasteBonus * (1.0 + Double(max(0, card.tier - 1)) * 0.05)
            }
            critRate += spec.critRateBonus
            critMult += spec.critDamageBonus
        }
        let critFactor = 1.0 + min(1.0, critRate) * max(0, critMult - 1.0)
        return critFactor * (1.0 + speed)
    }

    static func simulateMainEffectivePower(
        in state: GameStateInfo,
        slotsOverride: [GameCardInfo?],
        computeOverride: Int? = nil
    ) -> Int {
        let count = max(1, min(8, state.slotCount))
        let currentSlots: [GameCardInfo?] = (0..<count).map { $0 < state.slots.count ? state.slots[$0] : nil }
        let activeSlots: [GameCardInfo?] = (0..<count).map { idx in
            idx < slotsOverride.count ? slotsOverride[idx] : nil
        }
        let equipped = activeSlots.compactMap { $0 }
        let baseTotal = Double(state.basePower) * (1.0 + state.proficiencyBonus)
        let curEquipped = currentSlots.compactMap { $0 }
        let curHand = evaluateHandBonus(curEquipped)
        let curSchools = resolvedEffectiveSchools(currentSlots)
        let curCombat = cardCombatFactor(slots: currentSlots, handSpeedBonus: curHand.speedBonus, resolvedSchools: curSchools)

        let candHand = evaluateHandBonus(equipped)
        let candSchools = resolvedEffectiveSchools(activeSlots)
        let candCombat = cardCombatFactor(slots: activeSlots, handSpeedBonus: candHand.speedBonus, resolvedSchools: candSchools)

        let baseEffectiveRatio = (state.totalPower > 0 && state.power > 0)
            ? Double(state.power) / Double(state.totalPower)
            : 1.0
        let adjustedEffectiveRatio = baseEffectiveRatio * (candCombat / max(0.1, curCombat))
        let relicMult = chapterRelicMultiplier(chapter: state.chapter)

        if equipped.isEmpty {
            return safeRoundInt(baseTotal * relicMult * adjustedEffectiveRatio)
        }

        var schoolCountsMap: [String: Int] = [:]
        for s in candSchools {
            schoolCountsMap[s, default: 0] += 1
        }
        let distinctSchools = schoolCountsMap.count
        let coatedCount = equipped.filter { $0.edition != "none" }.count
        let bankedCoins = max(0, computeOverride ?? state.compute)
        let chipScale = max(1.0, baseTotal / 100.0)
        var chips = safeRoundInt(baseTotal * 0.5 + Double(candHand.chips) * chipScale)
        var mult = ((2.0 + candHand.mult) * 100.0).rounded() / 100.0

        func applyEdition(_ card: GameCardInfo) {
            switch card.edition {
            case "foil":
                chips += max(1, safeRoundInt(12.0 * chipScale))
            case "holo":
                mult = ((mult + 0.85) * 100.0).rounded() / 100.0
            case "poly":
                mult = (mult * 1.15 * 100.0).rounded() / 100.0
            default:
                break
            }
        }

        func applyCard(_ card: GameCardInfo, sourceSlot: Int, scale: Double, isCopy: Bool) {
            let spec = resolveSpec(for: card)
            if spec.kind == "copyRight" {
                var nextSlot = sourceSlot + 1
                let ownScale = scale * cloneTierScale(card.tier)
                var target: GameCardInfo? = nil
                var targetSlot = -1
                while nextSlot < activeSlots.count {
                    guard let cand = activeSlots[nextSlot] else { break }
                    let candKind = resolveSpec(for: cand).kind
                    if candKind == "copyRight" || candKind == "retrigger" {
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

            if spec.kind == "retrigger" {
                var prevSlot = sourceSlot - 1
                var target: GameCardInfo? = nil
                var targetSlot = -1
                while prevSlot >= 0 {
                    guard let cand = activeSlots[prevSlot] else { break }
                    let candKind = resolveSpec(for: cand).kind
                    if candKind == "retrigger" || candKind == "copyRight" {
                        prevSlot -= 1
                        continue
                    }
                    target = cand
                    targetSlot = prevSlot
                    break
                }
                if let target, targetSlot >= 0 {
                    applyCard(target, sourceSlot: targetSlot, scale: scale * retriggerTierScale(for: card), isCopy: true)
                }
                if !isCopy { applyEdition(card) }
                return
            }

            let tScale = tierScale(card.tier)
            let isRightmost = sourceSlot == count - 1
            let isLeftmost = sourceSlot == 0
            let otherSameSchool = max(0, (schoolCountsMap[card.school] ?? 1) - 1)
            if spec.kind == "chips" {
                let raw = max(1, safeRoundInt(spec.baseVal * tScale * chipScale))
                chips += isCopy ? max(1, safeRoundInt(Double(raw) * scale)) : raw
            } else if spec.kind == "mult" {
                let raw = (spec.baseVal * tScale * 100.0).rounded() / 100.0
                let val = isCopy ? (raw * scale * 100.0).rounded() / 100.0 : raw
                mult = ((mult + val) * 100.0).rounded() / 100.0
            } else if spec.kind == "xmult" {
                var raw = 1.0 + (spec.baseVal - 1.0) * xMultTierScale(card.tier)
                if spec.rightmostBonus > 0 && isRightmost { raw += spec.rightmostBonus }
                if spec.leftmostBonus > 0 && isLeftmost { raw += spec.leftmostBonus }
                if spec.sameSchoolScale > 0 && otherSameSchool > 0 {
                    raw += spec.sameSchoolScale * Double(otherSameSchool)
                }
                if spec.distinctSchoolScale > 0 && distinctSchools > 0 {
                    raw += spec.distinctSchoolScale * Double(distinctSchools)
                }
                if spec.coatedScale > 0 && coatedCount > 0 {
                    raw += spec.coatedScale * Double(coatedCount)
                }
                if spec.bankScale > 0 && bankedCoins > 0 {
                    raw += min(0.36, Double(bankedCoins / (200 * max(1, state.chapter))) * spec.bankScale)
                }
                raw = (raw * 100.0).rounded() / 100.0
                let val = isCopy ? ((1.0 + (raw - 1.0) * scale) * 100.0).rounded() / 100.0 : raw
                mult = (mult * val * 100.0).rounded() / 100.0
            }
            if !isCopy {
                applyEdition(card)
            }
        }

        for (idx, card) in activeSlots.enumerated() {
            guard let card else { continue }
            applyCard(card, sourceSlot: idx, scale: 1.0, isCopy: false)
        }

        let total = Double(chips) * mult * relicMult
        return safeRoundInt(total * adjustedEffectiveRatio)
    }

    private static func bestPermutedPower(
        in state: GameStateInfo,
        slots: [GameCardInfo?],
        computeOverride: Int? = nil
    ) -> Int {
        let occupied = slots.compactMap { $0 }
        let count = max(1, min(8, state.slotCount))
        guard occupied.count >= 2, occupied.count <= 5 else {
            return simulateMainEffectivePower(in: state, slotsOverride: slots, computeOverride: computeOverride)
        }
        var best = simulateMainEffectivePower(in: state, slotsOverride: slots, computeOverride: computeOverride)
        let perms = permutations(occupied)
        let hasGap = occupied.count < count
        for perm in perms {
            // Contiguous from slot 0 (enables leftmost + adjacent Clone/Echo chains)
            var leftAligned = Array<GameCardInfo?>(repeating: nil, count: count)
            for (k, c) in perm.enumerated() { leftAligned[k] = c }
            let pLeft = simulateMainEffectivePower(in: state, slotsOverride: leftAligned, computeOverride: computeOverride)
            if pLeft > best { best = pLeft }
            // Also test right-aligned when empty slots exist (activates rightmostBonus like Twin Turbo)
            if hasGap {
                var rightAligned = Array<GameCardInfo?>(repeating: nil, count: count)
                let offset = count - perm.count
                for (k, c) in perm.enumerated() { rightAligned[offset + k] = c }
                let pRight = simulateMainEffectivePower(in: state, slotsOverride: rightAligned, computeOverride: computeOverride)
                if pRight > best { best = pRight }
            }
        }
        return best
    }

    static func simulateEquipDelta(
        in state: GameStateInfo,
        card: GameCardInfo,
        computeOverride: Int? = nil
    ) -> EquipDeltaSimulation {
        let count = max(1, min(8, state.slotCount))
        let currentSlots: [GameCardInfo?] = (0..<count).map { $0 < state.slots.count ? state.slots[$0] : nil }
        let curPower = simulateMainEffectivePower(in: state, slotsOverride: currentSlots)

        if let emptyIdx = currentSlots.firstIndex(where: { $0 == nil }) {
            var next = currentSlots
            next[emptyIdx] = card
            let nextPower = bestPermutedPower(in: state, slots: next, computeOverride: computeOverride)
            return EquipDeltaSimulation(delta: nextPower - curPower, targetSlot: emptyIdx)
        }

        var bestDelta = Int.min
        var bestSlot = 0
        for idx in 0..<count {
            var next = currentSlots
            next[idx] = card
            let delta = bestPermutedPower(in: state, slots: next, computeOverride: computeOverride) - curPower
            if delta > bestDelta {
                bestDelta = delta
                bestSlot = idx
            }
        }
        return EquipDeltaSimulation(delta: bestDelta == Int.min ? 0 : bestDelta, targetSlot: bestSlot)
    }

    /// Simulates what a lower-tier or uncoated chip would yield once upgraded to match the player's
    /// current active tier & coating, so hidden high-ceiling mechanism chips stand out in the shop.
    static func simulatePotentialDelta(
        in state: GameStateInfo,
        card: GameCardInfo,
        computeOverride: Int? = nil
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
        return simulateEquipDelta(in: state, card: upgraded, computeOverride: computeOverride).delta
    }

    static func wouldCompleteMerge(buying card: GameCardInfo, in state: GameStateInfo) -> Bool {
        guard card.tier < state.mergeMaxTier else { return false }
        let owned = state.cards.filter { $0.school == card.school && $0.tier == card.tier }.count
        return owned == 2
    }

    static func bestOptimalMainOrder(in state: GameStateInfo) -> OptimalOrderResult? {
        let count = max(1, min(8, state.slotCount))
        let currentSlots: [GameCardInfo?] = (0..<count).map { $0 < state.slots.count ? state.slots[$0] : nil }
        let occupied = currentSlots.compactMap { $0 }
        guard occupied.count >= 2, occupied.count <= 5 else { return nil }

        let curPower = simulateMainEffectivePower(in: state, slotsOverride: currentSlots)
        let perms = permutations(occupied)
        var bestPower = curPower
        var bestSlots: [GameCardInfo?]? = nil
        let hasGap = occupied.count < count

        for perm in perms {
            var leftAligned = Array<GameCardInfo?>(repeating: nil, count: count)
            for (k, c) in perm.enumerated() { leftAligned[k] = c }
            let pLeft = simulateMainEffectivePower(in: state, slotsOverride: leftAligned)
            if pLeft > bestPower {
                bestPower = pLeft
                bestSlots = leftAligned
            }
            if hasGap {
                var rightAligned = Array<GameCardInfo?>(repeating: nil, count: count)
                let offset = count - perm.count
                for (k, c) in perm.enumerated() { rightAligned[offset + k] = c }
                let pRight = simulateMainEffectivePower(in: state, slotsOverride: rightAligned)
                if pRight > bestPower {
                    bestPower = pRight
                    bestSlots = rightAligned
                }
            }
        }
        guard let bestSlots, bestPower > curPower else { return nil }
        return OptimalOrderResult(gain: bestPower - curPower, order: bestSlots.map { $0?.id })
    }

    static func simulateTierUpgradeDelta(
        in state: GameStateInfo,
        slot: Int,
        targetTier: Int? = nil,
        computeOverride: Int? = nil
    ) -> Int {
        let count = max(1, min(8, state.slotCount))
        let currentSlots: [GameCardInfo?] = (0..<count).map { $0 < state.slots.count ? state.slots[$0] : nil }
        guard slot >= 0, slot < count, var card = currentSlots[slot] else { return 0 }
        let nextTier = targetTier ?? (card.tier + 1)
        if targetTier == nil, card.tier >= patchMaxTier(in: state) { return 0 }
        guard nextTier > card.tier else { return 0 }
        let cur = simulateMainEffectivePower(in: state, slotsOverride: currentSlots)
        card.tier = nextTier
        var next = currentSlots
        next[slot] = card
        return max(0, simulateMainEffectivePower(in: state, slotsOverride: next, computeOverride: computeOverride) - cur)
    }

    static func simulateEditionUpgradeDelta(
        in state: GameStateInfo,
        slot: Int,
        computeOverride: Int? = nil
    ) -> Int {
        let count = max(1, min(8, state.slotCount))
        let currentSlots: [GameCardInfo?] = (0..<count).map { $0 < state.slots.count ? state.slots[$0] : nil }
        guard slot >= 0, slot < count, var card = currentSlots[slot], let nextEd = nextEdition(card.edition) else {
            return 0
        }
        let cur = simulateMainEffectivePower(in: state, slotsOverride: currentSlots)
        card.edition = nextEd
        var next = currentSlots
        next[slot] = card
        return max(0, simulateMainEffectivePower(in: state, slotsOverride: next, computeOverride: computeOverride) - cur)
    }

    static func simulateArcadePower(slots: [GameCardInfo?], kills: Int, credits: Int) -> Int {
        let equipped = slots.compactMap { $0 }
        let hand = evaluateHandBonus(equipped)
        var chips = 26 + hand.chips
        var mult = ((3.0 + hand.mult) * 100.0).rounded() / 100.0
        var lastOccupied = -1
        for (i, c) in slots.enumerated() where c != nil { lastOccupied = i }

        func chipVal(_ card: GameCardInfo, isRightmost: Bool) -> Double {
            if card.engineType == "compound" {
                return ((1.15 + Double(kills) * 0.08) * 100.0).rounded() / 100.0
            }
            if card.engineType == "bank" {
                return Double(max(4, (credits / 20) * 8))
            }
            if card.engineType == "cluster" {
                let same = equipped.filter { $0.school == card.school }.count
                return ((0.5 + Double(same) * 0.55) * 100.0).rounded() / 100.0
            }
            let base = card.effectValue ?? 1.0
            if card.effectKind == "xmult", let rb = card.rightmostBonus, rb > 0 {
                // Server decorates shop cards as rightmost; strip bonus if not placed rightmost.
                let normalized = isRightmost ? base : max(1.0, base - rb)
                return (normalized * 100.0).rounded() / 100.0
            }
            return base
        }

        func applyEffect(_ card: GameCardInfo, isRightmost: Bool) {
            let val = chipVal(card, isRightmost: isRightmost)
            switch card.effectKind {
            case "chips":
                chips += max(1, safeRoundInt(val))
            case "mult":
                mult = ((mult + val) * 100.0).rounded() / 100.0
            case "xmult":
                mult = (mult * val * 100.0).rounded() / 100.0
            default:
                break
            }
        }

        func applyEdition(_ card: GameCardInfo) {
            switch card.edition {
            case "foil":
                chips += 5
            case "holo":
                mult = ((mult + 0.6) * 100.0).rounded() / 100.0
            case "poly":
                mult = (mult * 1.15 * 100.0).rounded() / 100.0
            default:
                break
            }
        }

        for (i, c) in slots.enumerated() {
            guard let c else { continue }
            if c.effectKind == "copyRight" {
                var targetIdx = i + 1
                while targetIdx < slots.count, let next = slots[targetIdx],
                      next.effectKind == "copyRight" || next.effectKind == "retrigger"
                {
                    targetIdx += 1
                }
                if targetIdx < slots.count, let target = slots[targetIdx] {
                    applyEffect(target, isRightmost: targetIdx == lastOccupied)
                }
                applyEdition(c)
            } else if c.effectKind == "retrigger" {
                let targetIdx = (0..<slots.count).reversed().first { idx in
                    guard idx != i, let cand = slots[idx] else { return false }
                    return cand.effectKind != "copyRight" && cand.effectKind != "retrigger"
                } ?? -1
                if targetIdx >= 0, let target = slots[targetIdx] {
                    applyEffect(target, isRightmost: targetIdx == lastOccupied)
                }
                applyEdition(c)
            } else {
                applyEffect(c, isRightmost: i == lastOccupied)
                applyEdition(c)
            }
        }
        return max(10, safeRoundInt(Double(chips) * mult))
    }

    static func simulateArcadeShopBuyDelta(in run: GameRunInfo, offer: GameRunShopChipInfo) -> Int {
        guard run.slots.contains(where: { $0 == nil }) else { return 0 }
        let cur = simulateArcadePower(slots: run.slots, kills: run.kills, credits: run.credits)
        let afterCredits = max(0, run.credits - offer.price)
        var bestAfter = Int.min
        for idx in run.slots.indices where run.slots[idx] == nil {
            var next = run.slots
            next[idx] = offer.card
            let val = simulateArcadePower(slots: next, kills: run.kills, credits: afterCredits)
            if val > bestAfter { bestAfter = val }
        }
        return bestAfter == Int.min ? 0 : (bestAfter - cur)
    }

    private static func permutations<T>(_ items: [T]) -> [[T]] {
        if items.count <= 1 { return [items] }
        var out: [[T]] = []
        for i in items.indices {
            var rest = items
            let picked = rest.remove(at: i)
            for sub in permutations(rest) {
                out.append([picked] + sub)
            }
        }
        return out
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

    static func findMergeCandidate(in state: GameStateInfo) -> MergeCandidate? {
        let equippedIds = Set(state.slots.compactMap { $0?.id })
        var buckets: [String: [GameCardInfo]] = [:]
        for card in state.cards where card.tier < state.mergeMaxTier {
            buckets["\(card.school):\(card.tier)", default: []].append(card)
        }
        let candidates: [MergeCandidate] = buckets.values
            .filter { $0.count >= 3 }
            .compactMap { list -> MergeCandidate? in
                guard let first = list.first else { return nil }
                let ordered = list.sorted { a, b in
                    let aEq = equippedIds.contains(a.id) ? 1 : 0
                    let bEq = equippedIds.contains(b.id) ? 1 : 0
                    if aEq != bEq { return aEq < bEq }
                    let aKind = resolveSpec(for: a).kind
                    let bKind = resolveSpec(for: b).kind
                    let aRare = (aKind == "copyRight" || aKind == "retrigger") ? 1 : 0
                    let bRare = (bKind == "copyRight" || bKind == "retrigger") ? 1 : 0
                    if aRare != bRare { return aRare < bRare }
                    let aEd = editionRank(a.edition)
                    let bEd = editionRank(b.edition)
                    if aEd != bEd { return aEd < bEd }
                    return a.id < b.id
                }
                let needCompute = state.mergeComputePerTier * first.tier
                let needMat = state.mergeMaterialPerTier * first.tier
                let matKey = materialKey(for: first.school)
                let affordable = state.compute >= needCompute && (needMat == 0 || (state.materials[matKey] ?? 0) >= needMat)
                return MergeCandidate(
                    school: first.school,
                    tier: first.tier,
                    cardIds: ordered.prefix(3).map(\.id),
                    needCompute: needCompute,
                    needMaterial: needMat,
                    materialKey: matKey,
                    canAfford: affordable
                )
            }
            .sorted { lhs, rhs in
                if lhs.canAfford != rhs.canAfford { return lhs.canAfford && !rhs.canAfford }
                if lhs.tier != rhs.tier { return lhs.tier > rhs.tier }
                return lhs.school < rhs.school
            }
        guard var best = candidates.first else { return nil }
        best.powerDelta = simulateMergeDelta(in: state, cardIds: best.cardIds)
        return best
    }

    /// Mirrors the game service's merge: deducts compute cost, places the forged card in the first
    /// slot the three held, and fills each other freed slot with the bench card that raises power most.
    static func simulateMergeDelta(in state: GameStateInfo, cardIds: [String]) -> Int {
        let merged = cardIds.compactMap { id in state.cards.first { $0.id == id } }
        guard merged.count == 3, let first = merged.first else { return 0 }
        let count = max(1, min(8, state.slotCount))
        let currentSlots: [GameCardInfo?] = (0..<count).map { $0 < state.slots.count ? state.slots[$0] : nil }
        let before = simulateMainEffectivePower(in: state, slotsOverride: currentSlots)
        let needCompute = state.mergeComputePerTier * first.tier
        let afterCompute = max(0, state.compute - needCompute)

        let preferred = merged.first { resolveSpec(for: $0).kind == "copyRight" }
            ?? merged.first { resolveSpec(for: $0).kind == "retrigger" }
            ?? merged.first { resolveSpec(for: $0).kind == "xmult" }
            ?? first
        let bestEdition = merged.max { editionRank($0.edition) < editionRank($1.edition) }?.edition ?? "none"
        var forged = preferred
        forged.id = "merge-preview"
        forged.tier = first.tier + 1
        forged.edition = nextEdition(bestEdition) ?? bestEdition

        var slots = currentSlots
        let freed = slots.indices.filter { idx in
            guard let card = slots[idx] else { return false }
            return cardIds.contains(card.id)
        }
        guard let firstFreed = freed.first else {
            return simulateMainEffectivePower(in: state, slotsOverride: currentSlots, computeOverride: afterCompute) - before
        }
        for idx in freed { slots[idx] = nil }
        slots[firstFreed] = forged
        for idx in freed.dropFirst() {
            let equipped = Set(slots.compactMap { $0?.id })
            var bestCard: GameCardInfo?
            var bestPower = simulateMainEffectivePower(in: state, slotsOverride: slots, computeOverride: afterCompute)
            for card in state.cards where !equipped.contains(card.id) && !cardIds.contains(card.id) {
                var next = slots
                next[idx] = card
                let power = simulateMainEffectivePower(in: state, slotsOverride: next, computeOverride: afterCompute)
                if power > bestPower {
                    bestPower = power
                    bestCard = card
                }
            }
            slots[idx] = bestCard
        }
        return simulateMainEffectivePower(in: state, slotsOverride: slots, computeOverride: afterCompute) - before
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
        precomputedDeltas: [String: Int]? = nil
    ) -> [GameCardInfo] {
        let equipped = state.slots.prefix(state.slotCount).compactMap { $0 }
        let equippedIds = Set(equipped.map(\.id))
        let minActiveTier = max(2, equipped.map(\.tier).min() ?? 1)
        return state.cards.filter { card in
            guard !equippedIds.contains(card.id) else { return false }
            guard card.tier < minActiveTier, card.edition == "none" else { return false }
            guard !resolveSpec(for: card).isProtectedMechanic else { return false }
            guard mergeBucketCount(for: card, in: state) < 2 else { return false }
            let delta = precomputedDeltas?[card.id] ?? simulateEquipDelta(in: state, card: card).delta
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

struct GameStatPill: View {
    @Environment(\.prismTokens) private var tokens

    let label: String
    let value: String
    let accent: Color

    var body: some View {
        HStack(spacing: 5) {
            Text(label)
                .font(.system(size: 10.5))
                .foregroundStyle(tokens.mutedForeground)
            Text(value)
                .font(.system(size: 11.5, weight: .bold))
                .foregroundStyle(accent)
                .monospacedDigit()
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Capsule().fill(tokens.surface2))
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
                    .foregroundStyle(GameFormatting.schoolColor(perk.school, tokens: tokens))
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
