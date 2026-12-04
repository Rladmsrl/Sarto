import PrismDesign
import SwiftUI

/// The tuning card's small duel stage. It casts a light attack every few seconds while idle and
/// plays what `event` asks: a finisher, a charge, a success or a fizzle. It draws at 24 fps at
/// most, never above `PrismEnergyPolicy`, follows the subtle motion tier's reduced rules, shows a
/// still frame of the tier's aura with Reduce Motion or motion off, and pauses off screen.
struct TuningStageView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.displayScale) private var displayScale
    @State private var driver = TuningStageDriver()
    @State private var onScreen = false

    private let harness: String
    private let level: Int
    private let marks: TuningAgentMarks
    private let event: TuningStageEvent?
    private let isCharging: Bool?

    private static let targetFPS = 24

    init(
        harness: String,
        level: Int,
        marks: TuningAgentMarks,
        event: TuningStageEvent?,
        isCharging: Bool? = nil
    ) {
        self.harness = harness
        self.level = level
        self.marks = marks
        self.event = event
        self.isCharging = isCharging
    }

    /// Resolves the stage frame rate and motion mode under `PrismEnergyPolicy`, shared with
    /// `TuningSection` so charge, sequence and title-card timings never diverge.
    @MainActor
    static func resolvedMotion(
        tier: PrismMotionTier,
        reduceMotion: Bool
    ) -> (fps: Int, mode: TuningVFX.MotionMode) {
        let conditions = PrismEnergyMonitor.shared.conditions
        let activity: PrismRenderActivity = conditions.isConstrained ? .streaming : .interactive
        let fps = PrismEnergyPolicy.capped(
            PrismEnergyPolicy.framesPerSecond(
                for: activity,
                surface: .widget,
                displayMaxFPS: 60,
                conditions: conditions
            ),
            requestedFPS: targetFPS
        )
        if reduceMotion || tier == .off || fps <= 0 {
            return (0, .still)
        }
        return (fps, tier == .subtle ? .subtle : .full)
    }

    var body: some View {
        let _ = GameSpriteAtlas.Readiness.shared.isLoaded
        let arenaTokens = PrismTokens.resolved(palette: tokens.palette.darkCounterpart, accent: tokens.accentMode)
        let (fps, motionMode) = Self.resolvedMotion(tier: motionTier, reduceMotion: reduceMotion)
        let reduced = motionMode == .subtle
        let live = onScreen && motionMode != .still
        let scale = displayScale

        Group {
            if live {
                TimelineView(.animation(minimumInterval: 1.0 / Double(max(1, fps)), paused: false)) { timeline in
                    let scene = driver.advance(
                        to: timeline.date, harness: harness, level: level, marks: marks, reduced: reduced
                    )
                    stageCanvas(scene, tokens: arenaTokens, displayScale: scale)
                }
            } else {
                let scene = driver.stillScene(harness: harness, level: level, marks: marks)
                stageCanvas(scene, tokens: arenaTokens, displayScale: scale)
            }
        }
        .background(arenaTokens.surface2)
        .background(GameSurfaceProbe(store: nil, requiresActiveApp: true, onScreen: $onScreen))
        .accessibilityHidden(true)
        .onAppear {
            if let event, case .charge = event, isCharging ?? true {
                driver.prepare(harness: harness, level: level, marks: marks, seenEventID: nil)
                if live {
                    driver.play(event, harness: harness, level: level, marks: marks, live: true, motionMode: motionMode)
                }
            } else {
                driver.prepare(harness: harness, level: level, marks: marks, seenEventID: event?.id)
            }
        }
        .onChange(of: event) { _, next in
            guard let next else { return }
            driver.play(next, harness: harness, level: level, marks: marks, live: live, motionMode: motionMode)
        }
        .onChange(of: live) { _, next in
            driver.setLive(next, level: level)
            if next, let event, case .charge = event, isCharging ?? true {
                driver.resumeChargeIfNeeded(
                    event,
                    harness: harness,
                    level: level,
                    marks: marks,
                    motionMode: motionMode
                )
            }
        }
    }

    private func stageCanvas(_ scene: TuningStageScene, tokens: PrismTokens, displayScale: CGFloat) -> some View {
        Canvas(rendersAsynchronously: false) { context, size in
            TuningStageRenderer.draw(
                context: &context,
                size: size,
                scene: scene,
                tokens: tokens,
                displayScale: displayScale
            )
        }
    }
}

/// Owns the stage's scene between frames and steps it at a fixed 1/24 s, whatever the frame rate.
/// Not observed: the timeline redraws the stage, and events arrive through the view's inputs.
@MainActor
final class TuningStageDriver {
    private var scene: TuningStageScene?
    private var lastDate: Date?
    private var accumulator: Double = 0
    private var seenEventID: Int?
    /// How long the scene's tier has disagreed with `level` while idle.
    private var tierMismatch: Double = 0

    /// A level change with no event shows its tier after this long, so an event that follows the
    /// new level can still play its sequence from the old tier.
    private static let tierSettleSeconds = 0.6

    func prepare(harness: String, level: Int, marks: TuningAgentMarks, seenEventID: Int?) {
        // An event already showing when the stage appears was played before; do not replay it.
        if self.seenEventID == nil { self.seenEventID = seenEventID }
        _ = currentScene(harness: harness, level: level, marks: marks)
    }

    /// Starts the clock over when the stage starts or stops drawing. A stage that stops drops what
    /// it was playing and keeps only the tier; one that starts takes the tier of `level`.
    func setLive(_ live: Bool, level: Int) {
        lastDate = nil
        accumulator = 0
        tierMismatch = 0
        guard var current = scene else { return }
        if live {
            if !current.isBusy { current.tier = TuningVFX.tierIndex(forLevel: level) }
        } else {
            if let seq = current.seq { current.tier = seq.toTier }
            current.seq = nil
            current.charge = nil
            current.castAge = -1
            current.particles.removeAll()
            current.callout = nil
            current.dmgPop = nil
            current.hitFlash = 0
            current.shake = 0
            current.hitstop = 0
        }
        scene = current
    }

    func stillScene(harness: String, level: Int, marks: TuningAgentMarks) -> TuningStageScene {
        TuningStageScene.still(harness: harness, tier: TuningVFX.tierIndex(forLevel: level), marks: marks)
    }

    func advance(
        to date: Date, harness: String, level: Int, marks: TuningAgentMarks, reduced: Bool
    ) -> TuningStageScene {
        var current = currentScene(harness: harness, level: level, marks: marks)
        current.reduced = reduced
        let targetTier = TuningVFX.tierIndex(forLevel: level)
        if let last = lastDate {
            accumulator += min(0.25, max(0, date.timeIntervalSince(last)))
            let step = TuningStageScene.stepSeconds
            while accumulator >= step {
                current.step(step)
                accumulator -= step
                if !current.isBusy && current.tier != targetTier {
                    tierMismatch += step
                    if tierMismatch >= Self.tierSettleSeconds {
                        current.tier = targetTier
                        tierMismatch = 0
                    }
                } else {
                    tierMismatch = 0
                }
            }
        }
        lastDate = date
        scene = current
        return current
    }

    func play(
        _ event: TuningStageEvent,
        harness: String,
        level: Int,
        marks: TuningAgentMarks,
        live: Bool,
        motionMode: TuningVFX.MotionMode
    ) {
        guard event.id != seenEventID else { return }
        seenEventID = event.id
        var current = currentScene(harness: harness, level: level, marks: marks)
        current.reduced = motionMode == .subtle
        tierMismatch = 0
        switch event {
        case .preview:
            if live { current.triggerCast(big: true) }
        case .charge(_, let attemptLevel):
            if live {
                if current.seq == nil { current.tier = TuningVFX.tierIndex(forLevel: attemptLevel) }
                current.startCharge(seconds: TuningVFX.chargeSeconds(level: attemptLevel, mode: motionMode))
            }
        case .success(_, let fromLevel, let toLevel):
            let fromTier = TuningVFX.tierIndex(forLevel: fromLevel)
            let toTier = TuningVFX.tierIndex(forLevel: toLevel)
            if !live {
                current.tier = toTier
            } else if toTier > fromTier {
                current.tier = fromTier
                current.playTierUp(toTier: toTier)
            } else {
                current.tier = toTier
                current.triggerCast(big: true)
            }
        case .miss:
            if live { current.fizzle() } else { current.charge = nil }
        }
        scene = current
    }

    func resumeChargeIfNeeded(
        _ event: TuningStageEvent,
        harness: String,
        level: Int,
        marks: TuningAgentMarks,
        motionMode: TuningVFX.MotionMode
    ) {
        guard case .charge(_, let attemptLevel) = event else { return }
        if event.id != seenEventID {
            play(event, harness: harness, level: level, marks: marks, live: true, motionMode: motionMode)
            return
        }
        var current = currentScene(harness: harness, level: level, marks: marks)
        guard current.charge == nil else { return }
        current.reduced = motionMode == .subtle
        tierMismatch = 0
        if current.seq == nil { current.tier = TuningVFX.tierIndex(forLevel: attemptLevel) }
        current.startCharge(seconds: TuningVFX.chargeSeconds(level: attemptLevel, mode: motionMode))
        scene = current
    }

    private func currentScene(harness: String, level: Int, marks: TuningAgentMarks) -> TuningStageScene {
        let agentId = GameSpriteAtlas.canonicalHarness(harness) ?? harness
        if var existing = scene, existing.agentId == agentId {
            if existing.marks != marks {
                existing.marks = marks
                scene = existing
            }
            return existing
        }
        let fresh = TuningStageScene(harness: harness, tier: TuningVFX.tierIndex(forLevel: level), marks: marks)
        scene = fresh
        tierMismatch = 0
        return fresh
    }
}
