import PrismDesign
import SartoProtocol
import SwiftUI

/// Native macOS Pixel Arcade Build & Gear window (v3.0 — Arcade Deck sidebar architecture):
/// Live battle animation lives in the Dynamic Island and Running Rail; this window uses a
/// persistent 216pt left dashboard sidebar (Hero, full Power formula, Coins, 5-page nav, and the
/// single canonical Idle Vault) paired with 5 focused single-screen views on the right.
struct ExpeditionWindowView: View {
    enum SectionTab: String, CaseIterable, Identifiable {
        case build
        case packs
        case tuning
        case looks
        case achievements

        var id: String { rawValue }
    }

    private enum ActiveSheet: Identifiable {
        case supply
        case harvest(GameReportInfo)

        var id: String {
            switch self {
            case .supply: "supply"
            case .harvest(let report): "harvest:\(report.id)"
            }
        }
    }

    var appState: SartoState
    var store: GameStore

    @Environment(\.dismissWindow) private var dismissWindow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var tab: SectionTab = .build
    @State private var onScreen = false
    @State private var animator = BalatroScoringAnimator()
    @State private var activeSheet: ActiveSheet? = nil
    @State private var confirmModal: GameConfirmModal? = nil
    @State private var actionVfx: GameActionVfxEvent? = nil
    @State private var actionVfxCounter: Int = 0
    @State private var noticeDismissTask: Task<Void, Never>? = nil

    private var tokens: PrismTokens { appState.tokens }
    private var l10n: PrismL10n { appState.l10n }

    var body: some View {
        Group {
            if let state = store.state, store.status?.enabled == true {
                if state.heroRegistered {
                    content(state)
                } else {
                    registrationRequiredView
                }
            } else if isLoading {
                loadingView
            } else {
                emptyView
            }
        }
        .frame(minWidth: 820, minHeight: 520)
        .background(tokens.background)
        .preferredColorScheme(appState.palette.colorScheme)
        .environment(\.prismTokens, tokens)
        .environment(\.prismL10n, l10n)
        .environment(\.prismMotionTier, appState.motionTier)
        .environment(\.locale, appState.language.resolvedLocale)
        .background(GameSurfaceProbe(store: store, requiresActiveApp: false, onScreen: $onScreen))
        .onChange(of: store.status.map(\.optedIn), initial: true) { _, optedIn in
            if optedIn == false { dismissWindow(id: "expedition") }
        }
        .onChange(of: store.state, initial: true) { previous, next in
            celebrate(from: previous, to: next)
            if next == nil {
                activeSheet = nil
                confirmModal = nil
                actionVfx = nil
            }
            if next?.todoCrate.pending == 0, store.lastNoticeKey == "notice.todoCrate" {
                store.clearNotice()
            }
            animator.sync(
                state: next,
                l10n: l10n,
                motionTier: appState.motionTier,
                reduceMotion: reduceMotion
            )
        }
        .onChange(of: resolvedNoticeText) { _, next in
            noticeDismissTask?.cancel()
            noticeDismissTask = nil
            guard next != nil else { return }
            noticeDismissTask = Task { @MainActor in
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled else { return }
                store.clearNotice()
            }
        }
        .onChange(of: tab) { _, _ in
            confirmModal = nil
        }
        .onChange(of: store.lastClaimedReport, initial: true) { _, report in
            if let report, store.state != nil {
                activeSheet = .harvest(report)
            } else if case .harvest = activeSheet {
                activeSheet = nil
            }
        }
        .onDisappear {
            noticeDismissTask?.cancel()
            noticeDismissTask = nil
            animator.cancel()
        }
        .sheet(item: $activeSheet, onDismiss: {
            if store.lastClaimedReport != nil {
                store.dismissClaimedReport()
            }
        }) { sheet in
            if let state = store.state {
                Group {
                    switch sheet {
                    case .supply:
                        TodoAirdropChoiceSheet(store: store, state: state) {
                            activeSheet = nil
                        }
                    case .harvest(let report):
                        IdleVaultHarvestSheet(store: store, state: state, report: report) {
                            activeSheet = nil
                            store.dismissClaimedReport()
                        }
                    }
                }
                .environment(\.prismTokens, tokens)
                .environment(\.prismL10n, l10n)
                .environment(\.prismMotionTier, appState.motionTier)
                .environment(\.locale, appState.language.resolvedLocale)
                .preferredColorScheme(appState.palette.colorScheme)
            }
        }
    }

    /// The daemon has not answered yet, or the game is on with no error and its first state is in
    /// flight: say so instead of claiming the arcade is not connected.
    private var isLoading: Bool {
        guard let status = store.status else { return true }
        return status.enabled && store.state == nil && status.lastError == nil && status.lastErrorCode == nil
    }

    private var loadingView: some View {
        VStack(spacing: 10) {
            ProgressView()
                .controlSize(.regular)
            Text(l10n.tr("game.loading"))
                .font(.system(size: 12.5))
                .foregroundStyle(tokens.secondaryForeground)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    private var emptySubtitle: String {
        guard let status = store.status, status.lastErrorCode != nil || status.lastError != nil else {
            return l10n.tr("game.empty.subtitle")
        }
        return l10n.tr(GameStore.linkErrorKey(status.lastErrorCode))
    }

    private var registrationRequiredView: some View {
        VStack(spacing: 14) {
            GameHeroSpriteView(avatar: nil, boxSize: 64, respectEquippedSkin: false)
                .frame(width: 82, height: 86)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(tokens.surface1))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(tokens.prismIris.opacity(0.4), lineWidth: 1)
                )
            Text(l10n.tr("game.reg.windowTitle"))
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(tokens.foreground)
            Text(l10n.tr("game.reg.windowSubtitle"))
                .font(.system(size: 12.5))
                .foregroundStyle(tokens.secondaryForeground)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
            GameActionButton(
                title: store.openingRegistration ? l10n.tr("game.reg.opening") : l10n.tr("game.reg.createAction"),
                prominent: true,
                disabled: store.openingRegistration,
                unavailable: store.status?.connected != true
            ) {
                GameFormatting.openRegistration(store: store, palette: appState.palette, l10n: l10n)
            }
            if let errKey = store.registrationErrorKey {
                Text(l10n.tr("game.reg.failed", l10n.tr(errKey)))
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.danger)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    private var emptyView: some View {
        VStack(spacing: 10) {
            Image(systemName: "gamecontroller.fill")
                .font(.system(size: 28))
                .foregroundStyle(tokens.prismIris)
            Text(l10n.tr("game.empty.title"))
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(tokens.foreground)
            Text(emptySubtitle)
                .font(.system(size: 12.5))
                .foregroundStyle(tokens.secondaryForeground)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    private func content(_ state: GameStateInfo) -> some View {
        let snappy = PrismSpringSpec.snappy.animation(tier: appState.motionTier, reduceMotion: reduceMotion)

        return ZStack {
            HStack(spacing: 0) {
                ExpeditionSidebarView(
                    store: store,
                    state: state,
                    animator: animator,
                    tab: $tab,
                    onHarvestVault: { harvestVault() }
                )
                .zIndex(5)

                VStack(spacing: 0) {
                    if let err = store.lastCommandError {
                        errorBanner(err)
                            .transition(.move(edge: .top).combined(with: .opacity))
                    }
                    if let notice = resolvedNoticeText {
                        noticeBanner(notice)
                            .transition(.move(edge: .top).combined(with: .opacity))
                    }
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            switch tab {
                            case .build:
                                ExpeditionArenaSection(
                                    store: store,
                                    state: state,
                                    onOpenCrate: { openTodoSupply() }
                                )

                                if let offer = state.offers.first {
                                    offerCard(offer, pendingCount: state.offers.count)
                                }

                                BalatroLoadoutSection(
                                    store: store,
                                    state: state,
                                    animator: animator,
                                    onRequestConfirm: { modal in
                                        withAnimation(snappy) {
                                            confirmModal = modal
                                        }
                                    },
                                    onActionVfx: { kind in
                                        triggerActionVfx(kind)
                                    },
                                    onNavigateToPacks: {
                                        tab = .packs
                                    }
                                )

                            case .packs:
                                if !state.packShop.packs.isEmpty {
                                    ChipPackShopSection(
                                        store: store,
                                        state: state,
                                        onActionVfx: { kind in
                                            triggerActionVfx(kind)
                                        }
                                    )
                                }

                                if !state.codex.entries.isEmpty {
                                    GameSectionCard {
                                        VStack(alignment: .leading, spacing: 10) {
                                            HStack(spacing: 6) {
                                                Image(systemName: "book.closed.fill")
                                                    .font(.system(size: 12, weight: .bold))
                                                    .foregroundStyle(tokens.prismIris)
                                                Text(l10n.tr("game.codex.sectionTitle"))
                                                    .font(.system(size: 13, weight: .bold))
                                                    .foregroundStyle(tokens.foreground)
                                                Spacer()
                                            }
                                            CodexFogPanel(codex: state.codex, embeddedInScroll: false)
                                        }
                                    }
                                }

                            case .tuning:
                                TuningSection(
                                    store: store,
                                    state: state,
                                    harnessName: { appState.agentDisplayName(for: $0) }
                                )

                            case .looks:
                                WeaponsReportSectionView(
                                    store: store,
                                    state: state,
                                    harnessName: { appState.agentDisplayName(for: $0) },
                                    onOpenAchievements: {
                                        withAnimation(snappy) { tab = .achievements }
                                    }
                                )

                            case .achievements:
                                AchievementHandbookView(state: state)
                            }
                        }
                        .padding(14)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .animation(snappy, value: store.lastCommandError)
            .animation(snappy, value: resolvedNoticeText)
            .disabled(confirmModal != nil)
            .accessibilityHidden(confirmModal != nil)

            if let event = actionVfx {
                GameActionVfxOverlay(event: event) {
                    if actionVfx?.id == event.id {
                        actionVfx = nil
                    }
                }
                .zIndex(40)
            }

            if let modal = confirmModal {
                GameConfirmModalOverlay(
                    modal: modal,
                    store: store,
                    state: state,
                    onDismiss: {
                        withAnimation(snappy) {
                            confirmModal = nil
                        }
                    },
                    onActionVfx: { kind in
                        triggerActionVfx(kind)
                    }
                )
                .zIndex(60)
                .transition(.opacity)
            }
        }
        .animation(snappy, value: confirmModal)
    }

    /// Turns milestones in a state push into an in-window moment: a chapter clear outranks the
    /// level-up that often comes with it. Only live changes count, not the first state on open.
    private func celebrate(from previous: GameStateInfo?, to next: GameStateInfo?) {
        guard let previous, let next, previous.heroRegistered, next.heroRegistered,
              previous.heroDisplayTag == next.heroDisplayTag
        else { return }
        if next.chapter > previous.chapter {
            triggerActionVfx(.chapterClear(chapter: previous.chapter))
        } else if next.level > previous.level {
            triggerActionVfx(.levelUp(level: next.level))
        }
    }

    private func triggerActionVfx(_ kind: GameActionVfxEvent.Kind) {
        actionVfxCounter &+= 1
        actionVfx = GameActionVfxEvent(id: actionVfxCounter, kind: kind)
    }

    private func harvestVault() {
        guard !store.tuningFlow.charging else { return }
        Task {
            await store.send("claim")
        }
    }

    private func openTodoSupply() {
        guard (store.state?.todoCrate.pending ?? 0) > 0 else { return }
        if store.state?.todoCrate.offer != nil {
            activeSheet = .supply
        } else {
            // Fallback for older servers without Option B offers
            Task {
                await store.send("openTodoCrate")
            }
        }
    }

    private var resolvedNoticeText: String? {
        if let key = store.lastNoticeKey {
            if key == "notice.egg", let rawTitle = store.lastNoticeText, !rawTitle.isEmpty {
                return l10n.tr("game.notice.egg", GameFormatting.titleDisplayName(rawTitle, l10n: l10n))
            }
            if key == "notice.vfxUnlock", let rawVfx = store.lastNoticeText, !rawVfx.isEmpty {
                return l10n.tr("game.notice.vfxUnlock", GameFormatting.attackVfxName(rawVfx, l10n: l10n))
            }
            if let hit = l10n.lookup("game.\(key)") ?? l10n.lookup(key) {
                return hit
            }
        }
        if let text = store.lastNoticeText, !text.isEmpty { return text }
        return nil
    }

    private func noticeBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "info.circle.fill")
                .foregroundStyle(tokens.prismCobalt)
            Text(message)
                .font(.system(size: 12))
                .foregroundStyle(tokens.foreground)
                .lineLimit(2)
            Spacer()
            Button(l10n.tr("game.action.dismiss")) { store.clearNotice() }
                .buttonStyle(.plain)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .background(tokens.prismCobalt.opacity(0.12))
    }

    private func errorBanner(_ error: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(tokens.danger)
            Text(l10n.tr(GameStore.commandErrorKey(error)))
                .font(.system(size: 12))
                .foregroundStyle(tokens.foreground)
            Spacer()
            Button(l10n.tr("game.action.dismiss")) { store.clearError() }
                .buttonStyle(.plain)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .background(tokens.dangerSoft)
    }

    private func offerCard(_ offer: GameOfferInfo, pendingCount: Int) -> some View {
        GameSectionCard(borderColor: tokens.prismAmber.opacity(0.55)) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "bolt.fill")
                        .foregroundStyle(tokens.prismAmberInk)
                    Text(l10n.tr("game.offer.title"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    if pendingCount > 1 {
                        Text("×\(pendingCount)")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(GameInk.onAmber(tokens))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.prismAmber))
                    }
                    Spacer()
                    Text(l10n.tr("game.offer.noExpire"))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(tokens.mutedForeground)
                }
                HStack(spacing: 8) {
                    ForEach(Array(offer.options.enumerated()), id: \.element.id) { idx, perk in
                        GamePerkChoiceButton(perk: perk, recommended: idx == offer.recommended, disabled: store.busy) {
                            Task {
                                await store.send("pick", args: [
                                    "offerId": .string(offer.id),
                                    "option": .number(Double(idx)),
                                ])
                            }
                        }
                    }
                }
            }
        }
    }
}
