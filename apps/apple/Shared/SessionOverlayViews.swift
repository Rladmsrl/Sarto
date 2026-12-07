import SartoProtocol
import PrismDesign
import SwiftUI

// MARK: - 0. Composer Tray

/// The tray behind the composer's top edge: the notices, the session board and the queue sit in it
/// as rows of one piece instead of strips floating over each other.
public struct ComposerTrayChrome: ViewModifier {
    @Environment(\.prismTokens) private var tokens

    public init() {}

    public func body(content: Content) -> some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: tokens.rLG,
            topTrailingRadius: tokens.rLG,
            style: .continuous
        )
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(shape.fill(tokens.palette.isDark ? tokens.surface2.opacity(0.8) : tokens.surface3.opacity(0.82)))
            .clipShape(shape)
            // The stroke runs past the bottom, so the composer's own top edge is the only seam.
            .overlay(shape.strokeBorder(tokens.border, lineWidth: 1).padding(.bottom, -2))
            .clipShape(Rectangle())
            .shadow(color: tokens.borderStrong.opacity(tokens.palette.isDark ? 0.3 : 0.12), radius: 10, y: -2)
            .padding(.horizontal, 10)
    }
}

public extension View {
    func composerTrayChrome() -> some View {
        modifier(ComposerTrayChrome())
    }

    /// A tray row's tint, washing in from its leading edge.
    func composerTrayTint(_ color: Color?) -> some View {
        background {
            if let color {
                LinearGradient(
                    colors: [color, color.opacity(0)],
                    startPoint: .leading,
                    endPoint: UnitPoint(x: 0.72, y: 0.5)
                )
            }
        }
    }

    /// The hairline between two tray rows, drawn by the lower one.
    func composerTrayDivider(_ shown: Bool = true) -> some View {
        modifier(ComposerTrayDividerModifier(shown: shown))
    }
}

private struct ComposerTrayDividerModifier: ViewModifier {
    @Environment(\.prismTokens) private var tokens
    let shown: Bool

    func body(content: Content) -> some View {
        content.overlay(alignment: .top) {
            if shown {
                Rectangle().fill(tokens.borderEtched).frame(height: 1)
            }
        }
    }
}

/// A small capsule action in a tray row.
public struct ComposerTrayButton: View {
    public enum Role { case plain, prominent, destructive }

    @Environment(\.prismTokens) private var tokens
    @State private var isHovered = false

    let title: String
    let icon: String?
    let role: Role
    let action: () -> Void

    public init(_ title: String, icon: String? = nil, role: Role = .plain, action: @escaping () -> Void) {
        self.title = title
        self.icon = icon
        self.role = role
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let icon {
                    Image(systemName: icon)
                        .font(.system(size: 9.5, weight: .semibold))
                }
                Text(title)
                    .font(.system(size: 11, weight: .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, 8)
            .frame(height: 22)
            .background(Capsule().fill(fill))
            .overlay(Capsule().strokeBorder(role == .plain ? (isHovered ? tokens.border : tokens.borderEtched) : Color.clear, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(ComposerTrayPressStyle())
        .onHover { isHovered = $0 }
        .fixedSize()
    }

    private var foreground: Color {
        switch role {
        case .plain: isHovered ? tokens.foreground : tokens.secondaryForeground
        case .prominent: tokens.inverseInk
        case .destructive: tokens.danger
        }
    }

    private var fill: Color {
        switch role {
        case .plain: isHovered ? tokens.activeWash : tokens.hoverWash
        case .prominent: isHovered ? tokens.warning.opacity(0.88) : tokens.warning
        case .destructive: isHovered ? tokens.danger.opacity(0.22) : tokens.dangerSoft
        }
    }
}

struct ComposerTrayPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .opacity(configuration.isPressed ? 0.85 : 1)
    }
}

/// The round chevron that opens and closes a tray row.
public struct ComposerTrayChevron: View {
    @Environment(\.prismTokens) private var tokens
    @State private var isHovered = false

    let isOpen: Bool
    let help: String?
    let action: () -> Void

    public init(isOpen: Bool, help: String? = nil, action: @escaping () -> Void) {
        self.isOpen = isOpen
        self.help = help
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: "chevron.down")
                .font(.system(size: 9.5, weight: .semibold))
                .foregroundStyle(isHovered ? tokens.foreground : tokens.mutedForeground)
                .rotationEffect(.degrees(isOpen ? 180 : 0))
                .frame(width: 22, height: 22)
                .background(Circle().fill(isHovered ? tokens.hoverWash : Color.clear))
                .contentShape(Circle())
        }
        .buttonStyle(ComposerTrayPressStyle())
        .onHover { isHovered = $0 }
        .help(help ?? "")
    }
}

/// The tray's top row: the one notice most in the way, with the rest behind a `+N`.
public struct ComposerTrayStateRow<Actions: View>: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let icon: String
    let tint: Color
    let softTint: Color
    let titleColor: Color
    let title: String
    let detail: String?
    let otherTitles: [String]
    let details: String?
    let actions: Actions

    @State private var showsDetails = false

    public init(
        icon: String,
        tint: Color,
        softTint: Color,
        titleColor: Color? = nil,
        title: String,
        detail: String? = nil,
        otherTitles: [String] = [],
        details: String? = nil,
        @ViewBuilder actions: () -> Actions
    ) {
        self.icon = icon
        self.tint = tint
        self.softTint = softTint
        self.titleColor = titleColor ?? tint
        self.title = title
        self.detail = detail
        self.otherTitles = otherTitles
        self.details = details
        self.actions = actions()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tint)
                    .frame(width: 18, height: 18)
                    .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(softTint))

                Text(title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(titleColor)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(1)
                    .help(title)

                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .help(detail)
                }

                Spacer(minLength: 6)

                if !otherTitles.isEmpty {
                    Text("+\(otherTitles.count)")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(tokens.secondaryForeground)
                        .padding(.horizontal, 7)
                        .frame(height: 18)
                        .background(Capsule().fill(tokens.hoverWash))
                        .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
                        .help(otherTitles.joined(separator: "\n"))
                }

                actions

                if details != nil {
                    ComposerTrayChevron(isOpen: showsDetails, help: l10n.tr("tray.details")) {
                        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                            showsDetails.toggle()
                        }
                    }
                }
            }
            .padding(.leading, 11)
            .padding(.trailing, 8)
            .frame(minHeight: 34)

            if showsDetails, let details {
                Text(details)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(tokens.secondaryForeground)
                    .textSelection(.enabled)
                    .lineLimit(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 9)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(tokens.codeHeaderBackground)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .strokeBorder(tokens.borderEtched, lineWidth: 1)
                    )
                    .padding(.horizontal, 10)
                    .padding(.bottom, 10)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .composerTrayTint(softTint)
    }
}

// MARK: - 1. In-Flight Message Queue Stack (Item 2 — mirrors src/renderer/src/features/session/queue-stack.tsx)

public struct QueueStackView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let items: [QueuedPrompt]
    public let isPaused: Bool
    public let onSendNow: (String) -> Void
    public let onEdit: (QueuedPrompt) -> Void
    public let onRemove: (QueuedPrompt) -> Void
    public let onRemoveAll: (() -> Void)?
    public let onResume: () -> Void
    public let onOpenSession: ((String) -> Void)?
    public let resolveSessionTitle: ((String) -> String?)?

    @State private var isExpanded = false
    @State private var confirmingRemoveAll = false

    /// Rows the open list shows before it scrolls.
    private static let visibleRows = 5
    private static let rowHeight: CGFloat = 30

    public init(
        items: [QueuedPrompt],
        isPaused: Bool,
        onSendNow: @escaping (String) -> Void,
        onEdit: @escaping (QueuedPrompt) -> Void,
        onRemove: @escaping (QueuedPrompt) -> Void,
        onRemoveAll: (() -> Void)? = nil,
        onResume: @escaping () -> Void,
        onOpenSession: ((String) -> Void)? = nil,
        resolveSessionTitle: ((String) -> String?)? = nil
    ) {
        self.items = items
        self.isPaused = isPaused
        self.onSendNow = onSendNow
        self.onEdit = onEdit
        self.onRemove = onRemove
        self.onRemoveAll = onRemoveAll
        self.onResume = onResume
        self.onOpenSession = onOpenSession
        self.resolveSessionTitle = resolveSessionTitle
    }

    public var body: some View {
        let open = isExpanded && items.count > 1
        VStack(alignment: .leading, spacing: 0) {
            header(open: open)
            if open {
                openList
                    .transition(.opacity.combined(with: .move(edge: .top)))
            } else if let first = items.first {
                stackedCard(first)
            }
        }
        .composerTrayTint(isPaused ? tokens.warningSoft : nil)
        .onChange(of: items.count) { _, count in
            if count <= 1 {
                isExpanded = false
                confirmingRemoveAll = false
            }
        }
    }

    private func toggle() {
        guard items.count > 1 else { return }
        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
            isExpanded.toggle()
            confirmingRemoveAll = false
        }
    }

    private func header(open: Bool) -> some View {
        let ink = isPaused ? tokens.prismAmberInk : tokens.foreground
        return HStack(spacing: 8) {
            Image(systemName: isPaused ? "pause.circle.fill" : "text.line.first.and.arrowtriangle.forward")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(isPaused ? tokens.warning : tokens.prismCobalt)
                .frame(width: 18)

            Text(isPaused ? l10n.tr("queue.pausedBanner") : l10n.tr("queue.trayHeader", items.count))
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(ink)
                .lineLimit(1)

            Spacer(minLength: 8)

            if isPaused {
                ComposerTrayButton(l10n.tr("queue.resume"), icon: "play.fill", role: .prominent, action: onResume)
            }

            if items.count > 1 {
                ComposerTrayChevron(
                    isOpen: open,
                    help: l10n.tr(open ? "queue.collapse" : "queue.expand"),
                    action: toggle
                )
            }
        }
        .padding(.leading, 11)
        .padding(.trailing, 8)
        .frame(height: 30)
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
    }

    private var cardFill: Color {
        tokens.palette.isDark ? tokens.surface3.opacity(0.92) : tokens.surface1
    }

    private var cardStroke: Color {
        isPaused ? tokens.warning.opacity(0.45) : tokens.border
    }

    /// The next prompt on a card, with the edges of the ones behind it peeking out below.
    private func stackedCard(_ first: QueuedPrompt) -> some View {
        let shape = RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
        let behind = min(items.count - 1, 2)
        return ZStack(alignment: .top) {
            ForEach((0..<behind).reversed(), id: \.self) { depth in
                shape
                    .fill(cardFill)
                    .overlay(shape.strokeBorder(cardStroke, lineWidth: 1))
                    .frame(height: Self.rowHeight + 4)
                    .padding(.horizontal, CGFloat(depth + 1) * 6.5)
                    .offset(y: CGFloat(depth + 1) * 4)
                    .opacity(depth == 0 ? 0.9 : 0.6)
            }
            row(first, index: 1, moreCount: items.count - 1)
                .frame(height: Self.rowHeight + 4)
                .background(shape.fill(cardFill))
                .clipShape(shape)
                .overlay(shape.strokeBorder(cardStroke, lineWidth: 1))
        }
        .padding(.horizontal, 8)
        .padding(.top, 2)
        .padding(.bottom, 8 + CGFloat(behind) * 4)
    }

    private var openList: some View {
        let shape = RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
        let rows = VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                row(item, index: idx + 1, moreCount: 0)
                    .frame(height: Self.rowHeight)
                    .composerTrayDivider(idx > 0)
            }
        }
        return VStack(alignment: .trailing, spacing: 0) {
            Group {
                if items.count > Self.visibleRows {
                    ScrollView { rows }
                        .frame(height: CGFloat(Self.visibleRows) * Self.rowHeight + Self.rowHeight / 2)
                } else {
                    rows
                }
            }
            .background(shape.fill(cardFill))
            .clipShape(shape)
            .overlay(shape.strokeBorder(cardStroke, lineWidth: 1))
            .padding(.horizontal, 8)

            if let onRemoveAll {
                HStack(spacing: 6) {
                    Spacer(minLength: 0)
                    if confirmingRemoveAll {
                        Text(l10n.tr("queue.removeAllConfirm", items.count))
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(tokens.danger)
                        ComposerTrayButton(l10n.tr("queue.removeAllCancel")) {
                            withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                confirmingRemoveAll = false
                            }
                        }
                        ComposerTrayButton(l10n.tr("queue.remove"), role: .destructive) {
                            confirmingRemoveAll = false
                            onRemoveAll()
                        }
                    } else {
                        ComposerTrayButton(l10n.tr("queue.removeAll"), icon: "xmark", role: .destructive) {
                            withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                confirmingRemoveAll = true
                            }
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.top, 7)
                .padding(.bottom, 9)
            } else {
                Color.clear.frame(height: 8)
            }
        }
    }

    private func row(_ item: QueuedPrompt, index: Int, moreCount: Int) -> some View {
        QueueItemRowView(
            index: index,
            item: item,
            resolvedTitle: item.from.flatMap { resolvedSessionTitle(for: $0) },
            moreCount: moreCount,
            onShowMore: toggle,
            onSendNow: { onSendNow(item.id) },
            onEdit: { onEdit(item) },
            onRemove: { onRemove(item) },
            onOpenSession: onOpenSession
        )
    }

    private func resolvedSessionTitle(for from: FromSession) -> String {
        if let live = resolveSessionTitle?(from.sessionId)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !live.isEmpty {
            return live
        }
        let fallback = from.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !fallback.isEmpty {
            return fallback
        }
        return String(from.sessionId.prefix(8))
    }
}

private struct QueueItemRowView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @State private var isRowHovered = false

    let index: Int
    let item: QueuedPrompt
    let resolvedTitle: String?
    let moreCount: Int
    let onShowMore: () -> Void
    let onSendNow: () -> Void
    let onEdit: () -> Void
    let onRemove: () -> Void
    let onOpenSession: ((String) -> Void)?

    private var showsActions: Bool {
        #if os(iOS)
        true
        #else
        isRowHovered
        #endif
    }

    var body: some View {
        let fadeBase = tokens.palette.isDark ? tokens.surface3 : tokens.surface1
        HStack(spacing: 8) {
            Text("\(index)")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(tokens.placeholder)
                .frame(width: 14, alignment: .trailing)

            if let from = item.from, let ended = from.ended {
                sessionReportContent(from: from, ended: ended)
            } else if let from = item.from {
                crossSessionContent(from: from)
            } else {
                standardContent
            }

            Spacer(minLength: 8)

            if moreCount > 0 {
                Button(action: onShowMore) {
                    Text(l10n.tr("queue.moreCount", moreCount))
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.secondaryForeground)
                        .padding(.horizontal, 7)
                        .frame(height: 18)
                        .background(Capsule().fill(tokens.hoverWash))
                        .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(ComposerTrayPressStyle())
                .fixedSize()
                .opacity(showsActions ? 0 : 1)
                .allowsHitTesting(!showsActions)
            }
        }
        .padding(.leading, 6)
        .padding(.trailing, 6)
        .frame(maxHeight: .infinity)
        .overlay(alignment: .trailing) {
            actions
                .padding(.leading, 26)
                .padding(.trailing, 6)
                .frame(maxHeight: .infinity)
                .background {
                    LinearGradient(
                        stops: [
                            .init(color: fadeBase.opacity(0), location: 0),
                            .init(color: fadeBase, location: 0.3),
                        ],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                    if isRowHovered {
                        LinearGradient(
                            stops: [
                                .init(color: tokens.hoverWash.opacity(0), location: 0),
                                .init(color: tokens.hoverWash, location: 0.3),
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                    }
                }
                .opacity(showsActions ? 1 : 0)
                .allowsHitTesting(showsActions)
        }
        .background(isRowHovered ? tokens.hoverWash : Color.clear)
        .contentShape(Rectangle())
        .onHover { isRowHovered = $0 }
    }

    private var actions: some View {
        HStack(spacing: 4) {
            queueActionButton(
                icon: "arrow.up.circle",
                label: l10n.tr("queue.sendNow"),
                tint: tokens.prismCobalt,
                action: onSendNow
            )

            if item.isUserEditable {
                queueActionButton(
                    icon: "pencil",
                    label: l10n.tr("queue.edit"),
                    tint: tokens.secondaryForeground,
                    action: onEdit
                )
            }

            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(tokens.mutedForeground)
                    .frame(width: 22, height: 22)
                    .background(Circle().fill(tokens.hoverWash))
                    .contentShape(Circle())
            }
            .buttonStyle(ComposerTrayPressStyle())
            .help(l10n.tr("queue.remove"))
        }
    }

    @ViewBuilder
    private func sessionReportContent(from: FromSession, ended: FromSessionEnded) -> some View {
        let style = SessionReportStyle.resolve(stopReason: ended.stopReason, tokens: tokens)
        let title = resolvedTitle ?? (from.title.isEmpty ? String(from.sessionId.prefix(8)) : from.title)
        let summary = l10n.tr(style.queueSummaryKey, title)

        let label = HStack(spacing: 6) {
            HStack(spacing: 4) {
                Image(systemName: style.icon)
                    .font(.system(size: 9.5, weight: .semibold))
                Text(ended.agent)
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .lineLimit(1)
            }
            .foregroundStyle(style.tint)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2)
            .background(Capsule().fill(style.softFill))
            .overlay(Capsule().strokeBorder(style.tint.opacity(0.24), lineWidth: 0.75))
            .fixedSize(horizontal: true, vertical: false)

            Text(summary)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(tokens.foreground.opacity(0.92))
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(1)

            if onOpenSession != nil {
                Image(systemName: "arrow.up.forward")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(isRowHovered ? tokens.prismCobalt : tokens.placeholder)
            }
        }

        if let onOpenSession {
            Button {
                onOpenSession(from.sessionId)
            } label: {
                label.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(l10n.tr("queue.sessionReport.tooltip", title))
        } else {
            label.help(l10n.tr("queue.sessionReport.tooltip", title))
        }
    }

    @ViewBuilder
    private func crossSessionContent(from: FromSession) -> some View {
        let title = resolvedTitle ?? (from.title.isEmpty ? String(from.sessionId.prefix(8)) : from.title)
        HStack(spacing: 6) {
            HStack(spacing: 4) {
                Image(systemName: "envelope.open")
                    .font(.system(size: 9.5, weight: .medium))
                Text(l10n.tr("queue.fromSessionBadge", title))
                    .font(.system(size: 10, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(tokens.prismCobalt)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2)
            .background(Capsule().fill(tokens.primarySoft))
            .overlay(Capsule().strokeBorder(tokens.prismCobalt.opacity(0.22), lineWidth: 0.75))

            Text(queuePreviewText(item))
                .font(.system(size: 12))
                .foregroundStyle(tokens.foreground.opacity(0.9))
                .lineLimit(1)
                .truncationMode(.tail)
        }
    }

    @ViewBuilder
    private var standardContent: some View {
        HStack(spacing: 6) {
            if item.sarto == true {
                Text(l10n.tr("queue.sartoBadge"))
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(tokens.prismIris)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(tokens.hoverWash))
                    .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 0.75))
            } else if let device = item.device,
                      !device.name.isEmpty,
                      device.id != LocalBrowserPortIdentity.stableDeviceID() {
                HStack(spacing: 3.5) {
                    Image(systemName: "iphone")
                        .font(.system(size: 9.5, weight: .medium))
                    Text(device.name)
                        .font(.system(size: 10, weight: .medium))
                        .lineLimit(1)
                }
                .foregroundStyle(tokens.secondaryForeground)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(Capsule().fill(tokens.hoverWash))
                .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 0.75))
            } else if let comments = item.comments, comments.count > 0 {
                Text(l10n.tr("queue.commentsBadge", comments.count))
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tokens.prismCobalt)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(tokens.primarySoft))
            }

            Text(queuePreviewText(item))
                .font(.system(size: 12))
                .foregroundStyle(tokens.foreground.opacity(0.92))
                .lineLimit(1)
                .truncationMode(.tail)
        }
    }

    private func queuePreviewText(_ item: QueuedPrompt) -> String {
        if let comments = item.comments {
            let summary = comments.text
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !summary.isEmpty {
                return summary
            }
        }
        let single = item.textBody
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let attCount = item.attachmentCount
        if single.isEmpty && attCount > 0 {
            return String(l10n.tr("queue.attachmentsSuffix", attCount).dropFirst(3))
        }
        if attCount > 0 {
            return single + l10n.tr("queue.attachmentsSuffix", attCount)
        }
        return single
    }

    private func queueActionButton(
        icon: String,
        label: String,
        tint: Color,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 3.5) {
                Image(systemName: icon)
                    .font(.system(size: 10, weight: .medium))
                Text(label)
                    .font(.system(size: 10.5, weight: .medium))
            }
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Capsule().fill(tokens.hoverWash))
            .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }
}

/// Shared visual mapping for child-session turn-ended reports in both the queue and the thread.
enum SessionReportStyle {
    struct Spec {
        let icon: String
        let tint: Color
        let softFill: Color
        let queueSummaryKey: String
        let threadStatusKey: String
    }

    static func resolve(stopReason: String?, tokens: PrismTokens) -> Spec {
        switch stopReason {
        case "end_turn":
            return Spec(
                icon: "checkmark.circle.fill",
                tint: tokens.success,
                softFill: tokens.successSoft,
                queueSummaryKey: "queue.sessionReport.ended",
                threadStatusKey: "thread.sessionReport.ended"
            )
        case "cancelled":
            return Spec(
                icon: "stop.circle.fill",
                tint: tokens.mutedForeground,
                softFill: tokens.hoverWash,
                queueSummaryKey: "queue.sessionReport.stopped",
                threadStatusKey: "thread.sessionReport.stopped"
            )
        case "refusal":
            return Spec(
                icon: "exclamationmark.triangle.fill",
                tint: tokens.danger,
                softFill: tokens.dangerSoft,
                queueSummaryKey: "queue.sessionReport.refused",
                threadStatusKey: "thread.sessionReport.refused"
            )
        case nil:
            return Spec(
                icon: "exclamationmark.triangle.fill",
                tint: tokens.danger,
                softFill: tokens.dangerSoft,
                queueSummaryKey: "queue.sessionReport.failed",
                threadStatusKey: "thread.sessionReport.failed"
            )
        default:
            return Spec(
                icon: "exclamationmark.circle.fill",
                tint: tokens.warning,
                softFill: tokens.warningSoft,
                queueSummaryKey: "queue.sessionReport.limit",
                threadStatusKey: "thread.sessionReport.limit"
            )
        }
    }
}

// MARK: - 2. History Header

public struct ComposerHistoryHeaderView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    public let index: Int
    public let count: Int
    public let onRestoreDraft: () -> Void

    public init(index: Int, count: Int, onRestoreDraft: @escaping () -> Void) {
        self.index = index
        self.count = count
        self.onRestoreDraft = onRestoreDraft
    }

    public var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "clock.arrow.circlepath")
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(tokens.prismCobalt)
            Text(l10n.tr("composer.historyIndicator", index, count))
                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                .foregroundStyle(tokens.secondaryForeground)
                .lineLimit(1)
            Spacer(minLength: 4)
            Button(action: onRestoreDraft) {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(tokens.mutedForeground)
                    .frame(width: 18, height: 18)
                    .background(Circle().fill(tokens.hoverWash))
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                .fill(tokens.primarySoft.opacity(0.55))
        )
    }
}

// MARK: - 2b. Edit From a Sent Message: Rewound Header, Edit Button & Confirmation

/// The row on the composer's upper edge after an edit from a message: how many turns went, and Put back,
/// which returns them and the draft the composer held. It stays until the next message goes.
public struct ComposerRewoundHeaderView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    public let turns: Int
    public let isBusy: Bool
    public let onPutBack: () -> Void

    public init(turns: Int, isBusy: Bool, onPutBack: @escaping () -> Void) {
        self.turns = turns
        self.isBusy = isBusy
        self.onPutBack = onPutBack
    }

    public var body: some View {
        HStack(spacing: 6) {
            Group {
                if isBusy {
                    PrismTurnDotsView(phase: .working, size: 10.5)
                } else {
                    Image(systemName: "arrow.uturn.backward")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.prismIris)
                }
            }
            .frame(width: 14)
            Text(turns == 1 ? l10n.tr("composer.rewound.turnsOne") : l10n.tr("composer.rewound.turns", turns))
                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                .foregroundStyle(tokens.secondaryForeground)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 4)
            Button(action: onPutBack) {
                Text(l10n.tr("composer.rewound.putBack"))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.prismIris)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(tokens.prismIris.opacity(0.12)))
                    .overlay(Capsule().strokeBorder(tokens.prismIris.opacity(0.35), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(isBusy)
            .opacity(isBusy ? 0.5 : 1)
            .help(l10n.tr("composer.rewound.putBackHelp"))
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                .fill(tokens.prismIris.opacity(0.08))
        )
    }
}

/// What the confirmation of an edit from a message says: the facts of the thread, and the prompt cache
/// as it was when Edit was clicked.
public struct RewindConfirmationModel: Equatable {
    public let facts: RewindFacts
    public let cache: PromptCacheInfo?
    public let rewindFiles: Bool
    public let nowMs: Double

    public init(
        facts: RewindFacts,
        cache: PromptCacheInfo?,
        rewindFiles: Bool = false,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.facts = facts
        self.cache = cache
        self.rewindFiles = rewindFiles
        self.nowMs = nowMs
    }
}

/// Edit from here on a sent message: goes back at once when nothing needs saying, and otherwise asks
/// in a popover what goes and what stops.
public struct UserMessageEditButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier

    public let prepare: () -> RewindConfirmationModel?
    public let onEdit: () -> Void
    public let onAskingChange: (Bool) -> Void

    @State private var asking: RewindConfirmationModel?

    public init(
        prepare: @escaping () -> RewindConfirmationModel?,
        onEdit: @escaping () -> Void,
        onAskingChange: @escaping (Bool) -> Void = { _ in }
    ) {
        self.prepare = prepare
        self.onEdit = onEdit
        self.onAskingChange = onAskingChange
    }

    public var body: some View {
        Button {
            guard let model = prepare() else { return }
            if model.facts.needsConfirmation || model.rewindFiles {
                asking = model
            } else {
                onEdit()
            }
        } label: {
            Image(systemName: "pencil")
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(asking != nil ? tokens.prismIris : tokens.placeholder)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(l10n.tr("thread.editFrom.action"))
        .accessibilityLabel(l10n.tr("thread.editFrom.action"))
        .popover(
            isPresented: Binding(
                get: { asking != nil },
                set: { if !$0 { asking = nil } }
            ),
            arrowEdge: .bottom
        ) {
            if let model = asking {
                RewindConfirmationView(
                    model: model,
                    onCancel: { asking = nil },
                    onEdit: {
                        asking = nil
                        onEdit()
                    }
                )
                .focusEffectDisabled()
                .presentationBackground(tokens.popoverBackground)
                .environment(\.prismTokens, tokens)
                .environment(\.prismL10n, l10n)
                .environment(\.prismMotionTier, motionTier)
                .preferredColorScheme(tokens.palette.colorScheme)
            }
        }
        .onChange(of: asking != nil) { _, open in
            onAskingChange(open)
        }
    }
}

/// Edit from here's confirmation: what goes, and only the rows that apply of what stops.
public struct RewindConfirmationView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    public let model: RewindConfirmationModel
    public let onCancel: () -> Void
    public let onEdit: () -> Void

    public init(model: RewindConfirmationModel, onCancel: @escaping () -> Void, onEdit: @escaping () -> Void) {
        self.model = model
        self.onCancel = onCancel
        self.onEdit = onEdit
    }

    private struct FactRow: Identifiable {
        let id: String
        let icon: String
        let text: String
        let warn: Bool
    }

    private var factRows: [FactRow] {
        let facts = model.facts
        var rows: [FactRow] = []
        if facts.running {
            rows.append(FactRow(id: "turn", icon: "stop.circle", text: l10n.tr("thread.editFrom.stopsTurn"), warn: false))
        }
        if facts.tasks > 0 {
            let text = facts.tasks == 1
                ? l10n.tr("thread.editFrom.stopsTasksOne")
                : l10n.tr("thread.editFrom.stopsTasks", facts.tasks)
            rows.append(FactRow(id: "tasks", icon: "terminal", text: text, warn: false))
        }
        if facts.files > 0 {
            let text = facts.files == 1
                ? l10n.tr("thread.editFrom.filesOne")
                : l10n.tr("thread.editFrom.files", facts.files)
            rows.append(FactRow(id: "files", icon: "doc", text: text, warn: false))
        }
        if model.rewindFiles {
            rows.append(FactRow(
                id: "rewindFiles",
                icon: "arrow.uturn.backward.circle",
                text: l10n.tr("thread.rewind.filesNote"),
                warn: true
            ))
        }
        if let cache = model.cache, let expiresAt = cache.expiresAt {
            if model.nowMs < expiresAt {
                let left = Duration.seconds(max(1, (expiresAt - model.nowMs) / 1000))
                    .formatted(.units(allowed: [.minutes, .seconds], width: .abbreviated, maximumUnitCount: 1)
                        .locale(l10n.language.resolvedLocale))
                rows.append(FactRow(id: "cache", icon: "timer", text: l10n.tr("thread.editFrom.cacheKept", left), warn: false))
            } else if let kept = model.facts.kept, kept > 0 {
                let sent = PrismTelemetryFormat.compactTokens(kept)
                rows.append(FactRow(id: "cache", icon: "timer", text: l10n.tr("thread.editFrom.cacheExpired", sent), warn: true))
            } else {
                rows.append(FactRow(id: "cache", icon: "timer", text: l10n.tr("thread.editFrom.cacheExpiredOnly"), warn: true))
            }
        }
        return rows
    }

    public var body: some View {
        let turns = model.facts.turns
        let rows = factRows
        VStack(alignment: .leading, spacing: 10) {
            Text(l10n.tr("thread.editFrom.title"))
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(tokens.foreground)

            Text(turns == 1 ? l10n.tr("thread.editFrom.bodyOne") : l10n.tr("thread.editFrom.body", turns))
                .font(.system(size: 11.5))
                .foregroundStyle(tokens.mutedForeground)
                .fixedSize(horizontal: false, vertical: true)

            if !rows.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(rows) { row in
                        HStack(alignment: .firstTextBaseline, spacing: 7) {
                            Image(systemName: row.icon)
                                .font(.system(size: 10.5, weight: .medium))
                                .frame(width: 14)
                            Text(row.text)
                                .font(.system(size: 11))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .foregroundStyle(row.warn ? tokens.warning : tokens.secondaryForeground)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).fill(tokens.surface2.opacity(0.6)))
                .overlay(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
            }

            HStack(spacing: 8) {
                Spacer()
                Button(action: onCancel) {
                    Text(l10n.tr("thread.editFrom.cancel"))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5.5)
                        .background(Capsule().fill(tokens.hoverWash))
                        .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)

                Button(action: onEdit) {
                    Text(l10n.tr("thread.editFrom.confirm"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.inverseInk)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 5.5)
                        .background(Capsule().fill(tokens.inverseFill))
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.defaultAction)
            }
            .padding(.top, 2)
        }
        .padding(14)
        .frame(width: 300, alignment: .leading)
    }
}

/// Which messages of a thread can be edited from, worked out once per change of the thread rather than
/// once per bubble.
@MainActor
final class EditableMessageMemo {
    static let shared = EditableMessageMemo()

    private struct Key: Equatable {
        let sessionId: String
        let seq: Int
        let count: Int
        let first: String?
        let last: String?
    }

    private var key: Key?
    private var ids: Set<String> = []

    func ids(for replica: ThreadReplica) -> Set<String> {
        let next = Key(
            sessionId: replica.session.id,
            seq: replica.seq,
            count: replica.order.count,
            first: replica.order.first,
            last: replica.order.last
        )
        if next != key {
            key = next
            ids = replica.editableEntryIDs
        }
        return ids
    }
}

// MARK: - 3. Floating In-Session Find Bar (Item 7 - Cmd+F)

public struct SessionFindBarView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    @Binding public var query: String
    public let matchCount: Int
    public let currentIndex: Int
    public let onPrev: () -> Void
    public let onNext: () -> Void
    public let onClose: () -> Void

    @FocusState private var fieldFocused: Bool

    public init(
        query: Binding<String>,
        matchCount: Int,
        currentIndex: Int,
        onPrev: @escaping () -> Void,
        onNext: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self._query = query
        self.matchCount = matchCount
        self.currentIndex = currentIndex
        self.onPrev = onPrev
        self.onNext = onNext
        self.onClose = onClose
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(tokens.mutedForeground)

            TextField(l10n.tr("find.placeholder"), text: $query)
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .foregroundStyle(tokens.foreground)
                .focused($fieldFocused)
                .onSubmit { onNext() }
                .frame(minWidth: 160)

            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(matchCount > 0 ? l10n.tr("find.count", currentIndex + 1, matchCount) : l10n.tr("find.noMatches"))
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(matchCount > 0 ? tokens.secondaryForeground : tokens.warning)
                    .padding(.horizontal, 6)
            }

            HStack(spacing: 2) {
                Button(action: onPrev) {
                    Image(systemName: "chevron.up")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(matchCount > 0 ? tokens.secondaryForeground : tokens.placeholder)
                        .frame(width: 24, height: 22)
                        .background(RoundedRectangle(cornerRadius: 5).fill(tokens.hoverWash.opacity(0.6)))
                }
                .buttonStyle(.plain)
                .disabled(matchCount == 0)

                Button(action: onNext) {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(matchCount > 0 ? tokens.secondaryForeground : tokens.placeholder)
                        .frame(width: 24, height: 22)
                        .background(RoundedRectangle(cornerRadius: 5).fill(tokens.hoverWash.opacity(0.6)))
                }
                .buttonStyle(.plain)
                .disabled(matchCount == 0)
            }

            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tokens.mutedForeground)
                    .frame(width: 22, height: 22)
                    .background(Circle().fill(tokens.hoverWash.opacity(0.7)))
            }
            .buttonStyle(.plain)
            .help(l10n.tr("find.close"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .prismSurface(elevation: .floating, cornerRadius: tokens.rMD)
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.borderStrong, lineWidth: 1)
        )
        .onAppear {
            fieldFocused = true
        }
    }
}

// MARK: - 4. Plan Approval Card (Item 4 - mirrors src/renderer/src/features/session/entries/plan-card.tsx)

public struct PlanApprovalCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    public let tool: ToolEntryData
    public let permission: PendingPermission
    public let plan: PendingPlanApproval
    public let onRespond: (String, String?, String?, [QuestionAnswer]?) -> Void

    @State private var showFullPlan = false
    @State private var showDiff = false
    @State private var feedbackText = ""
    @State private var planPreview = PlanPreview(source: "")
    /// The request this card already answered; its buttons stay disabled until the host clears it.
    @State private var answeredRequestID: String?

    public init(
        tool: ToolEntryData,
        permission: PendingPermission,
        plan: PendingPlanApproval,
        onRespond: @escaping (String, String?, String?, [QuestionAnswer]?) -> Void
    ) {
        self.tool = tool
        self.permission = permission
        self.plan = plan
        self.onRespond = onRespond
    }

    private struct PlanPreview {
        let source: String
        let isLong: Bool
        let preview: String

        init(source: String) {
            self.source = source
            let lines = source.split(separator: "\n", omittingEmptySubsequences: false)
            isLong = lines.count > 18
            preview = isLong ? lines.prefix(16).joined(separator: "\n") + "\n…" : source
        }
    }

    public var body: some View {
        let hasPrev = plan.previous != nil && plan.previous != plan.markdown
        let layout = planPreview.source == plan.markdown ? planPreview : PlanPreview(source: plan.markdown)
        let isLong = layout.isLong
        let inFlight = answeredRequestID == permission.requestId
        let rejectOption = permission.options.first(where: { $0.note == true })
            ?? permission.options.first(where: { $0.kind.contains("reject") })
        let allowOptions = permission.options.filter { $0.id != rejectOption?.id }

        VStack(alignment: .leading, spacing: 0) {
            // Header
            HStack(spacing: 8) {
                Image(systemName: "map")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(tokens.warning)

                Text(tool.planVersion.map { l10n.tr("thread.plan.version", $0) } ?? l10n.tr("thread.plan.title"))
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(tokens.foreground)

                Spacer()

                if hasPrev {
                    Button {
                        showDiff.toggle()
                    } label: {
                        Text(showDiff ? l10n.tr("thread.plan.hideDiff") : l10n.tr("thread.plan.showDiff"))
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(tokens.prismCobalt)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 2.5)
                            .background(Capsule().fill(tokens.primarySoft))
                    }
                    .buttonStyle(.plain)
                }

                Text(l10n.tr("thread.awaitingApproval"))
                    .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(tokens.warning)
                    .padding(.horizontal, 6.5)
                    .padding(.vertical, 2)
                    .background(RoundedRectangle(cornerRadius: tokens.rXS).fill(tokens.warningSoft))
            }
            .padding(.horizontal, 12)
            .frame(height: 36)
            .background(tokens.codeHeaderBackground)

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            // Plan body or Diff vs previous
            VStack(alignment: .leading, spacing: 10) {
                if showDiff, let prev = plan.previous {
                    let computed = ThreadDiffCache.shared.compute(path: "plan.md", oldText: prev, newText: plan.markdown)
                    let diffLines = computed.hunks.flatMap(\.lines)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(diffLines) { line in
                                HStack(spacing: 8) {
                                    Text(line.kind == .added ? "+" : (line.kind == .deleted ? "-" : " "))
                                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(line.kind == .added ? tokens.success : (line.kind == .deleted ? tokens.danger : tokens.placeholder))
                                        .frame(width: 10)
                                    Text(line.text)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(tokens.foreground.opacity(0.9))
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 1.5)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(line.kind == .added ? tokens.successSoft : (line.kind == .deleted ? tokens.dangerSoft : Color.clear))
                            }
                        }
                    }
                    .frame(maxHeight: 280)
                    .background(tokens.surface1)
                    .clipShape(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
                } else {
                    let displayText = (isLong && !showFullPlan) ? layout.preview : plan.markdown
                    ScrollView {
                        OverlayMarkdownView(markdown: displayText, fontSize: 13, lineSpacing: 4.5, textOpacity: 0.93)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: showFullPlan ? 420 : 260)

                    if isLong {
                        Button {
                            showFullPlan.toggle()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: showFullPlan ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 9.5, weight: .semibold))
                                Text(showFullPlan ? l10n.tr("thread.plan.showLess") : l10n.tr("thread.plan.showMore"))
                                    .font(.system(size: 11, weight: .medium))
                            }
                            .foregroundStyle(tokens.mutedForeground)
                        }
                        .buttonStyle(.plain)
                    }
                }

                // Optional feedback note for requesting changes (only when reject option supports a note)
                if rejectOption?.note == true {
                    TextField(l10n.tr("thread.plan.feedbackPlaceholder"), text: $feedbackText)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .foregroundStyle(tokens.foreground)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).fill(tokens.surface1))
                        .overlay(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
                }

                // Actions
                HStack(spacing: 8) {
                    if let rej = rejectOption {
                        Button {
                            let trimmed = feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
                            let noteToSend = (rej.note == true && !trimmed.isEmpty) ? trimmed : nil
                            respondOnce(optionID: rej.id, note: noteToSend)
                        } label: {
                            Text(rej.name)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(tokens.danger)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(Capsule().fill(tokens.dangerSoft))
                                .overlay(Capsule().strokeBorder(tokens.danger.opacity(0.32), lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }

                    Spacer()

                    ForEach(allowOptions) { opt in
                        let isPrimary = opt.preferred == true || opt.id == allowOptions.first?.id
                        Button {
                            respondOnce(optionID: opt.id, note: nil)
                        } label: {
                            Text(opt.name)
                                .font(.system(size: 12, weight: isPrimary ? .semibold : .medium))
                                .foregroundStyle(
                                    isPrimary
                                        ? tokens.inverseInk
                                        : tokens.secondaryForeground
                                )
                                .padding(.horizontal, 13)
                                .padding(.vertical, 6)
                                .background(
                                    Capsule().fill(
                                        isPrimary
                                            ? tokens.inverseFill
                                            : tokens.hoverWash
                                    )
                                )
                                .overlay(
                                    Capsule().strokeBorder(isPrimary ? Color.clear : tokens.border, lineWidth: 1)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .disabled(inFlight)
                .opacity(inFlight ? 0.55 : 1)
            }
            .padding(12)
            .background(tokens.codeBackground)
        }
        .clipShape(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .strokeBorder(tokens.warning.opacity(0.48), lineWidth: 1)
        )
        .prismSemanticAura(.waiting, cornerRadius: tokens.rSM)
        .onChange(of: plan.markdown, initial: true) { _, markdown in
            if planPreview.source != markdown {
                planPreview = PlanPreview(source: markdown)
            }
        }
        .task(id: answeredRequestID) {
            await releaseAnswerLockAfterTimeout(answeredRequestID) { answeredRequestID = nil }
        }
    }

    private func respondOnce(optionID: String, note: String?) {
        guard answeredRequestID != permission.requestId else { return }
        answeredRequestID = permission.requestId
        onRespond(permission.requestId, optionID, note, nil)
    }
}

/// How long an answered card waits for the host to clear its request before accepting another
/// answer, so a request that failed to send does not stay locked.
private let answerLockTimeout: Duration = .seconds(10)

@MainActor
private func releaseAnswerLockAfterTimeout(_ lockedID: String?, release: () -> Void) async {
    guard lockedID != nil else { return }
    do {
        try await Task.sleep(for: answerLockTimeout)
    } catch {
        return
    }
    release()
}

/// Agent markdown laid out as headings, paragraphs, lists, quotes and code, which a single
/// `Text(AttributedString(markdown:))` collapses into one block. Parses once per text change.
private struct OverlayMarkdownView: View {
    @Environment(\.prismTokens) private var tokens

    let markdown: String
    let fontSize: CGFloat
    let lineSpacing: CGFloat
    let textOpacity: Double

    @State private var parsed: (source: String, blocks: [MarkdownBlock]) = ("", [])

    var body: some View {
        let blocks = parsed.source == markdown ? parsed.blocks : MarkdownBlockParser.parse(markdown)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(blocks) { block in
                blockView(block)
            }
        }
        .onChange(of: markdown, initial: true) { _, text in
            if parsed.source != text {
                parsed = (text, MarkdownBlockParser.parse(text))
            }
        }
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(_, let level, let text):
            inlineText(text)
                .font(.system(size: fontSize + (level == 1 ? 4 : (level == 2 ? 2.5 : 1)), weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .padding(.top, level <= 2 ? 4 : 2)
                .textSelection(.enabled)

        case .paragraph(_, let text):
            bodyText(text)

        case .bulletList(_, let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Circle()
                            .fill(tokens.mutedForeground.opacity(0.7))
                            .frame(width: 4, height: 4)
                            .alignmentGuide(.firstTextBaseline) { $0[.bottom] + fontSize * 0.3 }
                        bodyText(item)
                    }
                }
            }
            .padding(.leading, 3)

        case .orderedList(_, let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("\(item.number).")
                            .font(.system(size: fontSize - 0.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(tokens.mutedForeground)
                            .frame(minWidth: 18, alignment: .trailing)
                        bodyText(item.text)
                    }
                }
            }

        case .blockquote(_, let text):
            inlineText(text)
                .font(.system(size: fontSize - 0.5))
                .lineSpacing(lineSpacing)
                .foregroundStyle(tokens.secondaryForeground)
                .textSelection(.enabled)
                .padding(.leading, 10)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1)
                        .fill(tokens.prismCobalt.opacity(0.45))
                        .frame(width: 2)
                }

        case .alert(_, let kind, let text):
            GitHubAlertCardView(kind: kind, text: text)

        case .table(_, let headers, let rows):
            tableView(headers: headers, rows: rows)

        case .codeBlock(_, _, _, let code, _):
            codeText(code)

        case .mermaid(_, let source):
            OfflineDiagramCardView(kind: .mermaid(source))

        case .svg(_, let source):
            OfflineDiagramCardView(kind: .svg(source))

        case .mathBlock(_, let latex):
            OfflineDiagramCardView(kind: .math(latex))

        case .image(_, let alt, let url):
            HStack(spacing: 6) {
                Image(systemName: "photo")
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)
                Text(alt.isEmpty ? url : alt)
                    .font(.system(size: fontSize - 1))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

        case .divider:
            Rectangle()
                .fill(tokens.borderEtched)
                .frame(height: 1)
                .padding(.vertical, 2)
        }
    }

    private func bodyText(_ raw: String) -> some View {
        inlineText(raw)
            .font(.system(size: fontSize))
            .lineSpacing(lineSpacing)
            .foregroundStyle(tokens.foreground.opacity(textOpacity))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func codeText(_ code: String) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(code)
                .font(.system(size: fontSize - 1.5, design: .monospaced))
                .foregroundStyle(tokens.foreground.opacity(0.9))
                .textSelection(.enabled)
                .fixedSize(horizontal: true, vertical: true)
                .padding(9)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.surface1)
        .clipShape(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                .strokeBorder(tokens.borderEtched, lineWidth: 1)
        )
    }

    private func tableView(headers: [String], rows: [[String]]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(headers.enumerated()), id: \.offset) { _, header in
                        inlineText(header)
                            .font(.system(size: fontSize - 1, weight: .semibold))
                            .foregroundStyle(tokens.foreground)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                    }
                }
                .background(tokens.codeHeaderBackground)

                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    Rectangle()
                        .fill(tokens.borderEtched)
                        .frame(height: 1)
                        .gridCellUnsizedAxes(.horizontal)
                    GridRow {
                        ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                            inlineText(cell)
                                .font(.system(size: fontSize - 1))
                                .foregroundStyle(tokens.foreground.opacity(textOpacity))
                                .textSelection(.enabled)
                                .padding(.horizontal, 9)
                                .padding(.vertical, 6)
                        }
                    }
                }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                .strokeBorder(tokens.borderEtched, lineWidth: 1)
        )
    }

    private func inlineText(_ raw: String) -> Text {
        if let attr = InlineMarkdownEngine.render(raw, isDark: tokens.palette.isDark) {
            return Text(attr)
        }
        return Text(raw)
    }
}

// MARK: - 8. Multi-Question / Multi-Select / Custom-Text / Secret Question Card (Item 4)

public struct MultiQuestionCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    public let requestId: String
    public let questions: [PendingQuestion]
    public let onSubmit: ([QuestionAnswer]) -> Void
    public let onCancel: (() -> Void)?

    @State private var activeIndex = 0
    @State private var selectedChoices: [Int: Set<Int>] = [:]
    @State private var customTexts: [Int: String] = [:]
    /// The request this card already answered; it stays disabled until the host clears it.
    @State private var answeredRequestID: String?

    public init(
        requestId: String,
        questions: [PendingQuestion],
        onSubmit: @escaping ([QuestionAnswer]) -> Void,
        onCancel: (() -> Void)? = nil
    ) {
        self.requestId = requestId
        self.questions = questions
        self.onSubmit = onSubmit
        self.onCancel = onCancel
    }

    private var clampedIndex: Int {
        min(max(0, activeIndex), max(0, questions.count - 1))
    }

    private func isQuestionAnswered(_ idx: Int) -> Bool {
        let choices = selectedChoices[idx] ?? []
        let text = (customTexts[idx] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return !choices.isEmpty || !text.isEmpty
    }

    private var hasAnyAnswer: Bool {
        (0..<questions.count).contains { isQuestionAnswered($0) }
    }

    private var inFlight: Bool {
        answeredRequestID == requestId
    }

    public var body: some View {
        let q = questions[clampedIndex]
        let chosen = selectedChoices[clampedIndex] ?? []

        VStack(alignment: .leading, spacing: 10) {
            if questions.count > 1 {
                HStack(spacing: 6) {
                    ForEach(Array(questions.enumerated()), id: \.offset) { idx, item in
                        let isCur = idx == clampedIndex
                        let answered = isQuestionAnswered(idx)
                        Button {
                            activeIndex = idx
                        } label: {
                            HStack(spacing: 4) {
                                if answered {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 8.5, weight: .bold))
                                }
                                Text(item.header.isEmpty ? "\(idx + 1)" : item.header)
                                    .font(.system(size: 10.5, weight: isCur ? .semibold : .medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(isCur ? tokens.foreground : (answered ? tokens.success : tokens.mutedForeground))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3.5)
                            .background(Capsule().fill(isCur ? tokens.primarySoft : (answered ? tokens.successSoft : tokens.surface2)))
                            .overlay(Capsule().strokeBorder(isCur ? tokens.primaryBorder : tokens.borderEtched, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                    Spacer()
                    Text(l10n.tr("thread.question.step", clampedIndex + 1, questions.count))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(tokens.placeholder)
                }
            }

            HStack(spacing: 6) {
                Text(q.question)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(tokens.foreground)
                if q.multiSelect {
                    Text(l10n.tr("thread.question.multiHint"))
                        .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(tokens.prismCobalt)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Capsule().fill(tokens.primarySoft))
                }
            }

            VStack(spacing: 6) {
                ForEach(Array(q.options.enumerated()), id: \.offset) { oIdx, opt in
                    let isSelected = chosen.contains(oIdx)
                    Button {
                        toggleChoice(questionIdx: clampedIndex, optionIdx: oIdx, multiSelect: q.multiSelect)
                    } label: {
                        HStack(alignment: .top, spacing: 9) {
                            Image(systemName: q.multiSelect
                                ? (isSelected ? "checkmark.square.fill" : "square")
                                : (isSelected ? "largecircle.fill.circle" : "circle"))
                                .font(.system(size: 13))
                                .foregroundStyle(isSelected ? tokens.prismCobalt : tokens.mutedForeground)
                                .padding(.top, 1)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(opt.label)
                                    .font(.system(size: 12.5, weight: .medium))
                                    .foregroundStyle(tokens.foreground)
                                if let desc = opt.description, !desc.isEmpty {
                                    Text(desc)
                                        .font(.system(size: 11))
                                        .foregroundStyle(tokens.mutedForeground)
                                }
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7.5)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                                .fill(isSelected ? tokens.primarySoft : tokens.surface2)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                                .strokeBorder(isSelected ? tokens.primaryBorder : tokens.borderEtched, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }

            if q.allowsText || q.options.isEmpty {
                let idx = clampedIndex
                let textBinding = Binding<String>(
                    get: { customTexts[idx] ?? "" },
                    set: { newText in
                        customTexts[idx] = newText
                        // A single-choice question takes one answer: an option or the typed text.
                        if !q.multiSelect,
                           !newText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            selectedChoices[idx] = []
                        }
                    }
                )
                Group {
                    if q.secret {
                        SecureField(l10n.tr("thread.question.secretPlaceholder"), text: textBinding)
                    } else {
                        TextField(l10n.tr("thread.question.otherPlaceholder"), text: textBinding)
                    }
                }
                .onSubmit { submitFromTextField() }
                .textFieldStyle(.plain)
                .font(.system(size: 12))
                .foregroundStyle(tokens.foreground)
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).fill(tokens.surface1))
                .overlay(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
            }

            HStack(spacing: 8) {
                if let onCancel {
                    Button {
                        answerOnce(onCancel)
                    } label: {
                        Text(l10n.tr("newSession.cancel"))
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(tokens.mutedForeground)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 5.5)
                            .background(Capsule().fill(tokens.hoverWash))
                            .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }

                if questions.count > 1 && clampedIndex > 0 {
                    Button {
                        activeIndex = clampedIndex - 1
                    } label: {
                        Text(l10n.tr("thread.question.prev"))
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(tokens.secondaryForeground)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 5.5)
                            .background(Capsule().fill(tokens.hoverWash))
                    }
                    .buttonStyle(.plain)
                }

                Spacer()

                if questions.count > 1 && clampedIndex + 1 < questions.count {
                    Button {
                        activeIndex = clampedIndex + 1
                    } label: {
                        Text(l10n.tr("thread.question.next"))
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(tokens.foreground)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5.5)
                            .background(Capsule().fill(tokens.primarySoft))
                            .overlay(Capsule().strokeBorder(tokens.primaryBorder, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                } else {
                    Button {
                        submitAll()
                    } label: {
                        Text(l10n.tr("thread.question.submit"))
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(
                                hasAnyAnswer
                                    ? tokens.inverseInk
                                    : tokens.placeholder
                            )
                            .padding(.horizontal, 14)
                            .padding(.vertical, 6)
                            .background(
                                Capsule().fill(
                                    hasAnyAnswer
                                        ? tokens.inverseFill
                                        : tokens.surface2
                                )
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(!hasAnyAnswer)
                }
            }
            .padding(.top, 2)
        }
        .disabled(inFlight)
        .opacity(inFlight ? 0.55 : 1)
        .task(id: answeredRequestID) {
            await releaseAnswerLockAfterTimeout(answeredRequestID) { answeredRequestID = nil }
        }
    }

    private func answerOnce(_ send: () -> Void) {
        guard !inFlight else { return }
        answeredRequestID = requestId
        send()
    }

    private func toggleChoice(questionIdx: Int, optionIdx: Int, multiSelect: Bool) {
        var set = selectedChoices[questionIdx] ?? []
        if multiSelect {
            if set.contains(optionIdx) { set.remove(optionIdx) } else { set.insert(optionIdx) }
            selectedChoices[questionIdx] = set
        } else {
            selectedChoices[questionIdx] = [optionIdx]
            customTexts[questionIdx] = nil
            // Single question without custom text: submit immediately for 1-click speed!
            let q = questions[questionIdx]
            if questions.count == 1 && !q.allowsText {
                answerOnce { onSubmit([QuestionAnswer(question: 0, choices: [optionIdx], text: nil)]) }
            } else if questions.count > 1 && questionIdx + 1 < questions.count && !q.allowsText {
                activeIndex = questionIdx + 1
            }
        }
    }

    private func submitAll() {
        var answers: [QuestionAnswer] = []
        for idx in 0..<questions.count {
            let choices = (selectedChoices[idx] ?? []).sorted()
            let txt = (customTexts[idx] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !choices.isEmpty || !txt.isEmpty {
                answers.append(QuestionAnswer(
                    question: idx,
                    choices: choices,
                    text: txt.isEmpty ? nil : txt
                ))
            }
        }
        guard !answers.isEmpty else { return }
        answerOnce { onSubmit(answers) }
    }

    /// Return in the answer field moves on, or on the last question submits: a question with no choices
    /// has only that field, so the answer goes from the keyboard too.
    private func submitFromTextField() {
        guard !inFlight else { return }
        if questions.count > 1 && clampedIndex + 1 < questions.count {
            if isQuestionAnswered(clampedIndex) { activeIndex = clampedIndex + 1 }
        } else if hasAnyAnswer {
            submitAll()
        }
    }
}

// MARK: - 7. Rename Session Sheet (Item 10)

public struct RenameSessionSheetView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    @State private var text: String
    public let onSave: (String?) -> Void
    public let onCancel: () -> Void
    public let onRegenerateWithAI: (() -> Void)?

    public init(
        initialTitle: String?,
        onSave: @escaping (String?) -> Void,
        onCancel: @escaping () -> Void,
        onRegenerateWithAI: (() -> Void)? = nil
    ) {
        self._text = State(initialValue: initialTitle ?? "")
        self.onSave = onSave
        self.onCancel = onCancel
        self.onRegenerateWithAI = onRegenerateWithAI
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(l10n.tr("rename.title"))
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(tokens.foreground)

            TextField(l10n.tr("rename.placeholder"), text: $text)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .foregroundStyle(tokens.foreground)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.codeBackground))
                .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderStrong, lineWidth: 1))
                .onSubmit {
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    onSave(trimmed.isEmpty ? nil : trimmed)
                }

            HStack {
                if let onRegenerateWithAI {
                    Button(action: onRegenerateWithAI) {
                        HStack(spacing: 5) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 10.5, weight: .medium))
                            Text(l10n.tr("sidebar.regenerateTitle"))
                                .font(.system(size: 11.5, weight: .medium))
                                .lineLimit(1)
                        }
                        .foregroundStyle(tokens.primary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(tokens.primarySoft))
                        .overlay(Capsule().strokeBorder(tokens.primaryBorder, lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                }
                Spacer()
                Button(l10n.tr("rename.cancel"), action: onCancel)
                    .buttonStyle(.plain)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Capsule().fill(tokens.hoverWash))

                Button {
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    onSave(trimmed.isEmpty ? nil : trimmed)
                } label: {
                    Text(l10n.tr("rename.save"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.inverseInk)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(tokens.inverseFill))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(18)
        .frame(width: 420)
        .background(tokens.background)
    }
}

// MARK: - 8. Subagent Bottom Control Bar (replaces Composer inside a subagent session)

public struct SubagentBarView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    public let agentName: String
    public let parentTitle: String?
    public let isRunning: Bool
    public let canCancel: Bool
    public let onStop: () -> Void
    public let onBackToParent: (() -> Void)?

    public init(
        agentName: String,
        parentTitle: String?,
        isRunning: Bool,
        canCancel: Bool,
        onStop: @escaping () -> Void,
        onBackToParent: (() -> Void)?
    ) {
        self.agentName = agentName
        self.parentTitle = parentTitle
        self.isRunning = isRunning
        self.canCancel = canCancel
        self.onStop = onStop
        self.onBackToParent = onBackToParent
    }

    public var body: some View {
        HStack(spacing: 10) {
            if isRunning {
                PrismTurnDotsView(phase: .working, size: 13)
            } else {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(tokens.prismCobalt)
            }

            Text(parentTitle.map { l10n.tr("subagentBar.runsFor", agentName, $0) }
                ?? l10n.tr("subagentBar.runsForParent", agentName))
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)
                .lineLimit(1)

            Spacer(minLength: 8)

            if isRunning && canCancel {
                Button(action: onStop) {
                    HStack(spacing: 5) {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 9))
                        Text(l10n.tr("subagentBar.stop"))
                            .font(.system(size: 11.5, weight: .semibold))
                    }
                    .foregroundStyle(tokens.danger)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(Capsule().fill(tokens.dangerSoft))
                    .overlay(Capsule().strokeBorder(tokens.danger.opacity(0.35), lineWidth: 1))
                }
                .buttonStyle(.plain)
            }

            if let onBackToParent {
                Button(action: onBackToParent) {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.left")
                            .font(.system(size: 10, weight: .semibold))
                        Text(l10n.tr("subagentBar.back"))
                            .font(.system(size: 11.5, weight: .semibold))
                    }
                    .foregroundStyle(tokens.foreground)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Capsule().fill(tokens.surface2))
                    .overlay(Capsule().strokeBorder(tokens.border, lineWidth: 1))
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .frame(maxWidth: 760)
        .prismSurface(elevation: .floating, cornerRadius: tokens.rLG)
        .padding(.horizontal, 24)
        .padding(.top, 10)
        .padding(.bottom, 18)
    }
}

// MARK: - 12. Inline Session Activity Dock (Always-Visible Floating Strip Above Composer)

/// Floating Obsidian Prism live dock mounted directly inside the conversation stage above the composer.
/// Appears only while genuine background tasks or subagents are live:
/// - Defaults to a calm collapsed single-line bar when only 1 item is running (no permission waiting).
/// - Defaults to expanded when 2+ live items are active or any subagent awaits approval.
/// The session board's own floating card, or nothing but a tint as a row of the composer tray.
private struct ActivityDockChrome: ViewModifier {
    @Environment(\.prismTokens) private var tokens
    let embedded: Bool
    let stroke: Color
    let tint: Color?

    func body(content: Content) -> some View {
        if embedded {
            content.composerTrayTint(tint)
        } else {
            content
                .prismSurface(elevation: .raised, cornerRadius: tokens.rMD)
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                        .strokeBorder(stroke, lineWidth: 1)
                )
        }
    }
}

public struct SessionActivityDockView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let subagents: [SessionSummary]
    public let tasks: [BackgroundTaskInfo]
    @Binding public var expandedOverride: Bool?
    public let onOpenSubagent: (String) -> Void
    public let onJumpToToolEntry: ((String) -> Void)?
    public let onStopTask: (String) -> Void
    public let onReadTaskOutput: (String) async -> BackgroundTaskOutput?
    /// As a row of the composer tray: no surface or stroke of its own.
    public let embedded: Bool

    @State private var showEarlierInline = false
    @State private var expandedTaskIDs: Set<String> = []
    @State private var loadingTaskIDs: Set<String> = []
    @State private var taskOutputs: [String: BackgroundTaskOutput] = [:]

    public init(
        subagents: [SessionSummary],
        tasks: [BackgroundTaskInfo],
        expandedOverride: Binding<Bool?>,
        onOpenSubagent: @escaping (String) -> Void,
        onJumpToToolEntry: ((String) -> Void)? = nil,
        onStopTask: @escaping (String) -> Void,
        onReadTaskOutput: @escaping (String) async -> BackgroundTaskOutput?,
        embedded: Bool = false
    ) {
        self.subagents = subagents
        self.tasks = tasks
        self._expandedOverride = expandedOverride
        self.onOpenSubagent = onOpenSubagent
        self.onJumpToToolEntry = onJumpToToolEntry
        self.onStopTask = onStopTask
        self.onReadTaskOutput = onReadTaskOutput
        self.embedded = embedded
    }

    private func isSubagentWaiting(_ s: SessionSummary) -> Bool {
        s.permissionCount > 0 || s.attention == "permission" || s.status == .awaitingPermission
    }

    private func isSubagentLive(_ s: SessionSummary) -> Bool {
        isSubagentWaiting(s) || s.status == .running || s.status == .starting
    }

    private var liveSubagents: [SessionSummary] {
        subagents.filter(isSubagentLive)
    }

    private var endedSubagents: [SessionSummary] {
        subagents.filter { !isSubagentLive($0) }
    }

    private var liveTasks: [BackgroundTaskInfo] {
        tasks.filter { $0.status == "running" }
    }

    private var endedTasks: [BackgroundTaskInfo] {
        tasks.filter { $0.status != "running" }
    }

    public var body: some View {
        let waitingCount = liveSubagents.filter(isSubagentWaiting).count
        let runningCount = (liveSubagents.count - waitingCount) + liveTasks.count
        let liveCount = liveSubagents.count + liveTasks.count
        let endedCount = endedSubagents.count + endedTasks.count

        if liveCount > 0 {
            let defaultExpanded = liveCount >= 2 || waitingCount > 0
            let isExpanded = expandedOverride ?? defaultExpanded
            let effectivelyCollapsed = !isExpanded

            VStack(alignment: .leading, spacing: 0) {
                // Header / Compact Summary Bar
                HStack(spacing: 8) {
                    if waitingCount > 0 {
                        Circle()
                            .fill(tokens.warning)
                            .frame(width: 7, height: 7)
                            .shadow(color: tokens.warning.opacity(0.65), radius: 4)
                    } else {
                        PrismTurnDotsView(phase: .working, size: 12)
                    }

                    Text(l10n.tr("board.title"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)

                    if runningCount > 0 {
                        Text(l10n.tr("board.runningCount", runningCount))
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .foregroundStyle(tokens.prismCobalt)
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.primarySoft))
                    }

                    if waitingCount > 0 {
                        Text(l10n.tr("board.needsCount", waitingCount))
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .foregroundStyle(tokens.warning)
                            .padding(.horizontal, 6.5)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.warningSoft))
                    }

                    // Preview first active item title inline when collapsed
                    if effectivelyCollapsed, let previewTitle = firstActivePreviewTitle {
                        Text("· \(previewTitle)")
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 6)

                    Button {
                        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                            expandedOverride = !isExpanded
                        }
                    } label: {
                        Image(systemName: (effectivelyCollapsed != embedded) ? "chevron.up" : "chevron.down")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(tokens.mutedForeground)
                            .frame(width: 22, height: 22)
                            .background(Circle().fill(embedded ? Color.clear : tokens.hoverWash.opacity(0.65)))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.leading, embedded ? 11 : 12)
                .padding(.trailing, embedded ? 8 : 12)
                .frame(height: 34)
                .contentShape(Rectangle())
                .onTapGesture {
                    withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                        expandedOverride = !isExpanded
                    }
                }

                if !effectivelyCollapsed {
                    Rectangle().fill(tokens.borderEtched).frame(height: 1)

                    ScrollView {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(liveSubagents) { child in
                                inlineSubagentCard(child)
                            }

                            ForEach(liveTasks) { task in
                                inlineTaskCard(task, isLive: true)
                            }

                            if endedCount > 0 {
                                Button {
                                    withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                        showEarlierInline.toggle()
                                    }
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 8.5, weight: .semibold))
                                            .rotationEffect(.degrees(showEarlierInline ? 90 : 0))
                                        Text("\(l10n.tr("board.earlier")) (\(endedCount))")
                                            .font(.system(size: 10.5, weight: .medium))
                                        Spacer()
                                    }
                                    .foregroundStyle(tokens.placeholder)
                                    .padding(.top, 2)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if showEarlierInline {
                                    ForEach(endedSubagents) { child in
                                        inlineSubagentCard(child)
                                    }
                                    ForEach(endedTasks) { task in
                                        inlineTaskCard(task, isLive: false)
                                    }
                                }
                            }
                        }
                        .padding(8)
                    }
                    .scrollIndicators(.hidden)
                    .frame(maxHeight: 220)
                }
            }
            .modifier(ActivityDockChrome(
                embedded: embedded,
                stroke: waitingCount > 0 ? tokens.warning.opacity(0.5)
                    : (effectivelyCollapsed ? tokens.borderEtched : tokens.primaryBorder),
                tint: waitingCount > 0 ? tokens.warningSoft.opacity(0.7) : nil
            ))
            .onChange(of: liveCount) { oldCount, newCount in
                if newCount == 0 {
                    expandedOverride = nil
                    showEarlierInline = false
                } else if oldCount == 0 && newCount > 0 {
                    expandedOverride = nil
                }
            }
        }
    }

    private var firstActivePreviewTitle: String? {
        if let firstSub = liveSubagents.first {
            return firstSub.title ?? firstSub.id
        }
        if let firstTask = liveTasks.first {
            return firstTask.title
        }
        if let sub = endedSubagents.first {
            return sub.title ?? sub.id
        }
        return endedTasks.first?.title
    }

    private func inlineSubagentCard(_ child: SessionSummary) -> some View {
        let waiting = isSubagentWaiting(child)
        let running = !waiting && (child.status == .running || child.status == .starting)
        let failed = child.status == .failed || child.attention == "error"

        return Button {
            if child.id.hasPrefix("tool:") {
                onJumpToToolEntry?(String(child.id.dropFirst(5)))
            } else {
                onOpenSubagent(child.id)
            }
        } label: {
            HStack(spacing: 8) {
                if running {
                    PrismTurnDotsView(phase: .working, size: 11)
                } else {
                    Circle()
                        .fill(waiting ? tokens.warning : (failed ? tokens.danger : tokens.success))
                        .frame(width: 6, height: 6)
                }

                VStack(alignment: .leading, spacing: 1.5) {
                    HStack(spacing: 5) {
                        Text(child.title ?? child.id)
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(tokens.foreground)
                            .lineLimit(1)
                        Text(child.agentId)
                            .font(.system(size: 9.5, design: .monospaced))
                            .foregroundStyle(tokens.placeholder)
                            .lineLimit(1)
                    }

                    if let act = child.activity, running {
                        Text(act.detail.map { "\(act.title) · \($0)" } ?? act.title)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                    } else if let desc = child.description, !desc.isEmpty {
                        Text(desc)
                            .font(.system(size: 10.5))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 6)

                if running {
                    TimelineView(.periodic(from: .now, by: 1.0)) { ctx in
                        let sec = max(0, Int(ctx.date.timeIntervalSince1970 - child.createdAt / 1000.0))
                        Text(sec < 60 ? "\(sec)s" : "\(sec / 60)m \(sec % 60)s")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(tokens.placeholder)
                    }
                }

                if waiting {
                    Text(l10n.tr("board.review"))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(tokens.inverseInk)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(tokens.warning))
                } else {
                    HStack(spacing: 3) {
                        Text(l10n.tr("board.openSubagent"))
                            .font(.system(size: 10, weight: .medium))
                        Image(systemName: "arrow.right")
                            .font(.system(size: 8.5, weight: .semibold))
                    }
                    .foregroundStyle(tokens.prismCobalt)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2.5)
                    .background(Capsule().fill(tokens.primarySoft))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .fill(tokens.surface1.opacity(0.75))
            )
            .overlay(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .strokeBorder(waiting ? tokens.warning.opacity(0.45) : tokens.borderEtched, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func inlineTaskCard(_ task: BackgroundTaskInfo, isLive: Bool) -> some View {
        let isOpen = expandedTaskIDs.contains(task.id)
        let isFailed = task.status == "failed"
        let icon = task.kind == "monitor" ? "eye" : (task.kind == "workflow" ? "flowchart" : "terminal")

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                if isLive {
                    PrismTurnDotsView(phase: .working, size: 11)
                } else {
                    Image(systemName: icon)
                        .font(.system(size: 10.5))
                        .foregroundStyle(isFailed ? tokens.danger : tokens.mutedForeground)
                }

                VStack(alignment: .leading, spacing: 1.5) {
                    Text(task.title)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)

                    if let subtitle = task.command ?? task.summary, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 6)

                if isLive {
                    TimelineView(.periodic(from: .now, by: 1.0)) { ctx in
                        let sec = max(0, Int(ctx.date.timeIntervalSince1970 - task.startedAt / 1000.0))
                        Text(sec < 60 ? "\(sec)s" : "\(sec / 60)m \(sec % 60)s")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(tokens.placeholder)
                    }
                }

                if task.supportsOutput {
                    Button {
                        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                            if isOpen {
                                expandedTaskIDs.remove(task.id)
                            } else {
                                expandedTaskIDs.insert(task.id)
                                loadTaskOutput(for: task.id)
                            }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: isOpen ? "chevron.up" : "terminal")
                                .font(.system(size: 8.5, weight: .semibold))
                            Text(isOpen ? l10n.tr("board.hideOutput") : l10n.tr("board.viewOutput"))
                                .font(.system(size: 10, weight: .medium))
                        }
                        .foregroundStyle(tokens.prismCobalt)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(tokens.primarySoft))
                    }
                    .buttonStyle(.plain)
                }

                if let entryId = task.entryId, let onJumpToToolEntry {
                    Button {
                        onJumpToToolEntry(entryId)
                    } label: {
                        HStack(spacing: 3) {
                            Text(l10n.tr("board.jumpToCall"))
                                .font(.system(size: 10, weight: .medium))
                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 8, weight: .semibold))
                        }
                        .foregroundStyle(tokens.secondaryForeground)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(tokens.surface2))
                        .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }

                if isLive && task.supportsStop {
                    Button {
                        onStopTask(task.id)
                    } label: {
                        Text(l10n.tr("board.stopTask"))
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.danger)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2.5)
                            .background(Capsule().fill(tokens.dangerSoft))
                    }
                    .buttonStyle(.plain)
                }
            }

            if isOpen {
                VStack(alignment: .leading, spacing: 4) {
                    if loadingTaskIDs.contains(task.id) && taskOutputs[task.id] == nil {
                        Text(l10n.tr("board.loadingOutput"))
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(tokens.placeholder)
                    } else if let out = taskOutputs[task.id], !out.output.isEmpty {
                        HStack {
                            if out.truncated {
                                Text(l10n.tr("board.outputTruncated"))
                                    .font(.system(size: 9.5, design: .monospaced))
                                    .foregroundStyle(tokens.placeholder)
                            }
                            Spacer()
                            if isLive {
                                Button {
                                    loadTaskOutput(for: task.id)
                                } label: {
                                    Image(systemName: "arrow.clockwise")
                                        .font(.system(size: 9.5))
                                        .foregroundStyle(tokens.mutedForeground)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        ScrollView {
                            Text(out.output)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(tokens.secondaryForeground)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(8)
                        }
                        .frame(maxHeight: 140)
                        .background(tokens.codeBackground)
                        .clipShape(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
                    } else {
                        Text(l10n.tr("board.noOutput"))
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(tokens.placeholder)
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .fill(tokens.surface1.opacity(0.75))
        )
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .strokeBorder(isFailed ? tokens.danger.opacity(0.35) : tokens.borderEtched, lineWidth: 1)
        )
    }

    private func loadTaskOutput(for taskId: String) {
        loadingTaskIDs.insert(taskId)
        Task {
            let res = await onReadTaskOutput(taskId)
            loadingTaskIDs.remove(taskId)
            if let res {
                taskOutputs[taskId] = res
            }
        }
    }
}


