import AppKit
import Foundation
import Observation
import PrismDesign
import SartoProtocol
import SwiftUI

/// The idle game as the daemon relays it. The game service computes every number and every hit;
/// this keeps the latest state, plays battle events a little behind game time so they come out
/// evenly, and dispatches player commands with immediate busy feedback.
@MainActor
@Observable
final class GameStore {
    private(set) var status: GameLinkStatusInfo?
    private(set) var state: GameStateInfo?
    private(set) var busy = false
    /// The last command's error, as the daemon or the game service named it.
    private(set) var lastCommandError: String?
    private(set) var lastClaimedReport: GameReportInfo?
    /// Floating coin-gain burst in the top hero bar (`+XX`) when coins jump from claim/salvage/bounty.
    private(set) var coinBurstDelta: Int?
    private(set) var coinBurstToken: Int = 0
    /// In-place chip upgrade celebration pulse (`slot` + power delta).
    private(set) var upgradedSlotPulse: Int?
    private(set) var upgradedSlotDelta: Int?
    /// The owner is turning the game on or off and the daemon has not answered yet.
    private(set) var switching = false
    /// Opening the browser character-registration page via a short-lived daemon ticket.
    private(set) var openingRegistration = false
    /// Localization key for the last registration failure, or nil.
    private(set) var registrationErrorKey: String?
    /// Monotonic counter bumped on every incoming state or battle batch so 0-FPS still canvases redraw discretely.
    private(set) var frameRevision: UInt64 = 0
    /// Latest server notice key/text surfaced from `.gameFrame(.notice)`.
    private(set) var lastNoticeKey: String?
    private(set) var lastNoticeText: String?
    /// Short-lived HUD celebration badge when a Todo node or full plan completes.
    private(set) var todoPulseDone: Int?
    private(set) var todoPulseTotal: Int?
    private(set) var todoPulsePlanClear: Bool = false
    private(set) var todoPulseToken: Int = 0
    /// The tuning card's attempt in progress and its result.
    let tuningFlow = GameTuningFlow()

    var showInRail: Bool {
        didSet { UserDefaults.standard.set(showInRail, forKey: Self.showInRailKey) }
    }
    var showInIsland: Bool {
        didSet { UserDefaults.standard.set(showInIsland, forKey: Self.showInIslandKey) }
    }
    var showArcadeWhenIdle: Bool {
        didSet { UserDefaults.standard.set(showArcadeWhenIdle, forKey: Self.showArcadeWhenIdleKey) }
    }
    var soundEnabled: Bool {
        didSet { UserDefaults.standard.set(soundEnabled, forKey: Self.soundEnabledKey) }
    }

    @ObservationIgnored var onWatchChanged: ((Bool) -> Void)?
    @ObservationIgnored var onSendCommand: ((String, [String: JSONValue], Int?) async -> GameCommandOutcome)?
    @ObservationIgnored var onOpenExpedition: (() -> Void)?
    @ObservationIgnored var onTodoCrateDropped: ((Int) -> Void)?
    /// Asks the daemon to turn the game on or off; its new status, or nil when it could not be asked.
    @ObservationIgnored var onSetEnabled: ((Bool) async -> GameLinkStatusInfo?)?
    /// Requests a short-lived browser registration URL from the daemon.
    @ObservationIgnored var onRequestRegistrationURL: ((String?, String?) async -> Result<String, Error>)?

    private static let showInRailKey = "sarto.game.showInRail"
    private static let showInIslandKey = "sarto.game.showInIsland"
    private static let showArcadeWhenIdleKey = "sarto.game.showArcadeWhenIdle"
    private static let soundEnabledKey = "sarto.game.soundEnabled"

    /// Commands whose card/slot/choice inputs depend on the current server revision.
    private static let revisionGuardedCommands: Set<String> = [
        "equipCard", "unequipCard", "swapSlots", "reorderSlots", "openTodoCrate",
        "pickTodoCrate", "salvageCard", "salvageBulk", "buyShopChip", "rerollShop",
        "openPack", "revealPack", "pickPackCard", "dustPack", "claimBounty",
        "applyPatch", "merge", "pick", "runChoose", "runPick", "runBuy", "runCoffee",
        "runSwapSlots", "runSellSlot", "runReroll", "runAdvance", "runShopAction", "runMemory",
        "tune",
    ]

    /// Deliberate player reward-claim actions that play the harvest/reward cue on success.
    private static let rewardClaimCommands: Set<String> = [
        "claim", "claimBounty", "pickTodoCrate", "openTodoCrate",
        "pickPackCard", "dustPack", "merge",
    ]

    init() {
        let defaults = UserDefaults.standard
        self.showInRail = defaults.object(forKey: Self.showInRailKey) as? Bool ?? true
        self.showInIsland = defaults.object(forKey: Self.showInIslandKey) as? Bool ?? true
        self.showArcadeWhenIdle = defaults.object(forKey: Self.showArcadeWhenIdleKey) as? Bool ?? true
        self.soundEnabled = defaults.object(forKey: Self.soundEnabledKey) as? Bool ?? true
        GameSpriteAtlas.preloadIfNeeded()
    }

    /// The owner turned the game on for this Mac, and the daemon reaches a game service for a
    /// signed-in account. Nothing of the game shows otherwise.
    var isOn: Bool { status?.optedIn == true && status?.enabled == true }

    /// True once the player has registered a nickname (#xxxx) and pixel hero avatar.
    var isRegistered: Bool { state?.heroRegistered == true }

    /// Connected and turned on, but still waiting for character registration.
    var needsRegistration: Bool { isOn && state != nil && state?.heroRegistered == false }

    /// Battle surfaces (Rail, Dynamic Island) show only after the game is on AND registered.
    var visible: Bool { isOn && isRegistered }

    struct Popup {
        enum Label {
            case damage(Int)
            case tool(Int)
            case miss
        }

        var label: Label
        var crit: Bool
        var big: Bool
        var born: Date
    }

    struct Banner {
        enum Kind {
            /// A Boss phase's name, as the game service sends it.
            case phase(String)
            case ult(perfect: Bool)
            case stageClear(String)
            case todoNode(done: Int, total: Int)
            case planClear
        }

        var kind: Kind
        var born: Date
    }

    struct Display {
        var scene = GameArenaScene()

        var target: GameTarget? {
            get { scene.target }
            set { scene.target = newValue }
        }
        var kills: Int {
            get { scene.kills }
            set { scene.kills = newValue }
        }
        /// The ultimate's charge as of the events played so far.
        var ult: Int? {
            get { scene.ultCharge }
            set { scene.ultCharge = newValue }
        }
    }

    /// Cached loadout permutations/salvage/merge/shop analysis computed off `@MainActor`.
    /// Keyed only on simulation inputs (using the 200*chapter coin bank bucket instead of raw coins),
    /// so battle ticks and +1/min coin ticks reuse it without invalidation.
    struct LoadoutAnalysisCache: Sendable {
        struct BenchEntry: Identifiable, Sendable {
            let card: GameCardInfo
            let sim: GameFormatting.EquipDeltaSimulation
            let mergeCount: Int
            var id: String { card.id }
        }

        struct ShopEntry: Sendable {
            let delta: Int
            let potentialDelta: Int
            let completesMerge: Bool
        }

        struct SalvagePreview: Sendable {
            let safeIds: Set<String>
            let coatedCount: Int
            let mergePairCount: Int
            let previewCards: [GameCardInfo]
            let overflowCount: Int

            nonisolated static let empty = SalvagePreview(
                safeIds: [],
                coatedCount: 0,
                mergePairCount: 0,
                previewCards: [],
                overflowCount: 0
            )

            nonisolated static func build(
                nonUpgrades: [GameCardInfo],
                bulkSalvageable: [GameCardInfo],
                maxTier: Int,
                bucketCounts: [String: Int]
            ) -> SalvagePreview {
                guard !nonUpgrades.isEmpty else { return .empty }
                let safeIds = Set(bulkSalvageable.map(\.id))
                var coatedCount = 0
                var mergePairCount = 0
                for card in nonUpgrades {
                    if card.edition != "none" { coatedCount += 1 }
                    if GameFormatting.mergeBucketCount(for: card, maxTier: maxTier, bucketCounts: bucketCounts) >= 2 {
                        mergePairCount += 1
                    }
                }
                let sortedPreview = nonUpgrades.sorted { a, b in
                    let aMerge = GameFormatting.mergeBucketCount(for: a, maxTier: maxTier, bucketCounts: bucketCounts) >= 2
                    let bMerge = GameFormatting.mergeBucketCount(for: b, maxTier: maxTier, bucketCounts: bucketCounts) >= 2
                    let aVal = (a.edition != "none" ? 4 : 0) + (aMerge ? 2 : 0)
                    let bVal = (b.edition != "none" ? 4 : 0) + (bMerge ? 2 : 0)
                    if aVal != bVal { return aVal > bVal }
                    if a.tier != b.tier { return a.tier > b.tier }
                    return a.salvageValue > b.salvageValue
                }
                let previewCards = Array(sortedPreview.prefix(6))
                let overflowCount = max(0, nonUpgrades.count - previewCards.count)
                return SalvagePreview(
                    safeIds: safeIds,
                    coatedCount: coatedCount,
                    mergePairCount: mergePairCount,
                    previewCards: previewCards,
                    overflowCount: overflowCount
                )
            }
        }

        struct Inputs: Equatable, Sendable {
            let heroTag: String
            let cards: [GameCardInfo]
            let slots: [GameCardInfo?]
            let slotCount: Int
            /// Only `compute / (200 * max(1, chapter))` affects power (via review-vaultlord).
            /// Coin and material affordability checks stay live and O(1) against `state`.
            let vaultBankBucket: Int
            let shopBankBuckets: [Int]
            let power: Int
            let totalPower: Int
            let basePower: Int
            let proficiencyBonus: Double
            let codexMultiplier: Double
            let tuningMultiplier: Double
            let chapter: Int
            let mergeMaxTier: Int
            let mergeComputePerTier: Int
            let mergeMaterialPerTier: Int
            let perks: [GamePerkInfo]
            let shopItems: [GameMainShopItemInfo]

            nonisolated init(_ state: GameStateInfo) {
                heroTag = state.heroDisplayTag
                cards = state.cards
                slots = state.slots
                slotCount = state.slotCount
                let bankDivisor = 200 * max(1, state.chapter)
                vaultBankBucket = max(0, state.compute) / bankDivisor
                let hasBankChip = state.slots.prefix(state.slotCount).contains { $0?.def == "review-vaultlord" }
                    || state.shop.items.contains { $0.card.def == "review-vaultlord" }
                if hasBankChip {
                    shopBankBuckets = state.shop.items.map { max(0, state.compute - $0.price) / bankDivisor }
                } else {
                    shopBankBuckets = []
                }
                power = state.power
                totalPower = state.totalPower
                basePower = state.basePower
                proficiencyBonus = state.proficiencyBonus
                codexMultiplier = state.codexMultiplier
                tuningMultiplier = state.tuningMultiplier
                chapter = state.chapter
                mergeMaxTier = state.mergeMaxTier
                mergeComputePerTier = state.mergeComputePerTier
                mergeMaterialPerTier = state.mergeMaterialPerTier
                perks = state.perks
                shopItems = state.shop.items
            }
        }

        let inputs: Inputs
        let isPending: Bool
        let mergeBucketCounts: [String: Int]
        /// Shop simulations by item index.
        let shopEntries: [Int: ShopEntry]
        let benchEntries: [BenchEntry]
        let bulkSalvageable: [GameCardInfo]
        let bulkRefund: Int
        /// Every bench chip that would not raise power if equipped, for the one-click salvage.
        let nonUpgrades: [GameCardInfo]
        let nonUpgradeRefund: Int
        let salvagePreview: SalvagePreview
        let mergeCandidates: [GameFormatting.MergeCandidate]
        var mergeGroup: GameFormatting.MergeCandidate?
        let optimalOrder: GameFormatting.OptimalOrderResult?
        var bestBench: BenchEntry? { benchEntries.first }

        nonisolated func withLiveMerge(for state: GameStateInfo) -> LoadoutAnalysisCache {
            var copy = self
            copy.mergeGroup = GameFormatting.resolveBestMergeCandidate(
                from: mergeCandidates,
                compute: state.compute,
                materials: state.materials
            )
            return copy
        }

        nonisolated func reconciled(for state: GameStateInfo) -> LoadoutAnalysisCache {
            let ownedIds = Set(state.cards.map(\.id))
            let equippedIds = Set(state.slots.prefix(state.slotCount).compactMap { $0?.id })
            let benchIds = ownedIds.subtracting(equippedIds)
            let filteredBench = benchEntries.filter { benchIds.contains($0.card.id) }
            let filteredBulk = bulkSalvageable.filter { benchIds.contains($0.id) }
            let filteredNonUpgrades = nonUpgrades.filter { benchIds.contains($0.id) }
            let bucketCounts = GameFormatting.mergeBucketCounts(in: state)
            let validCandidates = mergeCandidates.filter { cand in
                cand.cardIds.allSatisfy { ownedIds.contains($0) }
            }
            let liveMerge = GameFormatting.resolveBestMergeCandidate(
                from: validCandidates,
                compute: state.compute,
                materials: state.materials
            )
            return LoadoutAnalysisCache(
                inputs: inputs,
                isPending: true,
                mergeBucketCounts: bucketCounts,
                shopEntries: shopEntries,
                benchEntries: filteredBench,
                bulkSalvageable: filteredBulk,
                bulkRefund: filteredBulk.reduce(0) { $0 + $1.salvageValue },
                nonUpgrades: filteredNonUpgrades,
                nonUpgradeRefund: filteredNonUpgrades.reduce(0) { $0 + $1.salvageValue },
                salvagePreview: SalvagePreview.build(
                    nonUpgrades: filteredNonUpgrades,
                    bulkSalvageable: filteredBulk,
                    maxTier: state.mergeMaxTier,
                    bucketCounts: bucketCounts
                ),
                mergeCandidates: validCandidates,
                mergeGroup: liveMerge,
                optimalOrder: optimalOrder
            )
        }

        nonisolated static func placeholder(for state: GameStateInfo, inputs: Inputs) -> LoadoutAnalysisCache {
            let equippedIds = Set(state.slots.prefix(state.slotCount).compactMap { $0?.id })
            let bucketCounts = GameFormatting.mergeBucketCounts(in: state)
            let benchEntries: [BenchEntry] = state.cards
                .filter { !equippedIds.contains($0.id) }
                .map { card in
                    BenchEntry(
                        card: card,
                        sim: GameFormatting.EquipDeltaSimulation(delta: 0, targetSlot: 0),
                        mergeCount: GameFormatting.mergeBucketCount(
                            for: card,
                            maxTier: state.mergeMaxTier,
                            bucketCounts: bucketCounts
                        )
                    )
                }
                .sorted { lhs, rhs in
                    if lhs.card.tier != rhs.card.tier { return lhs.card.tier > rhs.card.tier }
                    return lhs.card.id < rhs.card.id
                }
            return LoadoutAnalysisCache(
                inputs: inputs,
                isPending: true,
                mergeBucketCounts: bucketCounts,
                shopEntries: [:],
                benchEntries: benchEntries,
                bulkSalvageable: [],
                bulkRefund: 0,
                nonUpgrades: [],
                nonUpgradeRefund: 0,
                salvagePreview: .empty,
                mergeCandidates: [],
                mergeGroup: nil,
                optimalOrder: nil
            )
        }

        nonisolated static func compute(for state: GameStateInfo, inputs: Inputs) -> LoadoutAnalysisCache {
            let ctx = GameFormatting.MainSimContext(state: state)
            let bucketCounts = GameFormatting.mergeBucketCounts(in: state)
            let equippedIds = Set(state.slots.prefix(state.slotCount).compactMap { $0?.id })

            // Deduplicate equivalent bench chip signatures so duplicate copies simulate once.
            var deltaBySignature: [GameFormatting.SimCard.Signature: GameFormatting.EquipDeltaSimulation] = [:]
            var benchEntries: [BenchEntry] = []
            benchEntries.reserveCapacity(state.cards.count)
            for card in state.cards where !equippedIds.contains(card.id) {
                let sc = ctx.simCard(for: card)
                let sim: GameFormatting.EquipDeltaSimulation
                if let cachedSim = deltaBySignature[sc.signature] {
                    sim = cachedSim
                } else {
                    sim = ctx.simulateEquipDelta(card: sc)
                    deltaBySignature[sc.signature] = sim
                }
                benchEntries.append(BenchEntry(
                    card: card,
                    sim: sim,
                    mergeCount: GameFormatting.mergeBucketCount(
                        for: card,
                        maxTier: state.mergeMaxTier,
                        bucketCounts: bucketCounts
                    )
                ))
            }
            benchEntries.sort { lhs, rhs in
                if lhs.sim.delta != rhs.sim.delta { return lhs.sim.delta > rhs.sim.delta }
                if lhs.card.tier != rhs.card.tier { return lhs.card.tier > rhs.card.tier }
                return lhs.card.id < rhs.card.id
            }

            let deltaMap = Dictionary(uniqueKeysWithValues: benchEntries.map { ($0.card.id, $0.sim.delta) })
            let bulkSalvageable = GameFormatting.bulkSalvageableCards(
                in: state,
                precomputedDeltas: deltaMap,
                bucketCounts: bucketCounts
            )
            let bulkRefund = bulkSalvageable.reduce(0) { $0 + $1.salvageValue }
            let nonUpgrades = benchEntries.filter { $0.sim.delta <= 0 }.map(\.card)
            let nonUpgradeRefund = nonUpgrades.reduce(0) { $0 + $1.salvageValue }
            let salvagePreview = SalvagePreview.build(
                nonUpgrades: nonUpgrades,
                bulkSalvageable: bulkSalvageable,
                maxTier: state.mergeMaxTier,
                bucketCounts: bucketCounts
            )
            let mergeCandidates = GameFormatting.findAllMergeCandidates(in: state, context: ctx)
            let mergeGroup = GameFormatting.resolveBestMergeCandidate(
                from: mergeCandidates,
                compute: state.compute,
                materials: state.materials
            )
            let optimalOrder = GameFormatting.bestOptimalMainOrder(in: state, context: ctx)

            var shopEntries: [Int: ShopEntry] = [:]
            for item in state.shop.items {
                let afterCoins = max(0, state.compute - item.price)
                let delta = GameFormatting.simulateEquipDelta(
                    in: state,
                    card: item.card,
                    computeOverride: afterCoins,
                    context: ctx
                ).delta
                shopEntries[item.index] = ShopEntry(
                    delta: delta,
                    potentialDelta: delta <= 0
                        ? GameFormatting.simulatePotentialDelta(
                            in: state,
                            card: item.card,
                            computeOverride: afterCoins,
                            context: ctx
                        )
                        : 0,
                    completesMerge: GameFormatting.wouldCompleteMerge(
                        buying: item.card,
                        in: state,
                        bucketCounts: bucketCounts
                    )
                )
            }

            return LoadoutAnalysisCache(
                inputs: inputs,
                isPending: false,
                mergeBucketCounts: bucketCounts,
                shopEntries: shopEntries,
                benchEntries: benchEntries,
                bulkSalvageable: bulkSalvageable,
                bulkRefund: bulkRefund,
                nonUpgrades: nonUpgrades,
                nonUpgradeRefund: nonUpgradeRefund,
                salvagePreview: salvagePreview,
                mergeCandidates: mergeCandidates,
                mergeGroup: mergeGroup,
                optimalOrder: optimalOrder
            )
        }
    }

    private(set) var cachedLoadoutAnalysis: LoadoutAnalysisCache? = nil
    @ObservationIgnored private var loadoutAnalysisTask: Task<Void, Never>? = nil
    @ObservationIgnored private var inFlightAnalysisInputs: LoadoutAnalysisCache.Inputs? = nil

    @ObservationIgnored private var simMemoInputs: LoadoutAnalysisCache.Inputs?
    @ObservationIgnored private var simMemo: [String: GameFormatting.EquipDeltaSimulation] = [:]

    /// Memoizes one power preview for the current loadout inputs, for sheets that preview a few
    /// offered cards and would otherwise simulate again on every battle push.
    func memoizedSim(
        _ key: String,
        in state: GameStateInfo,
        _ compute: () -> GameFormatting.EquipDeltaSimulation
    ) -> GameFormatting.EquipDeltaSimulation {
        let inputs = LoadoutAnalysisCache.Inputs(state)
        if simMemoInputs != inputs {
            simMemoInputs = inputs
            simMemo.removeAll(keepingCapacity: true)
        }
        if let hit = simMemo[key] { return hit }
        let value = compute()
        simMemo[key] = value
        return value
    }

    /// Returns cached loadout analysis immediately without blocking `@MainActor`.
    /// On a miss, dispatches computation on a detached task and publishes the result when ready.
    func loadoutAnalysis(for state: GameStateInfo) -> LoadoutAnalysisCache {
        let inputs = LoadoutAnalysisCache.Inputs(state)
        if let cached = cachedLoadoutAnalysis, cached.inputs == inputs {
            return cached.withLiveMerge(for: state)
        }
        scheduleLoadoutAnalysis(for: state, inputs: inputs)
        if let cached = cachedLoadoutAnalysis, cached.inputs.heroTag == inputs.heroTag {
            return cached.reconciled(for: state)
        }
        return LoadoutAnalysisCache.placeholder(for: state, inputs: inputs)
    }

    /// Awaits an exact up-to-date loadout analysis off `@MainActor` for confirm-action handlers.
    func resolveLoadoutAnalysis(for state: GameStateInfo) async -> LoadoutAnalysisCache {
        let inputs = LoadoutAnalysisCache.Inputs(state)
        if let cached = cachedLoadoutAnalysis, cached.inputs == inputs {
            return cached.withLiveMerge(for: state)
        }
        let generation = sessionGeneration
        let computed = await Task.detached(priority: .userInitiated) {
            LoadoutAnalysisCache.compute(for: state, inputs: inputs)
        }.value
        if sessionGeneration == generation,
           self.state.map(LoadoutAnalysisCache.Inputs.init) == inputs
        {
            cachedLoadoutAnalysis = computed
            if inFlightAnalysisInputs == inputs {
                inFlightAnalysisInputs = nil
                loadoutAnalysisTask = nil
            }
        }
        return computed.withLiveMerge(for: state)
    }

    private func scheduleLoadoutAnalysis(for state: GameStateInfo, inputs: LoadoutAnalysisCache.Inputs) {
        if inFlightAnalysisInputs == inputs { return }
        loadoutAnalysisTask?.cancel()
        inFlightAnalysisInputs = inputs
        let generation = sessionGeneration
        loadoutAnalysisTask = Task.detached(priority: .userInitiated) { [weak self] in
            let computed = LoadoutAnalysisCache.compute(for: state, inputs: inputs)
            guard !Task.isCancelled else { return }
            await MainActor.run { [weak self] in
                guard let self,
                      self.sessionGeneration == generation,
                      self.inFlightAnalysisInputs == inputs,
                      self.state.map(LoadoutAnalysisCache.Inputs.init) == inputs
                else { return }
                self.cachedLoadoutAnalysis = computed
                self.inFlightAnalysisInputs = nil
                self.loadoutAnalysisTask = nil
            }
        }
    }

    private func resetLoadoutAnalysis() {
        loadoutAnalysisTask?.cancel()
        loadoutAnalysisTask = nil
        inFlightAnalysisInputs = nil
        cachedLoadoutAnalysis = nil
        simMemoInputs = nil
        simMemo.removeAll(keepingCapacity: true)
    }

    /// Game time minus local time, in ms, from the latest state.
    @ObservationIgnored private var clockOffset: Double = 0
    @ObservationIgnored private var pending: [GameBattleEvent] = []
    @ObservationIgnored private var displays: [String: Display] = [:]
    /// The surfaces on screen; the daemon follows the battle while there is any.
    @ObservationIgnored private var shownSurfaces: Set<ObjectIdentifier> = []
    /// Visible surfaces actively animating at fps > 0 (excludes still/0-FPS/Low Power Mode surfaces).
    @ObservationIgnored private var animatingSurfaces: Set<ObjectIdentifier> = []
    /// Subset of `animatingSurfaces` that should hold an App Nap activity assertion (e.g. Expedition window).
    @ObservationIgnored private var assertionSurfaces: Set<ObjectIdentifier> = []
    /// Prevents macOS App Nap from throttling visible unfocused windows while an asserting surface runs.
    @ObservationIgnored private nonisolated(unsafe) var liveSurfaceActivity: NSObjectProtocol? = nil

    var hasAnimatingSurface: Bool { !animatingSurfaces.isEmpty }

    deinit {
        if let token = liveSurfaceActivity {
            ProcessInfo.processInfo.endActivity(token)
        }
    }

    /// The server steps every 200 ms and sends what a step computed at its end, so an event can be
    /// a whole step old when it leaves. Playing the step plus the 150 ms jitter buffer behind game
    /// time keeps every event evenly spaced.
    private static let stepMs: Double = 200
    private static let jitterMs: Double = 150
    private static let delayMs: Double = stepMs + jitterMs
    private static let staleMs: Double = 2500
    private static let maxPending = 400

    func openExpedition() {
        onOpenExpedition?()
    }

    /// Turns the game on or off for this Mac; false when it did not change. Off deletes unsent facts.
    @discardableResult
    func setEnabled(_ enabled: Bool) async -> Bool {
        if enabled && GameFeature.locked && status?.available != true { return false }
        guard !switching, let onSetEnabled else { return false }
        switching = true
        let next = await onSetEnabled(enabled)
        switching = false
        guard let next else { return false }
        apply(.gameStatus(next))
        return next.optedIn == enabled
    }

    /// Requests a short-lived browser registration URL from the daemon and opens it (http/https only).
    func openRegistration(theme: String, lang: String) async {
        guard !openingRegistration, let onRequestRegistrationURL else { return }
        openingRegistration = true
        registrationErrorKey = nil
        let result = await onRequestRegistrationURL(theme, lang)
        openingRegistration = false
        switch result {
        case .success(let rawURL):
            if let url = URL(string: rawURL),
               let scheme = url.scheme?.lowercased(),
               scheme == "http" || scheme == "https"
            {
                NSWorkspace.shared.open(url)
            } else {
                registrationErrorKey = "game.reg.error.invalidURL"
            }
        case .failure(let error):
            registrationErrorKey = Self.mapRegistrationErrorKey(error)
        }
    }

    func clearRegistrationError() {
        registrationErrorKey = nil
    }

    func clearError() {
        lastCommandError = nil
    }

    func clearNotice() {
        lastNoticeKey = nil
        lastNoticeText = nil
    }

    func dismissClaimedReport() {
        lastClaimedReport = nil
    }

    @ObservationIgnored private var coinBurstTask: Task<Void, Never>?
    @ObservationIgnored private var upgradePulseTask: Task<Void, Never>?
    @ObservationIgnored private var todoPulseTask: Task<Void, Never>?
    @ObservationIgnored private var sessionGeneration: UInt64 = 0
    /// Set while a bulk salvage runs: its own toast reports the coins, so the top bar does not too.
    @ObservationIgnored private var muteCoinBurst = false
    /// Buffers incoming same-hero state/notices while the tuning stage charges so the top bar power,
    /// aura and title banner never spoil the roll before the charge finishes.
    @ObservationIgnored private var deferringForTuning = false
    @ObservationIgnored private var deferredState: GameStateInfo?
    @ObservationIgnored private var deferredNotice: (key: String, text: String)?

    /// Most recent server state, including any state buffered during a tuning charge.
    var latestTuningState: GameStateInfo? { deferredState ?? state }

    func beginTuningRevealHold() {
        deferringForTuning = true
        deferredState = nil
        deferredNotice = nil
    }

    func endTuningRevealHold() {
        guard deferringForTuning else { return }
        deferringForTuning = false
        let pendingState = deferredState
        let pendingNotice = deferredNotice
        deferredState = nil
        deferredNotice = nil
        if let pendingState, isOn {
            if state == nil
                || pendingState.revision >= (state?.revision ?? 0)
                || pendingState.heroDisplayTag != state?.heroDisplayTag
            {
                applyState(pendingState)
            }
        }
        if let pendingNotice, isOn {
            lastNoticeKey = pendingNotice.key
            lastNoticeText = pendingNotice.text
        }
    }

    private func clearTuningRevealHold() {
        deferringForTuning = false
        deferredState = nil
        deferredNotice = nil
    }

    private func receiveState(_ next: GameStateInfo) {
        if deferringForTuning, next.heroDisplayTag == state?.heroDisplayTag {
            if deferredState == nil || next.revision >= (deferredState?.revision ?? 0) {
                deferredState = next
            }
            return
        }
        clearTuningRevealHold()
        applyState(next)
    }

    private func clearTransientAnimations() {
        coinBurstTask?.cancel()
        coinBurstTask = nil
        upgradePulseTask?.cancel()
        upgradePulseTask = nil
        todoPulseTask?.cancel()
        todoPulseTask = nil
        coinBurstDelta = nil
        upgradedSlotPulse = nil
        upgradedSlotDelta = nil
        todoPulseDone = nil
        todoPulseTotal = nil
        todoPulsePlanClear = false
    }

    /// Fires immediate top-arena visual feedback whenever a local agent finishes a Todo node
    /// or clears an entire multi-step plan (zero combat stat modification).
    func triggerTodoNodeFeedback(done: Int, total: Int, planCompleted: Bool) {
        guard visible else { return }
        let now = Date()
        let activeLane = lane
        var display = displays[activeLane] ?? Display()
        display.scene.syncWeapon(state?.mainWeapon)
        display.scene.syncAttackVfx(GameCosmeticStore.shared.effectiveAttackVfx(for: state))
        display.scene.triggerTodoNodeSpectacle(
            done: done,
            total: total,
            planCompleted: planCompleted,
            rewardCoins: nil,
            isCrate: false,
            now: now,
            fromClient: true
        )
        displays[activeLane] = display
        frameRevision &+= 1

        todoPulseTask?.cancel()
        todoPulseDone = done
        todoPulseTotal = total
        todoPulsePlanClear = planCompleted
        todoPulseToken &+= 1
        let durationNs: UInt64 = planCompleted ? 3_200_000_000 : 2_000_000_000
        todoPulseTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: durationNs)
            guard !Task.isCancelled else { return }
            self?.todoPulseDone = nil
            self?.todoPulseTotal = nil
            self?.todoPulsePlanClear = false
        }
        if planCompleted {
            SartoSoundManager.shared.play(.gamePlanCompleted)
        }
    }

    /// Equips any of the 12 Attack Barrage VFX: syncs the original 6 to the server and stores
    /// client-extended VFX in `GameCosmeticStore` so they work immediately across all surfaces.
    func equipAttackVfx(_ entry: GameAttackVfxEntry) async {
        guard let st = state, GameCosmeticsCatalog.isVfxUnlocked(entry, state: st) else { return }
        if entry.serverSynced || st.cosmetics.unlockedAttackVfx.contains(entry.id) {
            GameCosmeticStore.shared.localAttackVfx = nil
            await send("equipAttackVfx", args: ["vfx": .string(entry.id)])
        } else {
            GameCosmeticStore.shared.localAttackVfx = entry.id
        }
        applyCosmeticRefresh()
    }

    /// Immediately propagates cosmetic changes (VFX, Arena Theme, Hero Skin) to all live battle lanes.
    func applyCosmeticRefresh() {
        let vfx = GameCosmeticStore.shared.effectiveAttackVfx(for: state)
        for key in Array(displays.keys) {
            if var d = displays[key] {
                d.scene.syncAttackVfx(vfx)
                displays[key] = d
            }
        }
        frameRevision &+= 1
    }

    func triggerCoinBurst(_ delta: Int) {
        guard delta > 0, !muteCoinBurst else { return }
        coinBurstTask?.cancel()
        coinBurstDelta = delta
        coinBurstToken &+= 1
        coinBurstTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
            self?.coinBurstDelta = nil
        }
    }

    /// After a merge, pulses the slot the forged card landed in, so the eye goes to the new card
    /// rather than only to the toast at the top of the window.
    func pulseForgedCard(school: String, tier: Int, powerBefore: Int) {
        guard let state,
              let slot = state.slots.prefix(state.slotCount).firstIndex(where: { $0?.school == school && $0?.tier == tier })
        else { return }
        triggerSlotUpgradePulse(slot: slot, powerDelta: state.power - powerBefore)
    }

    func triggerSlotUpgradePulse(slot: Int, powerDelta: Int) {
        upgradePulseTask?.cancel()
        upgradedSlotPulse = slot
        upgradedSlotDelta = powerDelta
        upgradePulseTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_250_000_000)
            guard !Task.isCancelled else { return }
            self?.upgradedSlotPulse = nil
            self?.upgradedSlotDelta = nil
        }
    }

    /// Sends `salvageBulk` in 64-card wire batches while keeping `busy` locked across all batches
    /// so no concurrent user click can interleave or race revisions between batches.
    @discardableResult
    func salvageCards(_ cardIds: [String]) async -> Bool {
        guard !busy, !cardIds.isEmpty, let onSendCommand else { return false }
        let generation = sessionGeneration
        busy = true
        muteCoinBurst = true
        defer {
            busy = false
            muteCoinBurst = false
        }
        lastCommandError = nil
        for start in stride(from: 0, to: cardIds.count, by: 64) {
            let batch = cardIds[start..<min(cardIds.count, start + 64)]
            let expectedRevision = latestTuningState?.revision ?? state?.revision
            let outcome = await onSendCommand(
                "salvageBulk",
                ["cardIds": .array(batch.map(JSONValue.string))],
                expectedRevision
            )
            guard isOn, generation == sessionGeneration else { return false }
            if let next = outcome.state {
                let current = latestTuningState
                let allowUpdate = current == nil
                    || next.revision >= (current?.revision ?? 0)
                    || next.heroDisplayTag != current?.heroDisplayTag
                if allowUpdate {
                    receiveState(next)
                }
            }
            if let rep = outcome.report {
                lastClaimedReport = rep
            }
            if !outcome.ok {
                lastCommandError = outcome.error ?? ""
                return false
            }
        }
        return true
    }

    @discardableResult
    func send(_ type: String, args: [String: JSONValue] = [:]) async -> Bool {
        guard !busy, let onSendCommand else { return false }
        let generation = sessionGeneration
        busy = true
        lastCommandError = nil
        let expectedRevision = Self.revisionGuardedCommands.contains(type)
            ? (latestTuningState?.revision ?? state?.revision)
            : nil
        let outcome = await onSendCommand(type, args, expectedRevision)
        busy = false
        // Discard stale responses if the user turned off the game or switched/deleted accounts while in flight.
        guard isOn, generation == sessionGeneration else { return false }
        if let next = outcome.state {
            let current = latestTuningState
            let allowUpdate = current == nil
                || next.revision >= (current?.revision ?? 0)
                || next.heroDisplayTag != current?.heroDisplayTag
            if allowUpdate {
                receiveState(next)
            }
        }
        if let rep = outcome.report {
            lastClaimedReport = rep
        }
        if !outcome.ok {
            lastCommandError = outcome.error ?? ""
        } else if Self.rewardClaimCommands.contains(type) {
            SartoSoundManager.shared.play(.gameRewardClaim)
        }
        return outcome.ok
    }

    /// A surface came on screen or left it; `id` tells the surfaces apart.
    func setSurface(_ id: ObjectIdentifier, shown: Bool) {
        let wasWatching = !shownSurfaces.isEmpty
        if shown {
            shownSurfaces.insert(id)
        } else {
            shownSurfaces.remove(id)
        }
        let isWatching = !shownSurfaces.isEmpty
        guard isWatching != wasWatching else { return }
        if !isWatching {
            pending.removeAll()
        }
        onWatchChanged?(isWatching)
    }

    /// Tracks actively animating surfaces separately from the subset that holds an App Nap assertion,
    /// so passive animating strips (Running Rail / collapsed Island) still protect their projectiles
    /// from still-mode drains without blocking App Nap.
    func setSurfaceAnimating(_ id: ObjectIdentifier, animating: Bool, holdsActivityAssertion: Bool = true) {
        if animating {
            animatingSurfaces.insert(id)
        } else {
            animatingSurfaces.remove(id)
        }
        if animating && holdsActivityAssertion {
            assertionSurfaces.insert(id)
        } else {
            assertionSurfaces.remove(id)
        }
        if !assertionSurfaces.isEmpty {
            if liveSurfaceActivity == nil {
                liveSurfaceActivity = ProcessInfo.processInfo.beginActivity(
                    options: .userInitiatedAllowingIdleSystemSleep,
                    reason: "Animating visible Sarto pixel arcade surface"
                )
            }
        } else if let token = liveSurfaceActivity {
            ProcessInfo.processInfo.endActivity(token)
            liveSurfaceActivity = nil
        }
    }

    func apply(_ event: HostEvent) {
        switch event {
        case .gameStatus(let next):
            if next != status { status = next }
            let deletedAccount = next.lastErrorCode == "rejected" && next.lastError == "account deleted"
            if !next.enabled || !next.optedIn || deletedAccount {
                sessionGeneration &+= 1
                clearTransientAnimations()
                clearTuningRevealHold()
                tuningFlow.reset()
                state = nil
                resetLoadoutAnalysis()
                pending.removeAll()
                displays.removeAll()
                lastCommandError = nil
                lastClaimedReport = nil
                lastNoticeKey = nil
                lastNoticeText = nil
                registrationErrorKey = nil
                frameRevision &+= 1
            }
        case .gameFrame(.state(let next)):
            guard isOn else { return }
            let current = latestTuningState
            let allowUpdate = current == nil
                || next.revision >= (current?.revision ?? 0)
                || next.heroDisplayTag != current?.heroDisplayTag
            if allowUpdate {
                receiveState(next)
            }
        case .gameFrame(.battle(let events)):
            guard !shownSurfaces.isEmpty else { return }
            pending.append(contentsOf: events)
            if pending.count > Self.maxPending { pending.removeFirst(pending.count - Self.maxPending) }
            frameRevision &+= 1
        case .gameFrame(.notice(let key, let text)):
            guard isOn else { return }
            if deferringForTuning {
                deferredNotice = (key, text)
            } else {
                lastNoticeKey = key
                lastNoticeText = text
            }
        default:
            break
        }
    }

    private func applyState(_ next: GameStateInfo) {
        let sameHero = state?.heroDisplayTag == next.heroDisplayTag
        let previous = sameHero ? state : nil
        if !sameHero {
            sessionGeneration &+= 1
            clearTransientAnimations()
            tuningFlow.reset()
            resetLoadoutAnalysis()
            pending.removeAll()
            displays.removeAll()
        }
        if next.serverNow > 0 {
            clockOffset = next.serverNow - Date().timeIntervalSince1970 * 1000
        }
        if next != state { state = next }
        if cachedLoadoutAnalysis != nil || inFlightAnalysisInputs != nil {
            let nextInputs = LoadoutAnalysisCache.Inputs(next)
            if cachedLoadoutAnalysis?.inputs != nextInputs {
                scheduleLoadoutAnalysis(for: next, inputs: nextInputs)
            } else {
                // Cancel any in-flight recomputation for an intermediate state (A -> B -> A).
                loadoutAnalysisTask?.cancel()
                loadoutAnalysisTask = nil
                inFlightAnalysisInputs = nil
            }
        }
        let tuningTier = TuningVFX.tierIndex(forLevel: next.tuning?.level ?? 0)
        let tuningMarks = GameTuning.marks(for: GameTuning.activeHarness(in: next), in: next)
        GameCosmeticStore.shared.syncUnlockedCosmetics(for: next)
        let effectiveVfx = GameCosmeticStore.shared.effectiveAttackVfx(for: next)
        var main = displays["main"] ?? Display()
        main.scene.syncWeapon(next.mainWeapon)
        main.scene.syncAttackVfx(effectiveVfx)
        main.scene.tuningTier = tuningTier
        main.scene.tuningMarks = tuningMarks
        if let prev = previous, next.heroRegistered, prev.heroRegistered {
            if next.compute - prev.compute >= 15 {
                triggerCoinBurst(next.compute - prev.compute)
            }
            if next.power > prev.power {
                let delta = next.power - prev.power
                let big = delta >= max(12, prev.power / 8)
                    || (next.power >= next.stageRequired && prev.power < prev.stageRequired)
                main.scene.triggerPowerUp(delta: delta, big: big)
            }
            if next.todoCrate.pending > prev.todoCrate.pending {
                if visible {
                    SartoSoundManager.shared.play(.gameCrateDropped)
                }
                onTodoCrateDropped?(next.todoCrate.pending)
            }
        }
        if !hasAnimatingSurface || !pending.contains(where: { $0.lane == "main" }) || main.target == nil {
            main.target = next.boss ?? next.monster
        } else if next.boss == nil,
                  var currentTarget = main.target,
                  let monster = next.monster,
                  currentTarget.name == monster.name,
                  currentTarget.push,
                  monster.push,
                  currentTarget.deadline == nil
        {
            currentTarget.startedAt = currentTarget.startedAt ?? monster.startedAt
            currentTarget.deadline = monster.deadline
            main.target = currentTarget
        }
        if !pending.contains(where: { $0.lane == "main" && $0.ult != nil }) {
            main.ult = next.ult
        }
        displays["main"] = main

        var run = displays["run"] ?? Display()
        run.scene.syncWeapon(next.mainWeapon)
        run.scene.syncAttackVfx(effectiveVfx)
        run.scene.tuningTier = tuningTier
        run.scene.tuningMarks = tuningMarks
        if !pending.contains(where: { $0.lane == "run" }) || run.target == nil {
            run.target = next.runTarget
        }
        if next.runStatus != "fighting" {
            run.ult = nil
        } else if run.ult == nil && !pending.contains(where: { $0.lane == "run" && $0.ult != nil }) {
            run.ult = 0
        }
        displays["run"] = run
        frameRevision &+= 1
    }

    /// True while a transient spectacle (Todo orbital beam/crate pulse, coin burst, or slot forge) is active.
    var hasActiveSpectacle: Bool {
        todoPulseDone != nil || coinBurstDelta != nil || upgradedSlotPulse != nil
    }

    /// The lane to show: a Hackathon fight while one runs, else the mainline.
    var lane: String { state?.runStatus == "fighting" ? "run" : "main" }

    var fightingEliteOrBoss: Bool {
        guard let state else { return false }
        if state.runStatus == "fighting", let run = state.hackathon.run {
            if run.mode == "arcade" {
                return run.boss != nil || run.fightRemaining != nil
            }
            return run.boss != nil || run.node == "elite"
        }
        return state.boss != nil || state.monster?.elite == true
    }

    /// Approximate server game timestamp right now, in ms.
    func estimatedServerNow(at date: Date = Date()) -> Double {
        date.timeIntervalSince1970 * 1000 + clockOffset
    }

    /// Converts a server timestamp (ms) to the corresponding local wall-clock `Date`.
    func estimatedLocalDate(forServerMs serverMs: Double) -> Date {
        Date(timeIntervalSince1970: (serverMs - clockOffset) / 1000.0)
    }

    /// Non-mutating read of the current lane display for paused/offscreen surfaces so they never
    /// clear live projectiles or particles rendered by other active surfaces.
    func peekDisplay() -> Display {
        displays[lane] ?? Display()
    }

    /// Plays the events due by `date`, steps the pixel choreography, and returns what to draw.
    /// It changes only state no view observes, so a surface calls it once per frame, before it draws.
    func frame(at date: Date, still: Bool = false) -> Display {
        let gameNow = date.timeIntervalSince1970 * 1000 + clockOffset - Self.delayMs
        pending.removeAll { $0.at < gameNow - Self.staleMs }
        pending.sort { $0.at < $1.at }
        var index = 0
        while index < pending.count, pending[index].at <= gameNow {
            play(pending[index], now: date, still: still)
            index += 1
        }
        if index > 0 { pending.removeFirst(index) }
        let name = lane
        var display = displays[name] ?? Display()
        display.scene.syncWeapon(state?.mainWeapon)
        display.scene.syncAttackVfx(GameCosmeticStore.shared.effectiveAttackVfx(for: state))
        display.scene.tuningTier = TuningVFX.tierIndex(forLevel: state?.tuning?.level ?? 0)
        display.scene.tuningMarks = state.map {
            GameTuning.marks(for: GameTuning.activeHarness(in: $0), in: $0)
        } ?? TuningAgentMarks(adept: false, master: false)
        display.scene.step(to: date, still: still)
        displays[name] = display
        return display
    }

    private func play(_ event: GameBattleEvent, now: Date, still: Bool) {
        var display = displays[event.lane] ?? Display()
        display.scene.play(event: event, weaponHarness: state?.mainWeapon, now: now, still: still)
        displays[event.lane] = display
    }

    static func linkErrorKey(_ code: String?) -> String {
        switch code {
        case "needs_tokens": "game.error.needsTokens"
        case "unreachable": "game.error.unreachable"
        case "rejected": "game.error.rejected"
        default: "game.error.generic"
        }
    }

    private static func mapRegistrationErrorKey(_ error: Error) -> String {
        let msg = error.localizedDescription.lowercased()
        if msg.contains("needs_tokens") { return "game.error.needsTokens" }
        if msg.contains("not signed in") { return "game.reg.error.notSignedIn" }
        if msg.contains("disconnected") || msg.contains("unreachable") || msg.contains("offline") {
            return "game.reg.error.unreachable"
        }
        if msg.contains("no server") { return "game.reg.error.noServer" }
        return "game.reg.error.generic"
    }

    static func commandErrorKey(_ error: String) -> String {
        switch error.lowercased() {
        case "unreachable", "link stopped", "account changed", "daemon disconnected", "connection closed",
             "disconnected", "the game has not started":
            "game.command.unreachable"
        case "no answer": "game.command.noAnswer"
        case "not charged": "game.command.notCharged"
        case "no elite or boss": "game.command.noEliteOrBoss"
        case "not enough compute": "game.command.notEnoughCompute"
        case "not enough material": "game.command.notEnoughMaterial"
        case "stale revision": "game.command.stale"
        case "slot locked": "game.command.slotLocked"
        case "boss fight in progress": "game.command.bossInProgress"
        case "boss not reached": "game.command.bossNotReached"
        case "need three cards", "cards differ": "game.command.mergeInvalid"
        case "max edition": "game.command.maxEdition"
        case "max tier": "game.command.maxTier"
        case "same school": "game.command.sameSchool"
        case "no crate": "game.command.noCrate"
        case "slots full": "game.command.slotsFull"
        case "keep at least one chip": "game.command.keepOneChip"
        case "card equipped": "game.command.cardEquipped"
        case "already sold": "game.command.alreadySold"
        case "pack pending": "game.command.packPending"
        case "no pending pack": "game.command.noPendingPack"
        case "reveal all first": "game.command.revealAllFirst"
        case "already revealed": "game.command.alreadyRevealed"
        case "already claimed": "game.command.alreadyClaimed"
        case "not ready": "game.command.notReady"
        case "vfx locked": "game.command.vfxLocked"
        case "tuning maxed": "game.command.tuningMaxed"
        case "not enough sparks": "game.command.notEnoughSparks"
        case "no snapshot": "game.command.noSnapshot"
        case "registration required": "game.reg.windowSubtitle"
        case "account deleted": "game.error.rejected"
        default: "game.command.failed"
        }
    }
}
