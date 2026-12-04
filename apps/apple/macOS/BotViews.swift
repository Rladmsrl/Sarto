import SwiftUI
import SartoProtocol
import PrismDesign

// MARK: - Sidebar Section: Commander Bots

struct BotSidebarSectionView: View {
    @Bindable var state: SartoState
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isExpanded: Bool = true
    @State private var hoveredBotID: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Button {
                    withAnimation(PrismSpringSpec.snappy.animation(tier: state.motionTier, reduceMotion: reduceMotion)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 8.5, weight: .semibold))
                            .foregroundStyle(tokens.mutedForeground)
                            .frame(width: 10)
                        Image(systemName: "cpu")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.primary)
                        Text(l10n.tr("bots.sectionTitle"))
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(tokens.mutedForeground)
                            .textCase(.uppercase)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if state.totalBotEscalationCount > 0 {
                    Text("\(state.totalBotEscalationCount)")
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.warning)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(tokens.warningSoft, in: Capsule())
                }

                Spacer(minLength: 0)

                Button {
                    state.editingBot = nil
                    state.showingNewBotSheet = true
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(tokens.secondaryForeground)
                        .frame(width: 18, height: 18)
                        .background(tokens.hoverWash, in: RoundedRectangle(cornerRadius: tokens.rXS))
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.newBot"))
            }
            .padding(.horizontal, 8)
            .padding(.top, 6)
            .padding(.bottom, 3)

            if isExpanded {
                if state.bots.isEmpty {
                    Button {
                        state.editingBot = nil
                        state.showingNewBotSheet = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 11))
                                .foregroundStyle(tokens.primary)
                            Text(l10n.tr("bots.newBot"))
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(tokens.secondaryForeground)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(tokens.surface1, in: RoundedRectangle(cornerRadius: tokens.rSM))
                        .overlay(
                            RoundedRectangle(cornerRadius: tokens.rSM)
                                .strokeBorder(tokens.borderEtched, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                    .padding(.horizontal, 4)
                    .padding(.bottom, 4)
                } else {
                    ForEach(state.bots) { bot in
                        botRow(bot)
                    }
                }
            }
        }
        .padding(.bottom, 4)
    }

    @ViewBuilder
    private func botRow(_ bot: BotView) -> some View {
        let isSelected = state.selectedBot?.id == bot.id
        let isHovered = hoveredBotID == bot.id
        Button {
            Task { await state.openBot(bot) }
        } label: {
            HStack(spacing: 8) {
                Circle()
                    .fill(statusColor(for: bot.status))
                    .frame(width: 7, height: 7)

                VStack(alignment: .leading, spacing: 1) {
                    Text(bot.name)
                        .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                    Text(statusSubtitle(for: bot))
                        .font(.system(size: 10))
                        .foregroundStyle(tokens.mutedForeground)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if bot.pendingEscalationCount > 0 {
                    Text("\(bot.pendingEscalationCount)")
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.warning)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(tokens.warningSoft, in: Capsule())
                } else if !bot.watches.isEmpty {
                    Text("\(bot.watches.count)")
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(tokens.primary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(tokens.primarySoft, in: Capsule())
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: tokens.rSM)
                    .fill(isSelected ? tokens.activeWash : (isHovered ? tokens.hoverWash : Color.clear))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            hoveredBotID = hovering ? bot.id : (hoveredBotID == bot.id ? nil : hoveredBotID)
        }
        .contextMenu {
            Button(l10n.tr("bots.action.openChat")) {
                Task { await state.openBot(bot) }
            }
            Button(l10n.tr("bots.action.settings")) {
                state.editingBot = bot
                state.showingNewBotSheet = true
            }
            Button(bot.paused ? l10n.tr("bots.action.resume") : l10n.tr("bots.action.pause")) {
                Task { await state.updateBot(id: bot.id, patch: BotPatch(paused: !bot.paused)) }
            }
            Divider()
            Button(l10n.tr("bots.action.delete"), role: .destructive) {
                Task { await state.deleteBot(id: bot.id) }
            }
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

    private func statusSubtitle(for bot: BotView) -> String {
        switch bot.status {
        case .needsYou: return l10n.tr("bots.status.needsYou")
        case .running: return l10n.tr("bots.status.running")
        case .watching: return String(format: l10n.tr("bots.status.watching"), bot.watches.count)
        case .paused: return l10n.tr("bots.status.paused")
        case .idle: return policyLabel(bot.proxyPolicy)
        }
    }

    private func policyLabel(_ policy: BotProxyPolicy) -> String {
        switch policy {
        case .questionsOnly: return l10n.tr("bots.policy.questionsOnly")
        case .safeAuto: return l10n.tr("bots.policy.safeAuto")
        case .fullProxy: return l10n.tr("bots.policy.fullProxy")
        }
    }
}

// MARK: - Create / Edit Commander Bot Sheet

struct BotCreateOrEditSheet: View {
    @Bindable var state: SartoState
    let editing: BotView?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    @State private var name: String = ""
    @State private var agentId: String = "claude-code"
    @State private var model: String = ""
    @State private var proxyPolicy: BotProxyPolicy = .safeAuto
    @State private var isSaving: Bool = false

    private var usableAgents: [AgentStatusInfo] {
        let candidates = state.agents.filter { $0.state != "not-installed" && ($0.disabled ?? false) == false }
        return candidates.isEmpty ? state.agents : candidates
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text(editing == nil ? l10n.tr("bots.createTitle") : l10n.tr("bots.editTitle"))
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                Spacer()
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 24, height: 24)
                        .background(tokens.surface2, in: Circle())
                }
                .buttonStyle(.plain)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(l10n.tr("bots.field.name"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)
                TextField(l10n.tr("bots.field.namePlaceholder"), text: $name)
                    .textFieldStyle(.roundedBorder)
            }

            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(l10n.tr("bots.field.agent"))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                    Picker("", selection: $agentId) {
                        ForEach(usableAgents) { agent in
                            Text(agent.name).tag(agent.id)
                        }
                    }
                    .labelsHidden()
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(l10n.tr("bots.field.model"))
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                    TextField(l10n.tr("bots.field.modelPlaceholder"), text: $model)
                        .textFieldStyle(.roundedBorder)
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                Text(l10n.tr("bots.field.proxyPolicy"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(tokens.secondaryForeground)

                ForEach(BotProxyPolicy.allCases, id: \.self) { policy in
                    policyOptionCard(policy)
                }
            }

            Spacer(minLength: 4)

            HStack {
                if let existing = editing {
                    Button(l10n.tr("bots.action.delete"), role: .destructive) {
                        Task {
                            await state.deleteBot(id: existing.id)
                            dismiss()
                        }
                    }
                    .buttonStyle(.bordered)
                }
                Spacer()
                Button(l10n.tr("bots.action.cancel")) {
                    dismiss()
                }
                .buttonStyle(.bordered)

                Button(editing == nil ? l10n.tr("bots.action.create") : l10n.tr("bots.action.save")) {
                    Task { await submit() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSaving)
            }
        }
        .padding(20)
        .frame(width: 460)
        .background(tokens.background)
        .onAppear {
            if let existing = editing {
                name = existing.name
                agentId = existing.agentId
                model = existing.model ?? ""
                proxyPolicy = existing.proxyPolicy
            } else {
                name = l10n.tr("bots.sectionTitle")
                if let first = usableAgents.first {
                    agentId = first.id
                }
                proxyPolicy = .safeAuto
            }
        }
    }

    @ViewBuilder
    private func policyOptionCard(_ policy: BotProxyPolicy) -> some View {
        let selected = proxyPolicy == policy
        Button {
            proxyPolicy = policy
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 14))
                    .foregroundStyle(selected ? tokens.primary : tokens.mutedForeground)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(policyTitle(policy))
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Text(policyDescription(policy))
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(10)
            .background(
                RoundedRectangle(cornerRadius: tokens.rMD)
                    .fill(selected ? tokens.primarySoft : tokens.surface1)
            )
            .overlay(
                RoundedRectangle(cornerRadius: tokens.rMD)
                    .strokeBorder(selected ? tokens.primaryBorder : tokens.border, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    private func policyTitle(_ policy: BotProxyPolicy) -> String {
        switch policy {
        case .questionsOnly: return l10n.tr("bots.policy.questionsOnly")
        case .safeAuto: return l10n.tr("bots.policy.safeAuto")
        case .fullProxy: return l10n.tr("bots.policy.fullProxy")
        }
    }

    private func policyDescription(_ policy: BotProxyPolicy) -> String {
        switch policy {
        case .questionsOnly: return l10n.tr("bots.policy.questionsOnly.desc")
        case .safeAuto: return l10n.tr("bots.policy.safeAuto.desc")
        case .fullProxy: return l10n.tr("bots.policy.fullProxy.desc")
        }
    }

    private func submit() async {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return }
        isSaving = true
        defer { isSaving = false }
        let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)

        if let existing = editing {
            await state.updateBot(
                id: existing.id,
                patch: BotPatch(
                    name: trimmedName,
                    agentId: agentId,
                    model: .some(trimmedModel.isEmpty ? nil : trimmedModel),
                    proxyPolicy: proxyPolicy
                )
            )
            dismiss()
        } else {
            let draft = BotDraft(
                name: trimmedName,
                agentId: agentId,
                model: trimmedModel.isEmpty ? nil : trimmedModel,
                proxyPolicy: proxyPolicy
            )
            if let created = await state.createBot(draft) {
                dismiss()
                await state.openBot(created)
            }
        }
    }
}

// MARK: - Bot Commander Right Inspector Panel

struct BotCommanderInspectorView: View {
    @Bindable var state: SartoState
    let bot: BotView

    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    private enum Tab { case watches, memory }
    private enum FileKind { case soul, memory }

    @State private var activeTab: Tab = .watches
    @State private var editingFile: FileKind = .soul
    @State private var draftSoul: String = ""
    @State private var draftMemory: String = ""
    @State private var savedFlash: Bool = false

    private var pendingEscalations: [BotEscalation] {
        bot.escalations.filter { $0.status == .pending }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 8) {
                Image(systemName: "cpu")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(tokens.primary)
                Text(bot.name)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Spacer()
                Button {
                    state.editingBot = bot
                    state.showingNewBotSheet = true
                } label: {
                    Image(systemName: "slider.horizontal.3")
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.secondaryForeground)
                        .frame(width: 24, height: 24)
                        .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rXS))
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.action.settings"))
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            // Segmented Tabs
            HStack(spacing: 4) {
                tabButton(title: l10n.tr("bots.inspector.watchesTab"), tab: .watches, badge: pendingEscalations.count)
                tabButton(title: l10n.tr("bots.inspector.memoryTab"), tab: .memory, badge: 0)
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 8)

            Divider().overlay(tokens.border)

            if activeTab == .watches {
                watchesAndEscalationsContent
            } else {
                memoryEditorContent
            }
        }
        .frame(width: 316)
        .background(tokens.surface1)
        .onAppear { syncDrafts() }
        .onChange(of: bot.id) { _, _ in syncDrafts() }
        .onChange(of: bot.soulMarkdown) { _, next in
            if draftSoul.isEmpty { draftSoul = next }
        }
        .onChange(of: bot.memoryMarkdown) { _, next in
            if draftMemory.isEmpty { draftMemory = next }
        }
    }

    private func syncDrafts() {
        draftSoul = bot.soulMarkdown
        draftMemory = bot.memoryMarkdown
    }

    @ViewBuilder
    private func tabButton(title: String, tab: Tab, badge: Int) -> some View {
        let selected = activeTab == tab
        Button {
            activeTab = tab
        } label: {
            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 11.5, weight: selected ? .semibold : .medium))
                    .foregroundStyle(selected ? tokens.foreground : tokens.mutedForeground)
                if badge > 0 {
                    Text("\(badge)")
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(tokens.warning)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(tokens.warningSoft, in: Capsule())
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: tokens.rSM)
                    .fill(selected ? tokens.surface3 : Color.clear)
            )
        }
        .buttonStyle(.plain)
    }

    private var watchesAndEscalationsContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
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
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rMD))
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
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(tokens.danger)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(tokens.dangerSoft, in: Capsule())
                }
                Spacer()
            }

            Text(esc.sessionTitle ?? esc.sessionId)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)

            Text(esc.summary)
                .font(.system(size: 11.5))
                .foregroundStyle(tokens.secondaryForeground)
                .fixedSize(horizontal: false, vertical: true)

            if let input = esc.request.rawInput, !input.isEmpty {
                Text(input)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(3)
                    .padding(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(tokens.codeBackground, in: RoundedRectangle(cornerRadius: tokens.rXS))
            }

            if let rec = esc.recommendation, !rec.isEmpty {
                Text(String(format: l10n.tr("bots.inspector.recommendation"), rec))
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.prismAmberInk)
            }

            if !esc.request.options.isEmpty {
                HStack(spacing: 6) {
                    ForEach(esc.request.options.prefix(3)) { option in
                        let isReject = option.kind.hasPrefix("reject")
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
                                .foregroundStyle(isReject ? tokens.danger : tokens.inverseInk)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: tokens.rXS)
                                        .fill(isReject ? tokens.dangerSoft : tokens.inverseFill)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(10)
        .background(tokens.warningSoft.opacity(0.45), in: RoundedRectangle(cornerRadius: tokens.rMD))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD)
                .strokeBorder(tokens.warning.opacity(0.4), lineWidth: 1)
        )
    }

    @ViewBuilder
    private func watchCard(_ watch: BotWatchTarget) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle()
                    .fill(watchStatusColor(watch.status))
                    .frame(width: 7, height: 7)
                Text(watch.sessionTitle ?? watch.sessionId)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(1)
                Spacer()
                Text(watch.hostName)
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(tokens.surface3, in: Capsule())
            }

            HStack(spacing: 5) {
                if watch.proxy {
                    pill(l10n.tr("bots.inspector.badge.proxy"), tint: tokens.primary, bg: tokens.primarySoft)
                }
                if watch.keepWarm {
                    pill(l10n.tr("bots.inspector.badge.keepWarm"), tint: tokens.success, bg: tokens.successSoft)
                }
                Spacer()
                Button {
                    Task { await state.jumpToWatchedSession(watch) }
                } label: {
                    Image(systemName: "arrow.up.forward.square")
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.secondaryForeground)
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.action.jumpToSession"))

                Button {
                    Task { await state.unwatchSessionWithBot(botId: bot.id, watchId: watch.id) }
                } label: {
                    Image(systemName: "xmark.circle")
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.mutedForeground)
                }
                .buttonStyle(.plain)
                .help(l10n.tr("bots.action.unwatch"))
            }

            if let note = watch.note, !note.isEmpty {
                Text(note)
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(2)
            }
        }
        .padding(9)
        .background(tokens.surface2, in: RoundedRectangle(cornerRadius: tokens.rMD))
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD)
                .strokeBorder(tokens.borderEtched, lineWidth: 1)
        )
    }

    private func pill(_ label: String, tint: Color, bg: Color) -> some View {
        Text(label)
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(bg, in: Capsule())
    }

    private func watchStatusColor(_ status: SessionStatus) -> Color {
        switch status {
        case .awaitingPermission: return tokens.warning
        case .running, .starting: return tokens.primary
        case .failed, .authRequired: return tokens.danger
        case .ready: return tokens.success
        case .closed: return tokens.mutedForeground
        }
    }

    private var memoryEditorContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                fileTabButton(l10n.tr("bots.inspector.soulTitle"), kind: .soul)
                fileTabButton(l10n.tr("bots.inspector.memoryTitle"), kind: .memory)
                Spacer()
                if savedFlash {
                    Text(l10n.tr("bots.inspector.saved"))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(tokens.success)
                }
                Button(l10n.tr("bots.action.save")) {
                    Task {
                        let ok = await state.saveBotFile(
                            id: bot.id,
                            file: editingFile == .soul ? "soul" : "memory",
                            content: editingFile == .soul ? draftSoul : draftMemory
                        )
                        if ok {
                            savedFlash = true
                            try? await Task.sleep(for: .seconds(1.5))
                            savedFlash = false
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
            .padding(.horizontal, 10)
            .padding(.top, 10)

            TextEditor(text: editingFile == .soul ? $draftSoul : $draftMemory)
                .font(.system(size: 11.5, design: .monospaced))
                .scrollContentBackground(.hidden)
                .padding(8)
                .background(tokens.codeBackground, in: RoundedRectangle(cornerRadius: tokens.rSM))
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rSM)
                        .strokeBorder(tokens.border, lineWidth: 1)
                )
                .padding(.horizontal, 10)
                .padding(.bottom, 10)
        }
    }

    @ViewBuilder
    private func fileTabButton(_ title: String, kind: FileKind) -> some View {
        let selected = editingFile == kind
        Button {
            editingFile = kind
        } label: {
            Text(title)
                .font(.system(size: 11, weight: selected ? .semibold : .medium))
                .foregroundStyle(selected ? tokens.primary : tokens.mutedForeground)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rXS)
                        .fill(selected ? tokens.primarySoft : Color.clear)
                )
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Quick "Watch with Commander Bot" Pill for Regular Sessions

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
        } else if state.bots.count == 1, let onlyBot = state.bots.first {
            Button {
                Task {
                    await state.watchSessionWithBot(
                        botId: onlyBot.id,
                        hostId: hostId,
                        sessionId: sessionId
                    )
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "cpu")
                        .font(.system(size: 10, weight: .medium))
                    Text(String(format: l10n.tr("bots.action.watchWithBot"), onlyBot.name))
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(tokens.secondaryForeground)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(tokens.surface2, in: Capsule())
                .overlay(Capsule().strokeBorder(tokens.border, lineWidth: 1))
            }
            .buttonStyle(.plain)
        } else if state.bots.count > 1 {
            Menu {
                ForEach(state.bots) { bot in
                    Button(String(format: l10n.tr("bots.action.watchWithBot"), bot.name)) {
                        Task {
                            await state.watchSessionWithBot(
                                botId: bot.id,
                                hostId: hostId,
                                sessionId: sessionId
                            )
                        }
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "cpu")
                        .font(.system(size: 10, weight: .medium))
                    Text(l10n.tr("bots.sectionTitle"))
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(tokens.secondaryForeground)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(tokens.surface2, in: Capsule())
                .overlay(Capsule().strokeBorder(tokens.border, lineWidth: 1))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
        }
    }
}

