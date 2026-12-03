import AppKit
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

    private static let targetFPS = 24

    init(harness: String, level: Int, marks: TuningAgentMarks, event: TuningStageEvent?) {
        self.harness = harness
        self.level = level
        self.marks = marks
        self.event = event
    }

    var body: some View {
        let _ = GameSpriteAtlas.Readiness.shared.isLoaded
        let arenaTokens = PrismTokens.resolved(palette: tokens.palette.darkCounterpart, accent: tokens.accentMode)
        let conditions = PrismEnergyMonitor.shared.conditions
        let activity: PrismRenderActivity = conditions.isConstrained ? .streaming : .interactive
        let tierCap = motionTier == .subtle ? min(Self.targetFPS, 30) : Self.targetFPS
        let fps = PrismEnergyPolicy.capped(
            PrismEnergyPolicy.framesPerSecond(
                for: activity,
                surface: .widget,
                displayMaxFPS: 60,
                conditions: conditions
            ),
            requestedFPS: tierCap
        )
        let still = reduceMotion || motionTier == .off || fps <= 0
        let reduced = motionTier == .subtle
        let live = onScreen && !still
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
        .background(TuningStageVisibilityProbe(onScreen: $onScreen))
        .accessibilityHidden(true)
        .onAppear {
            driver.prepare(harness: harness, level: level, marks: marks, seenEventID: event?.id)
        }
        .onChange(of: event) { _, next in
            guard let next else { return }
            driver.play(next, harness: harness, level: level, marks: marks, live: live, reduced: reduced)
        }
        .onChange(of: live) { _, next in
            driver.setLive(next, level: level)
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
        _ event: TuningStageEvent, harness: String, level: Int, marks: TuningAgentMarks, live: Bool, reduced: Bool
    ) {
        guard event.id != seenEventID else { return }
        seenEventID = event.id
        var current = currentScene(harness: harness, level: level, marks: marks)
        current.reduced = reduced
        tierMismatch = 0
        switch event {
        case .preview:
            if live { current.triggerCast(big: true) }
        case .charge(_, let attemptLevel):
            if live {
                if current.seq == nil { current.tier = TuningVFX.tierIndex(forLevel: attemptLevel) }
                current.startCharge(seconds: TuningVFX.chargeSeconds(level: attemptLevel, reduced: reduced))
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

/// Reports whether the stage's window is shown, not miniaturized and not occluded, so the stage
/// stops drawing when nobody can see it.
private struct TuningStageVisibilityProbe: NSViewRepresentable {
    @Binding var onScreen: Bool

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.report = makeReport()
        return view
    }

    func updateNSView(_ view: ProbeView, context: Context) {
        view.report = makeReport()
    }

    static func dismantleNSView(_ view: ProbeView, coordinator: ()) {
        view.stop()
    }

    private func makeReport() -> (Bool) -> Void {
        let binding = $onScreen
        return { shown in
            if binding.wrappedValue != shown { binding.wrappedValue = shown }
        }
    }

    final class ProbeView: NSView {
        var report: ((Bool) -> Void)?
        private var reported = false
        private var stopped = false
        private nonisolated(unsafe) var observers: [NSObjectProtocol] = []
        private weak var observedWindow: NSWindow?

        deinit {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            observe(window)
            Task { @MainActor [weak self] in self?.evaluate() }
        }

        func stop() {
            stopped = true
            removeObservers()
            observedWindow = nil
            guard reported else { return }
            reported = false
            let rep = report
            report = nil
            Task { @MainActor in rep?(false) }
        }

        private func evaluate() {
            guard !stopped else { return }
            let shown: Bool = {
                guard let window,
                      window.isVisible,
                      !window.isMiniaturized,
                      window.occlusionState.contains(.visible)
                else { return false }
                return true
            }()
            guard shown != reported else { return }
            reported = shown
            report?(shown)
        }

        private func removeObservers() {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
            observers.removeAll()
        }

        private func observe(_ next: NSWindow?) {
            guard next !== observedWindow || observers.isEmpty else { return }
            removeObservers()
            observedWindow = next
            guard let next else {
                evaluate()
                return
            }
            let names: [Notification.Name] = [
                NSWindow.didChangeOcclusionStateNotification,
                NSWindow.didMiniaturizeNotification,
                NSWindow.didDeminiaturizeNotification,
                NSWindow.willCloseNotification,
            ]
            observers = names.map { name in
                let closing = name == NSWindow.willCloseNotification
                return NotificationCenter.default.addObserver(forName: name, object: next, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated {
                        guard let self else { return }
                        if closing {
                            guard !self.stopped, self.reported else { return }
                            self.reported = false
                            self.report?(false)
                        } else {
                            self.evaluate()
                        }
                    }
                }
            }
        }
    }
}
