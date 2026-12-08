import Foundation

// The idle game as the daemon relays it (packages/sarto-wire/src/game.ts). The app only shows what
// the game service computed and sends player commands back through the daemon.

/// Saturating Double->Int conversion for untrusted JSON numbers so huge or non-finite values never trap.
private func safeGameInt(
    _ value: Double?,
    default fallback: Int = 0,
    min minValue: Int = .min,
    max maxValue: Int = .max,
    rounded: Bool = false
) -> Int {
    guard let raw = value, raw.isFinite else {
        return Swift.min(maxValue, Swift.max(minValue, fallback))
    }
    let adjusted = rounded ? raw.rounded() : raw
    let clampedDouble = Swift.min(Double(Int.max) - 1024.0, Swift.max(Double(Int.min), adjusted))
    let converted = Int(clampedDouble)
    return Swift.min(maxValue, Swift.max(minValue, converted))
}

private func safeGameOptionalInt(
    _ value: Double?,
    min minValue: Int = .min,
    max maxValue: Int = .max,
    rounded: Bool = false
) -> Int? {
    guard let raw = value, raw.isFinite else { return nil }
    return safeGameInt(raw, min: minValue, max: maxValue, rounded: rounded)
}

private func safeGamePositiveDouble(_ value: Double?) -> Double? {
    guard let raw = value, raw.isFinite, raw > 0 else { return nil }
    return raw
}

private func fallbackGameSalvageValue(tier: Int, edition: String) -> Int {
    let table = [35, 80, 145, 230, 340, 480, 650, 860]
    let base = table[min(table.count - 1, max(0, tier - 1))]
    let edBonus = edition == "poly" ? 65 : edition == "holo" ? 32 : edition == "foil" ? 15 : 0
    return base + edBonus
}

/// The daemon's link to the game service.
public struct GameLinkStatusInfo: Sendable, Equatable {
    /// A game service is configured for this Mac.
    public var available: Bool
    /// The owner turned the game on for this Mac.
    public var optedIn: Bool
    /// Available, turned on and signed in: the game shows and this Mac's facts go to the service.
    public var enabled: Bool
    public var server: String?
    public var connected: Bool
    public var queued: Int
    /// The daemon's own words, for diagnostics; the app shows `lastErrorCode` in its own.
    public var lastError: String?
    /// `needs_tokens`, `unreachable` or `rejected`.
    public var lastErrorCode: String?
    /// The file that records every batch this Mac sent.
    public var uploadLog: String?

    public init(
        available: Bool = false,
        optedIn: Bool = false,
        enabled: Bool,
        server: String?,
        connected: Bool,
        queued: Int,
        lastError: String?,
        lastErrorCode: String? = nil,
        uploadLog: String? = nil
    ) {
        self.available = available
        self.optedIn = optedIn
        self.enabled = enabled
        self.server = server
        self.connected = connected
        self.queued = queued
        self.lastError = lastError
        self.lastErrorCode = lastErrorCode
        self.uploadLog = uploadLog
    }

    init(_ obj: [String: JSONValue]) {
        // A daemon from before the switch sends no `optedIn`; its game stays hidden.
        available = obj["available"]?.boolValue ?? false
        optedIn = obj["optedIn"]?.boolValue ?? false
        enabled = obj["enabled"]?.boolValue ?? false
        server = obj["server"]?.stringValue
        connected = obj["connected"]?.boolValue ?? false
        queued = safeGameInt(obj["queued"]?.doubleValue, min: 0)
        lastError = obj["lastError"]?.stringValue
        lastErrorCode = obj["lastErrorCode"]?.stringValue
        uploadLog = obj["uploadLog"]?.stringValue
    }
}

public struct GameCardInfo: Sendable, Equatable, Identifiable {
    public var id: String
    public var school: String
    public var tier: Int
    public var def: String?
    /// `common`, `rare`, `epic` or `legendary`.
    public var rarity: String
    /// Current Codex star level (`0...5`) for this chip archetype.
    public var codexStars: Int
    /// `none`, `foil`, `holo` or `poly`.
    public var edition: String
    public var name: String?
    public var desc: String?
    /// `chips`, `mult`, `xmult`, `copyRight`, `retrigger` or `mirrorBoth`.
    public var effectKind: String?
    public var effectValue: Double?
    public var rightmostBonus: Double?
    public var leftmostBonus: Double?
    public var synergyScale: Double?
    public var bountyCoins: Int?
    public var hasteBonus: Double?
    public var bossBonus: Double?
    public var packRebate: Double?
    public var salvageValue: Int
    /// Arcade Challenge run-only metadata.
    public var engineType: String?
    public var sellValue: Int?
    public var cursed: Bool
    public var liveStacks: Int?

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue, let school = obj["school"]?.stringValue else { return nil }
        self.id = id
        self.school = school
        tier = safeGameInt(obj["tier"]?.doubleValue, default: 1, min: 1, max: 99)
        def = obj["def"]?.stringValue
        rarity = obj["rarity"]?.stringValue ?? "common"
        codexStars = safeGameInt(obj["codexStars"]?.doubleValue, min: 0, max: 5)
        edition = obj["edition"]?.stringValue ?? "none"
        name = obj["name"]?.stringValue
        desc = obj["desc"]?.stringValue
        effectKind = obj["effectKind"]?.stringValue
        effectValue = obj["effectValue"]?.doubleValue
        rightmostBonus = obj["rightmostBonus"]?.doubleValue
        leftmostBonus = obj["leftmostBonus"]?.doubleValue
        synergyScale = obj["synergyScale"]?.doubleValue
        bountyCoins = safeGameOptionalInt(obj["bountyCoins"]?.doubleValue, min: 0)
        hasteBonus = obj["hasteBonus"]?.doubleValue
        bossBonus = obj["bossBonus"]?.doubleValue
        packRebate = obj["packRebate"]?.doubleValue
        let fallbackSalvage = fallbackGameSalvageValue(tier: tier, edition: edition)
        salvageValue = safeGameOptionalInt(obj["salvageValue"]?.doubleValue, min: 0) ?? fallbackSalvage
        engineType = obj["engineType"]?.stringValue
        sellValue = safeGameOptionalInt(obj["sellValue"]?.doubleValue, min: 0)
        cursed = obj["cursed"]?.boolValue ?? false
        liveStacks = safeGameOptionalInt(obj["liveStacks"]?.doubleValue, min: 0)
    }
}

public struct GameTodoCrateEmpowerPreview: Sendable, Equatable {
    public var cardId: String
    public var cardDef: String?
    /// `tier` or `edition`.
    public var mode: String
    public var fromTier: Int?
    public var toTier: Int?
    public var fromEdition: String?
    public var toEdition: String?
    public var savedCoins: Int

    init?(_ obj: [String: JSONValue]) {
        guard let cardId = obj["cardId"]?.stringValue,
              let mode = obj["mode"]?.stringValue
        else { return nil }
        self.cardId = cardId
        cardDef = obj["cardDef"]?.stringValue
        self.mode = mode
        fromTier = safeGameOptionalInt(obj["fromTier"]?.doubleValue, min: 1)
        toTier = safeGameOptionalInt(obj["toTier"]?.doubleValue, min: 1)
        fromEdition = obj["fromEdition"]?.stringValue
        toEdition = obj["toEdition"]?.stringValue
        savedCoins = safeGameInt(obj["savedCoins"]?.doubleValue, min: 0)
    }
}

public struct GameTodoCrateChoice: Sendable, Equatable, Identifiable {
    public var id: Int { index }
    public var index: Int
    /// `card`, `empower`, `jackpot`, or `perk`.
    public var kind: String
    public var card: GameCardInfo?
    public var empower: GameTodoCrateEmpowerPreview?
    /// The mechanic upgrade a `perk` choice grants for good.
    public var perk: GamePerkInfo?
    /// Effective power the pick adds now, as the server computes it.
    public var powerGain: Int
    public var coins: Int
    public var freeRerolls: Int

    init?(_ obj: [String: JSONValue]) {
        guard let kind = obj["kind"]?.stringValue else { return nil }
        index = safeGameInt(obj["index"]?.doubleValue, min: 0)
        self.kind = kind
        card = obj["card"]?.objectValue.flatMap(GameCardInfo.init)
        empower = obj["empower"]?.objectValue.flatMap(GameTodoCrateEmpowerPreview.init)
        perk = obj["perk"]?.objectValue.flatMap(GamePerkInfo.init)
        powerGain = safeGameInt(obj["powerGain"]?.doubleValue, min: 0, rounded: true)
        coins = safeGameInt(obj["coins"]?.doubleValue, min: 0)
        freeRerolls = safeGameInt(obj["freeRerolls"]?.doubleValue, min: 0)
    }
}

public struct GameTodoCrateOffer: Sendable, Equatable, Identifiable {
    public var id: String
    public var choices: [GameTodoCrateChoice]
    /// Compute every pick of this crate grants on top of the chosen reward.
    public var baseCoins: Int

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        choices = obj["choices"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameTodoCrateChoice.init) } ?? []
        baseCoins = safeGameInt(obj["baseCoins"]?.doubleValue, min: 0)
        if choices.isEmpty { return nil }
    }
}

public struct GameIdleVaultInfo: Sendable, Equatable {
    public var compute: Int
    public var xp: Int
    public var bonusChips: Int
    public var minutes: Int
    public var capMinutes: Int
    public var full: Bool
    public var overdrive: Bool
    public var coinsPerHour: Int

    public init(
        compute: Int = 0,
        xp: Int = 0,
        bonusChips: Int = 0,
        minutes: Int = 0,
        capMinutes: Int = 720,
        full: Bool = false,
        overdrive: Bool = false,
        coinsPerHour: Int = 72
    ) {
        self.compute = compute
        self.xp = xp
        self.bonusChips = bonusChips
        self.minutes = minutes
        self.capMinutes = max(1, capMinutes)
        self.full = full
        self.overdrive = overdrive
        self.coinsPerHour = coinsPerHour
    }

    init(_ obj: [String: JSONValue]) {
        compute = safeGameInt(obj["compute"]?.doubleValue, min: 0)
        xp = safeGameInt(obj["xp"]?.doubleValue, min: 0)
        bonusChips = safeGameInt(obj["bonusChips"]?.doubleValue, min: 0)
        minutes = safeGameInt(obj["minutes"]?.doubleValue, min: 0)
        capMinutes = safeGameInt(obj["capMinutes"]?.doubleValue, default: 720, min: 1)
        full = obj["full"]?.boolValue ?? (minutes >= capMinutes)
        overdrive = obj["overdrive"]?.boolValue ?? false
        coinsPerHour = safeGameInt(obj["coinsPerHour"]?.doubleValue, default: 72, min: 0, rounded: true)
    }
}

public struct GameMainShopItemInfo: Sendable, Equatable, Identifiable {
    public var id: Int { index }
    public var index: Int
    public var card: GameCardInfo
    public var price: Int
    public var sold: Bool

    init?(_ obj: [String: JSONValue]) {
        guard let card = obj["card"]?.objectValue.flatMap(GameCardInfo.init) else { return nil }
        index = safeGameInt(obj["index"]?.doubleValue, min: 0)
        self.card = card
        price = safeGameInt(obj["price"]?.doubleValue, default: 75, min: 0)
        sold = obj["sold"]?.boolValue ?? false
    }
}

public struct GameMainShopInfo: Sendable, Equatable {
    public var items: [GameMainShopItemInfo]
    public var rerollCost: Int
    public var freeRerolls: Int

    public init(items: [GameMainShopItemInfo] = [], rerollCost: Int = 25, freeRerolls: Int = 0) {
        self.items = items
        self.rerollCost = rerollCost
        self.freeRerolls = freeRerolls
    }

    init(_ obj: [String: JSONValue]) {
        items = obj["items"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameMainShopItemInfo.init) } ?? []
        rerollCost = safeGameInt(obj["rerollCost"]?.doubleValue, default: 25, min: 0)
        freeRerolls = safeGameInt(obj["freeRerolls"]?.doubleValue, min: 0)
    }
}

public struct GamePackOfferInfo: Sendable, Equatable, Identifiable {
    /// `core`, `synergy`, `econ` or `ace`.
    public var id: String
    public var price: Int
    public var commonRate: Int
    public var rareRate: Int
    public var epicRate: Int
    public var legendaryRate: Int
    public var slot3MinRarity: String
    public var themeUpPercent: Int
    public var minTier: Int
    public var maxTier: Int
    public var discoveredUpCount: Int
    public var totalUpCount: Int
    /// Server-computed percent (one decimal) of packs holding at least one legendary; nil from
    /// older services.
    public var legendaryPackChance: Double?

    public func rate(for rarity: String) -> Int {
        switch rarity {
        case "legendary": legendaryRate
        case "epic": epicRate
        case "rare": rareRate
        default: commonRate
        }
    }

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        price = safeGameInt(obj["price"]?.doubleValue, default: 150, min: 0)
        let rates = obj["rates"]?.objectValue ?? [:]
        commonRate = safeGameInt(rates["common"]?.doubleValue, min: 0, max: 100)
        rareRate = safeGameInt(rates["rare"]?.doubleValue, min: 0, max: 100)
        epicRate = safeGameInt(rates["epic"]?.doubleValue, min: 0, max: 100)
        legendaryRate = safeGameInt(rates["legendary"]?.doubleValue, min: 0, max: 100)
        slot3MinRarity = obj["slot3MinRarity"]?.stringValue ?? "rare"
        themeUpPercent = safeGameInt(obj["themeUpPercent"]?.doubleValue, default: 70, min: 0, max: 100)
        minTier = safeGameInt(obj["minTier"]?.doubleValue, default: 1, min: 1, max: 10)
        maxTier = safeGameInt(obj["maxTier"]?.doubleValue, default: 2, min: 1, max: 10)
        discoveredUpCount = safeGameInt(obj["discoveredUpCount"]?.doubleValue, min: 0)
        totalUpCount = safeGameInt(obj["totalUpCount"]?.doubleValue, default: 7, min: 1)
        if let chance = obj["legendaryPackChance"]?.doubleValue, chance.isFinite {
            legendaryPackChance = Swift.min(100, Swift.max(0, chance))
        } else {
            legendaryPackChance = nil
        }
    }
}

public struct GamePendingPackSlotInfo: Sendable, Equatable, Identifiable {
    public var id: Int { index }
    public var index: Int
    public var revealed: Bool
    /// Preview aura shown on the sealed back (`common`, `rare`, `epic`, `legendary`).
    public var previewAura: String
    /// Present only when `revealed == true`.
    public var rarity: String?
    public var breakthrough: Bool
    public var card: GameCardInfo?
    public var shardGain: Int
    public var wasNew: Bool
    public var starUps: Int
    public var newStars: Int
    public var newShards: Int
    public var shardsNeeded: Int
    public var equipDelta: Int
    public var mergeToTier: Int?
    public var mergeDelta: Int?

    init?(_ obj: [String: JSONValue]) {
        index = safeGameInt(obj["index"]?.doubleValue, min: 0, max: 2)
        revealed = obj["revealed"]?.boolValue ?? false
        previewAura = obj["previewAura"]?.stringValue ?? "common"
        rarity = obj["rarity"]?.stringValue
        breakthrough = obj["breakthrough"]?.boolValue ?? false
        card = obj["card"]?.objectValue.flatMap(GameCardInfo.init)
        shardGain = safeGameInt(obj["shardGain"]?.doubleValue, default: 1, min: 0)
        wasNew = obj["wasNew"]?.boolValue ?? false
        starUps = safeGameInt(obj["starUps"]?.doubleValue, min: 0)
        newStars = safeGameInt(obj["newStars"]?.doubleValue, min: 0, max: 5)
        newShards = safeGameInt(obj["newShards"]?.doubleValue, min: 0)
        shardsNeeded = safeGameInt(obj["shardsNeeded"]?.doubleValue, default: 2, min: 1)
        equipDelta = safeGameInt(obj["equipDelta"]?.doubleValue, rounded: true)
        mergeToTier = safeGameOptionalInt(obj["mergeToTier"]?.doubleValue, min: 2, max: 10)
        mergeDelta = safeGameOptionalInt(obj["mergeDelta"]?.doubleValue, rounded: true)
    }
}

public struct GamePendingPackInfo: Sendable, Equatable, Identifiable {
    public var id: String
    public var packId: String
    public var isPity: Bool
    public var rebateCoins: Int
    public var slots: [GamePendingPackSlotInfo]

    public var revealedCount: Int { slots.filter(\.revealed).count }
    public var allRevealed: Bool { !slots.isEmpty && slots.allSatisfy(\.revealed) }

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue, let packId = obj["packId"]?.stringValue else { return nil }
        self.id = id
        self.packId = packId
        isPity = obj["isPity"]?.boolValue ?? false
        rebateCoins = safeGameInt(obj["rebateCoins"]?.doubleValue, min: 0)
        slots = obj["slots"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GamePendingPackSlotInfo.init) } ?? []
        if slots.isEmpty { return nil }
    }
}

public struct GamePackShopInfo: Sendable, Equatable {
    public var packs: [GamePackOfferInfo]
    /// Ace packs opened since the last legendary (0..acePityTarget-1); the pack that reaches the
    /// target holds one for sure.
    public var acePity: Int
    public var acePityTarget: Int
    public var maxChapterSalvage: Int
    public var pendingPack: GamePendingPackInfo?

    public init(
        packs: [GamePackOfferInfo] = [],
        acePity: Int = 0,
        acePityTarget: Int = 4,
        maxChapterSalvage: Int = 125,
        pendingPack: GamePendingPackInfo? = nil
    ) {
        self.packs = packs
        self.acePity = acePity
        self.acePityTarget = max(1, acePityTarget)
        self.maxChapterSalvage = maxChapterSalvage
        self.pendingPack = pendingPack
    }

    init(_ obj: [String: JSONValue]) {
        packs = obj["packs"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GamePackOfferInfo.init) } ?? []
        acePity = safeGameInt(obj["acePity"]?.doubleValue, min: 0)
        acePityTarget = safeGameInt(obj["acePityTarget"]?.doubleValue, default: 4, min: 1)
        maxChapterSalvage = safeGameInt(obj["maxChapterSalvage"]?.doubleValue, default: 125, min: 0)
        pendingPack = obj["pendingPack"]?.objectValue.flatMap(GamePendingPackInfo.init)
    }
}

public struct GameCodexRarityProgressInfo: Sendable, Equatable, Identifiable {
    public var id: String { rarity }
    public var rarity: String
    public var discovered: Int
    public var total: Int
    public var mastered: Bool
    public var setBonus: Double
    public var starBonus: Double

    init?(_ obj: [String: JSONValue]) {
        guard let rarity = obj["rarity"]?.stringValue else { return nil }
        self.rarity = rarity
        discovered = safeGameInt(obj["discovered"]?.doubleValue, min: 0)
        total = safeGameInt(obj["total"]?.doubleValue, default: 1, min: 1)
        mastered = obj["mastered"]?.boolValue ?? false
        setBonus = obj["setBonus"]?.doubleValue ?? 0
        starBonus = obj["starBonus"]?.doubleValue ?? 0.01
    }
}

public struct GameCodexEntryInfo: Sendable, Equatable, Identifiable {
    public var id: String
    public var packId: String
    public var rarity: String
    public var discovered: Bool
    public var stars: Int
    public var shards: Int
    public var shardsNeeded: Int
    public var def: String?
    public var school: String?
    public var name: String?
    public var desc: String?

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue,
              let packId = obj["packId"]?.stringValue,
              let rarity = obj["rarity"]?.stringValue
        else { return nil }
        self.id = id
        self.packId = packId
        self.rarity = rarity
        discovered = obj["discovered"]?.boolValue ?? false
        stars = safeGameInt(obj["stars"]?.doubleValue, min: 0, max: 5)
        shards = safeGameInt(obj["shards"]?.doubleValue, min: 0)
        shardsNeeded = safeGameInt(obj["shardsNeeded"]?.doubleValue, default: 2, min: 1)
        def = obj["def"]?.stringValue
        school = obj["school"]?.stringValue
        name = obj["name"]?.stringValue
        desc = obj["desc"]?.stringValue
    }
}

public struct GameCodexInfo: Sendable, Equatable {
    public var discoveredCount: Int
    public var totalCards: Int
    public var totalStars: Int
    public var maxStars: Int
    public var starMultiplier: Double
    public var rarityProgress: [GameCodexRarityProgressInfo]
    public var entries: [GameCodexEntryInfo]

    public init(
        discoveredCount: Int = 0,
        totalCards: Int = 28,
        totalStars: Int = 0,
        maxStars: Int = 140,
        starMultiplier: Double = 1.0,
        rarityProgress: [GameCodexRarityProgressInfo] = [],
        entries: [GameCodexEntryInfo] = []
    ) {
        self.discoveredCount = discoveredCount
        self.totalCards = max(1, totalCards)
        self.totalStars = totalStars
        self.maxStars = max(1, maxStars)
        self.starMultiplier = starMultiplier
        self.rarityProgress = rarityProgress
        self.entries = entries
    }

    init(_ obj: [String: JSONValue]) {
        discoveredCount = safeGameInt(obj["discoveredCount"]?.doubleValue, min: 0)
        totalCards = safeGameInt(obj["totalCards"]?.doubleValue, default: 28, min: 1)
        totalStars = safeGameInt(obj["totalStars"]?.doubleValue, min: 0)
        maxStars = safeGameInt(obj["maxStars"]?.doubleValue, default: 140, min: 1)
        let rawMult = obj["starMultiplier"]?.doubleValue ?? 1.0
        starMultiplier = rawMult.isFinite && rawMult >= 1.0 ? rawMult : 1.0
        rarityProgress = obj["rarityProgress"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameCodexRarityProgressInfo.init) } ?? []
        entries = obj["entries"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameCodexEntryInfo.init) } ?? []
    }
}

public struct GameDailyBountyInfo: Sendable, Equatable, Identifiable {
    public var id: String
    public var progress: Int
    public var target: Int
    public var rewardCoins: Int
    public var rewardRerolls: Int
    public var claimed: Bool

    public var ready: Bool { !claimed && progress >= target }

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        progress = safeGameInt(obj["progress"]?.doubleValue, min: 0)
        target = safeGameInt(obj["target"]?.doubleValue, default: 1, min: 1)
        rewardCoins = safeGameInt(obj["rewardCoins"]?.doubleValue, min: 0)
        rewardRerolls = safeGameInt(obj["rewardRerolls"]?.doubleValue, min: 0)
        claimed = obj["claimed"]?.boolValue ?? false
    }
}

public struct GameTodoCrateEditionUpgrade: Sendable, Equatable {
    public var cardId: String
    public var cardDef: String?
    public var from: String
    public var to: String

    init?(_ obj: [String: JSONValue]) {
        guard let cardId = obj["cardId"]?.stringValue,
              let from = obj["from"]?.stringValue,
              let to = obj["to"]?.stringValue
        else { return nil }
        self.cardId = cardId
        cardDef = obj["cardDef"]?.stringValue
        self.from = from
        self.to = to
    }
}

public struct GameTodoCrateOpenResult: Sendable, Equatable, Identifiable {
    public var id: String
    public var openedAt: Double
    public var compute: Int
    public var card: GameCardInfo?
    public var perk: GamePerkInfo?
    public var editionUpgrade: GameTodoCrateEditionUpgrade?

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        openedAt = obj["openedAt"]?.doubleValue ?? 0
        compute = safeGameInt(obj["compute"]?.doubleValue, min: 0)
        card = obj["card"]?.objectValue.flatMap(GameCardInfo.init)
        perk = obj["perk"]?.objectValue.flatMap(GamePerkInfo.init)
        editionUpgrade = obj["editionUpgrade"]?.objectValue.flatMap(GameTodoCrateEditionUpgrade.init)
    }
}

public struct GameTodoCrateInfo: Sendable, Equatable {
    public var progress: Int
    public var target: Int
    public var pending: Int
    public var lastOpen: GameTodoCrateOpenResult?
    public var offer: GameTodoCrateOffer?

    public init(
        progress: Int = 0,
        target: Int = 3,
        pending: Int = 0,
        lastOpen: GameTodoCrateOpenResult? = nil,
        offer: GameTodoCrateOffer? = nil
    ) {
        self.progress = progress
        self.target = max(1, target)
        self.pending = max(0, pending)
        self.lastOpen = lastOpen
        self.offer = offer
    }

    init(_ obj: [String: JSONValue]) {
        progress = safeGameInt(obj["progress"]?.doubleValue, min: 0)
        target = safeGameInt(obj["target"]?.doubleValue, default: 3, min: 1)
        pending = safeGameInt(obj["pending"]?.doubleValue, min: 0)
        lastOpen = obj["lastOpen"]?.objectValue.flatMap(GameTodoCrateOpenResult.init)
        offer = obj["offer"]?.objectValue.flatMap(GameTodoCrateOffer.init)
    }
}

public struct GameBuildHandInfo: Sendable, Equatable {
    public var id: String
    public var name: String
    public var desc: String
    public var chips: Int
    public var mult: Double

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        name = obj["name"]?.stringValue ?? id
        desc = obj["desc"]?.stringValue ?? ""
        chips = safeGameInt(obj["chips"]?.doubleValue, rounded: true)
        mult = obj["mult"]?.doubleValue ?? 0
    }
}

public struct GameScoringStepInfo: Sendable, Equatable, Identifiable {
    public var id: String { "\(slot):\(cardId):\(source ?? ""):\(edition ?? ""):\(label):\(chips):\(mult)" }
    public var slot: Int
    public var copySlot: Int?
    public var cardId: String
    /// `chips`, `mult` or `xmult`.
    public var kind: String
    /// `card`, `blueprint`, `retrigger`, `edition` or `empty`.
    public var source: String?
    /// `foil`, `holo` or `poly` when `source == "edition"`.
    public var edition: String?
    public var value: Double?
    public var label: String
    public var chips: Int
    public var mult: Double
    public var big: Bool

    init?(_ obj: [String: JSONValue]) {
        guard let cardId = obj["cardId"]?.stringValue,
              let kind = obj["kind"]?.stringValue,
              let label = obj["label"]?.stringValue
        else { return nil }
        slot = safeGameInt(obj["slot"]?.doubleValue, min: 0)
        copySlot = safeGameOptionalInt(obj["copySlot"]?.doubleValue, min: 0)
        self.cardId = cardId
        self.kind = kind
        source = obj["source"]?.stringValue
        edition = obj["edition"]?.stringValue
        value = obj["value"]?.doubleValue
        self.label = label
        chips = safeGameInt(obj["chips"]?.doubleValue, rounded: true)
        mult = obj["mult"]?.doubleValue ?? 0
        big = obj["big"]?.boolValue ?? false
    }
}

public struct GameWeaponInfo: Sendable, Equatable, Identifiable {
    public var id: String { harness }
    public var harness: String
    public var minutes: Int
    public var todayMinutes: Int
    public var level: Int
    public var levelMinutes: Int
    public var nextLevelMinutes: Int

    init?(_ obj: [String: JSONValue]) {
        guard let harness = obj["harness"]?.stringValue else { return nil }
        self.harness = harness
        minutes = safeGameInt(obj["minutes"]?.doubleValue, min: 0)
        todayMinutes = safeGameInt(obj["todayMinutes"]?.doubleValue, min: 0)
        level = safeGameInt(obj["level"]?.doubleValue, min: 0)
        levelMinutes = safeGameInt(obj["levelMinutes"]?.doubleValue, default: 30, min: 1)
        nextLevelMinutes = safeGameInt(obj["nextLevelMinutes"]?.doubleValue, default: 30, min: 0)
    }
}

public struct GamePerkInfo: Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var desc: String
    public var school: String
    public var family: String
    public var rarity: String
    public var curse: GameCurseInfo?

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        name = obj["name"]?.stringValue ?? id
        desc = obj["desc"]?.stringValue ?? ""
        school = obj["school"]?.stringValue ?? "review"
        family = obj["family"]?.stringValue ?? "package"
        rarity = obj["rarity"]?.stringValue ?? "common"
        curse = obj["curse"]?.objectValue.flatMap(GameCurseInfo.init)
    }
}

public struct GameCurseInfo: Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var desc: String

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        name = obj["name"]?.stringValue ?? id
        desc = obj["desc"]?.stringValue ?? ""
    }
}

public struct GameSetInfo: Sendable, Equatable, Identifiable {
    public var id: String { "\(axis):\(key)" }
    public var key: String
    public var axis: String
    public var name: String
    public var desc: String
    public var count: Int
    public var active: Bool

    init?(_ obj: [String: JSONValue]) {
        guard let key = obj["key"]?.stringValue, let axis = obj["axis"]?.stringValue else { return nil }
        self.key = key
        self.axis = axis
        name = obj["name"]?.stringValue ?? key
        desc = obj["desc"]?.stringValue ?? ""
        count = safeGameInt(obj["count"]?.doubleValue, min: 0)
        active = obj["active"]?.boolValue ?? false
    }
}

public struct GameOfferInfo: Sendable, Equatable, Identifiable {
    public var id: String
    public var at: Double
    public var options: [GamePerkInfo]
    public var recommended: Int
    public var autoAt: Double

    init?(_ obj: [String: JSONValue]) {
        guard let id = obj["id"]?.stringValue else { return nil }
        self.id = id
        at = obj["at"]?.doubleValue ?? 0
        options = obj["options"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GamePerkInfo.init) } ?? []
        recommended = safeGameInt(obj["recommended"]?.doubleValue, min: 0)
        autoAt = obj["autoAt"]?.doubleValue ?? 0
    }
}

public struct GameBossResultInfo: Sendable, Equatable {
    public var won: Bool
    public var power: Int
    public var required: Int
    public var durationMs: Int
    public var bossHp: Int
    public var damageDealt: Int
    public var perfect: Int
    public var advice: [String]

    init(_ obj: [String: JSONValue]) {
        won = obj["won"]?.boolValue ?? false
        power = safeGameInt(obj["power"]?.doubleValue, min: 0, rounded: true)
        required = safeGameInt(obj["required"]?.doubleValue, min: 0, rounded: true)
        durationMs = safeGameInt(obj["durationMs"]?.doubleValue, min: 0)
        bossHp = safeGameInt(obj["bossHp"]?.doubleValue, default: 1, min: 1, rounded: true)
        damageDealt = safeGameInt(obj["damageDealt"]?.doubleValue, min: 0, rounded: true)
        perfect = safeGameInt(obj["perfect"]?.doubleValue, min: 0)
        advice = obj["advice"]?.arrayValue?.compactMap(\.stringValue) ?? []
    }
}

public struct GameReportInfo: Sendable, Equatable, Identifiable {
    public var id: String { "\(from):\(to):\(xp):\(compute):\(kills):\(vaultCompute):\(vaultMinutes):\(claimedCards.count)" }
    public var from: Double
    public var to: Double
    public var xp: Int
    public var bonusXp: Int
    public var compute: Int
    public var kills: Int
    public var stagesCleared: Int
    public var activeMinutes: Int
    public var inactiveMinutes: Int
    public var offlineMinutes: Int
    public var drops: [String]
    public var picks: [String]
    /// Real banked Idle Vault payout credited on claim.
    public var vaultCompute: Int
    public var vaultXp: Int
    public var vaultMinutes: Int
    public var leveledUpFrom: Int
    public var leveledUpTo: Int
    public var claimedCards: [GameCardInfo]

    init(_ obj: [String: JSONValue]) {
        from = obj["from"]?.doubleValue ?? 0
        to = obj["to"]?.doubleValue ?? 0
        xp = safeGameInt(obj["xp"]?.doubleValue, min: 0)
        bonusXp = safeGameInt(obj["bonusXp"]?.doubleValue, min: 0)
        compute = safeGameInt(obj["compute"]?.doubleValue, min: 0)
        kills = safeGameInt(obj["kills"]?.doubleValue, min: 0)
        stagesCleared = safeGameInt(obj["stagesCleared"]?.doubleValue, min: 0)
        let mins = obj["minutesByState"]?.objectValue ?? [:]
        activeMinutes = safeGameInt(mins["active"]?.doubleValue, min: 0)
        inactiveMinutes = safeGameInt(mins["inactive"]?.doubleValue, min: 0)
        offlineMinutes = safeGameInt(mins["offline"]?.doubleValue, min: 0)
        drops = obj["drops"]?.arrayValue?.compactMap(\.stringValue) ?? []
        picks = obj["picks"]?.arrayValue?.compactMap(\.stringValue) ?? []
        vaultCompute = safeGameInt(obj["vaultCompute"]?.doubleValue, min: 0)
        vaultXp = safeGameInt(obj["vaultXp"]?.doubleValue, min: 0)
        vaultMinutes = safeGameInt(obj["vaultMinutes"]?.doubleValue, min: 0)
        leveledUpFrom = safeGameInt(obj["leveledUpFrom"]?.doubleValue, default: 1, min: 1)
        leveledUpTo = safeGameInt(obj["leveledUpTo"]?.doubleValue, default: leveledUpFrom, min: leveledUpFrom)
        claimedCards = obj["claimedCards"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameCardInfo.init) } ?? []
    }
}

public struct GameMarketItemInfo: Sendable, Equatable, Identifiable {
    public var id: Int
    public var kind: String
    public var perk: GamePerkInfo?
    public var price: Int
    public var sold: Bool

    init(_ obj: [String: JSONValue], index: Int) {
        id = index
        kind = obj["kind"]?.stringValue ?? "perk"
        perk = obj["perk"]?.objectValue.flatMap(GamePerkInfo.init)
        price = safeGameInt(obj["price"]?.doubleValue, min: 0)
        sold = obj["sold"]?.boolValue ?? false
    }
}

public struct GameRunShopChipInfo: Sendable, Equatable, Identifiable {
    public var id: Int
    public var card: GameCardInfo
    public var price: Int
    public var sold: Bool
    public var cursed: Bool
    public var synergy: String?

    init?(_ obj: [String: JSONValue], index: Int) {
        guard let card = obj["card"]?.objectValue.flatMap(GameCardInfo.init) else { return nil }
        id = index
        self.card = card
        price = safeGameInt(obj["price"]?.doubleValue, min: 0)
        sold = obj["sold"]?.boolValue ?? false
        cursed = obj["cursed"]?.boolValue ?? false
        synergy = obj["synergy"]?.stringValue
    }
}

public struct GameRunPaydayInfo: Sendable, Equatable {
    public var round: Int
    public var bounty: Int
    public var speedBonus: Int
    public var interest: Int
    public var total: Int

    init(_ obj: [String: JSONValue]) {
        round = safeGameInt(obj["round"]?.doubleValue, default: 1, min: 1)
        bounty = safeGameInt(obj["bounty"]?.doubleValue, min: 0)
        speedBonus = safeGameInt(obj["speedBonus"]?.doubleValue, min: 0)
        interest = safeGameInt(obj["interest"]?.doubleValue, min: 0)
        total = safeGameInt(obj["total"]?.doubleValue, min: 0)
    }
}

public struct GameRunResultInfo: Sendable, Equatable {
    public var won: Bool
    public var nodesCleared: Int
    public var compute: Int
    public var materials: [String: Int]
    public var card: GameCardInfo?
    public var dailyFactor: Double
    public var curseBonus: Double
    public var memoryChoices: [GamePerkInfo]
    public var memoryCardChoices: [GameCardInfo]
    public var peakPower: Int
    public var kills: Int
    public var vouchersLeft: Int

    init(_ obj: [String: JSONValue]) {
        won = obj["won"]?.boolValue ?? false
        nodesCleared = safeGameInt(obj["nodesCleared"]?.doubleValue, min: 0)
        compute = safeGameInt(obj["compute"]?.doubleValue, min: 0)
        var mats: [String: Int] = [:]
        for (k, v) in obj["materials"]?.objectValue ?? [:] {
            mats[k] = safeGameInt(v.doubleValue, min: 0)
        }
        materials = mats
        card = obj["card"]?.objectValue.flatMap(GameCardInfo.init)
        dailyFactor = obj["dailyFactor"]?.doubleValue ?? 1
        curseBonus = obj["curseBonus"]?.doubleValue ?? 0
        memoryChoices = obj["memoryChoices"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GamePerkInfo.init) } ?? []
        memoryCardChoices = obj["memoryCardChoices"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameCardInfo.init) } ?? []
        peakPower = safeGameInt(obj["peakPower"]?.doubleValue, min: 0, rounded: true)
        kills = safeGameInt(obj["kills"]?.doubleValue, min: 0)
        vouchersLeft = safeGameInt(obj["vouchersLeft"]?.doubleValue, min: 0)
    }
}

public struct GameRunInfo: Sendable, Equatable {
    public var env: Int
    public var envName: String
    public var leg: Int
    public var legs: Int
    public var step: Int
    public var steps: Int
    public var status: String
    public var node: String?
    public var paths: [String]
    public var credits: Int
    public var perks: [GamePerkInfo]
    public var curses: [GameCurseInfo]
    public var sets: [GameSetInfo]
    public var power: Int
    public var rewardOptions: [GamePerkInfo]
    public var skipCredits: Int
    public var market: [GameMarketItemInfo]
    public var espresso: Bool
    public var fightRemaining: Int?
    public var fightTotal: Int?
    public var fightDeadline: Double?
    public var boss: GameTarget?
    public var bossPhase: String?
    public var bossEnrageAt: Double?
    public var result: GameRunResultInfo?
    /// Arcade 5-slot Challenge mode fields.
    public var mode: String
    public var starter: String?
    public var round: Int
    public var roundsTotal: Int
    public var slots: [GameCardInfo?]
    public var startChips: Int
    public var startMult: Double
    public var chips: Int
    public var mult: Double
    public var hand: GameBuildHandInfo?
    public var scoringSteps: [GameScoringStepInfo]
    public var kills: Int
    public var interestNext: Int
    public var payday: GameRunPaydayInfo?
    public var rerollCost: Int
    public var shopChips: [GameRunShopChipInfo]
    public var hasDebt: Bool
    public var peakPower: Int

    init(_ obj: [String: JSONValue]) {
        env = safeGameInt(obj["env"]?.doubleValue, min: 0)
        envName = obj["envName"]?.stringValue ?? "localhost"
        leg = safeGameInt(obj["leg"]?.doubleValue, min: 0)
        legs = safeGameInt(obj["legs"]?.doubleValue, default: 3, min: 1)
        step = safeGameInt(obj["step"]?.doubleValue, min: 0)
        steps = safeGameInt(obj["steps"]?.doubleValue, default: 4, min: 1)
        status = obj["status"]?.stringValue ?? "choosing"
        node = obj["node"]?.stringValue
        paths = obj["paths"]?.arrayValue?.compactMap(\.stringValue) ?? []
        credits = safeGameInt(obj["credits"]?.doubleValue, min: 0)
        perks = obj["perks"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GamePerkInfo.init) } ?? []
        curses = obj["curses"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameCurseInfo.init) } ?? []
        sets = obj["sets"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameSetInfo.init) } ?? []
        power = safeGameInt(obj["power"]?.doubleValue, min: 0, rounded: true)
        let reward = obj["reward"]?.objectValue
        rewardOptions = reward?["options"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GamePerkInfo.init) } ?? []
        skipCredits = safeGameInt(reward?["skipCredits"]?.doubleValue, default: 20, min: 0)
        market = (obj["market"]?.arrayValue ?? []).enumerated().compactMap { idx, val in
            val.objectValue.map { GameMarketItemInfo($0, index: idx) }
        }
        espresso = obj["espresso"]?.boolValue ?? false
        if let f = obj["fight"]?.objectValue {
            fightRemaining = safeGameInt(f["remaining"]?.doubleValue, min: 0)
            fightTotal = safeGameInt(f["total"]?.doubleValue, default: 1, min: 1)
            fightDeadline = f["deadline"]?.doubleValue
        } else {
            fightRemaining = nil
            fightTotal = nil
            fightDeadline = nil
        }
        if let b = obj["boss"]?.objectValue {
            boss = GameTarget(b, name: b["name"]?.stringValue ?? "429-colossus")
            bossPhase = b["phase"]?.stringValue
            bossEnrageAt = b["enrageAt"]?.doubleValue
        } else {
            boss = nil
            bossPhase = nil
            bossEnrageAt = nil
        }
        result = obj["result"]?.objectValue.map(GameRunResultInfo.init)
        mode = obj["mode"]?.stringValue ?? "classic"
        starter = obj["starter"]?.stringValue
        round = safeGameInt(obj["round"]?.doubleValue, default: leg + 1, min: 1)
        roundsTotal = safeGameInt(obj["roundsTotal"]?.doubleValue, default: 3, min: 1)
        slots = (obj["slots"]?.arrayValue ?? []).map { $0.objectValue.flatMap(GameCardInfo.init) }
        startChips = safeGameInt(obj["startChips"]?.doubleValue, default: 26, rounded: true)
        startMult = obj["startMult"]?.doubleValue ?? 3.0
        chips = safeGameInt(obj["chips"]?.doubleValue, default: 26, rounded: true)
        mult = obj["mult"]?.doubleValue ?? 3.0
        hand = obj["hand"]?.objectValue.flatMap(GameBuildHandInfo.init)
        scoringSteps = obj["scoringSteps"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameScoringStepInfo.init) } ?? []
        kills = safeGameInt(obj["kills"]?.doubleValue, min: 0)
        interestNext = safeGameInt(obj["interestNext"]?.doubleValue, min: 0)
        payday = obj["payday"]?.objectValue.map(GameRunPaydayInfo.init)
        rerollCost = safeGameInt(obj["rerollCost"]?.doubleValue, default: 15, min: 0)
        shopChips = (obj["shopChips"]?.arrayValue ?? []).enumerated().compactMap { idx, val in
            val.objectValue.flatMap { GameRunShopChipInfo($0, index: idx) }
        }
        hasDebt = obj["hasDebt"]?.boolValue ?? false
        peakPower = safeGameInt(obj["peakPower"]?.doubleValue, default: power, min: 0, rounded: true)
    }
}

public struct GameHackathonInfo: Sendable, Equatable {
    public struct EnvEntry: Sendable, Equatable, Identifiable {
        public var id: Int
        public var name: String
        public var unlocked: Bool
    }
    public var envs: [EnvEntry]
    public var runsToday: Int
    public var fullRuns: Int
    public var memory: GamePerkInfo?
    public var memoryCard: GameCardInfo?
    public var run: GameRunInfo?

    init(_ obj: [String: JSONValue]) {
        envs = (obj["envs"]?.arrayValue ?? []).enumerated().compactMap { idx, item in
            guard let o = item.objectValue, let name = o["name"]?.stringValue else { return nil }
            return EnvEntry(id: idx, name: name, unlocked: o["unlocked"]?.boolValue ?? false)
        }
        runsToday = safeGameInt(obj["runsToday"]?.doubleValue, min: 0)
        fullRuns = safeGameInt(obj["fullRuns"]?.doubleValue, default: 3, min: 1)
        memory = obj["memory"]?.objectValue.flatMap(GamePerkInfo.init)
        memoryCard = obj["memoryCard"]?.objectValue.flatMap(GameCardInfo.init)
        run = obj["run"]?.objectValue.map(GameRunInfo.init)
    }
}

/// A reading of the game clock. Every frame carries a new one, so it takes no part in equality:
/// two states that differ only in it are the same state.
@propertyWrapper
public struct GameClockReading: Sendable, Equatable {
    public var wrappedValue: Double

    public init(wrappedValue: Double) {
        self.wrappedValue = wrappedValue
    }

    public static func == (_: Self, _: Self) -> Bool { true }
}

/// Player-customized 16x22 pixel-art hero avatar received from the game service.
public struct GameHeroAvatar: Sendable, Equatable, Hashable {
    public var v: Int
    public var w: Int
    public var h: Int
    public var palette: [String]
    public var pixels: String

    public init(v: Int = 1, w: Int = 16, h: Int = 22, palette: [String], pixels: String) {
        self.v = v
        self.w = w
        self.h = h
        self.palette = palette
        self.pixels = pixels
    }

    init?(_ obj: [String: JSONValue]) {
        let v = safeGameInt(obj["v"]?.doubleValue)
        let w = safeGameInt(obj["w"]?.doubleValue)
        let h = safeGameInt(obj["h"]?.doubleValue)
        guard v == 1, w == 16, h == 22,
              let rawPal = obj["palette"]?.arrayValue,
              !rawPal.isEmpty, rawPal.count <= 16,
              let pixels = obj["pixels"]?.stringValue,
              pixels.count == w * h
        else { return nil }
        let palette = rawPal.compactMap(\.stringValue)
        guard palette.count == rawPal.count else { return nil }
        self.v = v
        self.w = w
        self.h = h
        self.palette = palette
        self.pixels = pixels
    }
}

/// The last tuning attempt the server rolled, so a client can show its result once.
public struct GameTuningLastRollInfo: Sendable, Equatable {
    public var rollNo: Int
    /// Epoch ms.
    public var at: Double
    public var fromLevel: Int
    public var fromStars: Int
    /// The level after the roll.
    public var level: Int
    /// The lit stars after the roll.
    public var stars: Int
    public var success: Bool
    public var usedSnapshot: Bool
    /// Pity made the attempt certain.
    public var guaranteed: Bool

    init?(_ obj: [String: JSONValue]) {
        guard let rawNo = obj["rollNo"]?.doubleValue, rawNo.isFinite else { return nil }
        rollNo = safeGameInt(rawNo, min: 0)
        let rawAt = obj["at"]?.doubleValue ?? 0
        at = rawAt.isFinite ? rawAt : 0
        fromLevel = safeGameInt(obj["fromLevel"]?.doubleValue, min: 0, max: 100)
        fromStars = safeGameInt(obj["fromStars"]?.doubleValue, min: 0, max: 9)
        level = safeGameInt(obj["level"]?.doubleValue, default: fromLevel, min: 0, max: 100)
        stars = safeGameInt(obj["stars"]?.doubleValue, min: 0, max: 9)
        success = obj["success"]?.boolValue ?? false
        usedSnapshot = obj["usedSnapshot"]?.boolValue ?? false
        guaranteed = obj["guaranteed"]?.boolValue ?? false
    }
}

/// The next Todo clear of the day that pays extra sparks and a snapshot.
public struct GameTuningMilestoneInfo: Sendable, Equatable {
    /// The day's counted clear that reaches it (5th, 12th or 20th).
    public var clears: Int
    public var sparks: Int
    public var snapshots: Int

    init?(_ obj: [String: JSONValue]) {
        guard let rawClears = obj["clears"]?.doubleValue, rawClears.isFinite else { return nil }
        clears = safeGameInt(rawClears, min: 1)
        sparks = safeGameInt(obj["sparks"]?.doubleValue, min: 0)
        snapshots = safeGameInt(obj["snapshots"]?.doubleValue, min: 0)
    }
}

/// Weapon tuning: one account-wide level from +0 to +20, fed by Todo clears and boss wins, that
/// mostly unlocks looks and lifts power by at most x1.60.
public struct GameTuningInfo: Sendable, Equatable {
    public var level: Int
    public var maxLevel: Int
    /// Lit stars at this level; 0 when `starsRequired` is 0.
    public var stars: Int
    /// 3 at +15 to +19, else 0.
    public var starsRequired: Int
    public var sparks: Int
    public var snapshots: Int
    /// Sparks for the next attempt; 0 at max.
    public var cost: Int
    /// Success percent of the next attempt without a snapshot; 100 when guaranteed.
    public var rate: Int
    /// Equals `rate` when a snapshot cannot help.
    public var rateWithSnapshot: Int
    /// A snapshot would raise the next attempt's rate, whether or not one is held.
    public var snapshotUsable: Bool
    public var pity: Int
    public var pityTarget: Int
    /// Power multiplier now, stars included.
    public var multiplier: Double
    /// After the next success (a star or a level); equals `multiplier` at max.
    public var nextMultiplier: Double
    public var maxMultiplier: Double
    /// Counted Todo clears today (the same count as `todoRewardsToday`).
    public var todayClears: Int
    /// Sparks from Todo today.
    public var todaySparks: Int
    public var nextMilestone: GameTuningMilestoneInfo?
    public var lastRoll: GameTuningLastRollInfo?

    public var maxed: Bool { level >= maxLevel }
    /// Pity is full, so the next attempt succeeds.
    public var guaranteed: Bool { !maxed && pity >= pityTarget }

    init?(_ obj: [String: JSONValue]) {
        guard let rawLevel = obj["level"]?.doubleValue, rawLevel.isFinite else { return nil }
        maxLevel = safeGameInt(obj["maxLevel"]?.doubleValue, default: 20, min: 1, max: 100)
        level = safeGameInt(rawLevel, min: 0, max: maxLevel)
        starsRequired = safeGameInt(obj["starsRequired"]?.doubleValue, min: 0, max: 9)
        stars = safeGameInt(obj["stars"]?.doubleValue, min: 0, max: starsRequired)
        sparks = safeGameInt(obj["sparks"]?.doubleValue, min: 0)
        snapshots = safeGameInt(obj["snapshots"]?.doubleValue, min: 0)
        cost = safeGameInt(obj["cost"]?.doubleValue, min: 0)
        rate = safeGameInt(obj["rate"]?.doubleValue, min: 0, max: 100, rounded: true)
        rateWithSnapshot = safeGameInt(obj["rateWithSnapshot"]?.doubleValue, default: rate, min: 0, max: 100, rounded: true)
        snapshotUsable = obj["snapshotUsable"]?.boolValue ?? false
        pity = safeGameInt(obj["pity"]?.doubleValue, min: 0)
        pityTarget = safeGameInt(obj["pityTarget"]?.doubleValue, default: 1, min: 1)
        let rawMult = obj["multiplier"]?.doubleValue ?? 1.0
        multiplier = rawMult.isFinite && rawMult >= 1.0 ? rawMult : 1.0
        let rawNext = obj["nextMultiplier"]?.doubleValue ?? multiplier
        nextMultiplier = rawNext.isFinite && rawNext >= multiplier ? rawNext : multiplier
        let rawMax = obj["maxMultiplier"]?.doubleValue ?? 1.6
        maxMultiplier = rawMax.isFinite && rawMax >= nextMultiplier ? rawMax : Swift.max(1.6, nextMultiplier)
        todayClears = safeGameInt(obj["todayClears"]?.doubleValue, min: 0)
        todaySparks = safeGameInt(obj["todaySparks"]?.doubleValue, min: 0)
        nextMilestone = obj["nextMilestone"]?.objectValue.flatMap(GameTuningMilestoneInfo.init)
        lastRoll = obj["lastRoll"]?.objectValue.flatMap(GameTuningLastRollInfo.init)
    }
}

/// Zero-stat cosmetic unlocks earned by completing full multi-step Todo plans.
public struct GameCosmeticsInfo: Sendable, Equatable {
    public var plansCompleted: Int
    public var attackVfx: String
    public var unlockedAttackVfx: [String]

    public init(plansCompleted: Int = 0, attackVfx: String = "default", unlockedAttackVfx: [String] = ["default"]) {
        self.plansCompleted = plansCompleted
        self.attackVfx = attackVfx
        self.unlockedAttackVfx = unlockedAttackVfx.isEmpty ? ["default"] : unlockedAttackVfx
    }

    init(_ obj: [String: JSONValue]) {
        plansCompleted = safeGameInt(obj["plansCompleted"]?.doubleValue, min: 0)
        attackVfx = obj["attackVfx"]?.stringValue ?? "default"
        let list = obj["unlockedAttackVfx"]?.arrayValue?.compactMap(\.stringValue) ?? []
        unlockedAttackVfx = list.isEmpty ? ["default"] : list
    }
}

/// The game state the app draws and acts upon.
public struct GameStateInfo: Sendable, Equatable {
    public var revision: Int
    @GameClockReading public var serverNow: Double = 0
    public var heroName: String
    /// 4-digit BattleTag discriminator (e.g. "4821").
    public var heroTag: String?
    /// True once character registration is complete; false blocks battle surfaces until registered.
    public var heroRegistered: Bool
    /// Player's custom 16x22 pixel hero sprite, or nil to use the default hero sprite.
    public var heroAvatar: GameHeroAvatar?
    public var heroDisplayTag: String {
        if let tag = heroTag, !tag.isEmpty { return "\(heroName)#\(tag)" }
        return heroName
    }
    public var version: String
    public var level: Int
    public var xp: Int
    public var xpNext: Int
    public var compute: Int
    /// `active`, `inactive` or `offline`.
    public var accountState: String
    public var online: Bool
    public var basePower: Int
    public var proficiencyBonus: Double
    public var cardsBonus: Double
    public var synergyBonus: Double
    public var synergyMode: String
    public var agentsBonus: Double
    public var totalPower: Int
    public var power: Int
    public var startChips: Int
    public var startMult: Double
    public var chips: Int
    public var mult: Double
    public var codexMultiplier: Double
    public var relicMultiplier: Double
    /// Tuning's share of the total, applied next to the relic and codex multipliers.
    public var tuningMultiplier: Double
    public var buildHand: GameBuildHandInfo?
    public var scoringSteps: [GameScoringStepInfo]
    public var mainWeapon: String?
    public var slotCount: Int
    public var slots: [GameCardInfo?]
    public var cards: [GameCardInfo]
    public var materials: [String: Int]
    public var weapons: [GameWeaponInfo]
    public var chapter: Int
    public var stage: Int
    public var kills: Int
    public var killsNeeded: Int
    public var stageRequired: Int
    public var bossRequired: Int
    public var stuck: Bool
    public var stageTimeoutHpPct: Int?
    public var bossReady: Bool
    public var bossDefeated: Bool
    public var perks: [GamePerkInfo]
    public var sets: [GameSetInfo]
    public var offers: [GameOfferInfo]
    public var pendingOffers: Int { offers.count }
    public var perkCount: Int { perks.count }
    public var policyKind: String
    public var policyValue: String?
    public var monster: GameTarget?
    public var boss: GameTarget?
    public var bossPhase: String?
    public var bossStartedAt: Double?
    public var bossEnrageAt: Double?
    public var ult: Int
    public var ultMax: Int
    public var ultManual: Bool
    public var lastBoss: GameBossResultInfo?
    public var hackathon: GameHackathonInfo
    /// A Hackathon run's status, when one is open.
    public var runStatus: String? { hackathon.run?.status }
    /// Active target inside a Hackathon fight, so joining mid-fight still draws it.
    public var runTarget: GameTarget?
    public var todoRewardsToday: Int
    public var todoCap: Int
    public var todoCrate: GameTodoCrateInfo
    public var vault: GameIdleVaultInfo
    public var shop: GameMainShopInfo
    public var packShop: GamePackShopInfo
    public var codex: GameCodexInfo
    public var bounties: [GameDailyBountyInfo]
    public var craftRandomCost: Int
    public var craftTargetedCost: Int
    public var patchEditionCost: Int
    public var patchRebaseCost: Int
    public var patchUpgradeCost: Int
    public var mergeComputePerTier: Int
    public var mergeMaterialPerTier: Int
    public var mergeMaxTier: Int
    public var titles: [String]
    public var cosmetics: GameCosmeticsInfo
    /// Nil from a game service that does not tune yet.
    public var tuning: GameTuningInfo?
    public var pendingReport: GameReportInfo

    init?(_ obj: [String: JSONValue]) {
        guard let hero = obj["hero"]?.objectValue else { return nil }
        revision = safeGameInt(obj["revision"]?.doubleValue, min: 0)
        serverNow = obj["serverNow"]?.doubleValue ?? 0
        heroName = hero["name"]?.stringValue ?? "Vibe Coder"
        heroTag = hero["tag"]?.stringValue
        heroRegistered = hero["registered"]?.boolValue ?? true
        heroAvatar = hero["avatar"]?.objectValue.flatMap(GameHeroAvatar.init)
        version = hero["version"]?.stringValue ?? "v0.1"
        level = safeGameInt(hero["level"]?.doubleValue, default: 1, min: 1)
        xp = safeGameInt(hero["xp"]?.doubleValue, min: 0)
        xpNext = safeGameInt(hero["xpNext"]?.doubleValue, default: 1, min: 1)
        compute = safeGameInt(hero["compute"]?.doubleValue, min: 0)
        let acc = obj["account"]?.objectValue ?? [:]
        accountState = acc["state"]?.stringValue ?? "offline"
        online = acc["online"]?.boolValue ?? false

        let p = obj["power"]?.objectValue ?? [:]
        basePower = safeGameInt(p["base"]?.doubleValue, default: 100, min: 1, rounded: true)
        proficiencyBonus = p["proficiency"]?.doubleValue ?? 0
        cardsBonus = p["cards"]?.doubleValue ?? 0
        synergyBonus = p["variety"]?.doubleValue ?? 0
        synergyMode = p["synergyMode"]?.stringValue ?? "none"
        agentsBonus = p["agents"]?.doubleValue ?? 0
        totalPower = safeGameInt(p["total"]?.doubleValue, default: 100, min: 1, rounded: true)
        power = safeGameInt(p["effective"]?.doubleValue, default: totalPower, min: 0, rounded: true)
        let defaultChips = max(1, totalPower / 4)
        startChips = safeGameInt(p["startChips"]?.doubleValue, default: defaultChips, min: 0, rounded: true)
        startMult = p["startMult"]?.doubleValue ?? 4.0
        chips = safeGameInt(p["chips"]?.doubleValue, default: defaultChips, min: 0, rounded: true)
        mult = p["mult"]?.doubleValue ?? 4.0
        let rawCodexMult = p["codexMultiplier"]?.doubleValue ?? 1.0
        codexMultiplier = rawCodexMult.isFinite && rawCodexMult >= 1.0 ? rawCodexMult : 1.0
        let rawRelicMult = p["relicMultiplier"]?.doubleValue ?? 1.0
        relicMultiplier = rawRelicMult.isFinite && rawRelicMult >= 1.0 ? rawRelicMult : 1.0
        let rawTuningMult = p["tuningMultiplier"]?.doubleValue ?? 1.0
        tuningMultiplier = rawTuningMult.isFinite && rawTuningMult >= 1.0 ? rawTuningMult : 1.0
        buildHand = p["hand"]?.objectValue.flatMap(GameBuildHandInfo.init)
        scoringSteps = p["steps"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameScoringStepInfo.init) } ?? []

        mainWeapon = obj["main"]?.stringValue
        slotCount = safeGameInt(obj["slotCount"]?.doubleValue, default: 1, min: 1, max: 8)
        slots = (obj["slots"]?.arrayValue ?? []).map { $0.objectValue.flatMap(GameCardInfo.init) }
        cards = obj["cards"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameCardInfo.init) } ?? []
        var mats: [String: Int] = [:]
        for (k, v) in obj["materials"]?.objectValue ?? [:] {
            mats[k] = safeGameInt(v.doubleValue, min: 0)
        }
        materials = mats
        weapons = obj["weapons"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameWeaponInfo.init) } ?? []

        let stageObj = obj["stage"]?.objectValue ?? [:]
        chapter = safeGameInt(stageObj["chapter"]?.doubleValue, default: 1, min: 1)
        stage = safeGameInt(stageObj["stage"]?.doubleValue, default: 1, min: 1)
        kills = safeGameInt(stageObj["kills"]?.doubleValue, min: 0)
        killsNeeded = safeGameInt(stageObj["killsNeeded"]?.doubleValue, default: 20, min: 1)
        stageRequired = safeGameInt(stageObj["required"]?.doubleValue, default: 100, min: 1, rounded: true)
        bossRequired = safeGameInt(stageObj["bossRequired"]?.doubleValue, default: stageRequired, min: 1, rounded: true)
        stuck = stageObj["stuck"]?.boolValue ?? false
        if let rawTimeoutPct = stageObj["timeoutHpPct"]?.doubleValue, rawTimeoutPct.isFinite, rawTimeoutPct > 0 {
            stageTimeoutHpPct = safeGameInt(rawTimeoutPct, default: 1, min: 1, max: 100, rounded: true)
        } else {
            stageTimeoutHpPct = nil
        }
        bossReady = stageObj["bossReady"]?.boolValue ?? false
        bossDefeated = stageObj["bossDefeated"]?.boolValue ?? false

        perks = obj["perks"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GamePerkInfo.init) } ?? []
        sets = obj["sets"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameSetInfo.init) } ?? []
        offers = obj["offers"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameOfferInfo.init) } ?? []
        let pol = obj["policy"]?.objectValue ?? [:]
        policyKind = pol["kind"]?.stringValue ?? "recommended"
        policyValue = pol["value"]?.stringValue

        let battle = obj["battle"]?.objectValue ?? [:]
        monster = battle["monster"]?.objectValue.map { GameTarget($0) }
        if let b = battle["boss"]?.objectValue {
            boss = GameTarget(b, name: b["name"]?.stringValue ?? "merge-conflict-hydra")
            bossPhase = b["phase"]?.stringValue
            bossStartedAt = b["startedAt"]?.doubleValue
            bossEnrageAt = b["enrageAt"]?.doubleValue
        } else {
            boss = nil
            bossPhase = nil
            bossStartedAt = nil
            bossEnrageAt = nil
        }
        ult = safeGameInt(battle["ult"]?.doubleValue, min: 0)
        ultMax = safeGameInt(battle["ultMax"]?.doubleValue, default: 20, min: 1)
        ultManual = battle["ultManual"]?.boolValue ?? false
        lastBoss = obj["lastBoss"]?.objectValue.map(GameBossResultInfo.init)

        hackathon = GameHackathonInfo(obj["hackathon"]?.objectValue ?? [:])
        if let run = hackathon.run {
            if let rb = run.boss {
                runTarget = rb
            } else if let rem = run.fightRemaining, let tot = run.fightTotal, run.status == "fighting" {
                let elite = run.node == "elite"
                runTarget = GameTarget(name: elite ? "flaky-test" : "null-pointer", hp: max(1, rem), maxHp: max(1, tot), elite: elite)
            } else {
                runTarget = nil
            }
        } else {
            runTarget = nil
        }

        let today = obj["today"]?.objectValue ?? [:]
        todoRewardsToday = safeGameInt(today["todoRewards"]?.doubleValue, min: 0)
        todoCap = safeGameInt(today["todoCap"]?.doubleValue, default: 20, min: 1)
        todoCrate = obj["todoCrate"]?.objectValue.map(GameTodoCrateInfo.init) ?? GameTodoCrateInfo()
        vault = obj["vault"]?.objectValue.map(GameIdleVaultInfo.init) ?? GameIdleVaultInfo()
        shop = obj["shop"]?.objectValue.map(GameMainShopInfo.init) ?? GameMainShopInfo()
        packShop = obj["packShop"]?.objectValue.map(GamePackShopInfo.init) ?? GamePackShopInfo()
        codex = obj["codex"]?.objectValue.map(GameCodexInfo.init) ?? GameCodexInfo()
        bounties = obj["bounties"]?.arrayValue?.compactMap { $0.objectValue.flatMap(GameDailyBountyInfo.init) } ?? []
        let craft = obj["craftCost"]?.objectValue ?? [:]
        craftRandomCost = safeGameInt(craft["random"]?.doubleValue, default: 120, min: 0)
        craftTargetedCost = safeGameInt(craft["targeted"]?.doubleValue, default: 180, min: 0)
        let patch = obj["patchCost"]?.objectValue ?? [:]
        patchEditionCost = safeGameInt(patch["edition"]?.doubleValue, default: 80, min: 0)
        patchRebaseCost = safeGameInt(patch["rebase"]?.doubleValue, default: 55, min: 0)
        patchUpgradeCost = safeGameInt(patch["upgrade"]?.doubleValue, default: 160, min: 0)
        let merge = obj["mergeCost"]?.objectValue ?? [:]
        mergeComputePerTier = safeGameInt(merge["computePerTier"]?.doubleValue, default: 20, min: 0)
        mergeMaterialPerTier = safeGameInt(merge["materialPerTier"]?.doubleValue, default: 0, min: 0)
        mergeMaxTier = safeGameInt(merge["maxTier"]?.doubleValue, default: 4, min: 2, max: 99)
        titles = obj["titles"]?.arrayValue?.compactMap(\.stringValue) ?? []
        cosmetics = obj["cosmetics"]?.objectValue.map(GameCosmeticsInfo.init) ?? GameCosmeticsInfo()
        tuning = obj["tuning"]?.objectValue.flatMap(GameTuningInfo.init)
        pendingReport = GameReportInfo(obj["pendingReport"]?.objectValue ?? [:])
    }
}

public struct GameTarget: Sendable, Equatable {
    public var name: String
    public var hp: Int
    public var maxHp: Int
    public var elite: Bool
    public var push: Bool
    public var startedAt: Double?
    public var deadline: Double?

    public init(
        name: String,
        hp: Int,
        maxHp: Int,
        elite: Bool,
        push: Bool = true,
        startedAt: Double? = nil,
        deadline: Double? = nil
    ) {
        self.name = name
        self.hp = hp
        self.maxHp = max(1, maxHp)
        self.elite = elite
        self.push = push
        self.startedAt = startedAt
        self.deadline = deadline
    }

    init(_ obj: [String: JSONValue], name: String? = nil) {
        self.name = obj["name"]?.stringValue ?? name ?? ""
        hp = safeGameInt(obj["hp"]?.doubleValue, min: 0, rounded: true)
        maxHp = safeGameInt(obj["maxHp"]?.doubleValue, default: 1, min: 1, rounded: true)
        elite = obj["elite"]?.boolValue ?? (name != nil)
        push = obj["push"]?.boolValue ?? true
        startedAt = safeGamePositiveDouble(obj["startedAt"]?.doubleValue)
        deadline = safeGamePositiveDouble(obj["deadline"]?.doubleValue)
    }
}

/// One thing that happened in a battle, at its game time.
public struct GameBattleEvent: Sendable, Equatable {
    public var at: Double
    public var kind: String
    public var damage: Int?
    public var crit: Bool
    public var perfect: Bool
    public var hp: Int?
    public var maxHp: Int?
    public var monster: String?
    public var elite: Bool
    public var push: Bool?
    public var startedAt: Double?
    public var deadline: Double?
    /// `main` or `run` (a Hackathon run).
    public var lane: String
    public var ult: Int?
    public var text: String?
    public var bossResult: GameBossResultInfo?

    init?(_ value: JSONValue) {
        guard let obj = value.objectValue, let kind = obj["kind"]?.stringValue,
              let at = obj["at"]?.doubleValue else { return nil }
        self.at = at
        self.kind = kind
        damage = safeGameOptionalInt(obj["damage"]?.doubleValue, min: 0, rounded: true)
        crit = obj["crit"]?.boolValue ?? false
        perfect = obj["perfect"]?.boolValue ?? false
        hp = safeGameOptionalInt(obj["hp"]?.doubleValue, min: 0, rounded: true)
        maxHp = safeGameOptionalInt(obj["maxHp"]?.doubleValue, min: 1, rounded: true)
        monster = obj["monster"]?.stringValue
        elite = obj["elite"]?.boolValue ?? false
        push = obj["push"]?.boolValue
        startedAt = safeGamePositiveDouble(obj["startedAt"]?.doubleValue)
        deadline = safeGamePositiveDouble(obj["deadline"]?.doubleValue)
        lane = obj["lane"]?.stringValue ?? "main"
        ult = safeGameOptionalInt(obj["ult"]?.doubleValue, min: 0)
        text = obj["text"]?.stringValue
        bossResult = obj["result"]?.objectValue.map(GameBossResultInfo.init)
    }
}

public struct GameCommandOutcome: Sendable, Equatable {
    public var ok: Bool
    public var error: String?
    public var note: String?
    public var state: GameStateInfo?
    public var report: GameReportInfo?

    public init(_ value: JSONValue) {
        let obj = value.objectValue ?? [:]
        ok = obj["ok"]?.boolValue ?? false
        error = obj["error"]?.stringValue
        note = obj["note"]?.stringValue
        state = obj["state"]?.objectValue.flatMap(GameStateInfo.init)
        report = obj["report"]?.objectValue.map(GameReportInfo.init)
    }
}

public enum GameFrame: Sendable, Equatable {
    case state(GameStateInfo)
    case battle([GameBattleEvent])
    case notice(key: String, text: String)
    case other(type: String)
}

extension HostEvent {
    static func gameEvent(type: String, _ obj: [String: JSONValue]) -> HostEvent {
        if type == "game.status" {
            return .gameStatus(GameLinkStatusInfo(obj["status"]?.objectValue ?? [:]))
        }
        guard let frame = obj["frame"]?.objectValue, let frameType = frame["type"]?.stringValue else {
            return .unknown(type: type)
        }
        switch frameType {
        case "state", "hello":
            if let state = frame["state"]?.objectValue.flatMap(GameStateInfo.init) {
                return .gameFrame(.state(state))
            }
        case "battle":
            let events = frame["events"]?.arrayValue?.compactMap(GameBattleEvent.init) ?? []
            return .gameFrame(.battle(events))
        case "notice":
            return .gameFrame(.notice(
                key: frame["key"]?.stringValue ?? "",
                text: frame["text"]?.stringValue ?? ""
            ))
        default:
            break
        }
        return .gameFrame(.other(type: frameType))
    }

    /// Decodes the answer to `game.subscribe`.
    public static func gameSubscription(_ value: JSONValue) -> (GameLinkStatusInfo, GameStateInfo?) {
        let obj = value.objectValue ?? [:]
        let status = GameLinkStatusInfo(obj["status"]?.objectValue ?? [:])
        let state = obj["state"]?.objectValue.flatMap(GameStateInfo.init)
        return (status, state)
    }
}
