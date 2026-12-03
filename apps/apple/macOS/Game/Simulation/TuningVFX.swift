import Foundation

/// Looks tiers of weapon tuning (game design v3, section 3.11), ported from
/// `docs/design/agent-vfx-core.js`. Tiers change looks only, never numbers: every agent has the
/// same tiers, drawn from its own sprite palette plus white, with gold only for the +15 crown and
/// one finisher ring.
enum TuningVFX {
    /// Lowest tuning level of each of the 10 looks tiers.
    static let tierLevels: [Int] = [0, 3, 5, 7, 10, 12, 13, 15, 18, 20]
    /// Attack choreography step of each tier (0...6); the minor tiers only change the idle aura.
    static let tierMajor: [Int] = [0, 0, 0, 0, 1, 2, 3, 4, 5, 6]
    static let maxTier = 9

    /// The highest tier whose level is at most `level`.
    static func tierIndex(forLevel level: Int) -> Int {
        var index = 0
        for (i, tierLevel) in tierLevels.enumerated() where level >= tierLevel {
            index = i
        }
        return index
    }

    static func clampedTier(_ tier: Int) -> Int {
        min(maxTier, max(0, tier))
    }

    static func major(ofTier tier: Int) -> Int {
        tierMajor[clampedTier(tier)]
    }

    /// `+15`, as the stage's pixel labels write a tier.
    static func tierCode(_ tier: Int) -> String {
        "+\(tierLevels[clampedTier(tier)])"
    }

    /// Motion mode shared by `TuningStageView` and `GameTuningFlow` so charge, sequence and
    /// title-card timings always agree across full, subtle and still settings.
    enum MotionMode: Equatable, Sendable {
        case full
        case subtle
        case still
    }

    /// How long the stage charges before an attempt at `level` resolves.
    static func chargeSeconds(level: Int, mode: MotionMode) -> Double {
        switch mode {
        case .still: return 0
        case .subtle: return 0.15
        case .full: return min(0.9, 0.3 + 0.07 * Double(tierIndex(forLevel: level)))
        }
    }

    enum SequenceKind: Sendable, Equatable {
        case minor
        case major
        case lts
        case star
        case ga
    }

    static func sequenceKind(toTier tier: Int) -> SequenceKind {
        let level = tierLevels[clampedTier(tier)]
        if level >= 20 { return .ga }
        if level >= 18 { return .star }
        if level >= 15 { return .lts }
        return major(ofTier: tier) >= 1 ? .major : .minor
    }

    /// Length of the tier-up sequence that reveals `tier`; its new aura appears halfway through.
    static func sequenceSeconds(toTier tier: Int, mode: MotionMode) -> Double {
        switch mode {
        case .still: return 0
        case .subtle: return 0.6
        case .full:
            switch sequenceKind(toTier: tier) {
            case .minor: return 0.7
            case .major: return 1.0
            case .lts: return 1.4
            case .star: return 1.5
            case .ga: return 1.9
            }
        }
    }

    /// Pixel label a tier-up sequence shows at its peak.
    static func sequenceLabel(toTier tier: Int) -> String {
        let code = tierCode(tier)
        switch sequenceKind(toTier: tier) {
        case .minor: return code
        case .major: return "LV UP \(code)"
        case .lts: return "LTS LOCK \(code)"
        case .star: return "\(code) STAR RING"
        case .ga: return "\(code) GA RELEASE"
        }
    }

    /// Orbiting elements of each tier.
    static let orbCounts: [Int] = [0, 0, 1, 2, 2, 3, 3, 4, 5, 5]

    static func style(for harness: String?) -> TuningAgentStyle? {
        guard let id = GameSpriteAtlas.canonicalHarness(harness) else { return nil }
        return styles[id]
    }

    /// The nine agents' looks. Colors are roles in each agent's `game-sprites.json` palette:
    /// `fx` is the main effect color, `light` the highlights and overload, `deep` the afterimages.
    static let styles: [String: TuningAgentStyle] = {
        let list: [TuningAgentStyle] = [
            TuningAgentStyle(
                id: "claude-code", fxRole: "4", lightRole: "5", deepRole: "2", rainbow: false,
                signature: "STOMP!",
                emblem: ["#.#.#", ".###.", "#####", ".###.", "#.#.#"]
            ),
            TuningAgentStyle(
                id: "codex", fxRole: "2", lightRole: "5", deepRole: "1", rainbow: false,
                signature: "COMPILE OK!",
                emblem: ["#....", ".#...", "..#..", ".#...", "#.###"]
            ),
            TuningAgentStyle(
                id: "antigravity", fxRole: "3", lightRole: "W", deepRole: "1", rainbow: true,
                signature: "LIFTOFF!",
                emblem: ["..#..", ".###.", "#.#.#", "..#..", "..#.."]
            ),
            TuningAgentStyle(
                id: "deepseek", fxRole: "4", lightRole: "5", deepRole: "2", rainbow: false,
                signature: "DEEP DIVE!",
                emblem: ["..#..", ".###.", "#####", "#####", ".###."]
            ),
            TuningAgentStyle(
                id: "opencode", fxRole: "3", lightRole: "5", deepRole: "1", rainbow: false,
                signature: "SHIELD UP!",
                emblem: ["#####", "#...#", "#.#.#", "#...#", ".###."]
            ),
            TuningAgentStyle(
                id: "pi", fxRole: "3", lightRole: "W", deepRole: "1", rainbow: false,
                signature: "LINE CLEAR!",
                emblem: ["#####", ".#.#.", ".#.#.", ".#.#.", ".#..#"]
            ),
            TuningAgentStyle(
                id: "qwen", fxRole: "4", lightRole: "5", deepRole: "3", rainbow: false,
                signature: "STARSLASH!",
                emblem: ["..#..", ".##..", "#####", "..##.", "..#.."]
            ),
            TuningAgentStyle(
                id: "goose", fxRole: "o", lightRole: "W", deepRole: "5", rainbow: false,
                signature: "HONK!",
                emblem: ["...##", "..###", ".###.", "###..", "#...."]
            ),
            TuningAgentStyle(
                id: "cline", fxRole: "g", lightRole: "c", deepRole: "l", rainbow: false,
                signature: "LOCK ON!",
                emblem: ["##.##", "#...#", "..#..", "#...#", "##.##"]
            ),
        ]
        var dict: [String: TuningAgentStyle] = [:]
        for style in list { dict[style.id] = style }
        return dict
    }()
}

/// One agent's tuning looks: its palette roles, its adept callout and its master emblem.
struct TuningAgentStyle: Sendable {
    let id: String
    let fxRole: String
    let lightRole: String
    let deepRole: String
    /// Antigravity draws its effects in the four colors of its logo instead of one.
    let rainbow: Bool
    /// The adept mark's finisher callout.
    let signature: String
    /// The master mark's 5 x 5 floor emblem.
    let emblem: [String]

    /// The adept callout for a finisher at choreography step `major`; Goose and Pi escalate theirs
    /// from +18, as their +18 shows describe.
    func signatureCallout(major: Int) -> String {
        guard major >= 5 else { return signature }
        switch id {
        case "goose": return "HONK!!!"
        case "pi": return "TRIPLE CLEAR!"
        default: return signature
        }
    }
}

/// Cosmetic marks of an agent's own proficiency, never of tuning (section 3.11).
struct TuningAgentMarks: Equatable, Sendable {
    /// Weapon level 6: the agent's signature callout on its finisher.
    var adept: Bool
    /// Weapon level 17: the agent's emblem on the floor under it.
    var master: Bool
}

/// What the tuning card asks its stage to play. Each event carries a new `id`, so the same
/// event played twice is still seen as new.
enum TuningStageEvent: Equatable, Sendable {
    /// Play a finisher.
    case preview(id: Int)
    /// Start the charge for an attempt at `level`.
    case charge(id: Int, level: Int)
    /// A finisher, or the tier-up sequence when the tier changed.
    case success(id: Int, fromLevel: Int, toLevel: Int)
    /// The charge fizzles, without shake.
    case miss(id: Int)

    var id: Int {
        switch self {
        case .preview(let id), .charge(let id, _), .success(let id, _, _), .miss(let id):
            return id
        }
    }
}
