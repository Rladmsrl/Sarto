import SartoProtocol
import PrismDesign
import SwiftUI

/// A turn's usage formatted once when the timeline is built, so scrolling formats nothing.
public struct TurnUsageDisplay: Sendable, Equatable {
    public struct Model: Sendable, Equatable, Identifiable {
        public let id: Int
        /// Empty when the agent named no model.
        public let name: String
        public let cost: String?
        public let exactCost: String?
        public let input: String
        public let output: String
        public let reasoning: String?
        public let cacheRead: String
        public let cacheWrite: String
        public let hitRate: String?
    }

    /// The compact cost, with `~` for an estimate on a subscription; nil when no model is priced.
    public let cost: String?
    public let exactCost: String?
    public let totalTokens: String
    public let exactTotalTokens: String
    public let hitRate: String?
    public let models: [Model]
    /// The cost is at API prices for a turn on a subscription, not a charge.
    public let isEstimate: Bool
    public let partialCost: Bool

    /// Nil for a turn that used no tokens, which shows nothing.
    public init?(_ usage: TurnUsage) {
        let total = usage.totalTokens
        guard !usage.models.isEmpty, total > 0 else { return nil }
        let estimate = usage.subscription == true
        isEstimate = estimate
        partialCost = usage.partialCost && usage.costUsd != nil
        cost = usage.costUsd.map { Self.compactCost($0, estimate: estimate) }
        exactCost = usage.costUsd.map { Self.exactCost($0, estimate: estimate) }
        totalTokens = PrismTelemetryFormat.compactTokens(total)
        exactTotalTokens = Self.exactCount(total)
        hitRate = usage.cacheHitRate.map(Self.percent)
        models = usage.models.enumerated().map { index, model in
            Model(
                id: index,
                name: model.model,
                cost: model.costUsd.map { Self.compactCost($0, estimate: estimate) },
                exactCost: model.costUsd.map { Self.exactCost($0, estimate: estimate) },
                input: PrismTelemetryFormat.compactTokens(model.input),
                output: PrismTelemetryFormat.compactTokens(model.output),
                reasoning: (model.reasoning ?? 0) > 0 ? PrismTelemetryFormat.compactTokens(model.reasoning ?? 0) : nil,
                cacheRead: PrismTelemetryFormat.compactTokens(model.cacheRead),
                cacheWrite: PrismTelemetryFormat.compactTokens(model.cacheWrite),
                hitRate: model.cacheHitRate.map(Self.percent)
            )
        }
    }

    /// Enough digits that a turn under a cent never reads as "$0.00".
    static func compactCost(_ amount: Double, estimate: Bool) -> String {
        let text: String
        if amount <= 0 {
            text = "$0.00"
        } else if amount < 0.0001 {
            text = "<$0.0001"
        } else if amount < 0.01 {
            text = "$" + trimmed(amount, digits: 4)
        } else if amount < 1 {
            text = "$" + trimmed(amount, digits: 3)
        } else if amount < 100 {
            text = String(format: "$%.2f", amount)
        } else {
            text = String(format: "$%.0f", amount)
        }
        return estimate ? "~" + text : text
    }

    static func exactCost(_ amount: Double, estimate: Bool) -> String {
        let text: String
        if amount <= 0 {
            text = "$0.00"
        } else if amount < 0.00001 {
            text = "<$0.00001"
        } else if amount < 1 {
            text = "$" + trimmed(amount, digits: 5)
        } else {
            text = String(format: "$%.2f", amount)
        }
        return estimate ? "~" + text : text
    }

    /// `amount` with up to `digits` decimals, keeping at least two.
    private static func trimmed(_ amount: Double, digits: Int) -> String {
        var text = String(format: "%.\(digits)f", amount)
        while text.hasSuffix("0"), let dot = text.firstIndex(of: "."), text.distance(from: dot, to: text.endIndex) > 3 {
            text.removeLast()
        }
        return text
    }

    private static func exactCount(_ value: Double) -> String {
        value.rounded().formatted(.number.precision(.fractionLength(0)).grouping(.automatic))
    }

    private static func percent(_ rate: Double) -> String {
        String(format: "%.0f%%", rate * 100)
    }
}

/// The cost, or the tokens of a turn no price covers, under a reply; a click shows its models.
struct TurnUsageButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let usage: TurnUsageDisplay
    @State private var isHovered = false
    @State private var isPresented = false

    private var label: String {
        usage.cost ?? l10n.tr("thread.turnUsage.tokensShort", usage.totalTokens)
    }

    private var help: String {
        if let exact = usage.exactCost {
            return usage.isEstimate ? "\(exact) · \(l10n.tr("thread.turnUsage.subscriptionNote"))" : exact
        }
        return "\(usage.exactTotalTokens) · \(l10n.tr("thread.turnUsage.noPrice"))"
    }

    var body: some View {
        Button {
            isPresented.toggle()
        } label: {
            Text(label)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(isHovered || isPresented ? tokens.secondaryForeground : tokens.placeholder)
                .padding(.horizontal, 5)
                .padding(.vertical, 1.5)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rXS)
                        .fill(isHovered || isPresented ? tokens.hoverWash : Color.clear)
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(TurnUsagePressStyle())
        .onHover { hovering in
            withAnimation(PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                isHovered = hovering
            }
        }
        .help(help)
        .accessibilityLabel(l10n.tr("thread.turnUsage.triggerLabel", label))
        .popover(isPresented: $isPresented, arrowEdge: .top) {
            TurnUsagePopover(usage: usage)
                .background(tokens.surface1)
                .presentationBackground(tokens.surface1)
                .environment(\.prismTokens, tokens)
                .environment(\.prismL10n, l10n)
                .preferredColorScheme(tokens.palette.colorScheme)
        }
    }
}

private struct TurnUsagePressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// The turn's totals, then each model's tokens and cost.
private struct TurnUsagePopover: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let usage: TurnUsageDisplay

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(l10n.tr("thread.turnUsage.title"))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                if usage.models.count > 1 {
                    Text(l10n.tr("thread.turnUsage.models", usage.models.count))
                        .font(.system(size: 10.5))
                        .foregroundStyle(tokens.mutedForeground)
                }
                Spacer(minLength: 8)
                Text(usage.cost ?? l10n.tr("thread.turnUsage.noPrice"))
                    .font(.system(size: usage.cost == nil ? 11 : 18, weight: .medium, design: .monospaced))
                    .foregroundStyle(usage.cost == nil ? tokens.mutedForeground : tokens.prismCobalt)
                    .help(usage.exactCost ?? "")
            }

            HStack(spacing: 0) {
                stat(l10n.tr("thread.turnUsage.totalTokens"), usage.totalTokens, help: usage.exactTotalTokens)
                stat(l10n.tr("thread.turnUsage.cacheHit"), usage.hitRate ?? "—", help: nil)
            }

            if usage.models.count > 4 {
                ScrollView {
                    VStack(alignment: .leading, spacing: 11) {
                        ForEach(usage.models) { model in
                            Rectangle().fill(tokens.borderEtched).frame(height: 1)
                            modelSection(model)
                        }
                    }
                }
                .frame(maxHeight: 260)
            } else {
                ForEach(usage.models) { model in
                    Rectangle().fill(tokens.borderEtched).frame(height: 1)
                    modelSection(model)
                }
            }

            if usage.isEstimate && usage.cost != nil {
                note(l10n.tr("thread.turnUsage.subscriptionNote"))
            }
            if usage.partialCost {
                note(l10n.tr("thread.turnUsage.partialCostNote"))
            }
            if usage.cost == nil {
                note(l10n.tr("thread.turnUsage.unpricedNote"))
            }
        }
        .padding(14)
        .frame(width: 300)
    }

    private func stat(_ label: String, _ value: String, help: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.system(size: 10.5))
                .foregroundStyle(tokens.mutedForeground)
            Text(value)
                .font(.system(size: 13, weight: .medium, design: .monospaced))
                .foregroundStyle(tokens.foreground)
                .help(help ?? "")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func modelSection(_ model: TurnUsageDisplay.Model) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(model.name.isEmpty ? l10n.tr("thread.turnUsage.unknownModel") : model.name)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(model.name.isEmpty ? tokens.mutedForeground : tokens.foreground)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 8)
                Text(model.cost ?? l10n.tr("thread.turnUsage.noPrice"))
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(model.cost == nil ? tokens.placeholder : tokens.secondaryForeground)
                    .help(model.exactCost ?? "")
            }
            row(l10n.tr("thread.turnUsage.input"), model.input)
            row(l10n.tr("thread.turnUsage.output"), model.output)
            if let reasoning = model.reasoning {
                row(l10n.tr("thread.turnUsage.reasoning"), reasoning)
            }
            row(l10n.tr("thread.turnUsage.cacheRead"), model.cacheRead)
            row(l10n.tr("thread.turnUsage.cacheWrite"), model.cacheWrite)
            row(l10n.tr("thread.turnUsage.cacheHitRate"), model.hitRate ?? "—")
        }
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack(spacing: 8) {
            Text(label)
                .font(.system(size: 11.5))
                .foregroundStyle(tokens.secondaryForeground)
            Spacer(minLength: 8)
            Text(value)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(tokens.mutedForeground)
        }
    }

    private func note(_ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "info.circle")
                .font(.system(size: 10.5))
            Text(text)
                .font(.system(size: 10.5))
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(tokens.mutedForeground)
    }
}
