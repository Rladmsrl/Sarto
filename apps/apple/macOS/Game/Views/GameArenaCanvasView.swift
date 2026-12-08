import PrismDesign
import SartoProtocol
import SwiftUI

/// Shared live battle arena driver across Expedition window, Running Rail, and Dynamic Island.
/// Strictly honors `PrismEnergyPolicy`, `prismMotionTier == .off`, `accessibilityReduceMotion`,
/// and `forceStill`: in still or paused mode it renders at true 0 FPS (no active `TimelineView`),
/// updating discretely only when `store.frameRevision` advances.
private final class SurfaceAnimToken {}

struct GameLiveArenaContainer<Content: View>: View {
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var animToken = SurfaceAnimToken()

    let store: GameStore
    let surface: PrismRenderSurface
    var activity: PrismRenderActivity? = nil
    let requestedFPS: Int
    let paused: Bool
    var forceStill: Bool = false
    var holdsActivityAssertion: Bool = true
    @ViewBuilder let content: (_ display: GameStore.Display, _ now: Date, _ still: Bool) -> Content

    var body: some View {
        let conditions = PrismEnergyMonitor.shared.conditions
        let resolvedActivity: PrismRenderActivity = activity ?? (conditions.isConstrained ? .streaming : .interactive)
        let tierCap = motionTier == .subtle ? min(requestedFPS, 30) : requestedFPS
        let fps = PrismEnergyPolicy.capped(
            PrismEnergyPolicy.framesPerSecond(
                for: resolvedActivity,
                surface: surface,
                displayMaxFPS: 60,
                conditions: conditions
            ),
            requestedFPS: tierCap
        )
        let globalStill = reduceMotion || motionTier == .off || fps <= 0
        let still = globalStill || forceStill
        let activelyAnimating = !paused && !still
        let holdsAssertion = activelyAnimating && holdsActivityAssertion
        Group {
            if paused {
                // Surface is offscreen, occluded, or measuring: read passively without subscribing
                // to 5 Hz battle ticks or wiping active projectiles of other live surfaces.
                let now = Date()
                content(store.peekDisplay(), now, true)
            } else if still {
                // Read `frameRevision` so incoming states/events trigger a single discrete redraw at 0 FPS.
                let _ = store.frameRevision
                let now = Date()
                // Drain pending battle events when no other surface is actively animating so still-mode
                // surfaces (e.g. Dynamic Island in Still motion style) never freeze on stale HP/targets.
                let display = (globalStill || !store.hasAnimatingSurface)
                    ? store.frame(at: now, still: true)
                    : store.peekDisplay()
                content(display, now, true)
            } else {
                TimelineView(.animation(minimumInterval: 1.0 / Double(max(1, fps)), paused: false)) { timeline in
                    let display = store.frame(at: timeline.date, still: false)
                    content(display, timeline.date, false)
                }
            }
        }
        .onAppear {
            store.setSurfaceAnimating(
                ObjectIdentifier(animToken),
                animating: activelyAnimating,
                holdsActivityAssertion: holdsAssertion
            )
        }
        .onChange(of: activelyAnimating) { _, next in
            store.setSurfaceAnimating(
                ObjectIdentifier(animToken),
                animating: next,
                holdsActivityAssertion: next && holdsActivityAssertion
            )
        }
        .onChange(of: holdsAssertion) { _, next in
            store.setSurfaceAnimating(
                ObjectIdentifier(animToken),
                animating: activelyAnimating,
                holdsActivityAssertion: next
            )
        }
        .onDisappear {
            store.setSurfaceAnimating(
                ObjectIdentifier(animToken),
                animating: false,
                holdsActivityAssertion: false
            )
        }
    }
}

/// Crisp pixel battle `Canvas` shared by Running Rail and Dynamic Island.
struct GameArenaCanvasView: View {
    let display: GameStore.Display
    let weaponHarness: String?
    let heroAvatar: GameHeroAvatar?
    var arenaThemeOverride: GameArenaThemeId? = nil
    var heroSkinOverride: GameHeroSkinId? = nil
    let tokens: PrismTokens
    let l10n: PrismL10n
    let now: Date
    let still: Bool
    let compact: Bool

    var body: some View {
        let _ = GameSpriteAtlas.Readiness.shared.isLoaded
        let cosmeticStore = GameCosmeticStore.shared
        let activeTheme = arenaThemeOverride ?? cosmeticStore.effectiveArenaTheme
        let effectiveAvatar = cosmeticStore.resolvedHeroAvatar(
            serverAvatar: heroAvatar,
            overrideSkin: heroSkinOverride
        )
        Canvas(rendersAsynchronously: false) { context, size in
            GameArenaRenderer.draw(
                context: &context,
                size: size,
                display: display,
                weaponHarness: weaponHarness,
                heroAvatar: effectiveAvatar,
                arenaTheme: activeTheme,
                tokens: tokens,
                l10n: l10n,
                now: now,
                still: still,
                compact: compact
            )
        }
        .background(tokens.surface2)
    }
}
