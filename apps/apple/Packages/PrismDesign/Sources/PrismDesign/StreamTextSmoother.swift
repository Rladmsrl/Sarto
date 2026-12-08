import Foundation
import SwiftUI

/// Adaptive streaming pace tier for a single assistant reply.
/// Once sustained throughput exceeds `PrismStreamSmoother.fastPaceEnterCPS`, a reply latches into
/// `.fast` until it finishes to avoid churning animation subtrees mid-stream.
public enum PrismStreamPace: String, Sendable, Equatable {
    case normal
    case fast
}

/// Pure, O(step) adaptive TPS stream smoother (adapted from Kettu #4244) that irons out bursty
/// IPC chunks into a smooth ~30 Hz cadence while keeping high-TPS lag bounded around ~115 ms.
///
/// Strictly honors `PrismEnergyPolicy` (Low Power Mode, thermal pressure), Reduce Motion,
/// `PrismMotionTier.off`, and inactive windows by bypassing buffering completely (`effectiveFPS == 0`).
public enum PrismStreamSmoother {
    /// Target cadence step in milliseconds (~31 Hz, matching `PrismEnergyPolicy.streamingFPS`).
    public static let stepIntervalMs: Double = 32
    /// Target catch-up time constant during active streaming (~115 ms bounded lag).
    public static let targetLagMs: Double = 115
    /// Faster catch-up time constant once streaming finishes so tails drain in 2–4 frames.
    public static let finishLagMs: Double = 55
    /// Sustained throughput threshold (UTF-16 chars/s) above which pace latches to `.fast`.
    public static let fastPaceEnterCPS: Double = 240
    /// Exponential moving average smoothing factor for throughput tracking.
    public static let emaAlpha: Double = 0.25

    /// Frame rate permitted for stream smoothing under `PrismEnergyPolicy` and user preferences.
    /// Returns `0` when smoothing must bypass directly to full text with no active timer.
    public static func effectiveFPS(
        motionTier: PrismMotionTier,
        reduceMotion: Bool,
        conditions: PrismPowerConditions = .nominal,
        windowActive: Bool = true
    ) -> Int {
        guard windowActive, !reduceMotion, motionTier != .off else { return 0 }
        return PrismEnergyPolicy.framesPerSecond(
            for: .streaming,
            surface: .widget,
            displayMaxFPS: PrismEnergyPolicy.streamingFPS,
            conditions: conditions
        )
    }

    /// Aligns a proposed cut index to a visually safe boundary so streaming never splits:
    /// 1. A Unicode extended grapheme cluster (UTF-16 surrogate pairs, ZWJ emoji, combining marks);
    /// 2. A contiguous Markdown syntax delimiter run (such as ```` ``` ```` or `**`);
    /// 3. An ASCII word (`[A-Za-z0-9_]`), preferring up to +12 chars forward or -12 chars back.
    public static func alignCut(
        in text: String,
        from: String.Index,
        proposed: String.Index
    ) -> String.Index {
        let end = text.endIndex
        guard from < end else { return end }
        guard proposed < end else { return end }

        let minCut = text.index(after: from)
        var cut = proposed < minCut ? minCut : proposed
        if cut >= end { return end }

        // 1. Snap strictly-interior indices (mid-surrogate or mid-ZWJ cluster) forward past the cluster.
        let afterCluster = text.index(after: cut)
        let clusterStart = text.index(before: afterCluster)
        if clusterStart < cut {
            cut = afterCluster
        }
        if cut >= end { return end }

        let prevChar = text[text.index(before: cut)]
        let nextChar = text[cut]

        // 2. Keep contiguous Markdown delimiter runs (``` / ** / __ / ~~) intact (up to +4 chars).
        if isMarkdownRunChar(prevChar) && isMarkdownRunChar(nextChar) {
            var forward = cut
            var extra = 0
            while forward < end && extra < 4 && text[forward] == prevChar {
                forward = text.index(after: forward)
                extra += 1
            }
            return forward
        }

        // 3. Avoid bisecting ASCII words mid-reveal (+12 forward to word end, else up to -12 back).
        if isASCIIWordChar(prevChar) && isASCIIWordChar(nextChar) {
            var forward = cut
            var steps = 0
            while forward < end && steps < 12 && isASCIIWordChar(text[forward]) {
                forward = text.index(after: forward)
                steps += 1
            }
            if forward == end || !isASCIIWordChar(text[forward]) {
                return forward
            }

            var back = text.index(before: cut)
            var backSteps = 0
            while back > minCut && backSteps < 12 && isASCIIWordChar(text[text.index(before: back)]) {
                back = text.index(before: back)
                backSteps += 1
            }
            if back > from && !isASCIIWordChar(text[text.index(before: back)]) {
                return back
            }
        }

        return cut
    }

    /// Computes the next display cursor index for one tick of duration `dtMs`.
    public static func computeStep(
        in text: String,
        from displayedIndex: String.Index,
        dtMs: Double,
        streaming: Bool
    ) -> String.Index {
        let end = text.endIndex
        guard displayedIndex < end else { return end }

        let backlog = text.utf16.distance(from: displayedIndex, to: end)
        let clampedDt = min(80.0, max(12.0, dtMs))

        if !streaming {
            if backlog <= 6 { return end }
            let step = max(10, Int(ceil(Double(backlog) * min(1.0, clampedDt / finishLagMs))))
            let proposed = advanceUTF16(in: text, from: displayedIndex, by: step)
            return alignCut(in: text, from: displayedIndex, proposed: proposed)
        }

        // Low-TPS tiny increments pass straight through with zero added lag.
        if backlog <= 3 { return end }
        let ratio = min(1.0, clampedDt / targetLagMs)
        let rawStep = max(2, Int(ceil(Double(backlog) * ratio)))
        let proposed = advanceUTF16(in: text, from: displayedIndex, by: rawStep)
        return alignCut(in: text, from: displayedIndex, proposed: proposed)
    }

    /// Convenience UTF-16 offset wrapper for deterministic testing and parity checks.
    public static func alignUTF16Cut(in text: String, from: Int, proposed: Int) -> Int {
        let total = text.utf16.count
        if proposed >= total { return total }
        let clampedFrom = max(0, min(from, total))
        let clampedProposed = max(0, min(proposed, total))
        let fromIdx = text.utf16.index(text.startIndex, offsetBy: clampedFrom)
        let proposedIdx = text.utf16.index(text.startIndex, offsetBy: clampedProposed)
        let aligned = alignCut(in: text, from: fromIdx, proposed: proposedIdx)
        return text.utf16.distance(from: text.startIndex, to: aligned)
    }

    /// Convenience UTF-16 offset wrapper for `computeStep`.
    public static func computeUTF16Step(
        in text: String,
        displayedUTF16: Int,
        dtMs: Double,
        streaming: Bool
    ) -> Int {
        let total = text.utf16.count
        if displayedUTF16 >= total { return total }
        let clamped = max(0, min(displayedUTF16, total))
        let fromIdx = text.utf16.index(text.startIndex, offsetBy: clamped)
        let nextIdx = computeStep(in: text, from: fromIdx, dtMs: dtMs, streaming: streaming)
        return text.utf16.distance(from: text.startIndex, to: nextIdx)
    }

    /// Updates the EMA throughput (chars/s) and latches pace into `.fast` one-way within a reply.
    public static func nextPace(
        prevPace: PrismStreamPace,
        prevEmaCps: Double,
        addedChars: Int,
        dtMs: Double
    ) -> (pace: PrismStreamPace, emaCps: Double) {
        let instantCps = dtMs > 0 ? (Double(addedChars) * 1000.0) / dtMs : prevEmaCps
        let emaCps = prevEmaCps == 0
            ? instantCps
            : prevEmaCps * (1.0 - emaAlpha) + instantCps * emaAlpha
        let pace: PrismStreamPace = (prevPace == .fast || emaCps >= fastPaceEnterCPS) ? .fast : .normal
        return (pace, emaCps)
    }

    /// Raw UTF-8 byte prefix check (O(1) pointer fast path when equal storage; immune to Unicode
    /// NFC/NFD canonical equivalence mismatches that would desync UTF-8 byte offsets).
    public static func utf8HasPrefix(_ text: String, prefix: String) -> Bool {
        let pCount = prefix.utf8.count
        guard pCount > 0 else { return true }
        guard text.utf8.count >= pCount else { return false }
        let fast: Bool? = text.utf8.withContiguousStorageIfAvailable { tBuf -> Bool? in
            prefix.utf8.withContiguousStorageIfAvailable { pBuf in
                guard let tBase = tBuf.baseAddress, let pBase = pBuf.baseAddress else { return true }
                if tBase == pBase && tBuf.count == pBuf.count { return true }
                return memcmp(tBase, pBase, pCount) == 0
            }
        } ?? nil
        if let fast { return fast }
        var tIdx = text.utf8.startIndex
        var pIdx = prefix.utf8.startIndex
        while pIdx < prefix.utf8.endIndex {
            if text.utf8[tIdx] != prefix.utf8[pIdx] { return false }
            tIdx = text.utf8.index(after: tIdx)
            pIdx = prefix.utf8.index(after: pIdx)
        }
        return true
    }

    private static func advanceUTF16(in text: String, from: String.Index, by units: Int) -> String.Index {
        let end = text.endIndex
        var cursor = from
        var remaining = units
        while cursor < end && remaining > 0 {
            let next = text.index(after: cursor)
            remaining -= text.utf16.distance(from: cursor, to: next)
            cursor = next
        }
        return cursor
    }

    private static func isASCIIWordChar(_ ch: Character) -> Bool {
        guard let ascii = ch.asciiValue else { return false }
        return (ascii >= 0x30 && ascii <= 0x39) // 0-9
            || (ascii >= 0x41 && ascii <= 0x5A) // A-Z
            || (ascii >= 0x61 && ascii <= 0x7A) // a-z
            || ascii == 0x5F                    // _
    }

    private static func isMarkdownRunChar(_ ch: Character) -> Bool {
        guard let ascii = ch.asciiValue else { return false }
        return ascii == 0x60 || ascii == 0x2A || ascii == 0x5F || ascii == 0x7E // ` * _ ~
    }
}

/// Isolated leaf view that smooths newly arriving streaming markdown deltas at the rate
/// `PrismEnergyPolicy` allows, while guaranteeing zero buffering or timers for:
/// - historical messages and mid-stream session switches (initial text displays immediately),
/// - non-append edits / resets,
/// - inactive/hidden windows, Reduce Motion, `motionTier == .off`, Low Power Mode, or thermal pressure.
/// Isolated energy- & scene-aware ticker mounted only while a stream is actively running or draining,
/// so settled historical rows never subscribe to `scenePhase` or `PrismEnergyMonitor`.
private struct PrismStreamTickerBridge: View {
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    private let energy = PrismEnergyMonitor.shared

    let shouldTick: Bool
    let scheduleAnchor: Date
    let onTick: (Date) -> Void
    let onZeroFPS: () -> Void

    private var permittedFPS: Int {
        PrismStreamSmoother.effectiveFPS(
            motionTier: motionTier,
            reduceMotion: reduceMotion,
            conditions: energy.conditions,
            windowActive: scenePhase == .active
        )
    }

    var body: some View {
        let fps = permittedFPS
        Group {
            if shouldTick && fps > 0 {
                let interval = 1.0 / Double(max(1, fps))
                let effectiveAnchor = scheduleAnchor > Date() ? Date() : scheduleAnchor
                TimelineView(.periodic(from: effectiveAnchor, by: interval)) { context in
                    Color.clear
                        .onChange(of: context.date) { _, newDate in
                            onTick(newDate)
                        }
                }
            } else {
                Color.clear
            }
        }
        .onAppear {
            if fps <= 0 { onZeroFPS() }
        }
        .onChange(of: fps) { _, newFPS in
            if newFPS <= 0 { onZeroFPS() }
        }
    }
}

public struct PrismSmoothStreamView<Content: View>: View {
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let markdown: String
    public let streaming: Bool
    public let onDrainingStep: (() -> Void)?
    private let content: (_ displayedMarkdown: String, _ activeStreaming: Bool, _ pace: PrismStreamPace) -> Content

    @State private var lastTarget: String
    @State private var displayedUTF8: Int
    @State private var wasStreaming: Bool
    @State private var scheduleAnchor: Date = Date()
    @State private var pace: PrismStreamPace = .normal
    @State private var emaCps: Double = 0
    @State private var lastArriveAt: TimeInterval? = nil
    @State private var lastStepAt: TimeInterval? = nil

    public init(
        markdown: String,
        streaming: Bool,
        onDrainingStep: (() -> Void)? = nil,
        @ViewBuilder content: @escaping (_ displayedMarkdown: String, _ activeStreaming: Bool, _ pace: PrismStreamPace) -> Content
    ) {
        self.markdown = markdown
        self.streaming = streaming
        self.onDrainingStep = onDrainingStep
        self.content = content
        // Text already present at mount displays immediately — never replay a typewriter on history
        // or when switching into an in-progress session.
        self._lastTarget = State(initialValue: markdown)
        self._displayedUTF8 = State(initialValue: markdown.utf8.count)
        self._wasStreaming = State(initialValue: streaming)
    }

    private var motionDisabled: Bool {
        reduceMotion || motionTier == .off
    }

    public var body: some View {
        let totalUTF8 = markdown.utf8.count
        let appendOnly = (lastTarget == markdown) || PrismStreamSmoother.utf8HasPrefix(markdown, prefix: lastTarget)
        let bypassNow = motionDisabled
            || !appendOnly
            || (!wasStreaming && !streaming && displayedUTF8 >= lastTarget.utf8.count)
        let effectiveUTF8 = bypassNow ? totalUTF8 : min(displayedUTF8, totalUTF8)
        let draining = effectiveUTF8 < totalUTF8
        let activeStreaming = streaming || draining
        let renderedMarkdown: String = {
            if effectiveUTF8 >= totalUTF8 { return markdown }
            let idx = markdown.utf8.index(markdown.startIndex, offsetBy: effectiveUTF8)
            return String(markdown[..<idx])
        }()
        let mountTicker = !motionDisabled && (streaming || draining || wasStreaming)
        // Keep `content` at a constant structural identity so `ThreadProseNSTextView` is never torn
        // down when the background ticker mounts or unmounts.
        content(renderedMarkdown, activeStreaming, pace)
            .background {
                if mountTicker {
                    PrismStreamTickerBridge(
                        shouldTick: !bypassNow && draining,
                        scheduleAnchor: scheduleAnchor,
                        onTick: { newDate in
                            advanceTick(at: newDate)
                        },
                        onZeroFPS: {
                            snapToTarget()
                        }
                    )
                }
            }
            .onAppear {
                if displayedUTF8 < markdown.utf8.count || lastTarget != markdown {
                    snapToTarget()
                }
                wasStreaming = streaming
            }
            .onDisappear {
                snapToTarget()
                wasStreaming = false
            }
            .onChange(of: markdown) { oldValue, newValue in
                handleMarkdownChange(from: oldValue, to: newValue)
            }
            .onChange(of: streaming) { _, nowStreaming in
                if nowStreaming {
                    wasStreaming = true
                    if scheduleAnchor > Date() {
                        scheduleAnchor = Date()
                    }
                } else if displayedUTF8 >= markdown.utf8.count {
                    wasStreaming = false
                    resetPace()
                }
            }
            .onChange(of: motionDisabled) { _, disabled in
                if disabled {
                    snapToTarget()
                }
            }
    }

    private func handleMarkdownChange(from oldValue: String, to newValue: String) {
        let now = ProcessInfo.processInfo.systemUptime
        let appendOnly = PrismStreamSmoother.utf8HasPrefix(newValue, prefix: oldValue)

        if streaming && appendOnly && newValue.utf8.count > oldValue.utf8.count {
            let oldIdx = newValue.utf8.index(newValue.startIndex, offsetBy: oldValue.utf8.count)
            let addedUTF16 = newValue.utf16.distance(from: oldIdx, to: newValue.endIndex)
            if let prevArrive = lastArriveAt, addedUTF16 > 0 {
                let dtMs = max(16.0, (now - prevArrive) * 1000.0)
                let next = PrismStreamSmoother.nextPace(
                    prevPace: pace,
                    prevEmaCps: emaCps,
                    addedChars: addedUTF16,
                    dtMs: dtMs
                )
                emaCps = next.emaCps
                if next.pace != pace {
                    pace = next.pace
                }
            }
            lastArriveAt = now
        }

        let currentEnergyFPS = PrismStreamSmoother.effectiveFPS(
            motionTier: motionTier,
            reduceMotion: reduceMotion,
            conditions: PrismEnergyMonitor.shared.conditions,
            windowActive: true
        )
        let shouldSnap = motionDisabled
            || currentEnergyFPS <= 0
            || !appendOnly
            || (!wasStreaming && !streaming && displayedUTF8 >= oldValue.utf8.count)
        lastTarget = newValue
        if streaming {
            wasStreaming = true
        }
        if shouldSnap {
            displayedUTF8 = newValue.utf8.count
            lastStepAt = nil
            if !streaming {
                wasStreaming = false
                resetPace()
            }
        } else if lastStepAt == nil {
            lastStepAt = now
            if scheduleAnchor > Date() {
                scheduleAnchor = Date()
            }
        }
    }

    private func advanceTick(at _: Date) {
        guard !motionDisabled else {
            snapToTarget()
            return
        }
        let targetCount = markdown.utf8.count
        guard displayedUTF8 < targetCount else {
            lastStepAt = nil
            if !streaming {
                wasStreaming = false
                resetPace()
            }
            return
        }
        let now = ProcessInfo.processInfo.systemUptime
        let dtMs: Double
        if let prev = lastStepAt {
            dtMs = (now - prev) * 1000.0
        } else {
            dtMs = PrismStreamSmoother.stepIntervalMs
        }
        lastStepAt = now

        let currentIdx = markdown.utf8.index(markdown.startIndex, offsetBy: min(displayedUTF8, targetCount))
        let nextIdx = PrismStreamSmoother.computeStep(
            in: markdown,
            from: currentIdx,
            dtMs: dtMs,
            streaming: streaming
        )
        let nextUTF8 = markdown.utf8.distance(from: markdown.startIndex, to: nextIdx)
        if nextUTF8 != displayedUTF8 {
            displayedUTF8 = nextUTF8
            onDrainingStep?()
        }
        if nextUTF8 >= targetCount {
            lastStepAt = nil
            if !streaming {
                wasStreaming = false
                resetPace()
            }
        }
    }

    private func snapToTarget() {
        lastTarget = markdown
        displayedUTF8 = markdown.utf8.count
        lastStepAt = nil
        if !streaming {
            wasStreaming = false
            resetPace()
        }
    }

    private func resetPace() {
        emaCps = 0
        lastArriveAt = nil
        if pace != .normal {
            pace = .normal
        }
    }
}
