import AppKit
import PrismDesign
import SartoProtocol
import SwiftUI

// MARK: - Continuous-Curvature Concave-Shoulder Island Silhouette
// Adapted from Code Island's NotchPanelShape (MIT, Copyright (c) 2026 wxtsky):
// https://github.com/wxtsky/CodeIsland

/// Flat along the top edge with continuous cubic-bezier concave shoulders meeting the notch or
/// top screen edge, and continuously rounded bottom corners.
struct IslandShape: Shape {
    var radius: CGFloat
    var shoulders: Bool = true
    var shoulderWidth: CGFloat = IslandMetrics.shoulder

    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(radius, shoulderWidth) }
        set {
            radius = newValue.first
            shoulderWidth = newValue.second
        }
    }

    func path(in rect: CGRect) -> Path {
        let r = max(0, min(radius, rect.height / 2, rect.width / 2))
        let s = shoulders ? max(0, min(shoulderWidth, rect.height * 0.45)) : 0
        let c: CGFloat = 0.5522847498
        var p = Path()
        p.move(to: CGPoint(x: rect.minX - s, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX + s, y: rect.minY))
        if s > 0 {
            p.addCurve(
                to: CGPoint(x: rect.maxX, y: rect.minY + s),
                control1: CGPoint(x: rect.maxX + s * (1 - c), y: rect.minY),
                control2: CGPoint(x: rect.maxX, y: rect.minY + s * (1 - c))
            )
        }
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - r))
        if r > 0 {
            p.addCurve(
                to: CGPoint(x: rect.maxX - r, y: rect.maxY),
                control1: CGPoint(x: rect.maxX, y: rect.maxY - r * (1 - c)),
                control2: CGPoint(x: rect.maxX - r * (1 - c), y: rect.maxY)
            )
        }
        p.addLine(to: CGPoint(x: rect.minX + r, y: rect.maxY))
        if r > 0 {
            p.addCurve(
                to: CGPoint(x: rect.minX, y: rect.maxY - r),
                control1: CGPoint(x: rect.minX + r * (1 - c), y: rect.maxY),
                control2: CGPoint(x: rect.minX, y: rect.maxY - r * (1 - c))
            )
        }
        p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + s))
        if s > 0 {
            p.addCurve(
                to: CGPoint(x: rect.minX - s, y: rect.minY),
                control1: CGPoint(x: rect.minX, y: rect.minY + s * (1 - c)),
                control2: CGPoint(x: rect.minX - s * (1 - c), y: rect.minY)
            )
        }
        p.closeSubpath()
        return p
    }
}

private func islandSwapTransition(_ reduceMotion: Bool) -> AnyTransition {
    if reduceMotion { return .identity }
    let removal = AnyTransition.opacity.animation(.easeOut(duration: 0.09))
    return .asymmetric(
        insertion: .opacity
            .combined(with: .offset(y: 6))
            .animation(.easeOut(duration: 0.18).delay(0.08)),
        removal: removal
    )
}

// MARK: - Root Container

struct PrismIslandRootView: View {
    var model: PrismIslandModel
    @ObservedObject var usageStore: PrismUsageStore
    @ObservedObject var settingsStore: UsageSettingsStore
    var gameStore: GameStore
    let screenID: UInt32
    var geometryBox: ScreenGeometryBox

    private var chassisFill: Color {
        model.prismTokens.island.surface
    }

    var body: some View {
        let g = geometryBox.geometry
        let mode = model.effectiveMode(for: screenID)
        let size = model.frameSize(for: g, mode: mode, screenID: screenID)
        let radius = model.radius(for: mode)
        let shoulder = model.shoulderWidth(for: mode)
        let aura = model.auraState

        VStack(spacing: 0) {
            ZStack(alignment: .top) {
                // Hardware-black obsidian chassis subtly tuned to active Prism palette warmth
                IslandShape(radius: radius, shoulders: true, shoulderWidth: shoulder)
                    .fill(chassisFill)
                    .shadow(
                        color: .black.opacity(mode == .open ? 0.36 : (mode == .grown ? 0.28 : 0.18)),
                        radius: mode == .open ? 20 : 10,
                        y: mode == .open ? 9 : 4
                    )

                // Restrained Prism optical rim synced to active 4-palette tokens (paused when locked/asleep)
                IslandOpticalRim(
                    radius: radius,
                    shoulderWidth: shoulder,
                    aura: aura,
                    tokens: model.prismTokens,
                    isOpen: mode == .open
                )

                // Mode-switched content clipped cleanly to inner silhouette
                ZStack(alignment: .top) {
                    switch mode {
                    case .hidden:
                        Color.clear
                    case .collapsed:
                        if model.collapsedQuiet {
                            Color.clear
                        } else if model.showsCollapsedArcade, let gState = gameStore.state {
                            IslandCollapsedArcadeStrip(
                                model: model,
                                store: gameStore,
                                state: gState,
                                runningFact: model.isRunningStrikeActive ? model.collapsed?.fact : nil,
                                geometry: g,
                                screenID: screenID
                            )
                            .transition(islandSwapTransition(model.reduceMotion || model.motionTier == .off))
                        } else if model.isIdleForUsage {
                            IslandCompactUsageStrip(
                                model: model,
                                usageStore: usageStore,
                                settingsStore: settingsStore,
                                geometry: g,
                                screenID: screenID
                            )
                            .transition(islandSwapTransition(model.reduceMotion || model.motionTier == .off))
                        } else {
                            IslandCollapsedContent(model: model, geometry: g, screenID: screenID)
                                .transition(islandSwapTransition(model.reduceMotion || model.motionTier == .off))
                        }
                    case .grown:
                        IslandGrownContent(model: model, geometry: g, screenID: screenID)
                            .transition(islandSwapTransition(model.reduceMotion || model.motionTier == .off))
                    case .open:
                        IslandPanelContent(
                            model: model,
                            usageStore: usageStore,
                            settingsStore: settingsStore,
                            gameStore: gameStore,
                            geometry: g,
                            screenID: screenID
                        )
                        .transition(islandSwapTransition(model.reduceMotion || model.motionTier == .off))
                    }
                }
                .frame(width: size.width, height: size.height, alignment: .top)
                .clipShape(IslandShape(radius: radius, shoulders: false, shoulderWidth: 0))
            }
            .frame(width: size.width, height: size.height)
            .opacity(mode == .hidden || (mode == .collapsed && model.collapsedQuiet && !g.hasNotch) ? 0 : 1)
            .contextMenu {
                IslandContextMenuItems(model: model, gameStore: gameStore)
            }
            .animation(model.animation(to: .collapsed), value: model.isIdleForUsage)
            .animation(model.animation(to: .collapsed), value: model.showsCollapsedArcade)
            .animation(model.animation(to: .collapsed), value: model.collapsedQuiet)
            .animation(model.animation(to: .collapsed), value: model.collapsedParts)
            .animation(model.animation(to: .open), value: model.panelHeight(for: screenID))
            .animation(model.animation(to: .open), value: model.asking)
            .animation(model.animation(to: mode), value: mode)
            .onChange(of: model.asking) { _, _ in
                model.onHitAreaChange?()
            }

            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        // Hidden measurement pass on the active target display only, so multi-monitor setups never
        // mount duplicate measurement trees or trigger usage fetches on casual edge sweeps.
        .overlay(alignment: .top) {
            if model.measuring && mode != .open && model.measuringScreenID == screenID {
                IslandPanelBody(
                    model: model,
                    usageStore: usageStore,
                    settingsStore: settingsStore,
                    gameStore: gameStore,
                    screenID: screenID,
                    isMeasuring: true
                )
                .padding(.horizontal, IslandMetrics.bodyInset)
                .padding(.top, 6)
                .padding(.bottom, 10)
                .frame(width: model.openWidth(for: g))
                .fixedSize(horizontal: false, vertical: true)
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear { model.setPanelHeight(proxy.size.height, for: screenID) }
                            .onChange(of: proxy.size.height) { _, h in model.setPanelHeight(h, for: screenID) }
                    }
                )
                .hidden()
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
        }
        .environment(\.colorScheme, .dark)
        .environment(\.prismTokens, model.prismTokens)
        .environment(\.prismMotionTier, model.motionTier)
    }
}

/// The island's right-click menu in a view of its own, so the chassis's body passes never build
/// it; the display list comes prebuilt from the coordinator.
private struct IslandContextMenuItems: View {
    var model: PrismIslandModel
    var gameStore: GameStore

    var body: some View {
        Button(model.strings.text("openSarto")) {
            model.openRow(nil)
        }
        Button(model.strings.text("menu.openUsagePanel")) {
            model.openMenuBarPanel(page: .main)
        }
        if gameStore.visible {
            Button(model.strings.l10n.tr("game.menu.open")) {
                gameStore.openExpedition()
            }
        }
        Button(model.strings.text("newSession")) {
            model.newSession()
        }
        if gameStore.visible && gameStore.showInIsland {
            Divider()
            Button {
                gameStore.showArcadeWhenIdle.toggle()
            } label: {
                if gameStore.showArcadeWhenIdle {
                    Label(model.strings.text("menu.idleShowArcade"), systemImage: "checkmark")
                } else {
                    Text(model.strings.text("menu.idleShowArcade"))
                }
            }
        }
        Divider()
        Menu(model.strings.text("menu.displays")) {
            Button {
                model.actionSink?.islandUseAutomaticDisplays()
            } label: {
                if model.displaysAutomatic {
                    Label(model.strings.text("menu.displaysAutomatic"), systemImage: "checkmark")
                } else {
                    Text(model.strings.text("menu.displaysAutomatic"))
                }
            }
            Divider()
            ForEach(model.displayMenuItems) { item in
                Button {
                    model.toggleDisplay(item.display)
                } label: {
                    if item.isActive {
                        Label("\(item.display.name) (\(item.display.resolution))", systemImage: "checkmark")
                    } else {
                        Text("\(item.display.name) (\(item.display.resolution))")
                    }
                }
            }
        }
        Divider()
        Button(model.strings.text("menu.hideIsland")) {
            model.actionSink?.islandRequestHide()
        }
    }
}

// MARK: - 1. Collapsed Pill View

private struct IslandLeadMarks: View {
    let collapsed: IslandCollapsedState?
    let aura: IslandAuraState
    var size: CGFloat = IslandMetrics.wingMark
    var overlap: CGFloat = IslandMetrics.markOverlap

    var body: some View {
        if let agents = collapsed?.agents, agents.count == 1, let accent {
            // One agent with something to say: its mark carries the state, a ring for an
            // approval, a badge for a failure or finished work, dimmed while its plan is used up.
            IslandMarkView(agent: agents[0], size: size - 2)
                .opacity(collapsed?.signal == .limited ? 0.5 : 1)
                .padding(2)
                .overlay {
                    if accent.ring {
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(accent.color, lineWidth: 1.5)
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if let glyph = accent.badge {
                        Image(systemName: glyph)
                            .font(.system(size: 6.5, weight: .black))
                            .foregroundStyle(IslandTheme.surface)
                            .frame(width: 10, height: 10)
                            .background(Circle().fill(accent.color))
                            .offset(x: 3, y: 3)
                    }
                }
        } else if let agents = collapsed?.agents, !agents.isEmpty {
            IslandMarkStack(agents: agents, size: size, overlap: overlap)
                .opacity(collapsed?.signal == .limited ? 0.5 : 1)
        } else {
            SartoEmblem(size: size, active: aura != .calm)
        }
    }

    private var accent: (color: Color, ring: Bool, badge: String?)? {
        switch collapsed?.signal {
        case .waiting?: return (IslandTheme.attention, true, nil)
        case .failed?: return (IslandTheme.danger, false, "exclamationmark")
        case .unread?: return (IslandTheme.success, false, "checkmark")
        case .limited?: return (IslandTheme.danger, false, nil)
        default: return nil
        }
    }
}

private struct IslandFactView: View {
    let fact: IslandCollapsedFact
    var strings = IslandStrings(language: .system)
    var animates = true
    var paused = false

    var body: some View {
        switch fact {
        case .pending(let count):
            IslandStatePill(tint: IslandTheme.attention) {
                Circle().fill(IslandTheme.attention).frame(width: 6, height: 6)
                Text(strings.text("fact.pending", ["count": "\(count)"]))
            }
        case .resumeAt(let resetsAt):
            IslandStatePill(tint: IslandTheme.danger) {
                if paused {
                    Text(strings.text("fact.resume", ["time": Self.countdown(to: resetsAt, from: Date())]))
                        .monospacedDigit()
                } else {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        Text(strings.text("fact.resume", ["time": Self.countdown(to: resetsAt, from: context.date)]))
                            .monospacedDigit()
                    }
                }
            }
        case .failed:
            IslandStatePill(tint: IslandTheme.danger) {
                Text(strings.text("fact.failed"))
            }
        case .done(let count):
            IslandStatePill(tint: IslandTheme.success) {
                Image(systemName: "checkmark").font(.system(size: 9, weight: .bold))
                Text("\(count)").monospacedDigit()
            }
        case .running(let count, let since):
            IslandStatePill(tint: IslandTheme.quote, fill: IslandTheme.line) {
                Circle()
                    .fill(IslandTheme.running)
                    .frame(width: 6, height: 6)
                    .modifier(IslandBreathing(active: animates && !paused))
                if count > 1 {
                    Text("\(count) ·").monospacedDigit()
                }
                if let since {
                    IslandRunningElapsedLabel(sinceMs: since, strings: strings, paused: paused)
                }
            }
        case .cache(let text, let ending):
            HStack(spacing: 4) {
                Image(systemName: "timer")
                    .font(.system(size: 10.5, weight: .medium))
                Text(text)
            }
            .font(IslandFonts.ui(11.5, .semibold))
            .foregroundStyle(ending ? IslandTheme.warning : IslandTheme.secondary)
        }
    }

    /// "1:42:00" past an hour, "42:00" under it.
    static func countdown(to resetsAt: Double, from date: Date) -> String {
        let seconds = max(0, Int((resetsAt / 1000 - date.timeIntervalSince1970).rounded(.up)))
        if seconds >= 3600 {
            return String(format: "%d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60)
        }
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}

/// A tinted capsule for the right wing's one fact.
private struct IslandStatePill<Content: View>: View {
    let tint: Color
    var fill: Color? = nil
    @ViewBuilder let content: () -> Content

    var body: some View {
        HStack(spacing: 5) { content() }
            .font(IslandFonts.ui(11.5, .semibold))
            .foregroundStyle(tint)
            .lineLimit(1)
            .minimumScaleFactor(0.82)
            .padding(.horizontal, 7)
            .frame(height: 20)
            .background(Capsule().fill(fill ?? tint.opacity(0.16)))
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// Hugs its single child's ideal width while clamping it to `maxWidth` without expanding to fill.
private struct ClampedWidthLayout: Layout {
    let maxWidth: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let cap = proposal.width.map { min($0, maxWidth) } ?? maxWidth
        let ideal = child.sizeThatFits(ProposedViewSize(width: cap, height: proposal.height))
        return CGSize(width: min(ideal.width, cap), height: ideal.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(
            at: CGPoint(x: bounds.minX, y: bounds.midY),
            anchor: .leading,
            proposal: ProposedViewSize(width: bounds.width, height: bounds.height)
        )
    }
}

private struct IslandCollapsedContent: View {
    var model: PrismIslandModel
    let geometry: IslandGeometry
    let screenID: UInt32

    var body: some View {
        let g = geometry
        let c = model.collapsed

        standardCollapsedBar(geometry: g, collapsed: c)
            .frame(height: g.notchHeight)
            .contentShape(Rectangle())
            .onTapGesture { model.expand(by: .click, onScreen: screenID) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(model.islandAccessibilityLabel)
            .accessibilityAddTraits(.isButton)
    }

    @ViewBuilder
    private func standardCollapsedBar(
        geometry g: IslandGeometry,
        collapsed c: IslandCollapsedState?
    ) -> some View {
        if g.hasNotch {
            notchCollapsedBar(geometry: g, collapsed: c)
        } else {
            plainCollapsedBar(collapsed: c)
        }
    }

    private func notchCollapsedBar(
        geometry g: IslandGeometry,
        collapsed c: IslandCollapsedState?
    ) -> some View {
        let fullWing = model.fullCollapsedWingWidth(for: g)
        let wing = model.collapsedWingWidth(for: g)
        let barPaused = model.suspended || model.isConcealed(on: screenID)
        return HStack(spacing: 0) {
            IslandLeadMarks(collapsed: c, aura: model.auraState)
                .fixedSize()
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear { model.setCollapsedPartWidth("left", proxy.size.width) }
                            .onChange(of: proxy.size.width) { _, w in model.setCollapsedPartWidth("left", w) }
                    }
                )
                .padding(.leading, 8)
                .padding(.trailing, 4)
                .frame(width: wing, alignment: .leading)

            Color.clear
                .frame(width: g.notchWidth)

            // Keep the right wing's intrinsic measurement bounded by `fullWing - 12.5` so long
            // English pills shrink cleanly instead of overflowing under the hardware notch.
            ClampedWidthLayout(maxWidth: max(0, fullWing - 12.5)) {
                HStack(spacing: 5) {
                    if let signal = c?.signal, c?.fact?.isPill != true {
                        IslandSignalView(signal: signal, size: 11.5, reduceMotion: model.reduceMotion, paused: barPaused)
                    }
                    if let fact = c?.fact {
                        IslandFactView(fact: fact, strings: model.strings, animates: model.animatesStrikes, paused: barPaused)
                            .monospacedDigit()
                            .lineLimit(1)
                    }
                }
            }
            .fixedSize(horizontal: true, vertical: false)
            .background(
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { model.setCollapsedPartWidth("right", proxy.size.width) }
                        .onChange(of: proxy.size.width) { _, w in model.setCollapsedPartWidth("right", w) }
                }
            )
            .padding(.leading, 4)
            .padding(.trailing, 8.5)
            .frame(width: wing, alignment: .trailing)
        }
    }

    private func plainCollapsedBar(collapsed c: IslandCollapsedState?) -> some View {
        let barPaused = model.suspended || model.isConcealed(on: screenID)
        return HStack(spacing: 6) {
            IslandLeadMarks(collapsed: c, aura: model.auraState)
                .fixedSize()

            if let title = c?.title {
                Text(title)
                    .font(IslandFonts.ui(12.5, .medium))
                    .foregroundStyle(c?.signal == nil ? IslandTheme.secondary : IslandTheme.text)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Spacer(minLength: 0)
            }

            if (c?.signal != nil && c?.fact?.isPill != true) || c?.fact != nil {
                HStack(spacing: 5) {
                    if let signal = c?.signal, c?.fact?.isPill != true {
                        IslandSignalView(signal: signal, size: 11.5, reduceMotion: model.reduceMotion, paused: barPaused)
                    }
                    if let fact = c?.fact {
                        IslandFactView(fact: fact, strings: model.strings, animates: model.animatesStrikes, paused: barPaused)
                            .monospacedDigit()
                            .lineLimit(1)
                    }
                }
                .layoutPriority(1)
            }
        }
        .padding(.leading, 10)
        .padding(.trailing, 10)
    }
}

// MARK: - 2. Grown Notification Pop View

private struct IslandPillBadge: View {
    let text: String
    let color: Color
    var dot: Bool = true

    var body: some View {
        HStack(spacing: 5) {
            if dot { Circle().fill(color).frame(width: 6, height: 6) }
            Text(text).font(IslandFonts.ui(11.5, .semibold)).lineLimit(1)
        }
        .foregroundStyle(color)
        .padding(.horizontal, dot ? 9 : 7)
        .frame(height: 22)
        .background(Capsule().fill(color.opacity(0.16)))
        .fixedSize()
    }
}

private struct IslandLimitPill: View {
    let percent: Double

    var body: some View {
        HStack(spacing: 6) {
            IslandUsageRing(percent: percent)
            Text("\(Int(percent.rounded()))%").monospacedDigit()
        }
        .font(IslandFonts.ui(11.5, .semibold))
        .foregroundStyle(IslandTheme.usageRed)
        .padding(.horizontal, 9)
        .frame(height: 24)
        .background(Capsule().fill(IslandTheme.usageRed.opacity(0.16)))
        .fixedSize()
    }
}

private struct IslandGrownContent: View {
    var model: PrismIslandModel
    let geometry: IslandGeometry
    let screenID: UInt32

    var body: some View {
        let g = geometry
        VStack(alignment: .leading, spacing: 0) {
            if let pop = model.pop {
                let row = model.row(for: pop.rowKey)
                let (label, color) = model.pillInfo(for: pop.kind)

                HStack(spacing: 0) {
                    Group {
                        if pop.kind == "crate" {
                            Text("🎁")
                                .font(.system(size: g.hasNotch ? 15 : 14))
                        } else if let row {
                            IslandMarkView(agent: row.agent, size: g.hasNotch ? 20 : 17)
                        } else if let agent = pop.agent {
                            IslandMarkView(agent: agent, size: g.hasNotch ? 20 : 17)
                        } else {
                            SartoEmblem(size: g.hasNotch ? 20 : 17, active: true)
                        }
                    }
                    .padding(.leading, 14)

                    Spacer(minLength: model.middleWidth(for: g))

                    HStack(spacing: 6) {
                        if model.queuedPops > 0 {
                            IslandPillBadge(text: "+\(model.queuedPops)", color: IslandTheme.secondary, dot: false)
                        }
                        if pop.kind == "limit-near", let pct = pop.percent {
                            IslandLimitPill(percent: pct)
                        } else {
                            IslandPillBadge(text: label, color: color)
                        }
                    }
                    .padding(.trailing, 10)
                }
                .frame(height: g.notchHeight)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                        (Text(row.map { model.title(of: $0) } ?? pop.title)
                            .foregroundStyle(IslandTheme.text)
                         + Text(row.map { $0.project.isEmpty ? "" : " · \($0.project)" } ?? "")
                            .foregroundStyle(IslandTheme.secondary)
                            .fontWeight(.medium))
                            .font(IslandFonts.ui(13, .semibold))
                            .lineLimit(1)
                    }
                    Text(pop.body)
                        .font(IslandFonts.ui(12))
                        .foregroundStyle(IslandTheme.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 16)
                .padding(.top, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .contentShape(Rectangle())
        .onTapGesture { model.tapPop(onScreen: screenID) }
    }
}

// MARK: - 3. Expanded Interactive Panel (Approval-First + Compact `Sessions | Usage` Tab Switcher)

/// Compact status pill shown in the expanded panel's header wing during approval/attention mode.
private struct IslandHeaderPill: View {
    let text: String
    let foreground: Color
    let background: Color
    var dot = false

    var body: some View {
        HStack(spacing: 5) {
            if dot { Circle().fill(foreground).frame(width: 5, height: 5) }
            Text(text)
                .font(IslandFonts.ui(11, .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .truncationMode(.tail)
        }
        .foregroundStyle(foreground)
        .padding(.horizontal, 7.5)
        .frame(height: 20)
        .background(Capsule().fill(background))
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// Priority-ordered status pills for the expanded header: up to 1 pill beside a physical notch
/// or 2 on non-notch displays, falling back to today's session count.
private struct IslandHeaderSummary: View {
    var model: PrismIslandModel
    let hasNotch: Bool

    private struct Badge: Identifiable {
        let id: String
        let text: String
        let foreground: Color
        let background: Color
        let dot: Bool
    }

    var body: some View {
        let s = model.summary
        let waitTotal = max(s.waiting, model.requests.count)
        let done = model.rows.filter { $0.status == "unread" }.count
        var badges: [Badge] = []
        if waitTotal > 0 {
            badges.append(
                Badge(
                    id: "waiting",
                    text: model.strings.text("summary.waiting", ["count": "\(waitTotal)"]),
                    foreground: IslandTheme.headerAmberText,
                    background: IslandTheme.headerAmberTint,
                    dot: true
                )
            )
        }
        if s.failed > 0 {
            badges.append(
                Badge(
                    id: "failed",
                    text: model.strings.text("summary.failed", ["count": "\(s.failed)"]),
                    foreground: IslandTheme.danger,
                    background: IslandTheme.headerRedTint,
                    dot: true
                )
            )
        }
        if s.running > 0 {
            badges.append(
                Badge(
                    id: "running",
                    text: model.strings.text("summary.running", ["count": "\(s.running)"]),
                    foreground: IslandTheme.quote,
                    background: IslandTheme.headerPillFill,
                    dot: false
                )
            )
        }
        if done > 0 {
            badges.append(
                Badge(
                    id: "done",
                    text: model.strings.text("summary.done", ["count": "\(done)"]),
                    foreground: IslandTheme.headerBlueText,
                    background: IslandTheme.headerBlueTint,
                    dot: true
                )
            )
        }

        return HStack(spacing: 5) {
            if !badges.isEmpty {
                ForEach(Array(badges.prefix(hasNotch ? 1 : 2))) { badge in
                    IslandHeaderPill(
                        text: badge.text,
                        foreground: badge.foreground,
                        background: badge.background,
                        dot: badge.dot
                    )
                }
            } else if s.today > 0 {
                Text(model.strings.text("today", ["count": "\(s.today)"]))
                    .font(IslandFonts.ui(11.5, .medium))
                    .foregroundStyle(IslandTheme.secondary)
                    .lineLimit(1)
            }
        }
    }
}

private struct IslandPanelContent: View {
    var model: PrismIslandModel
    @ObservedObject var usageStore: PrismUsageStore
    @ObservedObject var settingsStore: UsageSettingsStore
    var gameStore: GameStore
    let geometry: IslandGeometry
    let screenID: UInt32

    var body: some View {
        let g = geometry
        let activeTab = model.effectiveExpandedTab
        let hasSessionActivity = model.summary.running > 0
            || model.summary.waiting > 0
            || model.summary.failed > 0
            || model.collapsed?.signal == .unread
        let sessionDotColor: Color = model.summary.waiting > 0
            ? IslandTheme.attention
            : (model.summary.failed > 0 ? IslandTheme.danger : model.prismTokens.island.accent)
        let headerPadding: CGFloat = (g.hasNotch && !model.asking) ? 12 : IslandMetrics.panelRail

        VStack(spacing: 0) {
            // Top header band: Approval identity when asking, otherwise light `Sessions | Usage` tab
            // switcher + quick actions. Around a notch each side keeps to its wing, so nothing
            // slides under the notch however long the summary or the tab names get.
            IslandNotchColumns(geometry: g, totalWidth: model.openWidth(for: g), padding: headerPadding) {
                HStack(spacing: 6) {
                    if model.asking {
                        if model.note == nil, let req = model.requests.first {
                            if let row = model.row(for: req.rowKey) {
                                IslandMarkView(agent: row.agent, size: IslandMetrics.headerMark)
                            } else {
                                SartoEmblem(size: IslandMetrics.headerMark, active: true)
                            }
                        } else {
                            IslandLeadMarks(
                                collapsed: model.collapsed,
                                aura: model.auraState,
                                size: IslandMetrics.headerMark,
                                overlap: 5.2
                            )
                        }
                        if let signal = model.collapsed?.signal {
                            IslandSignalView(signal: signal, size: 13, reduceMotion: model.reduceMotion, paused: model.suspended)
                        }
                    } else {
                        HStack(spacing: 2.5) {
                            IslandHeaderTabPill(
                                title: model.strings.text("tab.sessions"),
                                active: activeTab == .sessions,
                                accent: model.prismTokens.island.accent,
                                dotColor: hasSessionActivity ? sessionDotColor : nil
                            ) {
                                withAnimation(model.animation(to: .open)) {
                                    model.selectTab(.sessions)
                                }
                            }
                            IslandHeaderTabPill(
                                title: model.strings.text("tab.usage"),
                                active: activeTab == .usage,
                                accent: model.prismTokens.island.accent,
                                dotColor: model.hasLowUsageAlert ? IslandTheme.warning : nil
                            ) {
                                withAnimation(model.animation(to: .open)) {
                                    model.selectTab(.usage)
                                }
                            }
                            if model.arcadeAvailable {
                                let arcadeAlert = (gameStore.state?.todoCrate.pending ?? 0) > 0
                                    || gameStore.state?.bossReady == true
                                    || (gameStore.state?.pendingOffers ?? 0) > 0
                                IslandHeaderTabPill(
                                    title: model.strings.text("tab.arcade"),
                                    active: activeTab == .arcade,
                                    accent: IslandTheme.prismAmber,
                                    dotColor: arcadeAlert ? IslandTheme.prismAmber : nil
                                ) {
                                    withAnimation(model.animation(to: .open)) {
                                        model.selectTab(.arcade)
                                    }
                                }
                            }
                        }
                        .padding(2)
                        .background(Capsule().fill(model.prismTokens.island.washRaised))
                    }
                }
            } trailing: {
                if model.asking {
                    IslandHeaderSummary(model: model, hasNotch: g.hasNotch)
                } else {
                    HStack(spacing: 4) {
                        IslandHeaderIconButton(
                            systemName: "arrow.up.forward.app",
                            help: model.strings.text("openSarto")
                        ) {
                            model.openRow(nil)
                        }
                        IslandHeaderIconButton(
                            systemName: "chart.bar.xaxis",
                            help: model.strings.text("menu.openUsagePanel")
                        ) {
                            model.openMenuBarPanel(page: .main)
                        }
                        IslandHeaderIconButton(
                            systemName: "gearshape.fill",
                            help: model.strings.text("menu.usageSettings")
                        ) {
                            model.openSettings(section: .islandAndMenuBar)
                        }
                    }
                }
            }
            .frame(height: model.headerHeight(for: g))

            // Prism spectral hairline when running, subtle structural hairline otherwise
            if model.auraState == .running {
                LinearGradient(
                    colors: [
                        Color.clear,
                        model.prismTokens.island.accent.opacity(0.72),
                        model.prismTokens.island.iris.opacity(0.66),
                        model.prismTokens.island.coral.opacity(0.45),
                        Color.clear,
                    ],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(height: 1)
                .padding(.horizontal, IslandMetrics.panelRail)
            } else {
                Rectangle()
                    .fill(IslandTheme.hairline)
                    .frame(height: 1)
                    .padding(.horizontal, IslandMetrics.panelRail)
            }

            ScrollView(.vertical) {
                IslandPanelBody(
                    model: model,
                    usageStore: usageStore,
                    settingsStore: settingsStore,
                    gameStore: gameStore,
                    screenID: screenID
                )
                .padding(.horizontal, IslandMetrics.bodyInset)
                .padding(.top, 6)
                .padding(.bottom, 10)
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear { model.setPanelHeight(proxy.size.height, for: screenID) }
                            .onChange(of: proxy.size.height) { _, h in model.setPanelHeight(h, for: screenID) }
                    }
                )
            }
            .scrollIndicators(.never)
            .frame(height: max(0, model.frameSize(for: g, mode: .open, screenID: screenID).height - model.openTopBand(for: g)))
        }
    }
}

/// A leading and a trailing part on either side of the hardware notch, each kept to its own wing
/// so neither can slide under the notch; without a notch they sit at the two ends.
private struct IslandNotchColumns<Leading: View, Trailing: View>: View {
    let geometry: IslandGeometry
    let totalWidth: CGFloat
    let padding: CGFloat
    @ViewBuilder let leading: () -> Leading
    @ViewBuilder let trailing: () -> Trailing

    var body: some View {
        if geometry.hasNotch {
            let wing = max(0, (totalWidth - geometry.notchWidth) / 2 - padding)
            HStack(spacing: 0) {
                leading()
                    .frame(width: wing, alignment: .leading)
                    .clipped()
                Color.clear.frame(width: geometry.notchWidth)
                trailing()
                    .frame(width: wing, alignment: .trailing)
                    .clipped()
            }
            .padding(.horizontal, padding)
        } else {
            HStack(spacing: 6) {
                leading()
                Spacer(minLength: 8)
                trailing()
            }
            .padding(.horizontal, padding)
        }
    }
}

private struct IslandHeaderTabPill: View {
    let title: String
    let active: Bool
    let accent: Color
    let dotColor: Color?
    let action: () -> Void
    @State private var hover = false
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let dotColor {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 5, height: 5)
                }
                Text(title)
                    .font(IslandFonts.ui(11, active ? .semibold : .medium))
                    .foregroundStyle(active || hover ? tokens.island.text : tokens.island.secondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .padding(.horizontal, 7)
            .frame(height: 20)
            .background(
                Capsule()
                    .fill(active ? accent.opacity(0.24) : (hover ? tokens.island.washRaised : Color.clear))
            )
            .overlay(
                Capsule()
                    .stroke(active ? accent.opacity(0.55) : Color.clear, lineWidth: 0.75)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

private struct IslandHeaderIconButton: View {
    let systemName: String
    let help: String
    let action: () -> Void
    @State private var hover = false
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(hover ? tokens.island.text : tokens.island.secondary)
                .frame(width: 22, height: 22)
                .background(Circle().fill(hover ? tokens.island.lineStrong : Color.clear))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(help)
        .accessibilityLabel(help)
    }
}

private struct IslandPanelBody: View {
    var model: PrismIslandModel
    @ObservedObject var usageStore: PrismUsageStore
    @ObservedObject var settingsStore: UsageSettingsStore
    var gameStore: GameStore
    let screenID: UInt32
    var isMeasuring: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let note = model.note {
                IslandNoteView(note: note)
                    .padding(.horizontal, IslandMetrics.bodyInset)
                    .padding(.vertical, 2)
            } else if let request = model.requests.first {
                IslandRequestCard(model: model, request: request)
                    .padding(.horizontal, IslandMetrics.bodyInset)
                    .padding(.vertical, 2)
            } else if model.effectiveExpandedTab == .usage {
                IslandExpandedUsageTab(
                    model: model,
                    usageStore: usageStore,
                    settingsStore: settingsStore,
                    isMeasuring: isMeasuring
                )
                .padding(.horizontal, IslandMetrics.bodyInset)
            } else if model.effectiveExpandedTab == .arcade, gameStore.visible, let gState = gameStore.state {
                IslandExpandedArcadeTab(
                    model: model,
                    store: gameStore,
                    state: gState,
                    screenID: screenID,
                    isMeasuring: isMeasuring
                )
                .padding(.horizontal, IslandMetrics.bodyInset)
            } else {
                if model.rows.isEmpty {
                    IslandEmptyPanel(model: model)
                } else {
                    let oneLine = model.rows.count > IslandMetrics.twoLineRows
                    VStack(spacing: oneLine ? 1 : 2) {
                        ForEach(model.listRows) { row in
                            IslandSessionRow(model: model, row: row, oneLine: oneLine)
                        }
                    }

                    let more = model.rows.count - model.listRows.count
                    if more > 0 {
                        IslandMoreRow(model: model, count: more)
                    }
                }

                if let tel = model.telemetry {
                    IslandTelemetryStrip(telemetry: tel, strings: model.strings)
                        .padding(.horizontal, IslandMetrics.bodyInset)
                        .padding(.top, 6)
                }

                if !model.notices.isEmpty {
                    VStack(spacing: 2) {
                        ForEach(model.notices) { notice in
                            IslandNoticeRow(model: model, notice: notice)
                        }
                    }
                    .padding(.top, 6)
                    .overlay(alignment: .top) {
                        Rectangle()
                            .fill(IslandTheme.hairline)
                            .frame(height: 1)
                            .padding(.horizontal, IslandMetrics.bodyInset)
                    }
                    .padding(.top, 6)
                }

                IslandPanelFooter(model: model)
            }
        }
    }
}

// MARK: - Collapsed Mini Pixel Arcade Strip (30 FPS Active / 10 FPS Idle Ambient, Energy-Aware)

private struct IslandCollapsedArcadeStrip: View {
    var model: PrismIslandModel
    var store: GameStore
    let state: GameStateInfo
    let runningFact: IslandCollapsedFact?
    let geometry: IslandGeometry
    let screenID: UInt32

    @State private var onScreen = false
    @State private var postRunCooldown = false
    @State private var cooldownTask: Task<Void, Never>?

    private var darkArenaTokens: PrismTokens {
        PrismTokens.resolved(
            palette: model.prismTokens.palette.darkCounterpart,
            accent: model.prismTokens.accentMode
        )
    }

    var body: some View {
        let g = geometry
        let wing = model.collapsedWingWidth(for: g)
        let isStill = model.effectiveMotion == .still || model.motionTier == .off
        let isRunning = runningFact != nil
        let isActiveShow = isRunning || postRunCooldown || model.pointerInside || store.hasActiveSpectacle
        let renderActivity: PrismRenderActivity = isActiveShow ? .streaming : .ambient
        let requestedFPS = isActiveShow
            ? (model.effectiveMotion == .lively ? 30 : 24)
            : PrismEnergyPolicy.ambientFPS
        let isConcealed = model.isConcealed(on: screenID)
        let paused = model.suspended || isConcealed || model.effectiveMode(for: screenID) != .collapsed || !onScreen
        let arenaTokens = darkArenaTokens
        let cratePending = state.todoCrate.pending

        Group {
            if g.hasNotch {
                ZStack {
                    GameLiveArenaContainer(
                        store: store,
                        surface: .widget,
                        activity: renderActivity,
                        requestedFPS: requestedFPS,
                        paused: paused,
                        forceStill: isStill,
                        holdsActivityAssertion: false
                    ) { display, _, still in
                        IslandCollapsedArcadeCanvas(
                            display: display,
                            state: state,
                            hasNotch: true,
                            leftWingWidth: wing,
                            notchWidth: g.notchWidth,
                            isSessionRunning: isRunning,
                            isActiveShow: isActiveShow,
                            tokens: arenaTokens,
                            still: still
                        )
                    }
                    .allowsHitTesting(false)

                    HStack(spacing: 0) {
                        HStack(spacing: 0) {
                            Spacer().frame(width: 30)
                            Text(state.bossReady ? model.strings.l10n.tr("game.stage.boss") : "\(state.chapter)-\(state.stage)")
                                .font(IslandFonts.mono(9.5, .bold))
                                .foregroundStyle(state.bossReady ? IslandTheme.prismAmber : IslandTheme.secondary)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .frame(width: wing, alignment: .leading)

                        Color.clear.frame(width: g.notchWidth)

                        HStack(spacing: 0) {
                            Spacer(minLength: 0)
                            trailingArea(cratePending: cratePending, compact: true, wing: wing, paused: paused)
                                .padding(.trailing, 9)
                        }
                        .frame(width: wing, alignment: .trailing)
                    }
                }
            } else {
                HStack(spacing: 0) {
                    GameLiveArenaContainer(
                        store: store,
                        surface: .widget,
                        activity: renderActivity,
                        requestedFPS: requestedFPS,
                        paused: paused,
                        forceStill: isStill,
                        holdsActivityAssertion: false
                    ) { display, _, still in
                        IslandCollapsedArcadeCanvas(
                            display: display,
                            state: state,
                            hasNotch: false,
                            leftWingWidth: 0,
                            notchWidth: 0,
                            isSessionRunning: isRunning,
                            isActiveShow: isActiveShow,
                            tokens: arenaTokens,
                            still: still
                        )
                    }
                    .allowsHitTesting(false)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    trailingArea(cratePending: cratePending, compact: false, wing: 0, paused: paused)
                        .layoutPriority(1)
                        .padding(.leading, 2)
                        .padding(.trailing, 10)
                }
            }
        }
        .frame(height: g.notchHeight)
        .contentShape(Rectangle())
        .onTapGesture {
            model.expand(by: .click, onScreen: screenID)
        }
        .background {
            if !model.suspended && model.effectiveMode(for: screenID) == .collapsed {
                // Subscribe to the 5 Hz viewer battle stream only during active coding/hover/spectacles;
                // resting idle runs lightweight local 10 FPS pixel motion off discrete state snapshots.
                GameSurfaceProbe(
                    store: (!isConcealed && isActiveShow) ? store : nil,
                    requiresActiveApp: false,
                    onScreen: $onScreen
                )
            }
        }
        .onChange(of: isRunning) { wasRunning, nowRunning in
            cooldownTask?.cancel()
            cooldownTask = nil
            if nowRunning {
                postRunCooldown = false
            } else if wasRunning {
                postRunCooldown = true
                cooldownTask = Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 2_500_000_000)
                    guard !Task.isCancelled else { return }
                    postRunCooldown = false
                }
            }
        }
        .onDisappear {
            cooldownTask?.cancel()
            cooldownTask = nil
            postRunCooldown = false
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isRunning
            ? model.islandAccessibilityLabel
            : model.strings.l10n.tr(
                "game.strip.accessibility",
                "LV.\(state.level)",
                "\(state.power)",
                "\(state.chapter)-\(state.stage)"
            ))
        .accessibilityAddTraits(.isButton)
    }

    @ViewBuilder
    private func trailingArea(cratePending: Int, compact: Bool, wing: CGFloat, paused: Bool) -> some View {
        if let fact = runningFact {
            HStack(spacing: 4) {
                if cratePending > 0 && !compact {
                    Button {
                        store.openExpedition()
                    } label: {
                        Text("🎁")
                            .font(.system(size: 10))
                            .frame(width: 20, height: 20)
                            .background(Circle().fill(IslandTheme.prismAmber.opacity(0.22)))
                            .overlay(Circle().strokeBorder(IslandTheme.prismAmber.opacity(0.65), lineWidth: 0.75))
                    }
                    .buttonStyle(.plain)
                    .help(model.strings.l10n.tr("game.crate.openBtn", "\(cratePending)"))
                }
                if compact {
                    ClampedWidthLayout(maxWidth: max(44, wing - 46)) {
                        IslandFactView(fact: fact, strings: model.strings, animates: model.animatesStrikes, paused: paused)
                            .monospacedDigit()
                            .lineLimit(1)
                    }
                } else {
                    IslandFactView(fact: fact, strings: model.strings, animates: model.animatesStrikes, paused: paused)
                        .monospacedDigit()
                        .lineLimit(1)
                        .fixedSize()
                }
            }
        } else {
            trailingStatusPill(cratePending: cratePending, compact: compact)
        }
    }

    @ViewBuilder
    private func trailingStatusPill(cratePending: Int, compact: Bool) -> some View {
        if cratePending > 0 {
            Button {
                store.openExpedition()
            } label: {
                HStack(spacing: 3) {
                    Text("🎁")
                        .font(.system(size: compact ? 9.5 : 10))
                    Text(compact ? "×\(cratePending)" : model.strings.l10n.tr("game.crate.compactBtn", "\(cratePending)"))
                        .font(IslandFonts.mono(compact ? 9.5 : 10, .bold))
                        .foregroundStyle(IslandTheme.prismAmber)
                        .monospacedDigit()
                }
                .padding(.horizontal, compact ? 6 : 8)
                .frame(height: 19)
                .background(Capsule().fill(IslandTheme.prismAmber.opacity(0.20)))
                .overlay(Capsule().strokeBorder(IslandTheme.prismAmber.opacity(0.65), lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .help(model.strings.l10n.tr("game.crate.openBtn", "\(cratePending)"))
        } else if state.bossReady {
            HStack(spacing: 3) {
                Text("👑")
                    .font(.system(size: 9))
                Text(model.strings.l10n.tr("game.stage.boss"))
                    .font(IslandFonts.mono(9.5, .bold))
                    .foregroundStyle(IslandTheme.prismAmber)
                    .lineLimit(1)
            }
            .padding(.horizontal, 6)
            .frame(height: 19)
            .background(Capsule().fill(IslandTheme.prismAmber.opacity(0.18)))
            .overlay(Capsule().strokeBorder(IslandTheme.prismAmber.opacity(0.55), lineWidth: 0.75))
        } else {
            let pwr = GameFormatting.formatCompact(state.power)
            let label = compact ? "⚡\(pwr)" : "\(state.chapter)-\(state.stage) · ⚡\(pwr)"
            Text(label)
                .font(IslandFonts.mono(compact ? 9.5 : 10, .semibold))
                .foregroundStyle(state.stuck ? IslandTheme.prismAmber : IslandTheme.quote)
                .monospacedDigit()
                .lineLimit(1)
                .padding(.horizontal, compact ? 6 : 8)
                .frame(height: 19)
                .background(Capsule().fill(state.stuck ? IslandTheme.prismAmber.opacity(0.14) : IslandTheme.line))
        }
    }
}

private struct IslandCollapsedArcadeCanvas: View {
    let display: GameStore.Display
    let state: GameStateInfo
    let hasNotch: Bool
    let leftWingWidth: CGFloat
    let notchWidth: CGFloat
    let isSessionRunning: Bool
    let isActiveShow: Bool
    let tokens: PrismTokens
    let still: Bool

    var body: some View {
        let _ = GameSpriteAtlas.Readiness.shared.isLoaded
        Canvas(rendersAsynchronously: false) { context, size in
            guard size.width > 40, size.height > 12 else { return }
            guard let atlas = GameSpriteAtlas.loadedIfReady else { return }
            let scene = display.scene
            let midY = size.height * 0.5
            let activeWeaponId = GameSpriteAtlas.canonicalHarness(state.mainWeapon) ?? scene.weaponId

            // Subtle Ship It! full-bar color wash during ultimate bursts & Plan Clear prism sweep
            if !still && scene.todoPlanFlash > 0 {
                let p = max(0, min(1, 1.0 - scene.todoPlanFlash / 1.65))
                let alpha = max(0, (1.0 - p) * 0.16)
                context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(tokens.prismIris.opacity(alpha)))
                let sweepX = CGFloat(p) * (size.width + 40) - 20
                context.fill(Path(CGRect(x: sweepX, y: 0, width: 14, height: size.height)), with: .color(tokens.prismAmber.opacity(alpha * 1.5)))
            } else if !still, let ult = scene.ult, ult.age < 1.35 {
                let washAlpha = 0.08 + 0.04 * sin(ult.age * 28)
                context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(tokens.prismAmber.opacity(washAlpha)))
            }

            let shakeX: CGFloat = (!still && scene.shake > 0)
                ? CGFloat(sin(scene.t * 85)) * (scene.shake > 0.2 ? 1.4 : 0.8)
                : 0

            let target = (still || scene.dead <= 0) ? (scene.target ?? state.boss ?? state.monster) : nil
            let isEliteOrBoss = target?.elite == true || state.boss != nil
            let heroX: CGFloat = (hasNotch ? 11 : 12) + shakeX
            let heroH: CGFloat = min(20, max(16, size.height - 10))
            let heroW: CGFloat = (heroH * 16.0 / 22.0).rounded()
            let heroBob: CGFloat = still ? 0 : CGFloat(sin(scene.t * 4.8)) * 0.85
            let heroLunge: CGFloat = (!still && scene.lunge > 0) ? CGFloat(min(1.0, scene.lunge / 0.14)) * 2.2 : 0

            let enemySize: CGFloat = isEliteOrBoss
                ? min(17, max(13, size.height - 14))
                : min(15, max(12, size.height - 16))
            let notchStart = leftWingWidth
            let notchEnd = leftWingWidth + notchWidth
            let enemyX: CGFloat = (hasNotch
                ? (notchEnd + 22)
                : max(72, size.width - enemySize - 8)) + shakeX
            let shotStartX: CGFloat = hasNotch ? 58 : (heroX + heroW + 20)
            let enemyHitX = enemyX - 2
            let runway = max(1, enemyHitX - shotStartX)
            let stageSpan = max(1, GameArenaScene.dummyX - GameArenaScene.heroX)

            func hiddenByNotch(_ x: CGFloat) -> Bool {
                hasNotch && x > notchStart - 2 && x < notchEnd + 2
            }

            func mapStageX(_ stageX: CGFloat) -> CGFloat {
                let p = (stageX - GameArenaScene.heroX) / stageSpan
                return shotStartX + p * runway
            }

            func mapStageY(_ stageY: CGFloat) -> CGFloat {
                let norm = (stageY - 12) / max(1, GameArenaScene.groundY - 12)
                return 4 + max(0, min(1, norm)) * (size.height - 9)
            }

            // Side-scrolling pixel runway baseline + scrolling ground dashes on non-notch pills
            if !hasNotch {
                let groundY = (size.height - 4.0).rounded()
                let trackEnd = min(size.width - 4, enemyX + enemySize + 2)
                context.fill(
                    Path(CGRect(x: 10, y: groundY, width: max(10, trackEnd - 10), height: 1)),
                    with: .color(tokens.borderEtched)
                )
                let dashSpeed: Double = isSessionRunning ? 22.0 : (isActiveShow ? 12.0 : 6.5)
                let offset = still ? 0 : CGFloat((scene.t * dashSpeed).truncatingRemainder(dividingBy: 8.0))
                let dashPath = CGMutablePath()
                var dx = 12.0 - offset
                while dx < trackEnd - 4 {
                    if dx >= 10 {
                        dashPath.addRect(CGRect(x: dx, y: groundY + 1.5, width: 3.0, height: 1.0))
                    }
                    dx += 8.0
                }
                context.fill(Path(dashPath), with: .color(tokens.borderEtched.opacity(0.65)))
            }

            // Hero golden power-up aura + Todo bottom-up conduit pulse
            if !still && scene.todoConduit > 0 {
                let intensity = min(1.0, scene.todoConduit / 0.85)
                context.fill(
                    Path(CGRect(x: heroX - 1, y: 0, width: heroW + 4, height: size.height)),
                    with: .color(tokens.prismCobalt.opacity(0.24 * intensity))
                )
                context.fill(
                    Path(CGRect(x: 0, y: size.height - 1.5, width: size.width, height: 1.5)),
                    with: .color(tokens.prismAmber.opacity(0.65 * intensity))
                )
            }
            if !still && scene.powerAura > 0 {
                let intensity = min(1.0, scene.powerAura / 0.85)
                context.fill(
                    Path(roundedRect: CGRect(x: heroX - 2, y: midY - heroH * 0.5 - 2, width: heroW + 4, height: heroH + 4), cornerRadius: 3),
                    with: .color(tokens.prismAmber.opacity(0.28 * intensity))
                )
            }

            // 1. Pixel Hero on the left
            if let hero = atlas.heroSprite(for: state.heroAvatar) {
                let rect = CGRect(
                    x: heroX + heroLunge,
                    y: midY - heroH * 0.5 + heroBob,
                    width: heroW,
                    height: heroH
                )
                context.draw(hero.swiftUIImage, in: rect)
            }

            // 2. Active Agent Wingman Companion beside Hero (non-notch)
            if !hasNotch,
               let wid = activeWeaponId,
               let spec = GameSpriteAtlas.weaponSpecs[wid],
               (still || scene.hidden <= 0)
            {
                var key = spec.id
                if !still {
                    if spec.kind == .clawd && Int(floor(scene.t * 4)) % 2 == 1 {
                        key = "claude-code:step"
                    } else if spec.kind == .laser && scene.lit > 0 {
                        key = "cline:lit"
                    } else if spec.kind == .spinner {
                        let frames = ["qwen", "qwen:30", "qwen:60", "qwen:90"]
                        key = frames[Int(floor(scene.t * 3.5)) % 4]
                    }
                }
                if let wingman = atlas.sprite(key) ?? atlas.sprite(spec.id) {
                    let wSize: CGFloat = 12
                    let wBob: CGFloat = still ? 0 : CGFloat(sin(scene.t * 5.2 + 1.0)) * 0.85
                    let wHop: CGFloat = (!still && scene.hop > 0)
                        ? CGFloat(sin((1.0 - scene.hop / 0.28) * .pi)) * 3.5
                        : 0
                    let wx = heroX + heroW + 4 + heroLunge * 0.7
                    let wy = midY - wSize * 0.5 + 1.0 + wBob - wHop
                    context.draw(wingman.swiftUIImage, in: CGRect(x: wx, y: wy, width: wSize, height: wSize))
                }
            }

            // 3. Parachuting 3-Todo Airdrop Supply Crates
            if !still && !scene.fallingCrates.isEmpty {
                for crate in scene.fallingCrates {
                    let cx = heroX + heroW * 0.5 + 4
                    let fallFrac = max(0, min(1, (crate.y + 8) / max(1, crate.targetY + 8)))
                    let cy = 2 + fallFrac * (size.height - 10)
                    context.fill(Path(CGRect(x: cx - 3, y: cy - 3, width: 6, height: 1.5)), with: .color(tokens.foreground.opacity(0.9)))
                    context.fill(Path(CGRect(x: cx - 2, y: cy, width: 4, height: 3.5)), with: .color(crate.droppedCrate ? tokens.prismCoral : tokens.prismAmber))
                }
            }

            // 4. Orbital Todo Laser Pillars (`scene.orbitalBeams`) + Sweeping Shockwave Arcs (`scene.barrageWaves`)
            if !still && !scene.orbitalBeams.isEmpty {
                for beam in scene.orbitalBeams where beam.delay <= 0 {
                    let bx = mapStageX(beam.x)
                    if hiddenByNotch(bx) { continue }
                    let p = min(1.0, max(0.0, beam.age / max(0.01, beam.duration)))
                    let alpha = p < 0.2 ? (p / 0.2) : max(0, (1.0 - p) / 0.8)
                    let col = toneColor(beam.tone)
                    context.fill(Path(CGRect(x: bx - 3, y: 0, width: 6, height: size.height)), with: .color(col.opacity(alpha * 0.42)))
                    context.fill(Path(CGRect(x: bx - 1, y: 0, width: 2, height: size.height)), with: .color(tokens.foreground.opacity(alpha * 0.85)))
                }
            }
            if !still && !scene.barrageWaves.isEmpty {
                for wave in scene.barrageWaves {
                    let p = CGFloat(min(1.0, max(0.0, wave.age / max(0.01, wave.duration))))
                    let frontX = shotStartX + p * runway
                    if hiddenByNotch(frontX) { continue }
                    let fade = Double(1.0 - p) * 0.92
                    let arcH: CGFloat = 4.0 + p * 4.0
                    let waveColor = toneColor(wave.primary)
                    let accentColor = toneColor(wave.accent)
                    for step in -2...2 {
                        let u = CGFloat(step) / 2.0
                        let wx = frontX - u * u * 3.5
                        let wy = midY + u * arcH
                        context.fill(
                            Path(CGRect(x: wx, y: wy - 1, width: 2.2, height: 2.2)),
                            with: .color(waveColor.opacity(fade))
                        )
                        if abs(step) <= 1 {
                            context.fill(
                                Path(CGRect(x: wx - 2.2, y: wy - 0.8, width: 1.8, height: 1.6)),
                                with: .color(accentColor.opacity(fade * 0.85))
                            )
                        }
                    }
                }
            }

            // 5. Server-Triggered Signature Agent Projectiles (`scene.shots`)
            var drewLiveShot = false
            if !still {
                for shot in scene.shots {
                    guard shot.duration > 0 else { continue }
                    let clampedP: Double
                    if !shot.landed {
                        guard shot.age >= 0 else { continue }
                        let rawP = min(1.0, shot.age / shot.duration)
                        clampedP = shot.accel ? rawP * rawP : rawP
                    } else if shot.backDuration > 0 {
                        let wait = shot.stay + shot.hold
                        let backP = (shot.after - wait) / shot.backDuration
                        guard backP <= 1.0 else { continue }
                        clampedP = backP <= 0 ? 1.0 : (1.0 - backP)
                    } else {
                        continue
                    }
                    let sx = shotStartX + CGFloat(clampedP) * runway
                    if hiddenByNotch(sx) { continue }
                    let arcLift = sin(CGFloat(clampedP) * .pi) * min(6.0, abs(shot.arc) * 0.25)
                    let sy = midY - arcLift
                    if let spriteKey = shot.sprite, let spr = atlas.sprite(spriteKey) {
                        let sSize: CGFloat = min(11, max(7, CGFloat(max(spr.width, spr.height)) * 0.65 * shot.scale))
                        context.draw(spr.swiftUIImage, in: CGRect(x: sx - sSize * 0.5, y: sy - sSize * 0.5, width: sSize, height: sSize))
                    } else {
                        context.fill(Path(CGRect(x: sx - 3.5, y: sy - 1.5, width: 7, height: 3)), with: .color(tokens.prismIris))
                        context.fill(Path(CGRect(x: sx + 1.5, y: sy - 1.0, width: 2, height: 2)), with: .color(tokens.foreground.opacity(0.9)))
                    }
                    drewLiveShot = true
                }
            }

            // 6. Pixel Barrage Bolts with Tapered Glowing Tails (capped to 1 gentle bolt in ambient idle)
            var drewAnyBolt = drewLiveShot
            if !still {
                let readyBolts = scene.barrageBolts.filter { $0.delay <= 0 }
                let shownBolts = isActiveShow ? readyBolts[...] : readyBolts.suffix(1)
                for bolt in shownBolts {
                    let progress = max(0, min(1, (bolt.x - GameArenaScene.heroX) / stageSpan))
                    let bx = shotStartX + progress * runway
                    if hiddenByNotch(bx) { continue }
                    let laneJitter = CGFloat((abs(Int(bolt.y)) % 5) - 2) * 1.6
                    let by = midY - 1.2 + laneJitter
                    let w: CGFloat = bolt.thick ? 9.5 : 6.5
                    let h: CGFloat = bolt.thick ? 2.5 : 2.0
                    let color = toneColor(bolt.tone)
                    // Faded pixel tail
                    let tailW = CGFloat(max(3, min(8, bolt.tailLength + 2)))
                    if !hiddenByNotch(bx - w * 0.5 - tailW * 0.5) {
                        context.fill(
                            Path(CGRect(x: bx - w * 0.5 - tailW, y: by + 0.35, width: tailW, height: max(1.2, h - 0.7))),
                            with: .color(color.opacity(0.32))
                        )
                    }
                    // Main pixel laser beam
                    context.fill(Path(CGRect(x: bx - w * 0.5, y: by, width: w, height: h)), with: .color(color))
                    // Bright hot leading tip
                    context.fill(
                        Path(CGRect(x: bx + w * 0.5 - 2.0, y: by + 0.25, width: 2.0, height: h - 0.5)),
                        with: .color(tokens.foreground.opacity(0.90))
                    )
                    drewAnyBolt = true
                }
            }

            // Continuous ambient tracers between server bursts (higher overdrive cadence while an AI session is running)
            if !still && !drewAnyBolt {
                let tracerCount = isSessionRunning ? 3 : (isActiveShow ? 2 : 1)
                let tracerSpeed = isSessionRunning ? 1.35 : (isActiveShow ? 0.95 : 0.55)
                let laneOffsets: [CGFloat] = [-2.6, 0.2, 2.8]
                let tints: [Color] = [tokens.prismCobalt, tokens.prismIris, tokens.prismAmber]
                for idx in 0..<tracerCount {
                    let phase = (scene.t * tracerSpeed + Double(idx) / Double(tracerCount)).truncatingRemainder(dividingBy: 1.0)
                    let bx = shotStartX + CGFloat(phase) * runway
                    if hiddenByNotch(bx) { continue }
                    let by = midY - 1.0 + laneOffsets[idx % laneOffsets.count]
                    let tint = tints[idx % tints.count]
                    if !hiddenByNotch(bx - 7.5) {
                        context.fill(Path(CGRect(x: bx - 8.5, y: by + 0.35, width: 4.5, height: 1.3)), with: .color(tint.opacity(0.30)))
                    }
                    context.fill(Path(CGRect(x: bx - 4.0, y: by, width: 7.0, height: 2.0)), with: .color(tint.opacity(0.88)))
                    context.fill(Path(CGRect(x: bx + 1.2, y: by + 0.25, width: 1.8, height: 1.5)), with: .color(tokens.foreground.opacity(0.86)))
                }
            }

            // 7. Live Hit / Crit / Kill / Power Particles (`scene.particles`)
            if !still && !scene.particles.isEmpty {
                for p in scene.particles {
                    let alpha = max(0, 1.0 - p.age / max(0.01, p.life))
                    guard alpha > 0.05 else { continue }
                    let px = mapStageX(p.x)
                    guard px >= 4 && px <= size.width - 2 && !hiddenByNotch(px) else { continue }
                    let py = mapStageY(p.y)
                    let sz: CGFloat = max(1.6, min(2.6, p.size * 1.6))
                    let pColor: Color = {
                        if p.useAmberToken { return tokens.prismAmber }
                        if p.useSuccessToken { return tokens.success }
                        if p.useCobaltToken { return tokens.prismCobalt }
                        if p.useIrisToken { return tokens.prismIris }
                        if let rgba = p.color { return rgba.swiftUIColor }
                        return tokens.prismCobalt
                    }()
                    context.fill(Path(CGRect(x: px, y: py, width: sz, height: sz)), with: .color(pColor.opacity(alpha)))
                }
            }

            // 8. Pixel Monster + Boss/Elite Aura + Smooth Knockback Recoil + Hit Flash + Steady 2px HP Bar
            if let target {
                let spec = GameSpriteAtlas.enemySpec(for: target.name)
                let isBoss = spec?.isBoss ?? false
                let isHovering = (spec?.hoverY ?? 0) > 0
                let knockDx: CGFloat = (!still && scene.knock > 0) ? CGFloat(min(1.0, scene.knock / 0.14)) * 2.4 : 0
                let squash: CGFloat = still ? 0 : CGFloat(sin(scene.t * (isHovering ? 4.4 : 3.6))) * (isHovering ? 1.1 : 0.65)
                if let enemy = atlas.enemySprite(
                    for: target.name,
                    flash: !still && scene.flash > 0,
                    animated: !still,
                    time: scene.t
                ) {
                    let maxDim: CGFloat = isBoss ? min(18, max(14, size.height - 12)) : enemySize
                    let aspect = CGFloat(enemy.width) / max(1, CGFloat(enemy.height))
                    let drawW: CGFloat = aspect >= 1 ? maxDim : (maxDim * aspect).rounded()
                    let drawH: CGFloat = aspect >= 1 ? (maxDim / aspect).rounded() : maxDim
                    let ex = enemyX + (enemySize - drawW) * 0.5 + knockDx
                    let hoverNudge: CGFloat = isHovering ? -1.0 : 0
                    let ey = midY - drawH * 0.5 - 1.5 + hoverNudge + squash
                    if isEliteOrBoss || isBoss {
                        context.fill(
                            Path(ellipseIn: CGRect(x: ex - 2, y: ey - 1.5, width: drawW + 4, height: drawH + 3)),
                            with: .color((isBoss ? tokens.danger : tokens.prismAmber).opacity(0.20))
                        )
                    }
                    context.draw(enemy.swiftUIImage, in: CGRect(x: ex, y: ey, width: drawW, height: drawH))

                    if !still && scene.flash > 0 {
                        let sparks: [(CGFloat, CGFloat)] = [(-3, -2), (drawW + 1, -3), (-2, drawH - 2), (drawW, drawH - 3)]
                        for (i, pt) in sparks.enumerated() {
                            context.fill(
                                Path(CGRect(x: ex + pt.0, y: ey + pt.1, width: 2, height: 2)),
                                with: .color(i % 2 == 0 ? tokens.prismAmber : tokens.prismCoral)
                            )
                        }
                    }

                    // 2px HP bar anchored cleanly under monster
                    let barW = enemySize + 2
                    let barX = (enemyX - 1).rounded()
                    let barY = min(size.height - 4.5, midY + enemySize * 0.5 + 0.5).rounded()
                    let hpFrac = max(0.05, min(1.0, CGFloat(target.hp) / CGFloat(max(1, target.maxHp))))
                    context.fill(Path(CGRect(x: barX, y: barY, width: barW, height: 2)), with: .color(tokens.surface3))
                    context.fill(
                        Path(CGRect(x: barX, y: barY, width: max(2, barW * hpFrac), height: 2)),
                        with: .color(isEliteOrBoss || isBoss ? tokens.prismAmber : tokens.success)
                    )
                }
            }
        }
    }

    private func toneColor(_ tone: GameArenaScene.BarrageTone) -> Color {
        switch tone {
        case .sprite(let rgba): rgba.swiftUIColor
        case .cobalt: tokens.prismCobalt
        case .iris: tokens.prismIris
        case .amber: tokens.prismAmber
        case .coral: tokens.prismCoral
        case .success: tokens.success
        }
    }
}

// MARK: - Dedicated Expanded Arcade Tab (`Sessions | Usage | Arcade`)

private struct IslandExpandedArcadeTab: View {
    var model: PrismIslandModel
    var store: GameStore
    let state: GameStateInfo
    let screenID: UInt32
    var isMeasuring: Bool = false

    @State private var onScreen = false

    private var darkArenaTokens: PrismTokens {
        PrismTokens.resolved(
            palette: model.prismTokens.palette.darkCounterpart,
            accent: model.prismTokens.accentMode
        )
    }

    var body: some View {
        let l10n = model.strings.l10n
        let screenOpen = model.effectiveMode(for: screenID) == .open
        let forceStill = isMeasuring || model.effectiveMotion == .still || model.motionTier == .off
        let livePaused = isMeasuring || model.suspended || !screenOpen || !onScreen
        let arenaTokens = darkArenaTokens
        let crate = state.todoCrate
        let showUltOrBoss = state.boss != nil || state.bossReady || state.monster?.elite == true || state.runStatus == "fighting"

        VStack(alignment: .leading, spacing: 8) {
            // Row 1: Hero identity + Coins + Stage
            HStack(spacing: 6) {
                GameHeroSpriteView(avatar: state.heroAvatar, boxSize: 20)
                    .frame(width: 24, height: 24)
                    .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(IslandTheme.card))
                Text(state.heroName)
                    .font(IslandFonts.ui(12, .bold))
                    .foregroundStyle(IslandTheme.text)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Text("LV.\(state.level)")
                    .font(IslandFonts.mono(10, .bold))
                    .foregroundStyle(IslandTheme.prismAmber)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(Capsule().fill(IslandTheme.prismAmber.opacity(0.16)))
                Text("🪙 \(GameFormatting.formatCompact(state.compute))")
                    .font(IslandFonts.mono(10.5, .semibold))
                    .foregroundStyle(IslandTheme.prismAmber)
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize()
                if state.vault.full || state.vault.compute >= 40 {
                    Button {
                        model.collapse()
                        store.openExpedition()
                    } label: {
                        Text("📦 +\(GameFormatting.formatCompact(state.vault.compute))")
                            .font(IslandFonts.mono(9.5, .bold))
                            .foregroundStyle(IslandTheme.surface)
                            .monospacedDigit()
                            .lineLimit(1)
                            .fixedSize()
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(IslandTheme.prismAmber))
                    }
                    .buttonStyle(GamePressableButtonStyle())
                }
                Spacer(minLength: 4)
                Text(state.bossReady
                    ? l10n.tr("game.stage.boss")
                    : (state.stuck
                        ? l10n.tr("game.stage.farmingShort", "\(state.chapter)-\(state.stage)")
                        : "\(state.chapter)-\(state.stage) · \(state.kills)/\(state.killsNeeded)"))
                    .font(IslandFonts.mono(10.5, .semibold))
                    .foregroundStyle(state.stuck ? IslandTheme.prismAmber : IslandTheme.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }

            // Row 2: Live Pixel Battle Canvas + Todo Airdrop Progress Strip (bottom-left so top-right monster name never collides)
            GameLiveArenaContainer(
                store: store,
                surface: .widget,
                requestedFPS: model.effectiveMotion == .lively ? 60 : 30,
                paused: livePaused,
                forceStill: forceStill
            ) { display, now, still in
                let fallbackUlt = state.runStatus == "fighting" ? 0 : state.ult
                let ult = display.ult ?? fallbackUlt
                let ultFull = ult >= state.ultMax
                let canCast = ultFull && store.fightingEliteOrBoss && !store.busy

                VStack(alignment: .leading, spacing: 6) {
                    ZStack(alignment: .bottomLeading) {
                        GameArenaCanvasView(
                            display: isMeasuring ? GameStore.Display() : display,
                            weaponHarness: state.mainWeapon,
                            heroAvatar: state.heroAvatar,
                            tokens: arenaTokens,
                            l10n: l10n,
                            now: now,
                            still: still,
                            compact: true
                        )
                        .frame(height: 74)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(IslandTheme.line, lineWidth: 0.75)
                        )

                        // Bottom-left Todo Airdrop pip pill (clear of top-left KOs and top-right monster name)
                        HStack(spacing: 4) {
                            Text(l10n.tr("game.crate.skyLabel"))
                                .font(IslandFonts.ui(9, .semibold))
                                .foregroundStyle(IslandTheme.secondary)
                            HStack(spacing: 2.5) {
                                ForEach(0..<max(1, crate.target), id: \.self) { i in
                                    Circle()
                                        .fill(i < crate.progress ? IslandTheme.prismAmber : IslandTheme.track)
                                        .frame(width: 5, height: 5)
                                }
                            }
                            Text("\(crate.progress)/\(crate.target)")
                                .font(IslandFonts.mono(9, .bold))
                                .foregroundStyle(IslandTheme.text)
                                .monospacedDigit()
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2.5)
                        .background(Capsule().fill(IslandTheme.surface.opacity(0.86)))
                        .overlay(Capsule().strokeBorder(IslandTheme.line, lineWidth: 0.7))
                        .padding(.leading, 6)
                        .padding(.bottom, 5)
                    }

                    let showRetryPush = !state.bossReady && state.stuck && state.boss == nil && state.runStatus != "fighting"
                    if showUltOrBoss || showRetryPush {
                        HStack(spacing: 6) {
                            IslandMicroBar(
                                fraction: min(1, max(0, Double(ult) / Double(max(1, state.ultMax)))),
                                fill: ultFull ? IslandTheme.prismAmber : IslandTheme.prismCobalt,
                                height: 4,
                                track: IslandTheme.track,
                                animates: false
                            )
                            if canCast {
                                let ultTitle = state.bossPhase == "shield"
                                    ? l10n.tr("game.ult.breakShield")
                                    : l10n.tr("game.ult.name")
                                Button {
                                    Task { await store.send("castUlt", args: ["lane": .string(store.lane)]) }
                                } label: {
                                    Text(ultTitle)
                                        .font(IslandFonts.mono(10, .bold))
                                        .foregroundStyle(IslandTheme.surface)
                                        .lineLimit(1)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(Capsule().fill(IslandTheme.prismAmber))
                                }
                                .buttonStyle(GamePressableButtonStyle())
                            } else if state.bossReady && state.boss == nil {
                                Button {
                                    Task { await store.send("challengeBoss") }
                                } label: {
                                    Text(l10n.tr("game.stage.boss"))
                                        .font(IslandFonts.mono(10, .bold))
                                        .foregroundStyle(IslandTheme.text)
                                        .lineLimit(1)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(Capsule().fill(IslandTheme.prismAmber.opacity(0.24)))
                                        .overlay(Capsule().strokeBorder(IslandTheme.prismAmber.opacity(0.65), lineWidth: 0.75))
                                }
                                .buttonStyle(GamePressableButtonStyle())
                                .disabled(store.busy)
                            } else if showRetryPush {
                                Button {
                                    Task { await store.send("retryPush") }
                                } label: {
                                    Text(l10n.tr("game.stage.retryPush"))
                                        .font(IslandFonts.mono(10, .bold))
                                        .foregroundStyle(IslandTheme.text)
                                        .lineLimit(1)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(Capsule().fill(IslandTheme.prismAmber.opacity(0.24)))
                                        .overlay(Capsule().strokeBorder(IslandTheme.prismAmber.opacity(0.65), lineWidth: 0.75))
                                }
                                .buttonStyle(GamePressableButtonStyle())
                                .disabled(store.busy)
                            }
                        }
                    }
                }
            }

            // Row 3: Crate Alert or 1-Line Firepower Status
            if crate.pending > 0 {
                Button {
                    model.collapse()
                    store.openExpedition()
                } label: {
                    HStack(spacing: 6) {
                        Text("🎁")
                            .font(.system(size: 12))
                        Text(l10n.tr("game.crate.islandReady", "\(crate.pending)"))
                            .font(IslandFonts.ui(11.5, .bold))
                            .foregroundStyle(IslandTheme.prismAmber)
                        Spacer()
                        Text(l10n.tr("game.crate.islandOpenCta"))
                            .font(IslandFonts.ui(10.5, .bold))
                            .foregroundStyle(IslandTheme.surface)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(Capsule().fill(IslandTheme.prismAmber))
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(IslandTheme.prismAmber.opacity(0.15)))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(IslandTheme.prismAmber.opacity(0.55), lineWidth: 0.8))
                }
                .buttonStyle(GamePressableButtonStyle())
            } else {
                let gap = max(0, state.stageRequired - state.power)
                let bossGap = max(0, state.bossRequired - state.power)
                let stageLabel = "\(state.chapter)-\(state.stage)"
                let (statusIcon, statusLine, highlightAmber): (String, String, Bool) = {
                    if state.boss != nil {
                        return (
                            "⚔️",
                            l10n.tr("game.guide.bossFightingShort", "\(state.chapter)"),
                            true
                        )
                    }
                    if state.bossReady {
                        let line = bossGap > 0
                            ? l10n.tr(
                                "game.guide.bossShort",
                                GameFormatting.formatCompact(state.power),
                                GameFormatting.formatCompact(state.bossRequired),
                                GameFormatting.formatCompact(bossGap)
                            )
                            : l10n.tr("game.guide.bossReady", "\(state.chapter)")
                        return (bossGap > 0 ? "🎯" : "✅", line, bossGap > 0)
                    }
                    if state.stuck {
                        if let pct = state.stageTimeoutHpPct {
                            return ("🎯", l10n.tr("game.guide.islandTimeout", stageLabel, "\(pct)"), true)
                        }
                        if gap == 0 {
                            return ("⚡", l10n.tr("game.guide.stuckReady", stageLabel), false)
                        }
                        return ("🎯", l10n.tr("game.guide.islandStuck", stageLabel), true)
                    }
                    if gap > 0 {
                        return (
                            "⚡",
                            l10n.tr(
                                "game.guide.pushingUnderShort",
                                GameFormatting.formatCompact(state.power),
                                GameFormatting.formatCompact(state.stageRequired),
                                stageLabel
                            ),
                            false
                        )
                    }
                    return (
                        "✅",
                        l10n.tr(
                            "game.guide.clear",
                            GameFormatting.formatCompact(state.power),
                            GameFormatting.formatCompact(state.stageRequired),
                            stageLabel
                        ),
                        false
                    )
                }()
                HStack(spacing: 6) {
                    Text(statusIcon)
                        .font(.system(size: 11))
                    Text(statusLine)
                        .font(IslandFonts.ui(11, .medium))
                        .foregroundStyle(highlightAmber ? IslandTheme.prismAmber : IslandTheme.secondary)
                        .monospacedDigit()
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5.5)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(IslandTheme.card))
            }

            // Row 4: Power Breakdown + Open Full Pixel Arcade Window Button
            HStack(spacing: 6) {
                HStack(spacing: 4) {
                    Text("⚡\(GameFormatting.formatCompact(state.power))")
                        .font(IslandFonts.mono(11.5, .bold))
                        .foregroundStyle(IslandTheme.prismAmber)
                        .lineLimit(1)
                    Text("(\(GameFormatting.formatCompact(state.chips))×\(GameFormatting.formatMult(state.mult)))")
                        .font(IslandFonts.mono(10, .medium))
                        .foregroundStyle(IslandTheme.tertiary)
                        .lineLimit(1)
                }
                .monospacedDigit()
                .truncationMode(.tail)

                Spacer(minLength: 6)

                Button {
                    model.collapse()
                    store.openExpedition()
                } label: {
                    HStack(spacing: 4) {
                        Text(l10n.tr("game.reg.openExpedition"))
                            .font(IslandFonts.ui(11, .semibold))
                            .lineLimit(1)
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9.5, weight: .bold))
                    }
                    .foregroundStyle(IslandTheme.text)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(IslandTheme.buttonHover))
                    .overlay(Capsule().strokeBorder(IslandTheme.line, lineWidth: 0.75))
                }
                .buttonStyle(GamePressableButtonStyle())
                .fixedSize()
            }
        }
        .padding(9)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(IslandTheme.focusCard)
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(IslandTheme.line, lineWidth: 0.75))
        )
        .padding(.top, 2)
        .background {
            if !isMeasuring && screenOpen {
                GameSurfaceProbe(store: store, requiresActiveApp: false, onScreen: $onScreen)
            }
        }
    }
}

private struct IslandTelemetryStrip: View {
    let telemetry: IslandLiveTelemetry
    let strings: IslandStrings

    var body: some View {
        HStack(spacing: 10) {
            if let tps = telemetry.tps, tps > 0 {
                HStack(spacing: 4) {
                    Circle()
                        .fill(telemetry.isStreaming ? IslandTheme.prismCobalt : IslandTheme.tertiary)
                        .frame(width: 5, height: 5)
                    Text(strings.text("unit.tokensPerSecond", ["value": String(format: "%.1f", tps)]))
                        .font(IslandFonts.mono(10.5, .semibold))
                        .foregroundStyle(telemetry.isStreaming ? IslandTheme.text : IslandTheme.secondary)
                }
            }

            if let cache = telemetry.cacheHitPercent {
                HStack(spacing: 4) {
                    Text(strings.text("telemetry.cache"))
                        .font(IslandFonts.ui(10.5, .medium))
                        .foregroundStyle(IslandTheme.tertiary)
                    Text("\(Int(round(cache)))%")
                        .font(IslandFonts.mono(10.5, .semibold))
                        .foregroundStyle(cache >= 70 ? IslandTheme.success : (cache >= 40 ? IslandTheme.warning : IslandTheme.secondary))
                }
            }

            Spacer(minLength: 6)

            if telemetry.contextTotal > 0 {
                if telemetry.contextPending {
                    Text("\(strings.text("telemetry.context")) —")
                        .font(IslandFonts.mono(10.5, .medium))
                        .foregroundStyle(IslandTheme.secondary)
                } else {
                    let fill = max(0, min(1, telemetry.contextFillRatio))
                    HStack(spacing: 6) {
                        Text("\(strings.text("telemetry.context")) \(Int(round(fill * 100)))%")
                            .font(IslandFonts.mono(10.5, .medium))
                            .foregroundStyle(IslandTheme.secondary)
                        IslandMicroBar(
                            fraction: fill,
                            fill: LinearGradient(
                                colors: [IslandTheme.prismCobalt, IslandTheme.prismIris],
                                startPoint: .leading,
                                endPoint: .trailing
                            ),
                            height: 4,
                            track: IslandTheme.track,
                            animates: false
                        )
                        .frame(width: 48)
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(IslandTheme.focusCard)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(IslandTheme.line, lineWidth: 0.75)
        )
    }
}

// MARK: - Session Rows, Notices & Footer

private struct IslandSessionRow: View {
    var model: PrismIslandModel
    let row: IslandRowItem
    let oneLine: Bool
    @State private var hover = false
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        let status = model.status(of: row)
        let unread = status == "unread"
        let highlighted = hover || model.selectedRowKey == row.key
        let rowFill: Color = unread
            ? (highlighted ? IslandTheme.unreadHoverTint : IslandTheme.unreadTint)
            : (highlighted ? IslandTheme.rowHover : Color.clear)
        let rowStroke: Color = highlighted
            ? (unread ? IslandTheme.unreadHoverBorder : IslandTheme.rowHoverBorder)
            : Color.clear

        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 9) {
                IslandMarkView(agent: row.agent, size: 15)
                HStack(alignment: .center, spacing: 6) {
                    Text(model.title(of: row))
                        .font(IslandFonts.ui(13, unread ? .semibold : (row.group == "idle" ? .regular : .medium)))
                        .foregroundStyle(unread ? tokens.island.text : (row.group == "idle" ? tokens.island.quote : tokens.island.text))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(1)
                    if !row.project.isEmpty {
                        ClampedWidthLayout(maxWidth: 96) {
                            Text(row.project)
                                .font(IslandFonts.ui(11, .medium))
                                .foregroundStyle(tokens.island.pillText)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(tokens.island.pillFill))
                        }
                        .clipped()
                        .layoutPriority(2)
                    }
                    if let hostName = row.hostName, !hostName.isEmpty {
                        ClampedWidthLayout(maxWidth: 84) {
                            Text(hostName)
                                .font(IslandFonts.ui(10.5, .medium))
                                .foregroundStyle(tokens.island.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(tokens.island.card))
                        }
                        .clipped()
                        .layoutPriority(0)
                    }
                }

                Spacer(minLength: 8)

                if oneLine { trailing(status) }
                if hasIndicator(status) {
                    indicator(status).frame(width: 14, height: 14)
                }
            }

            if !oneLine {
                HStack(spacing: 8) {
                    detail(status)
                        .font(IslandFonts.ui(11.5))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 8)
                    trailing(status)
                }
                .padding(.leading, 24)
            }
        }
        .padding(.leading, row.isSubagent ? 24 : IslandMetrics.bodyInset)
        .padding(.trailing, IslandMetrics.bodyInset)
        .padding(.top, oneLine ? 0 : 8)
        .padding(.bottom, oneLine ? 0 : 9)
        .frame(height: oneLine ? 34 : nil)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(rowFill)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(rowStroke, lineWidth: 0.5)
                )
        )
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .islandTappable { model.openRow(row.key) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }

    @ViewBuilder
    private func detail(_ status: String) -> some View {
        switch status {
        case "running", "starting":
            Text(row.line).foregroundStyle(IslandTheme.running)
        case "stuck":
            let mins = row.toolSince.map { max(1, Int(model.now.timeIntervalSince1970 - $0 / 1000) / 60) }
            let stuckText = mins.map {
                model.strings.text("row.stuck", ["time": model.strings.text("duration.minutes", ["m": "\($0)"])])
            }
            Text([stuckText, row.line].compactMap { $0 }.joined(separator: " · "))
                .foregroundStyle(IslandTheme.warning)
        case "waiting", "sign_in":
            Text(row.line).foregroundStyle(IslandTheme.attention)
        case "unread":
            Text(row.line).foregroundStyle(IslandTheme.success)
        case "failed", "limited":
            Text(row.line).foregroundStyle(IslandTheme.danger)
        default:
            if let left = model.cacheLeft(row.cache) {
                Text(model.strings.text("cache.left", ["time": left.text]))
                    .foregroundStyle(left.ending ? IslandTheme.warning : IslandTheme.tertiary)
                    .monospacedDigit()
            } else {
                Text(row.line).foregroundStyle(IslandTheme.tertiary)
            }
        }
    }

    @ViewBuilder
    private func trailing(_ status: String) -> some View {
        let showOpenHint = oneLine && hover && !["running", "starting", "stuck"].contains(status)
        if showOpenHint {
            Text(model.openLabel + " ↗")
                .font(IslandFonts.ui(11.5, .medium))
                .foregroundStyle(IslandTheme.quote)
                .lineLimit(1)
                .fixedSize()
        } else {
            switch status {
            case "running", "starting", "stuck":
                if let plan = row.plan {
                    HStack(spacing: 4.5) {
                        IslandPlanRing(done: plan.done, total: plan.total, size: 12)
                        Text(model.strings.text("plan", ["done": "\(plan.done)", "total": "\(plan.total)"]))
                            .foregroundStyle(IslandTheme.tertiary)
                            .monospacedDigit()
                    }
                    .font(IslandFonts.ui(11.5))
                    .fixedSize()
                } else if let time = model.duration(since: row.turnStartedAt ?? row.since) {
                    IslandTimeText(text: time)
                }
            case "limited":
                if let resets = row.limit?.resetsAt {
                    IslandTimeText(text: model.strings.text("resets", ["day": model.resetDay(resets)]))
                }
            case "sign_in":
                EmptyView()
            default:
                if let time = model.ago(since: row.since) {
                    IslandTimeText(text: time)
                }
            }
        }
    }

    private func hasIndicator(_ status: String) -> Bool {
        switch status {
        case "waiting", "sign_in", "failed", "limited", "stuck", "running", "starting", "unread":
            return true
        default:
            return model.cacheEndingShare(row.cache) != nil
        }
    }

    @ViewBuilder
    private func indicator(_ status: String) -> some View {
        switch status {
        case "waiting", "sign_in":
            IslandWaitingDot(size: 8)
        case "failed", "limited", "stuck":
            IslandSignalView(
                signal: model.signal(of: row) ?? .failed,
                size: 14,
                reduceMotion: model.reduceMotion,
                paused: model.suspended
            )
        case "running", "starting":
            IslandTurnDots(
                pattern: status == "starting" ? .think : IslandTurnDots.Pattern(phase: row.phase),
                size: 12,
                reduceMotion: model.reduceMotion,
                paused: model.suspended
            )
        default:
            if let share = model.cacheEndingShare(row.cache) {
                IslandCacheRing(share: share)
            } else if status == "unread" {
                Circle()
                    .fill(IslandTheme.unread)
                    .frame(width: 6.5, height: 6.5)
                    .background(Circle().fill(IslandTheme.unread.opacity(0.2)).frame(width: 11.5, height: 11.5))
            }
        }
    }
}

private struct IslandTimeText: View {
    let text: String

    var body: some View {
        Text(text)
            .font(IslandFonts.ui(11.5))
            .foregroundStyle(IslandTheme.tertiary)
            .monospacedDigit()
            .lineLimit(1)
            .fixedSize()
    }
}

private struct IslandMoreRow: View {
    var model: PrismIslandModel
    let count: Int
    @State private var hover = false

    var body: some View {
        HStack {
            Text(model.strings.text("moreSessions", ["count": "\(count)"]))
                .foregroundStyle(IslandTheme.secondary)
            Spacer(minLength: 8)
            Text(model.strings.text("viewInSarto") + " ↗")
                .foregroundStyle(hover ? IslandTheme.quote : IslandTheme.tertiary)
        }
        .font(IslandFonts.ui(12, .medium))
        .padding(.horizontal, IslandMetrics.bodyInset)
        .frame(height: 30)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(hover ? IslandTheme.rowHover : Color.clear)
        )
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .islandTappable { model.openRow(nil) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }
}

private struct IslandNoticeRow: View {
    var model: PrismIslandModel
    let notice: IslandNoticeItem
    @State private var hover = false

    var body: some View {
        HStack(spacing: 8) {
            if notice.marks.count > 1 {
                IslandMarkStack(agents: notice.marks, size: 14, overlap: IslandMetrics.markOverlapSmall)
            } else if let first = notice.marks.first {
                IslandMarkView(agent: first, size: 14)
            } else {
                SartoEmblem(size: 14, active: false)
            }
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(notice.title)
                    .font(IslandFonts.ui(12.5, .medium))
                    .foregroundStyle(IslandTheme.text)
                    .layoutPriority(1)
                if let detail = notice.detail {
                    Text(detail)
                        .font(IslandFonts.ui(11.5))
                        .foregroundStyle(IslandTheme.tertiary)
                }
            }
            .lineLimit(1)
            .truncationMode(.tail)

            Spacer(minLength: 8)

            if let meter = notice.meter {
                HStack(spacing: 5) {
                    if meter.reached {
                        IslandLimitRing(size: 12)
                    } else {
                        IslandUsageRing(percent: meter.percent)
                    }
                    Text(meter.text).monospacedDigit()
                }
                .font(IslandFonts.ui(11.5, .medium))
                .foregroundStyle(IslandTheme.usageRed)
                .fixedSize()
            }

            if let trailing = notice.trailing {
                IslandTimeText(text: trailing)
            }
        }
        .padding(.horizontal, IslandMetrics.bodyInset)
        .frame(height: 32)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(hover ? IslandTheme.rowHover : Color.clear)
        )
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .islandTappable { model.openRow(nil) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
    }
}

private extension View {
    /// A tap target that dims while pressed, like a button, without a button's own styling.
    func islandTappable(_ action: @escaping () -> Void) -> some View {
        modifier(IslandTappable(action: action))
    }
}

private struct IslandTappable: ViewModifier {
    let action: () -> Void
    @GestureState private var pressed = false

    func body(content: Content) -> some View {
        content
            .opacity(pressed ? 0.72 : 1)
            .simultaneousGesture(
                DragGesture(minimumDistance: 0)
                    .updating($pressed) { _, state, _ in state = true }
            )
            .onTapGesture(perform: action)
    }
}

/// No sessions to list: either none yet, or no connection to the daemon to know.
private struct IslandEmptyPanel: View {
    var model: PrismIslandModel

    var body: some View {
        VStack(spacing: 6) {
            SartoEmblem(size: 28, active: false)
            Text(model.strings.text(model.hostOffline ? "empty.offlineTitle" : "empty.title"))
                .font(IslandFonts.ui(13, .semibold))
                .foregroundStyle(IslandTheme.text)
            Text(model.strings.text(model.hostOffline ? "empty.offlineBody" : "empty.body"))
                .font(IslandFonts.ui(12))
                .foregroundStyle(IslandTheme.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
    }
}

private struct IslandPanelFooter: View {
    var model: PrismIslandModel

    var body: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(IslandTheme.hairline)
                .frame(height: 1)
                .padding(.horizontal, IslandMetrics.bodyInset)
            HStack {
                IslandFooterButton(label: "+ " + model.strings.text("newSession"), primary: true) {
                    model.newSession()
                }
                Spacer()
                IslandFooterButton(label: model.strings.text("openSarto") + " ↗", primary: false) {
                    model.openRow(nil)
                }
                // Optically align the trailing text to the 16 pt rail while letting the hover pill pad out.
                .padding(.trailing, -8)
            }
            .padding(.horizontal, IslandMetrics.bodyInset)
            .padding(.top, 8)
        }
        .padding(.top, 8)
    }
}

private struct IslandFooterButton: View {
    let label: String
    var primary: Bool = false
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Text(label)
                .font(IslandFonts.ui(11.5, .medium))
                .foregroundStyle(primary ? IslandTheme.text : (hover ? IslandTheme.text : IslandTheme.secondary))
                .padding(.horizontal, primary ? 10 : 8)
                .frame(height: 26)
                .background(
                    RoundedRectangle(cornerRadius: primary ? 8 : 7, style: .continuous)
                        .fill(
                            primary
                                ? (hover ? IslandTheme.footerButtonHover : IslandTheme.footerButtonFill)
                                : (hover ? IslandTheme.rowHover : Color.clear)
                        )
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}

// MARK: - Inline Permission / Question / Plan Approval Card

private struct IslandNoteView: View {
    let note: IslandAnswerNote

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: note.ok ? "checkmark" : "exclamationmark.triangle")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(note.ok ? IslandTheme.success : IslandTheme.danger)
            Text(note.text)
                .font(IslandFonts.ui(12.5))
                .foregroundStyle(IslandTheme.quote)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(IslandTheme.card))
    }
}

private struct IslandRequestCard: View {
    var model: PrismIslandModel
    let request: IslandPendingRequest
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        let row = model.row(for: request.rowKey)
        let pending = model.pendingRequestKeys.contains(request.key)

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 9) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(row.map { model.title(of: $0) } ?? model.strings.text("untitled"))
                        .font(IslandFonts.ui(13, .semibold))
                        .foregroundStyle(IslandTheme.text)
                    Text(subtitle(row))
                        .font(IslandFonts.ui(11.5))
                        .foregroundStyle(IslandTheme.secondary)
                }
                .lineLimit(1)

                Spacer(minLength: 8)

                if let time = model.duration(since: request.askedAt) {
                    Text(model.strings.text("waited", ["time": time]))
                        .font(IslandFonts.ui(11.5))
                        .foregroundStyle(IslandTheme.secondary)
                        .monospacedDigit()
                }
            }

            Text(request.title)
                .font(IslandFonts.ui(12.5, .semibold))
                .foregroundStyle(IslandTheme.attention)
                .padding(.top, 10)
                .padding(.bottom, 6)
                .padding(.horizontal, 2)

            if !request.lines.isEmpty {
                if request.code {
                    Text(request.lines.joined(separator: "\n"))
                        .font(IslandFonts.mono(11.5))
                        .foregroundStyle(IslandTheme.text)
                        .lineLimit(3)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(tokens.island.codeSurface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(tokens.island.codeBorder, lineWidth: 0.5)
                                )
                        )
                } else {
                    Text(request.lines.joined(separator: "\n"))
                        .font(IslandFonts.ui(12.5))
                        .foregroundStyle(IslandTheme.text)
                        .lineLimit(4)
                        .padding(.horizontal, 2)
                }
            }

            if request.kind == "question" && !request.options.isEmpty {
                VStack(spacing: 5) {
                    ForEach(Array(request.options.enumerated()), id: \.element.id) { index, option in
                        IslandOptionRow(
                            index: index,
                            option: option,
                            recommendedText: model.strings.text("recommended")
                        ) {
                            model.answer(request, option: option)
                        }
                    }
                }
                .padding(.top, 9)

                HStack {
                    cardFooter
                    Spacer(minLength: 0)
                }
                .padding(.top, 9)
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) {
                        cardFooter
                        Spacer(minLength: 6)
                        cardButtons(fill: false)
                    }
                    VStack(alignment: .trailing, spacing: 8) {
                        HStack(spacing: 6) { cardButtons(fill: false) }
                        HStack {
                            cardFooter
                            Spacer(minLength: 0)
                        }
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        cardButtons(fill: true)
                        cardFooter
                    }
                }
                .padding(.top, 11)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(IslandTheme.card)
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(IslandTheme.cardBorder, lineWidth: 0.5)
                )
        )
        .disabled(pending)
        .opacity(pending ? 0.6 : 1)
    }

    /// `fill` stacks the buttons full width with labels that may wrap, the fallback for labels
    /// too long for a row, such as an "always allow" naming a long command.
    @ViewBuilder
    private func cardButtons(fill: Bool) -> some View {
        if request.options.isEmpty {
            IslandActionButton(label: model.strings.text("answerInSarto") + " ↗", style: "open", fill: fill) {
                model.openRequest(request)
            }
        } else {
            ForEach(request.options) { option in
                IslandActionButton(label: option.label, style: option.style, fill: fill) {
                    model.answer(request, option: option)
                }
            }
        }
    }

    private func subtitle(_ row: IslandRowItem?) -> String {
        guard let row else { return request.isDemo ? model.strings.text("demo.subtitle") : "" }
        return [row.project, row.agent.name].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    @ViewBuilder
    private var cardFooter: some View {
        let more = model.requests.count - 1
        HStack(spacing: 0) {
            if model.pendingRequestKeys.contains(request.key) {
                ProgressView()
                    .controlSize(.mini)
                    .padding(.trailing, 6)
            }
            if more > 0 {
                Text(model.strings.counted("moreWaiting", more) + " · ")
                    .foregroundStyle(IslandTheme.tertiary)
            }
            Button(model.strings.text("openInSarto")) {
                model.openRequest(request)
            }
            .buttonStyle(.plain)
            .foregroundStyle(IslandTheme.secondary)
        }
        .font(IslandFonts.ui(11.5))
        .lineLimit(1)
    }
}

private struct IslandOptionRow: View {
    let index: Int
    let option: IslandRequestOption
    let recommendedText: String
    let action: () -> Void
    @State private var hover = false
    @Environment(\.prismTokens) private var tokens

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Text("\(index + 1)")
                    .font(IslandFonts.mono(10.5, .semibold))
                    .foregroundStyle(IslandTheme.tertiary)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: 5).fill(IslandTheme.card))
                Text(option.label)
                    .font(IslandFonts.ui(12.5, .medium))
                    .foregroundStyle(IslandTheme.text)
                    .lineLimit(2)
                Spacer(minLength: 8)
                if option.style == "recommended" {
                    Text(recommendedText)
                        .font(IslandFonts.ui(11))
                        .foregroundStyle(IslandTheme.success)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8.5)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(hover ? tokens.island.cardHover : tokens.island.codeSurface)
                    .overlay(
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .strokeBorder(hover ? tokens.island.lineStrong : tokens.island.codeBorder, lineWidth: 0.5)
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
    }
}

private struct IslandActionButton: View {
    let label: String
    let style: String
    var fill = false
    let action: () -> Void
    @State private var hover = false
    @Environment(\.prismTokens) private var tokens

    private var isPrimary: Bool {
        ["allow_once", "recommended", "open"].contains(style)
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                switch style {
                case "deny":
                    IslandCrossShape()
                        .stroke(IslandTheme.danger, style: StrokeStyle(lineWidth: 1.7, lineCap: .round))
                        .frame(width: 8.5, height: 8.5)
                case "allow_once", "recommended":
                    IslandCheckShape()
                        .stroke(tokens.island.onPrimaryButton, style: StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round))
                        .frame(width: 10, height: 8.5)
                case "allow_always":
                    IslandDoubleCheckShape()
                        .stroke(IslandTheme.usageGreen, style: StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round))
                        .frame(width: 14, height: 8.5)
                default:
                    EmptyView()
                }
                Text(label)
                    .lineLimit(fill ? 2 : 1)
                    .truncationMode(.middle)
                    .multilineTextAlignment(.leading)
                if fill { Spacer(minLength: 0) }
            }
            .font(IslandFonts.ui(11.5, .semibold))
            .foregroundStyle(isPrimary ? tokens.island.onPrimaryButton : tokens.island.text)
            .padding(.horizontal, 10)
            .padding(.vertical, fill ? 6 : 0)
            .frame(minHeight: 29)
            .frame(maxWidth: fill ? .infinity : nil, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(
                        isPrimary
                            ? (hover ? tokens.island.primaryButtonHover : tokens.island.primaryButton)
                            : (hover ? tokens.island.buttonHover : tokens.island.button)
                    )
            )
            .contentShape(Rectangle())
            .fixedSize(horizontal: !fill, vertical: true)
        }
        .buttonStyle(IslandPressStyle())
        .onHover { hover = $0 }
    }
}

/// Dims a button while it is held down, the pressed state the island's plain buttons lack.
private struct IslandPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.72 : 1)
    }
}

private struct IslandCrossShape: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: rect.minX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        p.move(to: CGPoint(x: rect.maxX, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
        return p
    }
}

private struct IslandCheckShape: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: rect.minX, y: rect.midY + rect.height * 0.05))
        p.addLine(to: CGPoint(x: rect.minX + rect.width * 0.34, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        return p
    }
}

private struct IslandDoubleCheckShape: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        let w = rect.width
        p.move(to: CGPoint(x: rect.minX, y: rect.midY + rect.height * 0.05))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.24, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.66, y: rect.minY))
        p.move(to: CGPoint(x: rect.minX + w * 0.44, y: rect.maxY - rect.height * 0.15))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.5, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        return p
    }
}

/// Self-contained leaf view that ticks collapsed running minutes without a global 1Hz model timer.
private struct IslandRunningElapsedLabel: View {
    let sinceMs: Double
    let strings: IslandStrings
    let paused: Bool

    var body: some View {
        if paused {
            Text(format(at: Date())).monospacedDigit()
        } else {
            TimelineView(.periodic(from: .now, by: 15)) { context in
                Text(format(at: context.date)).monospacedDigit()
            }
        }
    }

    private func format(at now: Date) -> String {
        let minutes = max(0, Int(now.timeIntervalSince1970 - sinceMs / 1000) / 60)
        if minutes < 60 { return strings.text("fact.minutes", ["m": "\(minutes)"]) }
        return strings.text("fact.hoursMinutes", ["h": "\(minutes / 60)", "m": "\(minutes % 60)"])
    }
}

/// A slow scale-and-fade breath for a live dot, drawn at the energy policy's ambient rate (none
/// in Low Power Mode or under thermal pressure); still with reduce motion or the still style.
private struct IslandBreathing: ViewModifier {
    let active: Bool

    func body(content: Content) -> some View {
        let fps = PrismEnergyPolicy.framesPerSecond(
            for: .ambient,
            displayMaxFPS: 60,
            conditions: PrismEnergyMonitor.shared.conditions
        )
        if active && fps > 0 {
            TimelineView(.animation(minimumInterval: 1.0 / Double(fps))) { context in
                let t = context.date.timeIntervalSinceReferenceDate
                let breath = (1 - cos(t * .pi / 1.1)) / 2
                content
                    .scaleEffect(1 + 0.35 * breath)
                    .opacity(1 - 0.45 * breath)
            }
        } else {
            content
        }
    }
}
