import Foundation
import Observation
import PrismDesign
import SartoProtocol
import SwiftUI

/// Isolated state machine for the Balatro left-to-right scoring chain animation.
/// Keeping these animated properties out of `ExpeditionWindowView` prevents every 210 ms step tick
/// from invalidating unrelated tabs, grids and controls.
@MainActor
@Observable
final class BalatroScoringAnimator {
    struct StepBubble: Equatable {
        let slot: Int
        let label: String
        let kind: String
    }

    private(set) var displayedChips: Int = 25
    private(set) var displayedMult: Double = 4.0
    private(set) var displayedPower: Int = 100
    private(set) var chipsPop = false
    private(set) var multPop = false
    private(set) var powerPop = false
    private(set) var handPop = false
    private(set) var floatingPowerDelta: Int? = nil
    private(set) var activeStepSlot: Int? = nil
    private(set) var activeCopySlot: Int? = nil
    private(set) var activeStepBubble: StepBubble? = nil
    private(set) var railShake = false

    private struct Signature: Equatable {
        let slots: [GameCardInfo?]
        let steps: [GameScoringStepInfo]
        let chips: Int
        let mult: Double
        let power: Int

        init(_ state: GameStateInfo) {
            slots = state.slots
            steps = state.scoringSteps
            chips = state.chips
            mult = state.mult
            power = state.power
        }
    }

    @ObservationIgnored private var chainTask: Task<Void, Never>? = nil
    @ObservationIgnored private var lastSignature: Signature? = nil
    @ObservationIgnored private var lastObservedPower: Int? = nil

    func sync(
        state: GameStateInfo?,
        l10n: PrismL10n,
        motionTier: PrismMotionTier,
        reduceMotion: Bool
    ) {
        guard let state else {
            cancel()
            lastSignature = nil
            lastObservedPower = nil
            return
        }
        let nextSig = Signature(state)
        guard nextSig != lastSignature else { return }
        let oldSig = lastSignature
        lastSignature = nextSig

        if oldSig == nil {
            resetTransientFlags()
            displayedChips = state.chips
            displayedMult = state.mult
            displayedPower = state.power
            lastObservedPower = state.power
            return
        }

        let prev = lastObservedPower ?? state.power
        let delta = state.power - prev
        lastObservedPower = state.power
        let slotsOrStepsChanged = oldSig?.slots != nextSig.slots || oldSig?.steps != nextSig.steps
        if slotsOrStepsChanged || delta > 0 {
            play(
                for: state,
                delta: delta,
                forceReplay: slotsOrStepsChanged,
                l10n: l10n,
                motionTier: motionTier,
                reduceMotion: reduceMotion
            )
        } else {
            cancel()
            displayedChips = state.chips
            displayedMult = state.mult
            displayedPower = state.power
        }
    }

    func replay(
        for state: GameStateInfo,
        l10n: PrismL10n,
        motionTier: PrismMotionTier,
        reduceMotion: Bool
    ) {
        play(
            for: state,
            delta: 0,
            forceReplay: true,
            l10n: l10n,
            motionTier: motionTier,
            reduceMotion: reduceMotion
        )
    }

    func cancel() {
        chainTask?.cancel()
        chainTask = nil
        resetTransientFlags()
        if let sig = lastSignature {
            displayedChips = sig.chips
            displayedMult = sig.mult
            displayedPower = sig.power
        }
    }

    private func resetTransientFlags() {
        chipsPop = false
        multPop = false
        powerPop = false
        handPop = false
        floatingPowerDelta = nil
        activeStepSlot = nil
        activeCopySlot = nil
        activeStepBubble = nil
        railShake = false
    }

    private func play(
        for state: GameStateInfo,
        delta: Int,
        forceReplay: Bool,
        l10n: PrismL10n,
        motionTier: PrismMotionTier,
        reduceMotion: Bool
    ) {
        chainTask?.cancel()
        chainTask = nil
        resetTransientFlags()

        let animOff = reduceMotion || motionTier == .off
        if animOff || (!forceReplay && state.scoringSteps.isEmpty) {
            displayedChips = state.chips
            displayedMult = state.mult
            displayedPower = state.power
            return
        }

        let snappy = PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)
        let steps = state.scoringSteps
        let labels = steps.map { GameFormatting.scoringStepLabel($0, l10n: l10n) }

        chainTask = Task { @MainActor [weak self] in
            guard let self else { return }
            withAnimation(snappy) {
                self.displayedChips = state.startChips
                self.displayedMult = state.startMult
                self.handPop = true
                self.chipsPop = true
                self.multPop = true
            }
            try? await Task.sleep(for: .milliseconds(160))
            guard !Task.isCancelled else { return }
            self.handPop = false
            self.chipsPop = false
            self.multPop = false

            for (idx, step) in steps.enumerated() {
                guard !Task.isCancelled else { return }
                withAnimation(snappy) {
                    self.activeStepSlot = step.slot
                    self.activeCopySlot = step.copySlot
                    self.activeStepBubble = StepBubble(slot: step.slot, label: labels[idx], kind: step.kind)
                    self.displayedChips = step.chips
                    self.displayedMult = step.mult
                    if step.kind == "chips" {
                        self.chipsPop = true
                    } else {
                        self.multPop = true
                    }
                    if step.big && motionTier != .subtle { self.railShake = true }
                }
                // Subtle motion keeps the chain readable but short.
                try? await Task.sleep(for: .milliseconds(motionTier == .subtle ? 90 : 210))
                guard !Task.isCancelled else { return }
                self.chipsPop = false
                self.multPop = false
                self.railShake = false
            }

            withAnimation(snappy) {
                self.activeStepSlot = nil
                self.activeCopySlot = nil
                self.activeStepBubble = nil
                self.displayedChips = state.chips
                self.displayedMult = state.mult
                self.displayedPower = state.power
                self.powerPop = true
                if delta > 0 { self.floatingPowerDelta = delta }
            }
            try? await Task.sleep(for: .milliseconds(340))
            guard !Task.isCancelled else { return }
            self.powerPop = false
            if delta > 0 {
                try? await Task.sleep(for: .milliseconds(900))
                guard !Task.isCancelled else { return }
                withAnimation(snappy) { self.floatingPowerDelta = nil }
            }
            self.chainTask = nil
        }
    }
}
