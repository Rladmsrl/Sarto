import Foundation
import Observation
import PrismDesign
import SartoProtocol

/// What the tuning card needs beyond the wire: the active agent, its marks and the words for
/// tiers and shows.
enum GameTuning {
    /// Weapon levels of the adept and master marks (the `-adept` and `-master` titles).
    static let adeptLevel = 6
    static let masterLevel = 17
    /// Tier levels that have a show description of their own; the tiers between reuse +0's.
    private static let showLevels: Set<Int> = [0, 10, 12, 13, 15, 18, 20]

    enum Mark: Equatable {
        case adept
        case master
        case ascended
    }

    /// The agent the card tunes for: the main weapon, else the first known one.
    static func activeHarness(in state: GameStateInfo) -> String {
        if let main = GameSpriteAtlas.canonicalHarness(state.mainWeapon) { return main }
        for weapon in state.weapons {
            if let id = GameSpriteAtlas.canonicalHarness(weapon.harness) { return id }
        }
        return "claude-code"
    }

    static func weaponLevel(for harness: String, in state: GameStateInfo) -> Int {
        let id = GameSpriteAtlas.canonicalHarness(harness) ?? harness
        return state.weapons
            .filter { (GameSpriteAtlas.canonicalHarness($0.harness) ?? $0.harness) == id }
            .map(\.level)
            .max() ?? 0
    }

    static func marks(for harness: String, in state: GameStateInfo) -> TuningAgentMarks {
        let level = weaponLevel(for: harness, in: state)
        return TuningAgentMarks(adept: level >= adeptLevel, master: level >= masterLevel)
    }

    static func isAscended(_ harness: String, in state: GameStateInfo) -> Bool {
        let id = GameSpriteAtlas.canonicalHarness(harness) ?? harness
        return state.titles.contains("\(id)-ascended")
    }

    /// The highest mark an agent holds, for its badge.
    static func highestMark(for harness: String, in state: GameStateInfo) -> Mark? {
        if isAscended(harness, in: state) { return .ascended }
        let held = marks(for: harness, in: state)
        if held.master { return .master }
        if held.adept { return .adept }
        return nil
    }

    static func clampedTier(_ tier: Int) -> Int {
        max(0, min(TuningVFX.tierLevels.count - 1, tier))
    }

    static func tierName(_ tier: Int, l10n: PrismL10n) -> String {
        l10n.tr("game.tuning.tier.\(clampedTier(tier)).name")
    }

    static func tierSub(_ tier: Int, l10n: PrismL10n) -> String {
        l10n.tr("game.tuning.tier.\(clampedTier(tier)).sub")
    }

    /// What `harness`'s attacks look like at `tier`.
    static func showDescription(harness: String, tier: Int, l10n: PrismL10n) -> String {
        let index = clampedTier(tier)
        let level = TuningVFX.tierLevels[index]
        let id = GameSpriteAtlas.canonicalHarness(harness) ?? harness
        if showLevels.contains(level) {
            return l10n.lookup("game.tuning.show.\(id).\(level)") ?? tierSub(index, l10n: l10n)
        }
        guard let base = l10n.lookup("game.tuning.show.\(id).0") else { return tierSub(index, l10n: l10n) }
        return l10n.tr("game.tuning.show.withSub", base, tierSub(index, l10n: l10n))
    }

    /// The tier after the one `level` is in, or nil at the top.
    static func nextTier(after level: Int) -> Int? {
        let current = TuningVFX.tierIndex(forLevel: level)
        return current + 1 < TuningVFX.tierLevels.count ? current + 1 : nil
    }

    static func formatMultiplier(_ value: Double) -> String {
        "×" + String(format: "%.2f", value)
    }
}

/// One tuning attempt from the press to its result: the stage charges at once, the command goes
/// out, and the result shows only when both the charge time has passed and the reply is in, so a
/// fast reply never cuts the charge short and a slow one never shows a result early.
@MainActor
@Observable
final class GameTuningFlow {
    struct Pill: Equatable, Identifiable {
        enum Kind: Equatable {
            case newLook(level: Int, tier: Int)
            case levelUp(level: Int)
            case star(lit: Int, of: Int)
            case miss(pity: Int, target: Int)
            case pityFull
        }

        let id: Int
        let kind: Kind
        /// The power multiplier after a success.
        let multiplier: Double?

        var success: Bool {
            switch kind {
            case .newLook, .levelUp, .star: true
            case .miss, .pityFull: false
            }
        }
    }

    struct TitleCard: Equatable, Identifiable {
        let id: Int
        let harness: String
        /// The server awarded `<harness>-ascended`; otherwise the card says how to earn it.
        let earned: Bool
    }

    private(set) var charging = false
    /// The tuning before the attempt, shown while it charges so a state push that already
    /// carries the roll does not give the result away.
    private(set) var heldTuning: GameTuningInfo?
    private(set) var stageEvent: TuningStageEvent?
    private(set) var pill: Pill?
    private(set) var titleCard: TitleCard?
    /// The player's choice to spend a snapshot; it applies only while one can help and is held.
    var useSnapshot = false

    @ObservationIgnored private var nextID = 0
    @ObservationIgnored private var lastShownRollNo: Int?
    @ObservationIgnored private var generation: UInt64 = 0
    @ObservationIgnored private var pillTask: Task<Void, Never>?
    @ObservationIgnored private var titleTask: Task<Void, Never>?

    /// Runs one attempt for `harness`. `motionMode` matches `TuningStageView` so charge, sequence
    /// and title-card timings stay synchronized across full, subtle and still settings.
    func attempt(store: GameStore, harness: String, motionMode: TuningVFX.MotionMode) async {
        guard !charging, !store.busy, let before = store.state?.tuning,
              !before.maxed, before.sparks >= before.cost
        else { return }
        let started = generation
        let spendSnapshot = useSnapshot && before.snapshotUsable && before.snapshots > 0
        lastShownRollNo = max(lastShownRollNo ?? -1, before.lastRoll?.rollNo ?? -1)
        hidePill()
        hideTitleCard()
        heldTuning = before
        charging = true
        let chargeDuration = TuningVFX.chargeSeconds(level: before.level, mode: motionMode)
        if chargeDuration > 0 {
            stageEvent = .charge(id: takeID(), level: before.level)
        }
        store.beginTuningRevealHold()
        var holdActive = true
        defer {
            if holdActive {
                store.endTuningRevealHold()
            }
        }

        let clock = ContinuousClock()
        let start = clock.now
        let ok = await store.send("tune", args: ["useSnapshot": .bool(spendSnapshot)])
        guard generation == started else { return }

        // If the server refused or the request failed, stop charging right away instead of holding
        // the button disabled while the error banner is already visible.
        if !ok {
            holdActive = false
            store.endTuningRevealHold()
            charging = false
            heldTuning = nil
            stageEvent = .miss(id: takeID())
            return
        }

        let remaining = Duration.seconds(chargeDuration) - (clock.now - start)
        if remaining > .zero {
            try? await Task.sleep(for: remaining)
        }
        guard generation == started else { return }
        // A reply without state leaves the roll to the next state push; wait a little for it.
        let shown = lastShownRollNo ?? -1
        var waited = 0
        while (store.latestTuningState?.tuning?.lastRoll?.rollNo ?? -1) <= shown, waited < 15 {
            try? await Task.sleep(for: .milliseconds(100))
            guard generation == started else { return }
            waited += 1
        }

        holdActive = false
        store.endTuningRevealHold()
        charging = false
        heldTuning = nil
        guard let state = store.state, let after = state.tuning, let roll = after.lastRoll,
              roll.rollNo > shown
        else {
            // No result to show: let the charge fizzle. A refusal shows in the error banner.
            stageEvent = .miss(id: takeID())
            return
        }
        lastShownRollNo = roll.rollNo
        if roll.usedSnapshot || after.snapshots <= 0 {
            useSnapshot = false
        }
        reveal(
            roll,
            before: before,
            after: after,
            harness: harness,
            titles: state.titles,
            motionMode: motionMode
        )
    }

    /// Forgets everything, for a new account or a game turned off.
    func reset() {
        generation &+= 1
        pillTask?.cancel()
        pillTask = nil
        titleTask?.cancel()
        titleTask = nil
        charging = false
        heldTuning = nil
        stageEvent = nil
        pill = nil
        titleCard = nil
        lastShownRollNo = nil
        useSnapshot = false
    }

    func dismissTitleCard() {
        hideTitleCard()
    }

    private func reveal(
        _ roll: GameTuningLastRollInfo,
        before: GameTuningInfo,
        after: GameTuningInfo,
        harness: String,
        titles: [String],
        motionMode: TuningVFX.MotionMode
    ) {
        let fromTier = TuningVFX.tierIndex(forLevel: roll.fromLevel)
        let toTier = TuningVFX.tierIndex(forLevel: roll.level)
        guard roll.success else {
            stageEvent = .miss(id: takeID())
            SartoSoundManager.shared.play(.gameTuningMiss)
            let full = after.pity >= after.pityTarget
            showPill(full ? .pityFull : .miss(pity: after.pity, target: after.pityTarget), multiplier: nil, hold: 2.8)
            return
        }
        stageEvent = .success(id: takeID(), fromLevel: roll.fromLevel, toLevel: roll.level)
        let newLook = toTier > fromTier
        SartoSoundManager.shared.play(newLook ? .gameTuningBreakthrough : .gameTuningSuccess)
        let kind: Pill.Kind
        if newLook {
            kind = .newLook(level: roll.level, tier: toTier)
        } else if roll.level > roll.fromLevel {
            kind = .levelUp(level: roll.level)
        } else {
            kind = .star(lit: roll.stars, of: max(1, before.starsRequired))
        }
        showPill(kind, multiplier: after.multiplier, hold: newLook ? 3.6 : 2.8)

        guard newLook, toTier == TuningVFX.tierLevels.count - 1 else { return }
        let id = GameSpriteAtlas.canonicalHarness(harness) ?? harness
        let card = TitleCard(id: takeID(), harness: id, earned: titles.contains("\(id)-ascended"))
        let delay = TuningVFX.sequenceSeconds(toTier: toTier, mode: motionMode)
        titleTask?.cancel()
        if delay <= 0 {
            titleCard = card
            titleTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled, let self else { return }
                if self.titleCard?.id == card.id { self.titleCard = nil }
            }
            return
        }
        titleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.titleCard = card
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            if self.titleCard?.id == card.id { self.titleCard = nil }
        }
    }

    private func showPill(_ kind: Pill.Kind, multiplier: Double?, hold: Double) {
        let next = Pill(id: takeID(), kind: kind, multiplier: multiplier)
        pill = next
        pillTask?.cancel()
        pillTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(hold))
            guard !Task.isCancelled, let self, self.pill?.id == next.id else { return }
            self.pill = nil
        }
    }

    private func hidePill() {
        pillTask?.cancel()
        pillTask = nil
        pill = nil
    }

    private func hideTitleCard() {
        titleTask?.cancel()
        titleTask = nil
        titleCard = nil
    }

    private func takeID() -> Int {
        nextID &+= 1
        return nextID
    }
}
