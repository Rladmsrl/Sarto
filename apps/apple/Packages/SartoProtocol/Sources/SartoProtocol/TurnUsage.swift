import Foundation

/// One model's tokens and cost in a turn, as `src/shared/turn-usage.ts` defines it.
public struct TurnModelUsage: Codable, Sendable, Equatable, Hashable {
    /// Normalized as the usage database names it; empty when unknown.
    public var model: String
    /// Input tokens neither read from nor written to the prompt cache.
    public var input: Double
    public var output: Double
    /// Only where the agent reports reasoning apart from output.
    public var reasoning: Double?
    public var cacheRead: Double
    public var cacheWrite: Double
    /// In dollars at API prices; nil when the model has no price.
    public var costUsd: Double?

    public init(
        model: String,
        input: Double,
        output: Double,
        reasoning: Double? = nil,
        cacheRead: Double,
        cacheWrite: Double,
        costUsd: Double?
    ) {
        self.model = model
        self.input = input
        self.output = output
        self.reasoning = reasoning
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.costUsd = costUsd
    }

    enum CodingKeys: String, CodingKey {
        case model, input, output, reasoning, cacheRead, cacheWrite, costUsd
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        model = try c.decode(String.self, forKey: .model)
        input = try Self.count(c, .input)
        output = try Self.count(c, .output)
        reasoning = try c.decodeIfPresent(Double.self, forKey: .reasoning).map { try Self.checked($0, .reasoning, c) }
        cacheRead = try Self.count(c, .cacheRead)
        cacheWrite = try Self.count(c, .cacheWrite)
        costUsd = try c.decodeIfPresent(Double.self, forKey: .costUsd).map { try Self.checked($0, .costUsd, c) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(model, forKey: .model)
        try c.encode(input, forKey: .input)
        try c.encode(output, forKey: .output)
        try c.encodeIfPresent(reasoning, forKey: .reasoning)
        try c.encode(cacheRead, forKey: .cacheRead)
        try c.encode(cacheWrite, forKey: .cacheWrite)
        // The daemon's validator takes null, never a missing cost.
        try c.encode(costUsd, forKey: .costUsd)
    }

    /// Every token the model used, reasoning reported apart included.
    public var totalTokens: Double { input + output + (reasoning ?? 0) + cacheRead + cacheWrite }

    /// Input with the cache's reads and writes.
    public var totalInput: Double { input + cacheRead + cacheWrite }

    /// The share of input read from the prompt cache; nil without input.
    public var cacheHitRate: Double? { totalInput > 0 ? cacheRead / totalInput : nil }

    private static func count(_ c: KeyedDecodingContainer<CodingKeys>, _ key: CodingKeys) throws -> Double {
        try checked(try c.decode(Double.self, forKey: key), key, c)
    }

    /// Matches JS `Number.MAX_SAFE_INTEGER` so counts stay exact and never trap on integer conversion.
    private static let maxSafeCount: Double = 9_007_199_254_740_991

    private static func checked(_ value: Double, _ key: CodingKeys, _ c: KeyedDecodingContainer<CodingKeys>) throws -> Double {
        guard value.isFinite, value >= 0, value <= maxSafeCount else {
            throw DecodingError.dataCorruptedError(forKey: key, in: c, debugDescription: "Not a count")
        }
        return value
    }
}

/// A turn's tokens and cost by model, on its `turn_end` entry.
public struct TurnUsage: Codable, Sendable, Equatable, Hashable {
    /// One per model the turn used, the costliest first; never empty.
    public var models: [TurnModelUsage]
    /// The priced models' sum; nil when none has a price.
    public var costUsd: Double?
    /// Some models were priced and at least one was not, so `costUsd` leaves it out.
    public var partialCost: Bool
    /// Whether the turn ran on a subscription, making the cost an estimate; nil when unknown.
    public var subscription: Bool?
    /// The day of the price list the costs come from, as YYYY-MM-DD.
    public var pricesAsOf: String?

    public init(
        models: [TurnModelUsage],
        costUsd: Double?,
        partialCost: Bool = false,
        subscription: Bool? = nil,
        pricesAsOf: String? = nil
    ) {
        self.models = models
        self.costUsd = costUsd
        self.partialCost = partialCost
        self.subscription = subscription
        self.pricesAsOf = pricesAsOf
    }

    enum CodingKeys: String, CodingKey {
        case models, costUsd, partialCost, subscription, pricesAsOf
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        models = try c.decode([TurnModelUsage].self, forKey: .models)
        guard !models.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .models, in: c, debugDescription: "No models")
        }
        costUsd = try c.decodeIfPresent(Double.self, forKey: .costUsd)
        if let costUsd, !costUsd.isFinite || costUsd < 0 {
            throw DecodingError.dataCorruptedError(forKey: .costUsd, in: c, debugDescription: "Not a cost")
        }
        partialCost = try c.decodeIfPresent(Bool.self, forKey: .partialCost) ?? false
        subscription = try c.decodeIfPresent(Bool.self, forKey: .subscription)
        pricesAsOf = try c.decodeIfPresent(String.self, forKey: .pricesAsOf)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(models, forKey: .models)
        try c.encode(costUsd, forKey: .costUsd)
        if partialCost { try c.encode(true, forKey: .partialCost) }
        try c.encodeIfPresent(subscription, forKey: .subscription)
        try c.encodeIfPresent(pricesAsOf, forKey: .pricesAsOf)
    }

    /// Every token of every model in the turn.
    public var totalTokens: Double { models.reduce(0) { $0 + $1.totalTokens } }

    /// The share of all the turn's input read from the prompt cache; nil without input.
    public var cacheHitRate: Double? {
        let input = models.reduce(0) { $0 + $1.totalInput }
        let read = models.reduce(0) { $0 + $1.cacheRead }
        return input > 0 ? read / input : nil
    }
}
