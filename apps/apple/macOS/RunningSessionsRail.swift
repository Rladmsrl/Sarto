import PrismDesign
import SwiftUI

/// The window's right-hand rail of sessions at work: the running ones and those waiting on the
/// user, grouped by agent under what is left of its plan. Sessions with a Todo plan render an
/// adaptive card topped by a lightweight pixel-relay milestone track; sessions without a plan use
/// a matching compact pulse card. Collapsed, it narrows to the agents' marks with a status dot.
struct RunningSessionsRail: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var model: PrismIslandModel
    var gameStore: GameStore? = nil
    let collapsed: Bool
    let selectedSessionID: String?
    let onSelect: (String) -> Void
    let onToggleCollapsed: () -> Void

    static let expandedWidth: CGFloat = 300
    static let collapsedWidth: CGFloat = 46

    /// Sessions the rail lists: at work, waiting on the user, or with work still running in
    /// the background after their turn ended.
    static func rows(of model: PrismIslandModel) -> [IslandRowItem] {
        model.rows.filter { $0.background || ["running", "starting", "waiting", "sign_in"].contains($0.status) }
    }

    private var groups: [(agent: IslandAgentIdentity, rows: [IslandRowItem])] {
        var order: [String] = []
        var byAgent: [String: (IslandAgentIdentity, [IslandRowItem])] = [:]
        for row in Self.rows(of: model) {
            if byAgent[row.agent.id] == nil {
                order.append(row.agent.id)
                byAgent[row.agent.id] = (row.agent, [])
            }
            byAgent[row.agent.id]?.1.append(row)
        }
        return order.compactMap { byAgent[$0].map { (agent: $0.0, rows: $0.1) } }
    }

    var body: some View {
        Group {
            if collapsed {
                collapsedStrip
            } else {
                expandedRail
            }
        }
        .frame(width: collapsed ? Self.collapsedWidth : Self.expandedWidth)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(tokens.surface1.opacity(0.55))
        .overlay(alignment: .leading) {
            Rectangle().fill(tokens.borderEtched).frame(width: 1)
        }
    }

    // MARK: Expanded

    private var expandedRail: some View {
        let count = Self.rows(of: model).count
        let unread = model.rows.filter { $0.status == "unread" }.count
        let listAnim = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(tokens.prismCobalt)
                        .frame(width: 6, height: 6)
                        .background(Circle().fill(tokens.prismCobalt.opacity(0.18)).frame(width: 14, height: 14))
                    Text(l10n.tr("rail.title"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Text("\(count)")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(tokens.prismCobalt)
                        .contentTransition(.numericText())
                }
                .allowsHitTesting(false)
                Spacer(minLength: 4)
                RailIconButton(systemName: "sidebar.right", help: l10n.tr("rail.collapse"), action: onToggleCollapsed)
            }
            .padding(.horizontal, 14)
            .frame(height: 46)
            .background(WindowTitleBarDragArea())
            .overlay(alignment: .bottom) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }

            if let gameStore, gameStore.visible, gameStore.showInRail {
                RailGameStrip(store: gameStore, paused: model.suspended)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(groups, id: \.agent.id) { group in
                        RailAgentGroup(
                            model: model,
                            agent: group.agent,
                            rows: group.rows,
                            selectedSessionID: selectedSessionID,
                            onSelect: onSelect
                        )
                        .transition(.opacity.combined(with: .move(edge: .top)))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
                .animation(listAnim, value: Self.rows(of: model).map(\.key))
            }
            .scrollIndicators(.never)

            HStack(spacing: 6) {
                if unread > 0 {
                    Text(l10n.tr("rail.unread", unread))
                        .foregroundStyle(tokens.foreground)
                }
                Spacer(minLength: 4)
                if model.summary.today > 0 {
                    Text(l10n.tr("rail.today", model.summary.today))
                        .foregroundStyle(tokens.mutedForeground)
                }
            }
            .font(.system(size: 11.5))
            .padding(.horizontal, 14)
            .frame(height: 38)
            .overlay(alignment: .top) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
        }
    }

    // MARK: Collapsed

    private var collapsedStrip: some View {
        let listAnim = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)

        return VStack(spacing: 10) {
            RailIconButton(systemName: "sidebar.right", help: l10n.tr("rail.expand"), action: onToggleCollapsed)
                .padding(.top, 11)
            Rectangle().fill(tokens.borderEtched).frame(width: 22, height: 1)
            ForEach(Self.rows(of: model)) { row in
                Button { onSelect(row.sessionId) } label: {
                    IslandMarkView(agent: row.agent, size: 18)
                        .padding(5)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(row.sessionId == selectedSessionID ? tokens.hoverWash : Color.clear)
                        )
                        .overlay(alignment: .topTrailing) {
                            Circle()
                                .fill(isWaiting(row) ? tokens.warning : tokens.prismCobalt)
                                .frame(width: 7, height: 7)
                                .overlay(Circle().strokeBorder(tokens.background, lineWidth: 1.5))
                        }
                }
                .buttonStyle(.plain)
                .help(model.title(of: row))
                .transition(.scale(scale: 0.8).combined(with: .opacity))
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity)
        .animation(listAnim, value: Self.rows(of: model).map(\.key))
    }

    private func isWaiting(_ row: IslandRowItem) -> Bool {
        row.status == "waiting" || row.status == "sign_in"
    }
}

/// An agent's mark and name, what is left of its plan, then its sessions.
private struct RailAgentGroup: View {
    @Environment(\.prismTokens) private var tokens

    var model: PrismIslandModel
    let agent: IslandAgentIdentity
    let rows: [IslandRowItem]
    let selectedSessionID: String?
    let onSelect: (String) -> Void

    var body: some View {
        let windows = model.quotaWindows(for: agent)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 7) {
                IslandMarkView(agent: agent, size: 14)
                Text(agent.name)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(tokens.secondaryForeground)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 4)

            if !windows.isEmpty {
                HStack(spacing: 12) {
                    ForEach(windows) { window in
                        RailQuotaMeter(window: window)
                    }
                }
                .padding(.leading, 25)
                .padding(.bottom, 2)
            }

            ForEach(rows) { row in
                RailSessionCard(
                    model: model,
                    row: row,
                    selected: row.sessionId == selectedSessionID,
                    onSelect: onSelect
                )
                .transition(.opacity.combined(with: .scale(scale: 0.97, anchor: .top)))
            }
        }
    }
}

private struct RailQuotaMeter: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let window: IslandQuotaWindow

    var body: some View {
        let tint: Color = window.remaining <= 0.1 ? tokens.danger : (window.remaining <= 0.3 ? tokens.warning : tokens.prismCobalt)
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
                Text(window.label)
                    .font(.system(size: 10.5))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)
                    .frame(maxWidth: 64, alignment: .leading)
                    .fixedSize(horizontal: true, vertical: false)
                ZStack(alignment: .leading) {
                    Capsule().fill(tokens.hoverWash)
                    Capsule().fill(tint).frame(width: max(2, 34 * window.remaining))
                }
                .frame(width: 34, height: 4)
                .animation(PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion), value: window.remaining)
                Text("\(Int((window.remaining * 100).rounded()))%")
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(window.remaining <= 0.3 ? tint : tokens.foreground)
                    .monospacedDigit()
            }
            if let resetsAt = window.resetsAt {
                RailQuotaResetLabel(
                    label: window.label,
                    resetsAtMs: resetsAt,
                    activeColor: window.remaining <= 0.1 ? tint : tokens.mutedForeground.opacity(0.8),
                    resetColor: tokens.mutedForeground.opacity(0.8)
                )
            }
        }
    }
}

/// Adaptive schedule for quota reset labels: silent once reset, jumps to the 24h countdown
/// boundary when more than a day away, and ticks once a minute only during the final 24 hours.
private struct QuotaResetTimelineSchedule: TimelineSchedule {
    let resetsAt: Date

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> Entries {
        Entries(current: startDate, resetsAt: resetsAt)
    }

    struct Entries: Sequence, IteratorProtocol {
        var current: Date?
        let resetsAt: Date

        mutating func next() -> Date? {
            guard let date = current else { return nil }
            let remaining = resetsAt.timeIntervalSince(date)
            if remaining <= 0 {
                current = nil
                return date
            }
            if remaining > 7 * 24 * 3600 {
                let weekBoundary = resetsAt.addingTimeInterval(-7 * 24 * 3600)
                current = weekBoundary > date ? weekBoundary : date.addingTimeInterval(60)
                return date
            }
            if remaining > 24 * 3600 {
                let dayBoundary = resetsAt.addingTimeInterval(-24 * 3600)
                current = dayBoundary > date ? dayBoundary : date.addingTimeInterval(60)
                return date
            }
            let nextMinute = date.addingTimeInterval(60)
            current = nextMinute < resetsAt ? nextMinute : resetsAt
            return date
        }
    }
}

/// When a quota window resets, under its meter: a countdown within a day, weekday & time within
/// a week, else month & day. Its own leaf view, so ticks re-render only this text.
private struct RailQuotaResetLabel: View {
    @Environment(\.prismL10n) private var l10n
    let label: String
    let resetsAtMs: Double
    let activeColor: Color
    let resetColor: Color

    var body: some View {
        let date = Date(timeIntervalSince1970: resetsAtMs / 1000)
        let locale = l10n.language.resolvedLocale
        TimelineView(QuotaResetTimelineSchedule(resetsAt: date)) { context in
            let isReset = date.timeIntervalSince(context.date) <= 0
            Text(Self.text(resetsAt: date, now: context.date, l10n: l10n, locale: locale))
                .font(.system(size: 9.5))
                .foregroundStyle(isReset ? resetColor : activeColor)
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.82)
        }
        .help(l10n.tr(
            "rail.quota.resetsTooltip",
            label,
            date.formatted(Date.FormatStyle().month(.abbreviated).day().weekday(.abbreviated).hour().minute().locale(locale))
        ))
    }

    static func text(resetsAt: Date, now: Date, l10n: PrismL10n, locale: Locale) -> String {
        let seconds = resetsAt.timeIntervalSince(now)
        if seconds <= 0 { return l10n.tr("rail.quota.reset") }
        if seconds < 60 { return l10n.tr("rail.quota.resetsSoon") }
        if seconds <= 24 * 3600 {
            return l10n.tr("rail.quota.resetsIn", UsageCountdown.countdown(to: resetsAt, now: now, l10n: l10n))
        }
        if seconds <= 7 * 24 * 3600 {
            let when = resetsAt.formatted(Date.FormatStyle().weekday(.abbreviated).hour().minute().locale(locale))
            return l10n.tr("rail.quota.resetsAt", when)
        }
        let when = resetsAt.formatted(Date.FormatStyle().month(.abbreviated).day().locale(locale))
        return l10n.tr("rail.quota.resetsAt", when)
    }
}

/// One session in the right running rail.
/// Sessions with a Todo plan show `RailTodoRelayCard` (adaptive Prism surface + inline pixel-relay
/// milestone track + full-width steps); sessions without a plan show `RailCompactPulseCard`.
private struct RailSessionCard: View {
    var model: PrismIslandModel
    let row: IslandRowItem
    let selected: Bool
    let onSelect: (String) -> Void

    private var waiting: Bool { row.status == "waiting" || row.status == "sign_in" }

    var body: some View {
        if let plan = row.plan {
            RailTodoRelayCard(
                model: model,
                row: row,
                plan: plan,
                selected: selected,
                waiting: waiting,
                onSelect: { onSelect(row.sessionId) }
            )
        } else {
            RailCompactPulseCard(
                model: model,
                row: row,
                selected: selected,
                waiting: waiting,
                onSelect: { onSelect(row.sessionId) }
            )
        }
    }
}

// MARK: - Event-Driven Todo Pixel-Relay Card

private struct RailPulseKey: Equatable {
    let line: String
    let toolSince: Double?
    let phase: String?
}

private struct RailTodoRelayCard: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var model: PrismIslandModel
    let row: IslandRowItem
    let plan: IslandPlanSnapshot
    let selected: Bool
    let waiting: Bool
    let onSelect: () -> Void

    @State private var hovered = false
    @State private var toolPulseToken = 0
    @State private var stepClearToken = 0
    @State private var clearedMilestoneIndex: Int?
    @State private var justClearedStepID: String?
    @State private var bgClearHalo = false
    @State private var lastDoneCount: Int?
    @State private var lastCompletedIDs: Set<String> = []
    @State private var clearFlashTask: Task<Void, Never>?

    private var animates: Bool {
        !reduceMotion
            && motionTier != .off
            && model.effectiveMotion != .still
            && model.animatesStrikes
            && !model.suspended
    }

    private var pulseKey: RailPulseKey {
        RailPulseKey(line: row.line, toolSince: row.toolSince, phase: row.phase)
    }

    private var resolvedSteps: (steps: [IslandPlanStep], activeIndex: Int?) {
        if plan.items.isEmpty {
            let text = plan.current ?? l10n.tr("rail.step", min(plan.total, plan.done + 1), plan.total, "")
            let step = IslandPlanStep(index: plan.done, content: text, status: "in_progress")
            return ([step], 0)
        }
        let items = plan.items
        let activeIdx = items.firstIndex(where: { $0.status == "in_progress" })
            ?? items.firstIndex(where: { $0.status != "completed" })
        return (items, activeIdx)
    }

    private var totalMilestones: Int {
        max(1, max(plan.total, resolvedSteps.steps.count))
    }

    private var currentMilestoneIndex: Int {
        if let activeIdx = resolvedSteps.activeIndex {
            return min(totalMilestones - 1, max(0, activeIdx))
        }
        return min(totalMilestones - 1, max(0, plan.done))
    }

    private var isAllDone: Bool {
        plan.total > 0 && plan.done >= plan.total
    }

    private var borderColor: Color {
        if waiting { return tokens.warning.opacity(0.82) }
        if bgClearHalo { return tokens.success.opacity(0.78) }
        if selected { return tokens.primaryBorder }
        if hovered { return tokens.borderStrong }
        return tokens.border
    }

    private var borderWidth: CGFloat {
        (selected || waiting || bgClearHalo) ? 1.15 : 0.9
    }

    var body: some View {
        let resolved = resolvedSteps
        let allSteps = resolved.steps
        let activeIdx = resolved.activeIndex
        let title = model.title(of: row)
        let phaseLabel = RailPhaseFormatter.label(phase: row.phase, waiting: waiting, l10n: l10n)
        let microAnim = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)
        let selectAnim = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)

        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 0) {
                headerRow(title: title)

                RailTodoRelayTrack(
                    agent: row.agent,
                    total: totalMilestones,
                    done: plan.done,
                    activeIndex: currentMilestoneIndex,
                    isAllDone: isAllDone,
                    selected: selected,
                    waiting: waiting,
                    animates: animates,
                    toolPulseToken: toolPulseToken,
                    stepClearToken: stepClearToken,
                    clearedMilestoneIndex: clearedMilestoneIndex
                )

                if selected {
                    expandedStepsList(steps: allSteps, activeIdx: activeIdx)
                } else {
                    collapsedStepRow(steps: allSteps, activeIdx: activeIdx, phaseLabel: phaseLabel)
                }

                footerRow(phaseLabel: phaseLabel)
            }
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .strokeBorder(borderColor, lineWidth: borderWidth)
        )
        .shadow(
            color: bgClearHalo
                ? tokens.success.opacity(0.28)
                : tokens.foreground.opacity(selected ? 0.07 : 0.03),
            radius: bgClearHalo ? 7 : (selected ? 6 : 2),
            y: bgClearHalo ? 0 : 1.5
        )
        .onHover { hovered = $0 }
        .help(row.project.isEmpty ? title : "\(title) · \(row.project)")
        .animation(microAnim, value: hovered)
        .animation(selectAnim, value: selected)
        .animation(microAnim, value: bgClearHalo)
        .onAppear {
            lastDoneCount = plan.done
            lastCompletedIDs = Set(plan.items.filter { $0.status == "completed" }.map(\.id))
        }
        .onDisappear {
            clearFlashTask?.cancel()
            clearFlashTask = nil
        }
        .onChange(of: pulseKey) { _, _ in
            guard animates, !waiting else { return }
            toolPulseToken &+= 1
        }
        .onChange(of: plan.done) { oldDone, newDone in
            let prev = lastDoneCount ?? oldDone
            lastDoneCount = newDone
            let currentCompleted = Set(plan.items.filter { $0.status == "completed" }.map(\.id))
            let newlyCompleted = currentCompleted.subtracting(lastCompletedIDs)
            lastCompletedIDs = currentCompleted

            guard newDone > prev || !newlyCompleted.isEmpty else { return }
            let clearedIdx = max(0, min(totalMilestones - 1, newDone - 1))
            clearedMilestoneIndex = clearedIdx
            stepClearToken &+= 1
            triggerClearFeedback(clearedStepID: newlyCompleted.first)
        }
    }

    private func headerRow(title: String) -> some View {
        HStack(spacing: 6) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(tokens.foreground)
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(1)
            if let hostName = row.hostName, !hostName.isEmpty {
                Text(hostName)
                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(tokens.prismCobalt)
                    .lineLimit(1)
                    .fixedSize()
            }
            Spacer(minLength: 4)
            Text("\(plan.done)/\(plan.total)")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(plan.done > 0 ? tokens.success : tokens.prismCobalt)
                .monospacedDigit()
                .contentTransition(.numericText())
                .padding(.horizontal, 5.5)
                .padding(.vertical, 1.5)
                .background(
                    Capsule().fill(plan.done > 0 ? tokens.successSoft : tokens.primarySoft)
                )
                .fixedSize()
            RailElapsedLabel(
                model: model,
                sinceMs: row.turnStartedAt ?? row.since,
                fontSize: 10,
                color: tokens.mutedForeground,
                paused: model.suspended
            )
        }
        .padding(.horizontal, 10)
        .frame(height: 29)
    }

    private func expandedStepsList(steps: [IslandPlanStep], activeIdx: Int?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(steps.enumerated()), id: \.element.id) { idx, step in
                let isActive = idx == activeIdx
                let isDone = step.status == "completed"
                let isFlashingClear = step.id == justClearedStepID

                HStack(spacing: 8) {
                    RailStepStatusNode(
                        isDone: isDone,
                        isActive: isActive,
                        waiting: waiting,
                        animates: animates,
                        pulseToken: isActive ? toolPulseToken : 0
                    )
                    Text(step.content)
                        .font(.system(size: 11.5, weight: isActive ? .semibold : .regular))
                        .foregroundStyle(
                            isActive
                                ? (waiting ? tokens.warning : tokens.foreground)
                                : (isDone ? tokens.mutedForeground : tokens.secondaryForeground.opacity(0.78))
                        )
                        .strikethrough(isDone, color: tokens.mutedForeground.opacity(0.6))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .frame(minHeight: 24)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(
                            isFlashingClear
                                ? tokens.successSoft
                                : (isActive
                                    ? (waiting ? tokens.warningSoft : tokens.primarySoft)
                                    : Color.clear)
                        )
                )
                .help(step.content)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
    }

    private func collapsedStepRow(steps: [IslandPlanStep], activeIdx: Int?, phaseLabel: String?) -> some View {
        let focusStep = activeIdx.flatMap { steps.indices.contains($0) ? steps[$0] : nil } ?? steps.last
        return HStack(spacing: 7) {
            if waiting {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(tokens.warning)
            } else {
                RailStepStatusNode(
                    isDone: isAllDone,
                    isActive: !isAllDone,
                    waiting: false,
                    animates: animates,
                    pulseToken: 0
                )
            }
            Text(focusStep?.content ?? row.line)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(waiting ? tokens.warning : tokens.secondaryForeground)
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 4)
            if let phaseLabel {
                RailPhasePill(text: phaseLabel, waiting: waiting)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6.5)
    }

    @ViewBuilder
    private func footerRow(phaseLabel: String?) -> some View {
        if waiting && !row.line.isEmpty {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(tokens.warning)
                Text(row.line)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(tokens.warning)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 4)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5.5)
            .background(tokens.warningSoft.opacity(0.5))
            .overlay(alignment: .top) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
        } else if selected && !row.line.isEmpty {
            HStack(spacing: 6) {
                if let phaseLabel, !RailPhaseFormatter.isRedundant(phaseLabel: phaseLabel, in: row.line) {
                    RailPhasePill(text: phaseLabel, waiting: false)
                }
                Text(row.line)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5.5)
            .background(tokens.surface2.opacity(0.45))
            .overlay(alignment: .top) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
        }
    }

    private func triggerClearFeedback(clearedStepID: String?) {
        clearFlashTask?.cancel()
        guard animates else { return }
        if selected {
            justClearedStepID = clearedStepID
        } else {
            bgClearHalo = true
        }
        clearFlashTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(620))
            guard !Task.isCancelled else { return }
            justClearedStepID = nil
            bgClearHalo = false
        }
    }
}

// MARK: - Inline 18pt Pixel-Relay Milestone Track (Zero Permanent Animation Loop)

private struct RailTodoRelayTrack: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let agent: IslandAgentIdentity
    let total: Int
    let done: Int
    let activeIndex: Int
    let isAllDone: Bool
    let selected: Bool
    let waiting: Bool
    let animates: Bool
    let toolPulseToken: Int
    let stepClearToken: Int
    let clearedMilestoneIndex: Int?

    @State private var hopY: CGFloat = 0
    @State private var spriteScale: CGFloat = 1.0
    @State private var burstActive = false
    @State private var burstExpanded = false
    @State private var burstFraction: CGFloat = 0
    @State private var motionTask: Task<Void, Never>?
    @State private var burstTask: Task<Void, Never>?

    private static let maxVisibleTicks = 10
    private static let sparkOffsets: [(CGFloat, CGFloat)] = [
        (-10, -7), (10, -7), (-11, 2), (11, 2), (-3, -10), (4, -10),
    ]

    private var runnerFraction: CGFloat {
        guard total > 1 else { return isAllDone ? 1.0 : 0.5 }
        let idx = isAllDone ? (total - 1) : min(total - 1, max(0, activeIndex))
        return CGFloat(idx) / CGFloat(total - 1)
    }

    private var completedFillFraction: CGFloat {
        if isAllDone { return 1.0 }
        guard total > 1, done >= 2 else { return 0.0 }
        return fraction(for: done - 1)
    }

    private var activeSegmentStartFraction: CGFloat {
        guard !isAllDone, total > 1, done > 0 else { return 0.0 }
        return fraction(for: done - 1)
    }

    private var activeSegmentEndFraction: CGFloat {
        guard !isAllDone, total > 1 else { return 0.0 }
        return fraction(for: activeIndex)
    }

    private func fraction(for index: Int) -> CGFloat {
        guard total > 1 else { return 0.5 }
        return CGFloat(min(total - 1, max(0, index))) / CGFloat(total - 1)
    }

    private var displayedMilestoneIndices: [Int] {
        guard total > 1 else { return [0] }
        if total <= Self.maxVisibleTicks {
            return Array(0..<total)
        }
        // Sample evenly and ensure the active milestone is always represented.
        var set: Set<Int> = [0, total - 1, min(total - 1, max(0, activeIndex))]
        let slots = Self.maxVisibleTicks - 1
        for i in 1..<slots {
            let idx = Int((Double(i) / Double(slots) * Double(total - 1)).rounded())
            set.insert(idx)
        }
        return set.sorted()
    }

    var body: some View {
        let glideAnim = PrismSpringSpec.default.animation(tier: motionTier, reduceMotion: reduceMotion)

        GeometryReader { geo in
            let inset: CGFloat = 14
            let span = max(1, geo.size.width - inset * 2)
            let railY = geo.size.height - 6.5
            let runnerX = inset + span * runnerFraction
            let spriteY = railY - 9.5 + hopY

            ZStack(alignment: .topLeading) {
                // Base rail
                Capsule()
                    .fill(tokens.border)
                    .frame(width: span, height: 2)
                    .position(x: inset + span * 0.5, y: railY)

                // Completed green segment (connects completed milestones 0...(done - 1))
                if completedFillFraction > 0 {
                    let doneWidth = max(2, span * completedFillFraction)
                    Capsule()
                        .fill(tokens.success)
                        .frame(width: doneWidth, height: 2)
                        .position(x: inset + doneWidth * 0.5, y: railY)
                        .animation(glideAnim, value: completedFillFraction)
                }

                // In-progress blue/amber segment leading into the active milestone
                if activeSegmentEndFraction > activeSegmentStartFraction {
                    let startX = inset + span * activeSegmentStartFraction
                    let segWidth = max(2, span * (activeSegmentEndFraction - activeSegmentStartFraction))
                    Capsule()
                        .fill(waiting ? tokens.warning : tokens.prismCobalt)
                        .frame(width: segWidth, height: 2)
                        .position(x: startX + segWidth * 0.5, y: railY)
                        .animation(glideAnim, value: activeSegmentEndFraction)
                }

                // Milestone nodes
                ForEach(displayedMilestoneIndices, id: \.self) { idx in
                    let mx = inset + span * fraction(for: idx)
                    let isDoneNode = isAllDone || idx < done
                    let isActiveNode = !isAllDone && idx == activeIndex
                    milestoneView(isDone: isDoneNode, isActive: isActiveNode)
                        .position(x: mx, y: railY)
                }

                // One-shot pixel spark burst on step completion (unmounted while idle)
                if burstActive {
                    let bx = inset + span * burstFraction
                    ForEach(0..<Self.sparkOffsets.count, id: \.self) { i in
                        let delta = Self.sparkOffsets[i]
                        let col = i % 3 == 0 ? tokens.success : (i % 3 == 1 ? tokens.prismAmber : tokens.prismCobalt)
                        Rectangle()
                            .fill(col)
                            .frame(width: 2.4, height: 2.4)
                            .position(
                                x: bx + (burstExpanded ? delta.0 : 0),
                                y: railY - 4 + (burstExpanded ? delta.1 : 0)
                            )
                            .opacity(burstExpanded ? 0 : 1)
                    }
                }

                // Agent pixel sprite standing clearly above the rail with headroom to hop
                RailAgentPixelSpriteView(agent: agent, size: 12)
                    .scaleEffect(spriteScale)
                    .position(x: runnerX, y: spriteY)
                    .animation(glideAnim, value: runnerFraction)
            }
        }
        .frame(height: 26)
        .background(tokens.surface2.opacity(0.72))
        .overlay(alignment: .top) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
        .overlay(alignment: .bottom) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
        .onChange(of: toolPulseToken) { _, _ in
            triggerHop(height: selected ? -3.0 : -2.0, peakScale: selected ? 1.10 : 1.05, holdMs: 130)
        }
        .onChange(of: stepClearToken) { _, _ in
            triggerHop(height: selected ? -4.2 : -3.2, peakScale: selected ? 1.18 : 1.12, holdMs: 180)
            if let clearedIdx = clearedMilestoneIndex {
                triggerBurst(at: fraction(for: clearedIdx))
            }
        }
        .onDisappear {
            motionTask?.cancel()
            burstTask?.cancel()
            motionTask = nil
            burstTask = nil
        }
    }

    @ViewBuilder
    private func milestoneView(isDone: Bool, isActive: Bool) -> some View {
        if isDone {
            RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                .fill(tokens.success)
                .frame(width: 6, height: 6)
        } else if isActive {
            let tint = waiting ? tokens.warning : tokens.prismCobalt
            RoundedRectangle(cornerRadius: 1.8, style: .continuous)
                .fill(tokens.surface1)
                .frame(width: 7, height: 7)
                .overlay(
                    RoundedRectangle(cornerRadius: 1.8, style: .continuous)
                        .strokeBorder(tint, lineWidth: 1.4)
                )
                .background(
                    RoundedRectangle(cornerRadius: 3, style: .continuous)
                        .fill(tint.opacity(0.18))
                        .frame(width: 10.5, height: 10.5)
                )
        } else {
            RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                .fill(tokens.surface1)
                .frame(width: 5.5, height: 5.5)
                .overlay(
                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                        .strokeBorder(tokens.borderStrong, lineWidth: 1.1)
                )
        }
    }

    private func triggerHop(height: CGFloat, peakScale: CGFloat, holdMs: Int) {
        guard animates, !waiting else { return }
        motionTask?.cancel()
        let upAnim = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)
        let settleAnim = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)
        withAnimation(upAnim) {
            hopY = height
            spriteScale = peakScale
        }
        motionTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(holdMs))
            guard !Task.isCancelled else { return }
            withAnimation(settleAnim) {
                hopY = 0
                spriteScale = 1.0
            }
        }
    }

    private func triggerBurst(at fraction: CGFloat) {
        guard animates else { return }
        burstTask?.cancel()
        burstFraction = fraction
        burstExpanded = false
        burstActive = true
        let burstAnim = PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion)
        withAnimation(burstAnim) {
            burstExpanded = true
        }
        burstTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(460))
            guard !Task.isCancelled else { return }
            burstActive = false
            burstExpanded = false
        }
    }
}

/// Renders an agent's cached pixel sprite using pre-merged color batches in a static Canvas
/// (no TimelineView, zero per-frame work).
private struct RailAgentPixelSpriteView: View {
    let agent: IslandAgentIdentity
    let size: CGFloat

    var body: some View {
        let sprite = IslandPixelSpriteCache.sprite(for: agent)
        Canvas(rendersAsynchronously: false) { context, canvasSize in
            let grid = CGFloat(max(1, sprite.gridSize))
            let side = min(canvasSize.width, canvasSize.height)
            let scale = side / grid
            var ctx = context
            ctx.translateBy(x: (canvasSize.width - side) * 0.5, y: (canvasSize.height - side) * 0.5)
            ctx.scaleBy(x: scale, y: scale)
            for batch in sprite.colorBatches {
                ctx.fill(batch.path, with: .color(batch.color))
            }
        }
        .frame(width: size, height: size)
    }
}

// MARK: - Step Node, Phase Pill & Compact Card (No-Plan Sessions)

private struct RailStepStatusNode: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let isDone: Bool
    let isActive: Bool
    let waiting: Bool
    let animates: Bool
    let pulseToken: Int

    @State private var pingScale: CGFloat = 0.8
    @State private var pingOpacity: Double = 0
    @State private var pingTask: Task<Void, Never>?

    var body: some View {
        ZStack {
            if isDone {
                Circle()
                    .fill(tokens.successSoft)
                    .frame(width: 13, height: 13)
                    .overlay(Circle().strokeBorder(tokens.success, lineWidth: 1.2))
                Image(systemName: "checkmark")
                    .font(.system(size: 7.5, weight: .bold))
                    .foregroundStyle(tokens.success)
            } else if isActive {
                let tint = waiting ? tokens.warning : tokens.prismCobalt
                if pingOpacity > 0.01 {
                    Circle()
                        .strokeBorder(tint, lineWidth: 1.2)
                        .frame(width: 13, height: 13)
                        .scaleEffect(pingScale)
                        .opacity(pingOpacity)
                }
                Circle()
                    .strokeBorder(tint, lineWidth: 1.5)
                    .frame(width: 13, height: 13)
                Circle()
                    .fill(tint)
                    .frame(width: 5, height: 5)
            } else {
                Circle()
                    .strokeBorder(tokens.borderStrong, lineWidth: 1.2)
                    .frame(width: 11, height: 11)
            }
        }
        .frame(width: 14, height: 14)
        .onChange(of: pulseToken) { _, newValue in
            guard newValue > 0, isActive, animates, !waiting else { return }
            pingTask?.cancel()
            pingScale = 0.85
            pingOpacity = 0.85
            let anim = PrismSpringSpec.gentle.animation(tier: motionTier, reduceMotion: reduceMotion)
            withAnimation(anim) {
                pingScale = 1.65
                pingOpacity = 0
            }
            pingTask = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(420))
                guard !Task.isCancelled else { return }
                pingOpacity = 0
            }
        }
        .onDisappear {
            pingTask?.cancel()
            pingTask = nil
        }
    }
}

private struct RailPhasePill: View {
    @Environment(\.prismTokens) private var tokens

    let text: String
    let waiting: Bool

    var body: some View {
        Text(text)
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(waiting ? tokens.warning : tokens.prismCobalt)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(waiting ? tokens.warningSoft : tokens.primarySoft)
            )
            .fixedSize()
    }
}

private enum RailPhaseFormatter {
    static func label(phase: String?, waiting: Bool, l10n: PrismL10n) -> String? {
        if waiting { return l10n.tr("rail.phase.waiting") }
        guard let phase, !phase.isEmpty else { return nil }
        switch phase.lowercased() {
        case "think", "thinking":
            return l10n.tr("rail.phase.thinking")
        case "read", "reading", "fetch":
            return l10n.tr("rail.phase.reading")
        case "edit", "editing", "write", "writing":
            return l10n.tr("rail.phase.editing")
        case "search", "searching":
            return l10n.tr("rail.phase.searching")
        case "run", "exec", "executing", "bash", "shell", "command", "test":
            return l10n.tr("rail.phase.executing")
        default:
            return l10n.tr("rail.phase.working")
        }
    }

    /// Avoids redundant tags like `[Work] Working...` (or localized equivalents).
    static func isRedundant(phaseLabel: String, in line: String) -> Bool {
        line.localizedCaseInsensitiveContains(phaseLabel)
    }
}

/// Adaptive card for a running session without a structured Todo plan, visually aligned with
/// `RailTodoRelayCard` and `RailGameStrip` across all four optical palettes.
private struct RailCompactPulseCard: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var model: PrismIslandModel
    let row: IslandRowItem
    let selected: Bool
    let waiting: Bool
    let onSelect: () -> Void

    @State private var hovered = false
    @State private var hopY: CGFloat = 0
    @State private var pulseOffset: CGFloat = 0
    @State private var pulseTask: Task<Void, Never>?

    private var animates: Bool {
        !reduceMotion
            && motionTier != .off
            && model.effectiveMotion != .still
            && model.animatesStrikes
            && !model.suspended
    }

    private var pulseKey: RailPulseKey {
        RailPulseKey(line: row.line, toolSince: row.toolSince, phase: row.phase)
    }

    var body: some View {
        let title = model.title(of: row)
        let phaseLabel = RailPhaseFormatter.label(phase: row.phase, waiting: waiting, l10n: l10n)
        let microAnim = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)

        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(1)
                    if let hostName = row.hostName, !hostName.isEmpty {
                        Text(hostName)
                            .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(tokens.prismCobalt)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    RailElapsedLabel(
                        model: model,
                        sinceMs: row.turnStartedAt ?? row.since,
                        fontSize: 10,
                        color: tokens.mutedForeground,
                        paused: model.suspended
                    )
                }
                .padding(.horizontal, 10)
                .frame(height: 28)

                // Slim matching pixel-sprite pulse rail (clamped strictly inside track bounds)
                GeometryReader { geo in
                    let inset: CGFloat = 14
                    let span = max(1, geo.size.width - inset * 2)
                    let railY = geo.size.height - 6.0
                    let accent = waiting ? tokens.warning : tokens.prismCobalt
                    let pillWidth = min(span, max(22, span * 0.24))
                    let halfPill = pillWidth * 0.5
                    let clampedOffset = min(1, max(0, pulseOffset))
                    let pillX = inset + halfPill + clampedOffset * max(0, span - pillWidth)
                    let spriteX = inset + 6 + clampedOffset * max(0, span - 12)
                    ZStack(alignment: .topLeading) {
                        Capsule()
                            .fill(tokens.border)
                            .frame(width: span, height: 2)
                            .position(x: inset + span * 0.5, y: railY)
                        Capsule()
                            .fill(accent.opacity(0.70))
                            .frame(width: pillWidth, height: 2)
                            .position(x: pillX, y: railY)
                        RailAgentPixelSpriteView(agent: row.agent, size: 12)
                            .position(x: spriteX, y: railY - 9.0 + hopY)
                    }
                }
                .frame(height: 24)
                .background(tokens.surface2.opacity(0.72))
                .overlay(alignment: .top) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }
                .overlay(alignment: .bottom) { Rectangle().fill(tokens.borderEtched).frame(height: 1) }

                HStack(spacing: 6) {
                    if waiting {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.warning)
                    } else if let phaseLabel, !RailPhaseFormatter.isRedundant(phaseLabel: phaseLabel, in: row.line) {
                        RailPhasePill(text: phaseLabel, waiting: false)
                    }
                    Text(row.line)
                        .font(.system(size: 11))
                        .foregroundStyle(waiting ? tokens.warning : tokens.mutedForeground)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
            }
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .strokeBorder(
                    waiting
                        ? tokens.warning.opacity(0.82)
                        : (selected ? tokens.primaryBorder : (hovered ? tokens.borderStrong : tokens.border)),
                    lineWidth: (selected || waiting) ? 1.15 : 0.9
                )
        )
        .shadow(
            color: tokens.foreground.opacity(selected ? 0.06 : 0.025),
            radius: selected ? 5 : 2,
            y: 1.5
        )
        .onHover { hovered = $0 }
        .help(row.project.isEmpty ? title : "\(title) · \(row.project)")
        .animation(microAnim, value: hovered)
        .onChange(of: pulseKey) { _, _ in
            guard animates, !waiting else { return }
            pulseTask?.cancel()
            let nextStep = pulseOffset >= 0.82 ? 0.08 : min(0.88, pulseOffset + 0.22)
            let upAnim = PrismSpringSpec.micro.animation(tier: motionTier, reduceMotion: reduceMotion)
            let glideAnim = PrismSpringSpec.default.animation(tier: motionTier, reduceMotion: reduceMotion)
            withAnimation(upAnim) { hopY = -2.8 }
            withAnimation(glideAnim) { pulseOffset = nextStep }
            pulseTask = Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(140))
                guard !Task.isCancelled else { return }
                withAnimation(upAnim) { hopY = 0 }
            }
        }
        .onDisappear {
            pulseTask?.cancel()
            pulseTask = nil
        }
    }
}

private struct RailElapsedLabel: View {
    var model: PrismIslandModel
    let sinceMs: Double?
    let fontSize: CGFloat
    let color: Color
    let paused: Bool

    var body: some View {
        if sinceMs != nil {
            if paused {
                if let elapsed = model.duration(since: sinceMs, at: model.now) {
                    Text(elapsed)
                        .font(.system(size: fontSize, design: .monospaced))
                        .foregroundStyle(color)
                        .monospacedDigit()
                        .fixedSize()
                }
            } else {
                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                    if let elapsed = model.duration(since: sinceMs, at: context.date) {
                        Text(elapsed)
                            .font(.system(size: fontSize, design: .monospaced))
                            .foregroundStyle(color)
                            .monospacedDigit()
                            .fixedSize()
                    }
                }
            }
        }
    }
}

private struct RailIconButton: View {
    @Environment(\.prismTokens) private var tokens
    let systemName: String
    let help: String
    let action: () -> Void

    @State private var hovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(hovered ? tokens.foreground : tokens.mutedForeground)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(hovered ? tokens.hoverWash : Color.clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .help(help)
    }
}
