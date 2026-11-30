import Foundation
import PrismDesign
import SartoProtocol
import SwiftUI

/// The folder-settings ask (`project_mcp`): what a project's own settings would make the agent run
/// or change, where they come from, and the answer. A notice only names what the harness runs anyway.
public struct FolderSettingsEntryCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let payload: ProjectMcpEntryPayload
    public let onAnswer: ((String, String) -> Void)?

    @State private var showsAll = false
    @State private var answeredEntryID: String?

    /// Rows shown before the list folds behind its toggle.
    private static let foldedRowLimit = 6

    public init(payload: ProjectMcpEntryPayload, onAnswer: ((String, String) -> Void)?) {
        self.payload = payload
        self.onAnswer = onAnswer
    }

    private struct Row: Identifiable {
        let id: Int
        let label: String
        let name: String?
        let target: String
    }

    private var isPending: Bool { payload.awaitsAnswer }

    private var inFlight: Bool { answeredEntryID == payload.id }

    /// The files the ask names; entries from before the merge only ever came from `.mcp.json`.
    private var files: [String] {
        if let files = payload.files, !files.isEmpty { return files }
        return [".mcp.json"]
    }

    private var bringsMoreThanServers: Bool {
        if !payload.items.isEmpty { return true }
        return files.contains { file in
            let name = (file as NSString).lastPathComponent
            return name != ".mcp.json" && name != "mcp.json"
        }
    }

    private var rows: [Row] {
        var rows: [Row] = []
        for server in payload.servers {
            rows.append(Row(id: rows.count, label: l10n.tr("thread.folder.kind.server"), name: server.name, target: server.target))
        }
        for item in payload.items {
            rows.append(Row(id: rows.count, label: Self.kindLabel(item.kind, l10n: l10n), name: nil, target: item.target))
        }
        return rows
    }

    private func joined(_ parts: [String]) -> String {
        parts.joined(separator: l10n.tr("common.listSeparator"))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header

            if payload.notice {
                noticeText
                let rows = rows
                if !rows.isEmpty {
                    rowList(rows)
                }
            } else {
                Text(l10n.tr("thread.folder.from", joined(files)))
                    .font(.system(size: 12))
                    .foregroundStyle(tokens.secondaryForeground)
                    .fixedSize(horizontal: false, vertical: true)

                let rows = rows
                if !rows.isEmpty {
                    rowList(rows)
                }

                if !payload.selfRun.isEmpty {
                    Text(l10n.tr("thread.folder.selfRun", joined(payload.selfRun)))
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if isPending {
                    buttons
                }
            }
        }
        .padding(11)
        .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.surface1.opacity(0.85)))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .strokeBorder(isPending ? tokens.warning.opacity(0.45) : tokens.borderEtched, lineWidth: 1)
        )
        .task(id: answeredEntryID) {
            // An answer the host never takes (a failed send) must not keep the buttons locked.
            guard answeredEntryID != nil else { return }
            try? await Task.sleep(for: threadAnswerLockTimeout)
            guard !Task.isCancelled else { return }
            answeredEntryID = nil
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Image(systemName: payload.notice ? "info.circle" : (bringsMoreThanServers ? "folder.badge.gearshape" : "server.rack"))
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(isPending ? tokens.warning : tokens.mutedForeground)
            Text(l10n.tr(bringsMoreThanServers || payload.notice ? "thread.folder.title" : "thread.mcp.title"))
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)
            Spacer(minLength: 8)
            if !payload.notice, let badge = Self.settledLabel(payload.decision, l10n: l10n) {
                Text(badge)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(tokens.placeholder)
                    .lineLimit(1)
            }
        }
    }

    private var noticeText: some View {
        let names = rows.map { $0.name ?? $0.target }.filter { !$0.isEmpty }
        var text = names.isEmpty
            ? l10n.tr("thread.folder.title")
            : l10n.tr("thread.folder.notice", joined(names))
        if let files = payload.files, !files.isEmpty {
            let fromText = l10n.tr("thread.folder.noticeFrom", joined(files))
            let endsWithCJKPunctuation = text.last.map { "。！？：；".contains($0) } ?? false
            text += (endsWithCJKPunctuation ? "" : " ") + fromText
        }
        return Text(text)
            .font(.system(size: 12))
            .foregroundStyle(tokens.secondaryForeground)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
    }

    private func rowList(_ rows: [Row]) -> some View {
        let folds = rows.count > Self.foldedRowLimit
        let visible = folds && !showsAll ? Array(rows.prefix(Self.foldedRowLimit)) : rows
        return VStack(alignment: .leading, spacing: 4) {
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 10, verticalSpacing: 4) {
                ForEach(visible) { row in
                    GridRow {
                        Text(row.label)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                            .gridColumnAlignment(.leading)
                        targetText(row)
                            .font(.system(size: 11, design: .monospaced))
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                            .help(row.name.map { "\($0): \(row.target)" } ?? row.target)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
            if folds {
                FolderSettingsFoldToggle(
                    title: showsAll
                        ? l10n.tr("thread.folder.showFewer")
                        : l10n.tr("thread.folder.showAll", rows.count - Self.foldedRowLimit)
                ) {
                    withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                        showsAll.toggle()
                    }
                }
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: tokens.rXS).fill(tokens.surface2.opacity(0.65)))
    }

    private func targetText(_ row: Row) -> Text {
        guard let name = row.name else {
            return Text(row.target).foregroundStyle(tokens.secondaryForeground)
        }
        if row.target.isEmpty {
            return Text(name).foregroundStyle(tokens.foreground)
        }
        let nameText = Text(name).foregroundStyle(tokens.foreground)
        let targetText = Text(": \(row.target)").foregroundStyle(tokens.mutedForeground)
        return Text("\(nameText)\(targetText)")
    }

    private var buttons: some View {
        HStack(spacing: 8) {
            FolderSettingsActionButton(title: l10n.tr("thread.folder.trust"), primary: true) { answer("use") }
            FolderSettingsActionButton(title: l10n.tr("thread.folder.trustAlways"), primary: false) { answer("all") }
            FolderSettingsActionButton(title: l10n.tr("thread.entry.notNow"), primary: false) { answer("skip") }
        }
        .disabled(inFlight || onAnswer == nil)
    }

    private func answer(_ decision: String) {
        guard !inFlight, let onAnswer else { return }
        answeredEntryID = payload.id
        onAnswer(payload.id, decision)
    }

    /// The settled badge for a folder-settings or an old hooks ask; nil while it waits.
    static func settledLabel(_ decision: String?, l10n: PrismL10n) -> String? {
        guard let decision else { return nil }
        switch decision {
        case "use": return l10n.tr("thread.folder.used")
        case "all": return l10n.tr("thread.folder.usedAll")
        case "skip": return l10n.tr("thread.folder.notUsed")
        case "timeout": return l10n.tr("thread.folder.notAnswered")
        default: return decision
        }
    }

    static func kindLabel(_ kind: String, l10n: PrismL10n) -> String {
        switch kind {
        case "server", "hook", "plugin", "command", "env", "provider", "setting":
            return l10n.tr("thread.folder.kind.\(kind)")
        default:
            return kind
        }
    }
}

private struct FolderSettingsActionButton: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.isEnabled) private var isEnabled
    @FocusState private var focused: Bool
    @State private var hovering = false

    let title: String
    let primary: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(primary ? tokens.onPrimary : tokens.secondaryForeground)
                .lineLimit(1)
                .padding(.horizontal, 11)
                .padding(.vertical, 5)
        }
        .buttonStyle(FolderSettingsActionButtonStyle(primary: primary, hovering: hovering && isEnabled, focused: focused))
        .focused($focused)
        .onHover { hovering = $0 }
        .opacity(isEnabled ? 1 : 0.55)
    }
}

private struct FolderSettingsActionButtonStyle: ButtonStyle {
    @Environment(\.prismTokens) private var tokens

    let primary: Bool
    let hovering: Bool
    let focused: Bool

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
        return configuration.label
            .background(shape.fill(primary ? tokens.primary : tokens.surface2))
            .overlay(shape.fill(configuration.isPressed ? tokens.activeWash : (hovering ? tokens.hoverWash : Color.clear)))
            .overlay(
                shape.strokeBorder(
                    focused ? tokens.primaryBorder : (primary ? Color.clear : tokens.borderEtched),
                    lineWidth: focused ? 1.5 : 1
                )
            )
            .contentShape(shape)
    }
}

private struct FolderSettingsFoldToggle: View {
    @Environment(\.prismTokens) private var tokens
    @State private var hovering = false

    let title: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(hovering ? tokens.foreground : tokens.prismCobalt)
                .underline(hovering)
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}
