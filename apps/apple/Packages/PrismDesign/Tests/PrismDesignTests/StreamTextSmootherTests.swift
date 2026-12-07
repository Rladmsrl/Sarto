import Testing
@testable import PrismDesign

@Suite("Adaptive TPS stream text smoother")
struct StreamTextSmootherTests {
    @Test("alignUTF16Cut preserves surrogate-pair Emoji, ZWJ clusters, ASCII words, and Markdown delimiters")
    func alignCutBoundaries() {
        // Surrogate-pair Emoji: UTF-16 index 5 splits 🚀 (4..<6) -> snaps forward to 6
        let emojiText = "状态正常🚀继续输出"
        #expect(PrismStreamSmoother.alignUTF16Cut(in: emojiText, from: 0, proposed: 5) == 6)

        // Multi-scalar ZWJ family emoji: splitting inside 👨‍👩‍👧‍👦 snaps past the whole cluster
        let zwjText = "hi 👨‍👩‍👧‍👦 ok"
        let familyEnd = zwjText.utf16.distance(from: zwjText.startIndex, to: zwjText.range(of: " ok")!.lowerBound)
        #expect(PrismStreamSmoother.alignUTF16Cut(in: zwjText, from: 0, proposed: 5) == familyEnd)

        // ASCII word boundary: cutting mid-"implementation" completes to end of word (20)
        let wordText = "hello implementation world"
        #expect(PrismStreamSmoother.alignUTF16Cut(in: wordText, from: 0, proposed: 10) == 20)

        // ASCII word right at text.endIndex completes to the end instead of bisecting on the next step
        let endWordText = "hello implementation"
        #expect(PrismStreamSmoother.alignUTF16Cut(in: endWordText, from: 0, proposed: 10) == endWordText.utf16.count)

        // Raw UTF-8 prefix check rejects NFC vs NFD canonical equivalence mismatches
        let nfd = "cafe\u{0301}"
        let nfc = "caf\u{00E9}!"
        #expect(nfc.hasPrefix(nfd) == true)
        #expect(PrismStreamSmoother.utf8HasPrefix(nfc, prefix: nfd) == false)
        #expect(PrismStreamSmoother.utf8HasPrefix("caf\u{00E9}!", prefix: "caf\u{00E9}") == true)

        // Contiguous Markdown fence delimiters: cutting mid-``` completes the entire ``` run (7)
        let fenceText = "示例：\n```typescript\nconst a = 1\n```"
        #expect(PrismStreamSmoother.alignUTF16Cut(in: fenceText, from: 0, proposed: 5) == 7)
    }

    @Test("Low-TPS tiny increments pass straight through; 100-char burst spreads smoothly and drains fast on finish")
    func computeStepAdaptivePacing() {
        // Tiny backlog (<= 3 chars): zero added delay
        #expect(
            PrismStreamSmoother.computeUTF16Step(
                in: "你好世界",
                displayedUTF16: 1,
                dtMs: PrismStreamSmoother.stepIntervalMs,
                streaming: true
            ) == 4
        )

        // 100+ CJK burst spreads smoothly over multiple frames instead of jumping at once
        let burst = String(repeating: "这是一段用于测试高并发流式输出平滑效果的中文示例文本。", count: 4)
        let total = burst.utf16.count
        var cursor = 0
        var steps: [Int] = []
        while cursor < total && steps.count < 30 {
            let next = PrismStreamSmoother.computeUTF16Step(
                in: burst,
                displayedUTF16: cursor,
                dtMs: PrismStreamSmoother.stepIntervalMs,
                streaming: true
            )
            steps.append(next - cursor)
            cursor = next
        }
        #expect(cursor == total)
        #expect(steps.count >= 4)
        #expect(steps.count <= 20)
        #expect(Double(steps[0]) < Double(total) * 0.45)

        // Finish drain clears an 80-char tail in <= 6 frames
        let tail = String(burst.prefix(80))
        let tailLen = tail.utf16.count
        var endCursor = 0
        var endFrames = 0
        while endCursor < tailLen && endFrames < 20 {
            endCursor = PrismStreamSmoother.computeUTF16Step(
                in: tail,
                displayedUTF16: endCursor,
                dtMs: PrismStreamSmoother.stepIntervalMs,
                streaming: false
            )
            endFrames += 1
        }
        #expect(endCursor == tailLen)
        #expect(endFrames <= 6)
    }

    @Test("nextPace latches one-way into fast tier under sustained high TPS")
    func paceLatching() {
        var pace: PrismStreamPace = .normal
        var ema = 0.0

        // ~80 chars/s remains normal
        for _ in 0..<4 {
            (pace, ema) = PrismStreamSmoother.nextPace(prevPace: pace, prevEmaCps: ema, addedChars: 4, dtMs: 50)
        }
        #expect(pace == .normal)

        // Sustained 500 chars/s enters fast
        for _ in 0..<4 {
            (pace, ema) = PrismStreamSmoother.nextPace(prevPace: pace, prevEmaCps: ema, addedChars: 25, dtMs: 50)
        }
        #expect(pace == .fast)

        // Brief slowdown inside the same reply stays latched in fast
        for _ in 0..<6 {
            (pace, ema) = PrismStreamSmoother.nextPace(prevPace: pace, prevEmaCps: ema, addedChars: 3, dtMs: 50)
        }
        #expect(pace == .fast)
    }

    @Test("effectiveFPS honors PrismEnergyPolicy, Reduce Motion, motionTier .off, and inactive windows")
    func energyPolicyCompliance() {
        #expect(
            PrismStreamSmoother.effectiveFPS(
                motionTier: .ultra,
                reduceMotion: false,
                conditions: .nominal,
                windowActive: true
            ) == PrismEnergyPolicy.streamingFPS
        )
        #expect(
            PrismStreamSmoother.effectiveFPS(
                motionTier: .off,
                reduceMotion: false,
                conditions: .nominal,
                windowActive: true
            ) == 0
        )
        #expect(
            PrismStreamSmoother.effectiveFPS(
                motionTier: .ultra,
                reduceMotion: true,
                conditions: .nominal,
                windowActive: true
            ) == 0
        )
        #expect(
            PrismStreamSmoother.effectiveFPS(
                motionTier: .ultra,
                reduceMotion: false,
                conditions: .nominal,
                windowActive: false
            ) == 0
        )
        #expect(
            PrismStreamSmoother.effectiveFPS(
                motionTier: .ultra,
                reduceMotion: false,
                conditions: PrismPowerConditions(isLowPowerModeEnabled: true, thermalState: .nominal),
                windowActive: true
            ) == 0
        )
        #expect(
            PrismStreamSmoother.effectiveFPS(
                motionTier: .ultra,
                reduceMotion: false,
                conditions: PrismPowerConditions(isLowPowerModeEnabled: false, thermalState: .serious),
                windowActive: true
            ) == 0
        )
    }
}
