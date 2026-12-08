import SwiftUI
import SartoProtocol
import PrismDesign

// MARK: - Sidebar Section: Singleton Commander Bot with Multi-Session Contexts

struct BotSidebarSectionView: View {
    @Bindable var state: SartoState
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var isExpanded: Bool = true
    @State private var showAllSessions: Bool = false
    @State private var isHeaderHovered: Bool = false
    @State private var isSetupCardHovered: Bool = false
    @State private var hoveredSessionID: String? = nil
    @State private var renamingSessionID: String? = nil
    @State private var renameDraft: String = ""
    @FocusState private var renameFocused: Bool

    private static let initialSessionCap = 5

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let bot = state.bot {
                botHeaderRow(bot)
                if isExpanded {
                    botSessionsList(bot)
                }
            } else {
                setupEntryCard
            }
            Rectangle()
                .fill(tokens.borderEtched)
                .frame(height: 1)
                .padding(.horizontal, 8)
                .padding(.top, 6)
        }
        .padding(.bottom, 2)
    }

    private func presentConfigSheet(editing: BotView?) {
        Task {
            if state.activeHostID != SartoState.localHostID {
                guard await state.switchActiveHost(to: SartoState.localHostID) else { return }
            }
            state.editingBot = editing
            state.showingNewBotSheet = true
        }
    }

    // MARK: Uninitialized Entry Card

    private var setupEntryCard: some View {
        Button {
            presentConfigSheet(editing: nil)
        } label: {
            HStack(spacing: 9) {
                ZStack {
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(tokens.primarySoft)
                        .overlay(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .strokeBorder(tokens.primaryBorder, lineWidth: 1)
                        )
                    Image(systemName: "sparkles")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(tokens.primary)
                }
                .frame(width: 26, height: 26)

                VStack(alignment: .leading, spacing: 1.5) {
                    Text(l10n.tr("bots.enableAction"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                    Text(l10n.tr("bots.setupSubtitle"))
                        .font(.system(size: 10))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                Image(systemName: "chevron.right")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(isSetupCardHovered ? tokens.primary : tokens.mutedForeground)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                    .fill(isSetupCardHovered ? tokens.surface2 : tokens.surface1)
            )
            .overlay(
                RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                    .strokeBorder(
                        isSetupCardHovered ? tokens.primaryBorder : tokens.borderEtched,
                        lineWidth: 1
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isSetupCardHovered = $0 }
        .padding(.horizontal, 6)
        .padding(.top, 6)
    }

    // MARK: Singleton Bot Header

    @ViewBuilder
    private func botHeaderRow(_ bot: BotView) -> some View {
        HStack(spacing: 5) {
            Button {
                withAnimation(
                    PrismSpringSpec.snappy.animation(
                        tier: state.motionTier,
                        reduceMotion: reduceMotion
                    )
                ) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 10)

                    ZStack(alignment: .bottomTrailing) {
                        Image(systemName: "cpu")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(bot.paused ? tokens.mutedForeground : tokens.primary)
                        Circle()
                            .fill(statusColor(for: bot.status))
                            .frame(width: 5.5, height: 5.5)
                            .offset(x: 2, y: 1.5)
                    }
                    .frame(width: 15, height: 15)

                    Text(bot.name)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if bot.pendingEscalationCount > 0 {
                Text("\(bot.pendingEscalationCount)")
                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(tokens.warning)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(tokens.warningSoft, in: Capsule())
            } else if !bot.watches.isEmpty {
                Text("\(bot.watches.count)")
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(tokens.primary)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(tokens.primarySoft, in: Capsule())
            }

            Spacer(minLength: 2)

            HStack(spacing: 2) {
                Button {
                    Task { await state.newBotSession() }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(isHeaderHovered ? tokens.foreground : tokens.secondaryForeground)
                        .frame(width: 20, height: 20)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                                .fill(isHeaderHovered ? tokens.hoverWash : Color.clear)
                        )
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.action.newChat"))

                Button {
                    presentConfigSheet(editing: bot)
                } label: {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 20, height: 20)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                                .fill(isHeaderHovered ? tokens.hoverWash : Color.clear)
                        )
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.action.settings"))
                .opacity(isHeaderHovered ? 1 : 0.65)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .fill(isHeaderHovered ? tokens.hoverWash.opacity(0.6) : Color.clear)
        )
        .padding(.horizontal, 4)
        .padding(.top, 5)
        .onHover { isHeaderHovered = $0 }
        .contextMenu {
            Button(l10n.tr("bots.action.newChat")) {
                Task { await state.newBotSession() }
            }
            Button(l10n.tr("bots.action.settings")) {
                presentConfigSheet(editing: bot)
            }
            Button(bot.paused ? l10n.tr("bots.action.resume") : l10n.tr("bots.action.pause")) {
                Task { await state.updateBot(id: bot.id, patch: BotPatch(paused: !bot.paused)) }
            }
        }
    }

    // MARK: Multi-Session List under Bot

    @ViewBuilder
    private func botSessionsList(_ bot: BotView) -> some View {
        let all = state.botSessions
        if all.isEmpty {
            Button {
                Task { await state.newBotSession() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 10.5))
                        .foregroundStyle(tokens.primary)
                    Text(l10n.tr("bots.action.startFirstChat"))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(tokens.surface1)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .strokeBorder(tokens.borderEtched, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 8)
            .padding(.top, 2)
        } else {
            let visible: [SessionSummary] = {
                if showAllSessions || all.count <= Self.initialSessionCap { return all }
                var top = Array(all.prefix(Self.initialSessionCap))
                let topIDs = Set(top.map(\.id))
                for extra in all.dropFirst(Self.initialSessionCap) {
                    let isSelected = state.selectedSessionSummary?.id == extra.id && !state.showStudioHome
                    let isBusy = extra.status == .running || extra.status == .starting || extra.status == .awaitingPermission
                    if (isSelected || isBusy) && !topIDs.contains(extra.id) {
                        top.append(extra)
                    }
                }
                return top
            }()
            let hiddenCount = max(0, all.count - visible.count)

            VStack(alignment: .leading, spacing: 1) {
                ForEach(visible) { session in
                    botSessionRow(bot: bot, session: session)
                }

                if hiddenCount > 0 {
                    Button {
                        withAnimation(
                            PrismSpringSpec.snappy.animation(
                                tier: state.motionTier,
                                reduceMotion: reduceMotion
                            )
                        ) {
                            showAllSessions = true
                        }
                    } label: {
                        Text(String(format: l10n.tr("bots.chat.showMore"), hiddenCount))
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(tokens.mutedForeground)
                            .padding(.leading, 26)
                            .padding(.vertical, 3)
                    }
                    .buttonStyle(.plain)
                } else if showAllSessions && all.count > Self.initialSessionCap {
                    Button {
                        withAnimation(
                            PrismSpringSpec.snappy.animation(
                                tier: state.motionTier,
                                reduceMotion: reduceMotion
                            )
                        ) {
                            showAllSessions = false
                        }
                    } label: {
                        Text(l10n.tr("bots.chat.showLess"))
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(tokens.mutedForeground)
                            .padding(.leading, 26)
                            .padding(.vertical, 3)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 6)
        }
    }

    @ViewBuilder
    private func botSessionRow(bot: BotView, session: SessionSummary) -> some View {
        let isSelected = !state.showStudioHome
            && state.activeHostID == SartoState.localHostID
            && state.selectedSessionSummary?.id == session.id
        let isHovered = hoveredSessionID == session.id
        let isRenaming = renamingSessionID == session.id
        let sessionWatches = bot.watches.filter { $0.botSessionId == session.id }.count
        let sessionEscalations = bot.escalations.filter {
            $0.status == .pending && $0.botSessionId == session.id
        }.count
        let isRegenerating = state.isRegeneratingSessionTitle(id: session.id, onHost: SartoState.localHostID)

        Group {
            if isRenaming {
                HStack(spacing: 6) {
                    sessionStatusGlyph(session)
                    TextField("", text: $renameDraft)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .foregroundStyle(tokens.foreground)
                        .focused($renameFocused)
                        .onSubmit { commitRename(sessionID: session.id) }
                        .onExitCommand { renamingSessionID = nil }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(tokens.codeBackground)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .strokeBorder(tokens.primaryBorder, lineWidth: 1)
                )
                .padding(.leading, 8)
            } else {
                Button {
                    Task { await state.openBotSession(session.id) }
                } label: {
                    HStack(spacing: 7) {
                        sessionStatusGlyph(session)

                        Text(
                            (session.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                                ? session.title!
                                : l10n.tr("bots.chat.untitled")
                        )
                        .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                        .foregroundStyle(isSelected ? tokens.foreground : tokens.secondaryForeground)
                        .lineLimit(1)
                        .truncationMode(.tail)

                        Spacer(minLength: 4)

                        if sessionEscalations > 0 {
                            Text("\(sessionEscalations)")
                                .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                                .foregroundStyle(tokens.warning)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(tokens.warningSoft, in: Capsule())
                        } else if sessionWatches > 0 {
                            HStack(spacing: 2.5) {
                                Image(systemName: "eye.fill")
                                    .font(.system(size: 8))
                                Text("\(sessionWatches)")
                                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            }
                            .foregroundStyle(tokens.primary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(tokens.primarySoft, in: Capsule())
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5.5)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(
                                isSelected
                                    ? tokens.activeWash
                                    : (isHovered ? tokens.hoverWash : Color.clear)
                            )
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.leading, 8)
                .onHover { hovering in
                    hoveredSessionID = hovering
                        ? session.id
                        : (hoveredSessionID == session.id ? nil : hoveredSessionID)
                }
                .contextMenu {
                    Button(l10n.tr("sidebar.rename")) {
                        renameDraft = session.title ?? ""
                        renamingSessionID = session.id
                        DispatchQueue.main.async { renameFocused = true }
                    }
                    .disabled(isRegenerating)

                    Button(l10n.tr("sidebar.regenerateTitle")) {
                        Task {
                            await state.regenerateSessionTitle(
                                id: session.id,
                                onHost: SartoState.localHostID
                            )
                        }
                    }
                    .disabled(isRegenerating)

                    Divider()

                    Button(l10n.tr("sidebar.archive")) {
                        Task {
                            await state.archiveSession(id: session.id, onHost: SartoState.localHostID)
                        }
                    }

                    Button(l10n.tr("sidebar.delete"), role: .destructive) {
                        Task {
                            await state.deleteSession(id: session.id, onHost: SartoState.localHostID)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func sessionStatusGlyph(_ session: SessionSummary) -> some View {
        switch session.status {
        case .running, .starting:
            Circle()
                .fill(tokens.primary)
                .frame(width: 6.5, height: 6.5)
                .frame(width: 12, height: 12)
        case .awaitingPermission:
            Circle()
                .fill(tokens.warning)
                .frame(width: 6.5, height: 6.5)
                .frame(width: 12, height: 12)
        case .failed:
            Circle()
                .fill(tokens.danger)
                .frame(width: 6.5, height: 6.5)
                .frame(width: 12, height: 12)
        default:
            Image(systemName: "bubble.left")
                .font(.system(size: 10))
                .foregroundStyle(tokens.mutedForeground)
                .frame(width: 12, height: 12)
        }
    }

    private func commitRename(sessionID: String) {
        let trimmed = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        renamingSessionID = nil
        Task {
            await state.renameSession(
                id: sessionID,
                title: trimmed.isEmpty ? nil : trimmed,
                onHost: SartoState.localHostID
            )
        }
    }

    private func statusColor(for status: BotStatus) -> Color {
        switch status {
        case .needsYou: return tokens.warning
        case .running: return tokens.primary
        case .watching: return tokens.success
        case .paused: return tokens.placeholder
        case .idle: return tokens.mutedForeground
        }
    }
}

// MARK: - Redesigned PrismDesign Setup & Configuration Sheet (reuses RunSetupPanelView)

struct BotConfigSheet: View {
    @Bindable var state: SartoState
    let editing: BotView?
    let makeRunSetupSections: (String, String?, String?, String?) -> [PrismAgentMenuSection]
    let onFixAgent: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    @State private var name: String = ""
    @State private var agentId: String = "claude-code"
    @State private var model: String? = nil
    @State private var effort: String? = nil
    @State private var mode: String? = nil
    @State private var paused: Bool = false
    @State private var isSaving: Bool = false
    @State private var showModelPopover: Bool = false
    @State private var showDeleteConfirm: Bool = false
    @State private var modelCardHovered: Bool = false
    @FocusState private var nameFocused: Bool

    private var usableAgents: [AgentStatusInfo] {
        let candidates = state.selectableAgents.filter {
            let avail = state.agentAvailability[$0.id]?.canStart ?? ($0.state == "ready" || $0.state == "available")
            return avail
        }
        return candidates.isEmpty ? state.selectableAgents : candidates
    }

    private var currentSections: [PrismAgentMenuSection] {
        makeRunSetupSections(agentId, model, effort, mode)
    }

    private var currentSection: PrismAgentMenuSection? {
        currentSections.first(where: { $0.id == agentId }) ?? currentSections.first
    }

    private var displayedAgentName: String {
        currentSection?.agent.name
            ?? state.agents.first(where: { $0.id == agentId })?.name
            ?? agentId
    }

    private var displayedBrandColor: Color {
        currentSection?.agent.brandColor ?? tokens.primary
    }

    private var displayedModelName: String {
        guard let model, !model.isEmpty else {
            return l10n.tr("bots.field.defaultModel")
        }
        if let opts = state.agentOptionsById[agentId]?.config.first(where: { $0.category == "model" }),
           let choice = opts.choices?.first(where: { $0.value == model || $0.shownAs == model }) {
            return choice.name
        }
        if let sec = currentSection,
           let m = sec.models.first(where: { $0.id == model || $0.name == model }) {
            return m.name
        }
        return model
    }

    private var displayedEffortName: String? {
        guard let effort, !effort.isEmpty else { return nil }
        if let sec = currentSection,
           let lvl = sec.effortLevels.first(where: { $0.id == effort }) {
            return lvl.label
        }
        return effort
    }

    private var displayedModeName: String? {
        guard let mode, !mode.isEmpty else { return nil }
        if let sec = currentSection,
           let m = sec.modes.first(where: { $0.id == mode }) {
            return m.name
        }
        return mode
    }

    private var hasCustomRunSetup: Bool {
        model != nil || effort != nil || mode != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Header
            HStack(alignment: .center, spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                        .fill(tokens.primarySoft)
                        .overlay(
                            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                .strokeBorder(tokens.primaryBorder, lineWidth: 1)
                        )
                    Image(systemName: "cpu")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(tokens.primary)
                }
                .frame(width: 38, height: 38)

                VStack(alignment: .leading, spacing: 2) {
                    Text(editing == nil ? l10n.tr("bots.createTitle") : l10n.tr("bots.editTitle"))
                        .font(.system(size: 15.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Text(editing == nil ? l10n.tr("bots.createSubtitle") : l10n.tr("bots.editSubtitle"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.mutedForeground)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 8)

                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 26, height: 26)
                        .background(tokens.surface2, in: Circle())
                        .overlay(Circle().strokeBorder(tokens.borderEtched, lineWidth: 1))
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 22)
            .padding(.top, 20)
            .padding(.bottom, 16)

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            // Body
            VStack(alignment: .leading, spacing: 14) {
                // Card 1: Name & optional Pause toggle
                VStack(alignment: .leading, spacing: 10) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(l10n.tr("bots.field.name"))
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(tokens.secondaryForeground)

                        TextField(l10n.tr("bots.field.namePlaceholder"), text: $name)
                            .textFieldStyle(.plain)
                            .font(.system(size: 13))
                            .foregroundStyle(tokens.foreground)
                            .focused($nameFocused)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(
                                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                    .fill(tokens.codeBackground)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                    .strokeBorder(
                                        nameFocused ? tokens.primaryBorder : tokens.borderEtched,
                                        lineWidth: 1
                                    )
                            )
                    }

                    if editing != nil {
                        Rectangle().fill(tokens.borderEtched).frame(height: 1)

                        HStack(alignment: .center, spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(l10n.tr("bots.field.pauseTitle"))
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(tokens.foreground)
                                Text(l10n.tr("bots.field.pauseSubtitle"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(tokens.mutedForeground)
                            }
                            Spacer()
                            Toggle("", isOn: $paused)
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .controlSize(.small)
                        }
                    }
                }
                .padding(14)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                        .fill(tokens.surface1)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                        .strokeBorder(tokens.borderEtched, lineWidth: 1)
                )

                // Card 2: Fixed Agent & Model Picker (embeds real RunSetupPanelView)
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(l10n.tr("bots.field.fixedModel"))
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(tokens.secondaryForeground)
                        Spacer()
                        if hasCustomRunSetup {
                            Button {
                                model = nil
                                effort = nil
                                mode = nil
                            } label: {
                                Text(l10n.tr("bots.field.resetModel"))
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(tokens.primary)
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    Button {
                        state.ensureAgentOptionsLoaded(for: agentId)
                        showModelPopover = true
                    } label: {
                        HStack(spacing: 10) {
                            Circle()
                                .fill(displayedBrandColor)
                                .frame(width: 9, height: 9)

                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(displayedAgentName)
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(tokens.foreground)
                                    Text("·")
                                        .foregroundStyle(tokens.mutedForeground)
                                    Text(displayedModelName)
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundStyle(model == nil ? tokens.mutedForeground : tokens.foreground)
                                        .lineLimit(1)
                                }

                                if displayedEffortName != nil || displayedModeName != nil {
                                    HStack(spacing: 6) {
                                        if let eff = displayedEffortName {
                                            metaPill(eff, accent: true)
                                        }
                                        if let m = displayedModeName {
                                            metaPill(m, accent: false)
                                        }
                                    }
                                }
                            }

                            Spacer(minLength: 8)

                            HStack(spacing: 4) {
                                Text(l10n.tr("bots.field.changeModel"))
                                    .font(.system(size: 11.5, weight: .medium))
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.system(size: 9.5, weight: .semibold))
                            }
                            .foregroundStyle(tokens.secondaryForeground)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(
                                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                    .fill(tokens.surface2)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                    .strokeBorder(tokens.borderEtched, lineWidth: 1)
                            )
                        }
                        .padding(11)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .fill(modelCardHovered ? tokens.surface2 : tokens.codeBackground)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .strokeBorder(
                                    (showModelPopover || modelCardHovered) ? tokens.primaryBorder : tokens.borderEtched,
                                    lineWidth: 1
                                )
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { modelCardHovered = $0 }
                    .popover(isPresented: $showModelPopover, arrowEdge: .bottom) {
                        RunSetupPanelView(
                            sections: currentSections,
                            selectedAgentID: agentId,
                            initialFocus: .model,
                            onInspectAgent: { id in
                                state.ensureAgentOptionsLoaded(for: id)
                            },
                            onChooseAgent: { id in
                                if agentId != id {
                                    agentId = id
                                    model = nil
                                    effort = nil
                                    mode = nil
                                    state.ensureAgentOptionsLoaded(for: id)
                                }
                            },
                            onSelectModel: { id, shownModelID in
                                if agentId != id {
                                    agentId = id
                                    effort = nil
                                    mode = nil
                                }
                                let rawModel = resolveRawModelValue(agentId: id, shownOrRaw: shownModelID)
                                if model != rawModel {
                                    model = rawModel
                                    // Clear effort if no longer valid for the newly chosen model.
                                    if let curEffort = effort,
                                       let levels = state.agentOptionsById[id]?.levels?[rawModel]?.choices,
                                       !levels.contains(where: { $0.value == curEffort }) {
                                        effort = nil
                                    }
                                }
                            },
                            onSelectMode: { id, modeVal in
                                if agentId != id {
                                    agentId = id
                                    model = nil
                                    effort = nil
                                }
                                mode = modeVal
                            },
                            onSelectEffort: { id, effortVal in
                                if agentId != id {
                                    agentId = id
                                    model = nil
                                    mode = nil
                                }
                                effort = effortVal
                            },
                            onToggleOption: { _, _, _ in },
                            onSetPinnedModels: { id, pinned in
                                await state.setPinnedModels(agentId: id, models: pinned)
                            },
                            onFixAgent: { id in
                                showModelPopover = false
                                onFixAgent(id)
                            },
                            onDone: {
                                showModelPopover = false
                            }
                        )
                        .environment(\.prismTokens, tokens)
                        .environment(\.prismL10n, l10n)
                        .preferredColorScheme(state.palette.colorScheme)
                    }

                    Text(l10n.tr("bots.field.fixedModelHint"))
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)
                }
                .padding(14)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                        .fill(tokens.surface1)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                        .strokeBorder(tokens.borderEtched, lineWidth: 1)
                )

                // Compact Capability Strip (subtle, no heavy cards)
                if editing == nil {
                    VStack(alignment: .leading, spacing: 7) {
                        capabilityLine(icon: "brain", text: l10n.tr("bots.capability.memory"))
                        capabilityLine(icon: "wand.and.stars", text: l10n.tr("bots.capability.autonomous"))
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                            .fill(tokens.surface1.opacity(0.65))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                            .strokeBorder(tokens.borderEtched, lineWidth: 1)
                    )
                }
            }
            .padding(.horizontal, 22)
            .padding(.vertical, 16)

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            // Footer
            HStack(spacing: 10) {
                if editing != nil {
                    Button {
                        showDeleteConfirm = true
                    } label: {
                        Text(l10n.tr("bots.action.delete"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(tokens.danger)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6.5)
                            .background(
                                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                    .fill(tokens.dangerSoft)
                            )
                    }
                    .buttonStyle(.plain)
                }

                Spacer()

                Button {
                    dismiss()
                } label: {
                    Text(l10n.tr("bots.action.cancel"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(tokens.foreground)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6.5)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .fill(tokens.surface2)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .strokeBorder(tokens.borderEtched, lineWidth: 1)
                        )
                }
                .buttonStyle(.plain)

                let canSubmit = !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !isSaving
                Button {
                    Task { await submit() }
                } label: {
                    HStack(spacing: 6) {
                        if isSaving {
                            ProgressView()
                                .controlSize(.mini)
                                .tint(tokens.onPrimary)
                        }
                        Text(editing == nil ? l10n.tr("bots.action.create") : l10n.tr("bots.action.save"))
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .foregroundStyle(tokens.onPrimary)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 6.5)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(tokens.primary)
                    )
                }
                .buttonStyle(.plain)
                .disabled(!canSubmit)
                .opacity(canSubmit ? 1 : 0.45)
            }
            .padding(.horizontal, 22)
            .padding(.vertical, 14)
            .background(tokens.surface1.opacity(0.45))
        }
        .frame(width: 520)
        .background(tokens.background)
        .alert(l10n.tr("bots.action.deleteConfirmTitle"), isPresented: $showDeleteConfirm) {
            Button(l10n.tr("bots.action.cancel"), role: .cancel) {}
            Button(l10n.tr("bots.action.delete"), role: .destructive) {
                if let existing = editing {
                    Task {
                        await state.deleteBot(id: existing.id)
                        dismiss()
                    }
                }
            }
        } message: {
            Text(l10n.tr("bots.action.deleteConfirmMessage"))
        }
        .onAppear {
            if let existing = editing {
                name = existing.name
                agentId = existing.agentId
                model = existing.model
                effort = existing.effort
                mode = existing.mode
                paused = existing.paused
            } else {
                name = l10n.tr("bots.sectionTitle")
                if let first = usableAgents.first {
                    agentId = first.id
                }
                model = nil
                effort = nil
                mode = nil
                paused = false
            }
            state.ensureAgentOptionsLoaded(for: agentId)
        }
    }

    @ViewBuilder
    private func metaPill(_ label: String, accent: Bool) -> some View {
        Text(label)
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(accent ? tokens.primary : tokens.secondaryForeground)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 2)
            .background(
                Capsule().fill(accent ? tokens.primarySoft : tokens.surface3)
            )
    }

    @ViewBuilder
    private func capabilityLine(icon: String, text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(tokens.primary)
                .frame(width: 14)
                .padding(.top, 1.5)
            Text(text)
                .font(.system(size: 11.5))
                .foregroundStyle(tokens.secondaryForeground)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func resolveRawModelValue(agentId: String, shownOrRaw: String) -> String {
        if let modelOpt = state.agentOptionsById[agentId]?.config.first(where: { $0.category == "model" }),
           let match = modelOpt.choices?.first(where: { $0.value == shownOrRaw || $0.shownAs == shownOrRaw }) {
            return match.value
        }
        return shownOrRaw
    }

    private func submit() async {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return }
        isSaving = true
        defer { isSaving = false }

        if let existing = editing {
            await state.updateBot(
                id: existing.id,
                patch: BotPatch(
                    name: trimmedName,
                    agentId: agentId,
                    model: .some(model),
                    effort: .some(effort),
                    mode: .some(mode),
                    paused: paused
                )
            )
            dismiss()
        } else {
            let draft = BotDraft(
                name: trimmedName,
                agentId: agentId,
                model: model,
                effort: effort,
                mode: mode
            )
            if await state.createBot(draft) != nil {
                dismiss()
                await state.newBotSession()
            }
        }
    }
}

// MARK: - Redesigned Bot Commander Right Inspector Panel (Watches · Dual-Layer Memory · SOUL)

struct BotCommanderInspectorView: View {
    @Bindable var state: SartoState
    let bot: BotView

    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    private enum Tab { case watches, memory, soul }
    private enum MemorySubTab { case exclusive, projects }

    @State private var activeTab: Tab = .watches
    @State private var memorySubTab: MemorySubTab = .exclusive
    @State private var memoryQuery: String = ""
    @State private var editingMemory: MemoryEntryInfo? = nil
    @State private var showingMemoryEditor: Bool = false
    @State private var selectedProjectPath: String? = nil
    @State private var projectMemories: [MemoryEntryInfo] = []
    @State private var isLoadingProjectMemories: Bool = false
    @State private var expandedProjectEntryIDs: Set<String> = []
    @State private var draftSoul: String = ""
    @State private var soulDirty: Bool = false
    @State private var savedFlash: Bool = false

    private var pendingEscalations: [BotEscalation] {
        bot.escalations.filter { $0.status == .pending }
    }

    private var currentSessionID: String? {
        state.selectedSessionSummary?.id
    }

    private var fixedModelCaption: String {
        let agentName = state.agents.first(where: { $0.id == bot.agentId })?.name ?? bot.agentId
        guard let model = bot.model, !model.isEmpty else { return agentName }
        let displayModel = state.agentOptionsById[bot.agentId]?.config
            .first(where: { $0.category == "model" })?
            .choices?.first(where: { $0.value == model })?.name ?? model
        if let effort = bot.effort, !effort.isEmpty {
            return "\(agentName) · \(displayModel) · \(effort)"
        }
        return "\(agentName) · \(displayModel)"
    }

    private var filteredBotMemories: [MemoryEntryInfo] {
        let q = memoryQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return state.botMemories }
        return state.botMemories.filter {
            $0.title.lowercased().contains(q)
                || $0.description.lowercased().contains(q)
                || $0.body.lowercased().contains(q)
        }
    }

    private var projectsWithMemory: [MemoryProjectInfo] {
        let nonEmpty = state.botMemoryProjects.filter { $0.count > 0 }
        return nonEmpty.isEmpty ? state.botMemoryProjects : nonEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 9) {
                ZStack(alignment: .bottomTrailing) {
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(tokens.primarySoft)
                        .overlay(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .strokeBorder(tokens.primaryBorder, lineWidth: 1)
                        )
                    Image(systemName: "cpu")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.primary)
                }
                .frame(width: 28, height: 28)

                VStack(alignment: .leading, spacing: 1.5) {
                    HStack(spacing: 5) {
                        Text(bot.name)
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(tokens.foreground)
                            .lineLimit(1)
                        if bot.paused {
                            Text(l10n.tr("bots.status.paused"))
                                .font(.system(size: 9.5, weight: .medium))
                                .foregroundStyle(tokens.mutedForeground)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(tokens.surface3, in: Capsule())
                        }
                    }
                    Text(fixedModelCaption)
                        .font(.system(size: 10.5))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 4)

                HStack(spacing: 4) {
                    Button {
                        Task { await state.updateBot(id: bot.id, patch: BotPatch(paused: !bot.paused)) }
                    } label: {
                        Image(systemName: bot.paused ? "play.fill" : "pause.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(bot.paused ? tokens.primary : tokens.secondaryForeground)
                            .frame(width: 24, height: 24)
                            .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(bot.paused ? l10n.tr("bots.action.resume") : l10n.tr("bots.action.pause"))

                    Button {
                        state.editingBot = bot
                        state.showingNewBotSheet = true
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.secondaryForeground)
                            .frame(width: 24, height: 24)
                            .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(l10n.tr("bots.action.settings"))
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            // 3-Segment Prism Tab Bar
            HStack(spacing: 3) {
                tabButton(
                    title: l10n.tr("bots.inspector.watchesTab"),
                    tab: .watches,
                    badge: pendingEscalations.count,
                    badgeWarning: true
                )
                tabButton(
                    title: l10n.tr("bots.inspector.memoryTab"),
                    tab: .memory,
                    badge: state.botMemories.count,
                    badgeWarning: false
                )
                tabButton(
                    title: l10n.tr("bots.inspector.soulTab"),
                    tab: .soul,
                    badge: 0,
                    badgeWarning: false
                )
            }
            .padding(3)
            .background(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .fill(tokens.surface2)
            )
            .padding(.horizontal, 10)
            .padding(.bottom, 10)

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            switch activeTab {
            case .watches:
                watchesAndEscalationsContent
            case .memory:
                structuredMemoryContent
            case .soul:
                soulEditorContent
            }
        }
        .frame(width: 324)
        .background(tokens.surface1)
        .sheet(isPresented: $showingMemoryEditor) {
            BotMemoryEditorSheet(
                state: state,
                editing: editingMemory
            )
            .environment(\.prismTokens, tokens)
            .environment(\.prismL10n, l10n)
            .environment(\.locale, state.language.resolvedLocale)
            .preferredColorScheme(state.palette.colorScheme)
        }
        .onAppear {
            syncSoulFromBot(force: true)
            Task { await state.refreshBotMemories() }
        }
        .onChange(of: bot.id) { _, _ in
            syncSoulFromBot(force: true)
        }
        .onChange(of: bot.soulMarkdown) { _, _ in
            if !soulDirty { syncSoulFromBot(force: false) }
        }
        .onChange(of: memorySubTab) { _, next in
            if next == .projects {
                Task { await ensureProjectSelectedAndLoaded() }
            }
        }
    }

    private func syncSoulFromBot(force: Bool) {
        if force || !soulDirty {
            draftSoul = bot.soulMarkdown
            soulDirty = false
        }
    }

    private func ensureProjectSelectedAndLoaded() async {
        await state.refreshBotMemories()
        let list = projectsWithMemory
        if let sel = selectedProjectPath, list.contains(where: { $0.project == sel }) {
            await loadSelectedProjectMemories(sel)
        } else if let first = list.first {
            selectedProjectPath = first.project
            await loadSelectedProjectMemories(first.project)
        } else {
            selectedProjectPath = nil
            projectMemories = []
        }
    }

    private func loadSelectedProjectMemories(_ path: String) async {
        isLoadingProjectMemories = true
        defer { isLoadingProjectMemories = false }
        projectMemories = await state.loadProjectMemoriesForBot(projectPath: path)
    }

    @ViewBuilder
    private func tabButton(title: String, tab: Tab, badge: Int, badgeWarning: Bool) -> some View {
        let selected = activeTab == tab
        Button {
            activeTab = tab
        } label: {
            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 11, weight: selected ? .semibold : .medium))
                    .foregroundStyle(selected ? tokens.foreground : tokens.mutedForeground)
                if badge > 0 {
                    Text("\(badge)")
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(badgeWarning ? tokens.warning : tokens.mutedForeground)
                        .padding(.horizontal, 4.5)
                        .padding(.vertical, 0.5)
                        .background(
                            Capsule().fill(badgeWarning ? tokens.warningSoft : tokens.surface3)
                        )
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                    .fill(selected ? tokens.surface3 : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: Tab 1 — Watches & Escalations

    private var watchesAndEscalationsContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !pendingEscalations.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(l10n.tr("bots.inspector.escalations"))
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(tokens.warning)
                            .textCase(.uppercase)

                        ForEach(pendingEscalations) { esc in
                            escalationCard(esc)
                        }
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    Text(l10n.tr("bots.inspector.watchedSessions"))
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .textCase(.uppercase)

                    if bot.watches.isEmpty {
                        Text(l10n.tr("bots.inspector.noWatches"))
                            .font(.system(size: 11.5))
                            .foregroundStyle(tokens.mutedForeground)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                    .fill(tokens.surface2)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                    .strokeBorder(tokens.borderEtched, lineWidth: 1)
                            )
                    } else {
                        ForEach(bot.watches) { watch in
                            watchCard(watch)
                        }
                    }
                }
            }
            .padding(12)
        }
    }

    @ViewBuilder
    private func escalationCard(_ esc: BotEscalation) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(esc.hostName)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tokens.primary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(tokens.primarySoft, in: Capsule())

                if esc.request.risky {
                    Text(l10n.tr("bots.inspector.badge.risky"))
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(tokens.danger)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(tokens.dangerSoft, in: Capsule())
                }

                Spacer()

                Button {
                    Task {
                        let targetHost = esc.hostId ?? SartoState.localHostID
                        if state.activeHostID != targetHost {
                            _ = await state.switchActiveHost(to: targetHost)
                        }
                        await state.selectSession(esc.sessionId)
                    }
                } label: {
                    Image(systemName: "arrow.up.right.square")
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.secondaryForeground)
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.action.jumpToSession"))
            }

            Text(esc.sessionTitle ?? esc.sessionId)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)

            Text(esc.summary)
                .font(.system(size: 11.5))
                .foregroundStyle(tokens.secondaryForeground)
                .fixedSize(horizontal: false, vertical: true)

            if let rec = esc.recommendation, !rec.isEmpty {
                Text(String(format: l10n.tr("bots.inspector.recommendation"), rec))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(tokens.primary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(tokens.primarySoft, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
            }

            if !esc.request.options.isEmpty {
                HStack(spacing: 6) {
                    ForEach(esc.request.options.prefix(3)) { option in
                        let isAllow = option.kind == "allow_once" || option.kind == "allow_always"
                        let isReject = option.kind == "reject_once" || option.kind == "reject_always"
                        Button {
                            Task {
                                await state.respondBotEscalation(
                                    botId: bot.id,
                                    escalationId: esc.id,
                                    optionId: option.id
                                )
                            }
                        } label: {
                            Text(option.name)
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(
                                    isAllow ? tokens.onPrimary : (isReject ? tokens.danger : tokens.foreground)
                                )
                                .padding(.horizontal, 9)
                                .padding(.vertical, 5)
                                .background(
                                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                        .fill(isAllow ? tokens.primary : (isReject ? tokens.dangerSoft : tokens.surface3))
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(10)
        .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.warning.opacity(0.45), lineWidth: 1)
        )
    }

    @ViewBuilder
    private func watchCard(_ watch: BotWatchTarget) -> some View {
        let belongsToThisChat = currentSessionID != nil && watch.botSessionId == currentSessionID
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(watch.hostName)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(tokens.surface3, in: Capsule())

                if watch.botSessionId != nil {
                    Text(
                        belongsToThisChat
                            ? l10n.tr("bots.inspector.badge.thisChat")
                            : l10n.tr("bots.inspector.badge.otherChat")
                    )
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(belongsToThisChat ? tokens.primary : tokens.mutedForeground)
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 1.5)
                    .background(
                        (belongsToThisChat ? tokens.primarySoft : tokens.surface3),
                        in: Capsule()
                    )
                }

                if watch.keepWarm {
                    Text(l10n.tr("bots.inspector.badge.keepWarm"))
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(tokens.success)
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 1.5)
                        .background(tokens.successSoft, in: Capsule())
                }

                Spacer()

                Button {
                    Task { await state.unwatchSessionWithBot(botId: bot.id, watchId: watch.id) }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 18, height: 18)
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.action.unwatch"))
            }

            Button {
                Task { await state.jumpToWatchedSession(watch) }
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(watch.sessionTitle ?? watch.sessionId)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                    if let note = watch.note, !note.isEmpty {
                        Text(note)
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(10)
        .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.borderEtched, lineWidth: 1)
        )
    }

    // MARK: Tab 2 — Structured Memory (Exclusive Bot Memory + Project Memory Browser)

    private var structuredMemoryContent: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                subScopeChip(
                    title: "\(l10n.tr("bots.inspector.memory.exclusive")) (\(state.botMemories.count))",
                    active: memorySubTab == .exclusive
                ) {
                    memorySubTab = .exclusive
                }
                subScopeChip(
                    title: l10n.tr("bots.inspector.memory.projects"),
                    active: memorySubTab == .projects
                ) {
                    memorySubTab = .projects
                }
                Spacer()
                if memorySubTab == .exclusive {
                    Button {
                        editingMemory = nil
                        showingMemoryEditor = true
                    } label: {
                        HStack(spacing: 3.5) {
                            Image(systemName: "plus")
                                .font(.system(size: 10, weight: .semibold))
                            Text(l10n.tr("bots.action.addMemory"))
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .foregroundStyle(tokens.onPrimary)
                        .padding(.horizontal, 8.5)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .fill(tokens.primary)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            if memorySubTab == .exclusive {
                exclusiveMemoryList
            } else {
                projectMemoryBrowser
            }
        }
    }

    @ViewBuilder
    private func subScopeChip(title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11, weight: active ? .semibold : .medium))
                .foregroundStyle(active ? tokens.primary : tokens.secondaryForeground)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(
                    Capsule().fill(active ? tokens.primarySoft : tokens.surface2)
                )
                .overlay(
                    Capsule().strokeBorder(active ? tokens.primaryBorder : tokens.borderEtched, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
    }

    private var exclusiveMemoryList: some View {
        VStack(spacing: 8) {
            if !state.botMemories.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)
                    TextField(l10n.tr("bots.inspector.memory.searchPlaceholder"), text: $memoryQuery)
                        .textFieldStyle(.plain)
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.foreground)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(tokens.codeBackground)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .strokeBorder(tokens.borderEtched, lineWidth: 1)
                )
                .padding(.horizontal, 12)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    if filteredBotMemories.isEmpty {
                        Text(l10n.tr("bots.inspector.memory.emptyExclusive"))
                            .font(.system(size: 11.5))
                            .foregroundStyle(tokens.mutedForeground)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                    .fill(tokens.surface2)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                    .strokeBorder(tokens.borderEtched, lineWidth: 1)
                            )
                    } else {
                        ForEach(filteredBotMemories) { entry in
                            botMemoryEntryCard(entry)
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
            }
        }
    }

    @ViewBuilder
    private func botMemoryEntryCard(_ entry: MemoryEntryInfo) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .top, spacing: 6) {
                Text(entry.title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Spacer(minLength: 4)
                HStack(spacing: 4) {
                    Button {
                        editingMemory = entry
                        showingMemoryEditor = true
                    } label: {
                        Image(systemName: "pencil")
                            .font(.system(size: 10.5))
                            .foregroundStyle(tokens.secondaryForeground)
                            .frame(width: 20, height: 20)
                            .background(tokens.surface3, in: RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(l10n.tr("settings.common.edit"))

                    Button {
                        Task { _ = await state.removeBotMemory(id: entry.id) }
                    } label: {
                        Image(systemName: "trash")
                            .font(.system(size: 10))
                            .foregroundStyle(tokens.danger)
                            .frame(width: 20, height: 20)
                            .background(tokens.dangerSoft, in: RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(l10n.tr("settings.common.delete"))
                }
            }

            if !entry.description.isEmpty {
                Text(entry.description)
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(2)
            }

            if !entry.body.isEmpty {
                Text(entry.body)
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(3)
            }
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .fill(tokens.surface2)
        )
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.borderEtched, lineWidth: 1)
        )
    }

    private var projectMemoryBrowser: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(l10n.tr("bots.inspector.memory.projectsReadOnlyHint"))
                .font(.system(size: 11))
                .foregroundStyle(tokens.mutedForeground)
                .padding(.horizontal, 12)

            if projectsWithMemory.isEmpty {
                Text(l10n.tr("bots.inspector.memory.emptyProjects"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.mutedForeground)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                            .fill(tokens.surface2)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                            .strokeBorder(tokens.borderEtched, lineWidth: 1)
                    )
                    .padding(.horizontal, 12)
                Spacer()
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(projectsWithMemory) { proj in
                            let active = selectedProjectPath == proj.project
                            Button {
                                selectedProjectPath = proj.project
                                Task { await loadSelectedProjectMemories(proj.project) }
                            } label: {
                                Text("\(proj.name) (\(proj.count))")
                                    .font(.system(size: 11, weight: active ? .semibold : .medium))
                                    .foregroundStyle(active ? tokens.foreground : tokens.mutedForeground)
                                    .padding(.horizontal, 8.5)
                                    .padding(.vertical, 4)
                                    .background(
                                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                            .fill(active ? tokens.surface3 : tokens.surface2)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                            .strokeBorder(active ? tokens.primaryBorder : tokens.borderEtched, lineWidth: 1)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 12)
                }

                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        if isLoadingProjectMemories {
                            HStack {
                                Spacer()
                                ProgressView().controlSize(.small)
                                Spacer()
                            }
                            .padding(20)
                        } else if projectMemories.isEmpty {
                            Text(l10n.tr("bots.inspector.memory.emptyProjectEntries"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(tokens.mutedForeground)
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                        .fill(tokens.surface2)
                                )
                        } else {
                            ForEach(projectMemories) { entry in
                                let expanded = expandedProjectEntryIDs.contains(entry.id)
                                Button {
                                    if expanded { expandedProjectEntryIDs.remove(entry.id) }
                                    else { expandedProjectEntryIDs.insert(entry.id) }
                                } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(entry.title)
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(tokens.foreground)
                                        if !entry.description.isEmpty {
                                            Text(entry.description)
                                                .font(.system(size: 11))
                                                .foregroundStyle(tokens.secondaryForeground)
                                                .lineLimit(expanded ? nil : 2)
                                        }
                                        if expanded && !entry.body.isEmpty {
                                            Text(entry.body)
                                                .font(.system(size: 11))
                                                .foregroundStyle(tokens.mutedForeground)
                                                .padding(.top, 2)
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(10)
                                    .background(
                                        RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                            .fill(tokens.surface2)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                                            .strokeBorder(tokens.borderEtched, lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 12)
                }
            }
        }
    }

    // MARK: Tab 3 — SOUL Charter Editor

    private var soulEditorContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(l10n.tr("bots.inspector.soulHint"))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(2)
                Spacer(minLength: 4)
                if savedFlash {
                    Text(l10n.tr("bots.inspector.saved"))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(tokens.success)
                }
                Button {
                    Task {
                        let ok = await state.saveBotSoul(id: bot.id, content: draftSoul)
                        if ok {
                            soulDirty = false
                            savedFlash = true
                            try? await Task.sleep(for: .seconds(1.5))
                            savedFlash = false
                        }
                    }
                } label: {
                    Text(l10n.tr("bots.action.save"))
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(soulDirty ? tokens.onPrimary : tokens.secondaryForeground)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4.5)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                .fill(soulDirty ? tokens.primary : tokens.surface2)
                        )
                }
                .buttonStyle(.plain)
                .disabled(!soulDirty)
            }
            .padding(.horizontal, 12)
            .padding(.top, 10)

            TextEditor(text: Binding(
                get: { draftSoul },
                set: { next in
                    draftSoul = next
                    soulDirty = (next != bot.soulMarkdown)
                }
            ))
            .font(.system(size: 11.5, design: .monospaced))
            .scrollContentBackground(.hidden)
            .padding(8)
            .background(tokens.codeBackground, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .strokeBorder(tokens.borderEtched, lineWidth: 1)
            )
            .padding(.horizontal, 10)
            .padding(.bottom, 10)
        }
    }
}

// MARK: - Bot Exclusive Memory Entry Editor Sheet (PrismDesign)

private struct BotMemoryEditorSheet: View {
    @Bindable var state: SartoState
    let editing: MemoryEntryInfo?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    @State private var title: String = ""
    @State private var descriptionText: String = ""
    @State private var bodyText: String = ""
    @State private var errorMessage: String? = nil
    @State private var isSaving: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(editing == nil ? l10n.tr("settings.memory.add") : l10n.tr("settings.common.edit"))
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 24, height: 24)
                        .background(tokens.surface2, in: Circle())
                }
                .buttonStyle(.plain)
            }

            if let err = errorMessage {
                Text(err)
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.danger)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(tokens.dangerSoft, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
            }

            VStack(alignment: .leading, spacing: 5) {
                Text(l10n.tr("settings.memory.fieldTitle"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                TextField("", text: $title)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .padding(8)
                    .background(tokens.codeBackground, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
            }

            VStack(alignment: .leading, spacing: 5) {
                Text(l10n.tr("settings.memory.fieldDesc"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                TextField("", text: $descriptionText)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12.5))
                    .padding(8)
                    .background(tokens.codeBackground, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
            }

            VStack(alignment: .leading, spacing: 5) {
                Text(l10n.tr("settings.memory.fieldBody"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                TextEditor(text: $bodyText)
                    .font(.system(size: 12))
                    .scrollContentBackground(.hidden)
                    .padding(6)
                    .frame(minHeight: 140)
                    .background(tokens.codeBackground, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
            }

            HStack {
                Spacer()
                Button { dismiss() } label: {
                    Text(l10n.tr("bots.action.cancel"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(tokens.foreground)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).strokeBorder(tokens.borderEtched, lineWidth: 1))
                }
                .buttonStyle(.plain)

                let canSave = !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !isSaving
                Button {
                    Task {
                        isSaving = true
                        errorMessage = nil
                        let err = await state.saveBotMemory(
                            id: editing?.id,
                            title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                            description: descriptionText.trimmingCharacters(in: .whitespacesAndNewlines),
                            body: bodyText
                        )
                        isSaving = false
                        if let err { errorMessage = err }
                        else { dismiss() }
                    }
                } label: {
                    Text(l10n.tr("bots.action.save"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.onPrimary)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 6)
                        .background(tokens.primary, in: RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(!canSave)
                .opacity(canSave ? 1 : 0.45)
            }
        }
        .padding(20)
        .frame(width: 460)
        .background(tokens.background)
        .onAppear {
            if let editing {
                title = editing.title
                descriptionText = editing.description
                bodyText = editing.body
            }
        }
    }
}

// MARK: - Singleton "Watch with Commander" Pill for Regular Sessions

struct SessionBotWatchPill: View {
    @Bindable var state: SartoState
    let hostId: String
    let sessionId: String

    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    var body: some View {
        if let watch = state.activeWatch(hostId: hostId, sessionId: sessionId) {
            Button {
                Task { await state.unwatchSessionWithBot(botId: watch.botId, watchId: watch.id) }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "eye.fill")
                        .font(.system(size: 10, weight: .semibold))
                    Text(l10n.tr("bots.inspector.badge.proxy"))
                        .font(.system(size: 11, weight: .medium))
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .bold))
                }
                .foregroundStyle(tokens.primary)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(tokens.primarySoft, in: Capsule())
                .overlay(Capsule().strokeBorder(tokens.primaryBorder, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .help(l10n.tr("bots.action.unwatch"))
        } else if let bot = state.bot {
            Button {
                Task {
                    await state.watchSessionWithBot(
                        botId: bot.id,
                        hostId: hostId,
                        sessionId: sessionId
                    )
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "cpu")
                        .font(.system(size: 10, weight: .medium))
                    Text(String(format: l10n.tr("bots.action.watchWithBot"), bot.name))
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(tokens.secondaryForeground)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(tokens.surface2, in: Capsule())
                .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
            }
            .buttonStyle(.plain)
        }
    }
}
