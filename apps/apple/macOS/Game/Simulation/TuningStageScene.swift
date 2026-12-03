import Foundation

/// A color of the tuning stage, resolved against the agent's sprite palette when drawn.
enum TuningTone: Hashable, Sendable {
    case fx
    case light
    case deep
    case white
    case gold
    case goldLight
    /// The grey of a fizzled charge.
    case ash
    /// One of Antigravity's four logo colors; other agents draw `fx`.
    case rainbow(Int)
    /// A role of the agent's own palette, such as DeepSeek's water colors.
    case role(String)
}

/// The tuning card's duel: an agent against a dummy on a 168 x 58 pixel stage, stepped at a fixed
/// 1/24 s. A port of the simulation in `docs/design/agent-vfx-core.js`; hits land on the frames
/// where each choreography makes contact, and big final hits freeze for a few frames.
struct TuningStageScene {
    static let width: Double = 168
    static let height: Double = 58
    static let ground: Double = 49
    static let agentX: Double = 36
    static let agentY: Double = 28
    static let targetX: Double = 132
    static let targetY: Double = 34
    static let stepSeconds: Double = 1.0 / 24.0
    static let particleCap = 120
    private static let damageBase: [Double] = [12_000, 48_000, 86_000, 165_000, 420_000, 1_280_000, 2_400_000]

    struct Hit: Sendable {
        /// Cast progress (0...1, after the wind-up) of the contact frame.
        var p: Double
        /// Main hits carry the damage number; big main hits get hit-stop.
        var main: Bool
        var final: Bool = false
    }

    struct Particle {
        var x: Double
        var y: Double
        var vx: Double
        var vy: Double
        var g: Double
        var tone: TuningTone
        /// A shot sprite name (`feather`, `cell`), drawn instead of a pixel.
        var sprite: String?
        var size: Int
        var age: Double = 0
        var life: Double
    }

    struct Charge {
        var age: Double = 0
        var dur: Double
    }

    struct Sequence {
        var kind: TuningVFX.SequenceKind
        var age: Double = 0
        var dur: Double
        var toTier: Int
        var peakDone = false
        var label: String
    }

    struct PixelText {
        var text: String
        var tone: TuningTone
        var age: Double = 0
        var life: Double
    }

    let agentId: String
    let style: TuningAgentStyle?
    var tier: Int
    var marks: TuningAgentMarks
    /// The subtle motion tier's rules: no wind-up, shake, hit-stop or white flash, half the
    /// particles and slower orbits.
    var reduced = false
    var autoCast = true
    /// Seconds from one idle normal attack to the next.
    var autoCastPeriod: Double = 3.2

    var t: Double = 0
    var castAge: Double = -1
    var castDur: Double = 1
    var windup: Double = 0
    var big = false
    var hits: [Hit] = []
    var hitIdx = 0
    var hitstop: Double = 0
    var cooldown: Double = 0.8
    var hitFlash: Double = 0
    var shake: Double = 0
    var particles: [Particle] = []
    var callout: PixelText?
    var dmgPop: PixelText?
    var seq: Sequence?
    var charge: Charge?
    var fizzleAge: Double = -1
    private var rngState: UInt64 = 0x9E37_79B9_7F4A_7C15

    init(harness: String, tier: Int, marks: TuningAgentMarks) {
        let style = TuningVFX.style(for: harness)
        self.style = style
        self.agentId = style?.id ?? harness
        self.tier = TuningVFX.clampedTier(tier)
        self.marks = marks
    }

    /// A still frame of `tier`'s aura, for Reduce Motion, the off motion tier and paused stages.
    static func still(harness: String, tier: Int, marks: TuningAgentMarks) -> TuningStageScene {
        var scene = TuningStageScene(harness: harness, tier: tier, marks: marks)
        scene.autoCast = false
        return scene
    }

    var major: Int { TuningVFX.major(ofTier: tier) }
    var isCasting: Bool { castAge >= 0 }
    /// Casting, charging or playing a tier-up sequence.
    var isBusy: Bool { seq != nil || charge != nil || castAge >= 0 }

    private var effectTones: [TuningTone] {
        style?.rainbow == true ? [.rainbow(0), .rainbow(1), .rainbow(2), .rainbow(3)] : [.fx, .light, .white]
    }

    // MARK: - Random numbers

    private mutating func rand() -> Double {
        // SplitMix64, so a stage replays the same way and never touches a global generator.
        rngState &+= 0x9E37_79B9_7F4A_7C15
        var z = rngState
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        z ^= z >> 31
        return Double(z >> 11) / Double(UInt64(1) << 53)
    }

    // MARK: - Particles

    private mutating func spawn(
        x: Double, y: Double, count: Int, tones: [TuningTone], speed: Double, gravity: Double,
        life: Double, sprite: String? = nil
    ) {
        let n = reduced ? Int((Double(count) / 2).rounded(.up)) : count
        guard !tones.isEmpty else { return }
        for i in 0..<n {
            let a = rand() * .pi * 2
            let s = speed * (0.4 + rand() * 0.8)
            let size = rand() < 0.3 ? 2 : 1
            particles.append(Particle(
                x: x, y: y, vx: cos(a) * s, vy: sin(a) * s - speed * 0.35, g: gravity,
                tone: tones[i % tones.count], sprite: sprite, size: size,
                life: life * (0.7 + rand() * 0.5)
            ))
        }
        trimParticles()
    }

    /// Particles that gather on a point over `life`, for wind-ups, charges and sequences.
    private mutating func converge(
        cx: Double, cy: Double, count: Int, tones: [TuningTone], radius: Double, life: Double
    ) {
        guard !tones.isEmpty, life > 0 else { return }
        for i in 0..<count {
            let a = Double(i) / Double(count) * .pi * 2 + rand() * 0.4
            let r = radius * (0.8 + rand() * 0.4)
            particles.append(Particle(
                x: cx + cos(a) * r, y: cy + sin(a) * r * 0.7,
                vx: -cos(a) * r / life, vy: -sin(a) * r * 0.7 / life, g: 0,
                tone: tones[i % tones.count], sprite: nil, size: 1, life: life
            ))
        }
        trimParticles()
    }

    private mutating func trimParticles() {
        if particles.count > Self.particleCap {
            particles.removeFirst(particles.count - Self.particleCap)
        }
    }

    // MARK: - Contact frames

    /// Contact frames of each choreography, in cast progress.
    static func hitTimes(agentId: String, major m: Int, big: Bool) -> [Hit] {
        func projectiles(_ n: Int, _ gap: Double) -> [Hit] {
            var out: [Hit] = []
            out.reserveCapacity(n)
            for i in 0..<n {
                let progress: Double = (1.0 + Double(i) * gap) / 1.9
                out.append(Hit(p: progress, main: i == n - 1))
            }
            return out
        }
        func landings(_ n: Int, offset: (Double) -> Double) -> [Hit] {
            let seg: Double = 0.72 / Double(n)
            let start: Double = offset(seg)
            var out: [Hit] = []
            out.reserveCapacity(n)
            for i in 0..<n {
                let progress: Double = start + Double(i) * seg
                out.append(Hit(p: progress, main: true, final: i == n - 1))
            }
            return out
        }
        switch agentId {
        case "claude-code":
            if !big { return projectiles(m >= 1 ? 4 : 3, 0.14) }
            return landings(m >= 5 ? 3 : (m >= 4 ? 2 : 1)) { $0 }
        case "codex":
            if !big { return projectiles(m >= 1 ? 3 : 2, 0.16) }
            return [Hit(p: 0.54, main: false), Hit(p: 0.69, main: false), Hit(p: 0.83, main: true, final: true)]
        case "antigravity":
            if big && m >= 5 { return [Hit(p: 0.48, main: true), Hit(p: 0.80, main: true, final: true)] }
            return [Hit(p: 1 / 2.1, main: false), Hit(p: 0.72, main: true, final: big)]
        case "deepseek":
            if !big { return projectiles(m >= 1 ? 2 : 1, 0.18) }
            return landings(m >= 5 ? 2 : 1) { $0 }
        case "opencode":
            if !big { return projectiles(m >= 1 ? 4 : 3, 0.14) }
            return landings(m >= 5 ? 2 : 1) { $0 * 0.55 }
        case "pi":
            let n: Int = big ? (m >= 4 ? 4 : 3) : (m >= 1 ? 2 : 1)
            let gap: Double = big ? 0.14 : 0.22
            var out: [Hit] = []
            out.reserveCapacity(n)
            for i in 0..<n {
                let progress: Double = Double(i) * gap + 0.30
                let isLast: Bool = i == n - 1
                out.append(Hit(p: progress, main: isLast, final: big && isLast))
            }
            return out
        case "qwen":
            var out = [Hit(p: 0.5, main: true, final: big && m < 3)]
            if m >= 3 { out.append(Hit(p: 0.68, main: true, final: big)) }
            return out
        case "goose":
            if !big { return projectiles(m >= 1 ? 4 : 3, 0.14) }
            return m >= 5
                ? [Hit(p: 0.25, main: true), Hit(p: 0.75, main: true, final: true)]
                : [Hit(p: 0.75, main: true, final: true)]
        case "cline":
            var out: [Hit] = []
            let step = big ? 0.1 : 0.22
            var p = 0.22
            while p < 0.78 {
                out.append(Hit(p: p, main: false))
                p += step
            }
            if big && m >= 5 { out.append(Hit(p: 0.42, main: true)) }
            out.append(Hit(p: 0.78, main: true, final: big))
            return out.sorted { $0.p < $1.p }
        default:
            return [Hit(p: 0.5, main: true, final: big)]
        }
    }

    // MARK: - Actions

    /// Starts a normal attack, or a finisher when `big`.
    mutating func triggerCast(big: Bool) {
        let m = major
        self.big = big
        castAge = 0
        windup = big && !reduced ? 0.12 + 0.03 * Double(min(m, 5)) : 0
        castDur = big ? (m >= 5 ? 1.55 : (m >= 4 ? 1.35 : 1.15)) : (m >= 3 ? 0.95 : 0.8)
        hits = Self.hitTimes(agentId: agentId, major: m, big: big)
        hitIdx = 0
        charge = nil
        fizzleAge = -1
        if windup > 0 {
            converge(
                cx: Self.agentX, cy: Self.agentY, count: 6 + m * 2, tones: [.fx, .light, .white],
                radius: 20, life: windup
            )
        }
    }

    /// Gathers energy until the attempt's result arrives.
    mutating func startCharge(seconds: Double) {
        castAge = -1
        let dur = max(0.1, seconds)
        charge = Charge(dur: dur)
        converge(
            cx: Self.agentX, cy: Self.agentY, count: 10 + major * 2, tones: [.fx, .light, .white],
            radius: 26, life: dur
        )
    }

    /// The charge of a failed attempt dies out, without shake.
    mutating func fizzle() {
        charge = nil
        fizzleAge = 0
        spawn(x: Self.agentX, y: Self.agentY, count: 10, tones: [.deep, .ash], speed: 18, gravity: 20, life: 0.6)
    }

    /// Plays the sequence that reveals `toTier`; the new aura appears at its peak.
    mutating func playTierUp(toTier: Int) {
        let target = TuningVFX.clampedTier(toTier)
        let kind = TuningVFX.sequenceKind(toTier: target)
        let dur = TuningVFX.sequenceSeconds(toTier: target, mode: reduced ? .subtle : .full)
        castAge = -1
        charge = nil
        seq = Sequence(kind: kind, dur: dur, toTier: target, label: TuningVFX.sequenceLabel(toTier: target))
        converge(
            cx: Self.agentX, cy: Self.agentY, count: kind == .minor ? 8 : 18, tones: effectTones,
            radius: kind == .ga ? 70 : 30, life: dur * 0.5
        )
    }

    private mutating func fireHit(_ hit: Hit) {
        let m = major
        let heavy = big && hit.main
        hitFlash = heavy ? 0.24 : (hit.main ? 0.14 : 0.08)
        if !reduced {
            if heavy && m >= 3 { shake = max(shake, m >= 5 ? 0.3 : 0.2) }
            if heavy && hit.final {
                hitstop = 0.04 + 0.012 * Double(min(m, 6))
            } else if hit.main && !big && m >= 4 {
                hitstop = 0.02
            }
        }
        var tones: [TuningTone] = style?.rainbow == true
            ? [.rainbow(0), .rainbow(1), .rainbow(2), .rainbow(3), .white]
            : [.fx, .light, .white]
        if heavy && hit.final && m >= 4 { tones.append(.gold) }
        let count = (hit.main ? (big ? 12 : 6) : 3) + m * (big ? 2 : 1)
        let sprite: String? = agentId == "goose" ? "feather" : (agentId == "pi" ? "cell" : nil)
        let feather = sprite == "feather"
        spawn(
            x: Self.targetX, y: Self.targetY - 4, count: count, tones: tones, speed: big ? 48 : 30,
            gravity: feather ? 18 : 105, life: feather ? 0.95 : 0.5, sprite: sprite
        )

        guard hit.main else { return }
        let base = Self.damageBase[min(m, 6)]
        let value = base * (big ? (hit.final ? 2.6 : 1.6) : 1) * (0.92 + rand() * 0.16)
        dmgPop = PixelText(
            text: "\(big ? "*" : "")\(Self.formatDamage(value))",
            tone: m >= 4 && big ? .goldLight : (big ? .light : .white),
            life: 0.75
        )

        guard big && hit.final else { return }
        let text: String?
        if marks.adept, let style {
            text = style.signatureCallout(major: m)
        } else if m >= 6 {
            text = "GA RELEASE"
        } else if m >= 5 {
            text = "SINGULARITY"
        } else if m >= 4 {
            text = "LTS RELEASE"
        } else {
            text = nil
        }
        if let text {
            callout = PixelText(text: text, tone: m >= 4 ? .goldLight : .light, life: 0.8)
        }
    }

    static func formatDamage(_ v: Double) -> String {
        if v >= 1e9 { return String(format: "%.1fB", v / 1e9) }
        if v >= 1e6 { return String(format: "%.1fM", v / 1e6) }
        if v >= 1e3 { return "\(Int((v / 1e3).rounded()))K" }
        return "\(Int(v.rounded()))"
    }

    // MARK: - Step

    /// Advances the duel by one fixed step.
    mutating func step(_ dt: Double) {
        if hitFlash > 0 { hitFlash = max(0, hitFlash - dt) }
        if shake > 0 { shake = max(0, shake - dt) }
        if hitstop > 0 {
            hitstop = max(0, hitstop - dt)
            return
        }
        t += dt
        if var c = callout {
            c.age += dt
            callout = c.age >= c.life ? nil : c
        }
        if var d = dmgPop {
            d.age += dt
            dmgPop = d.age >= d.life ? nil : d
        }
        if fizzleAge >= 0 {
            fizzleAge += dt
            if fizzleAge > 0.6 { fizzleAge = -1 }
        }

        var kept = 0
        for i in particles.indices {
            var p = particles[i]
            p.age += dt
            guard p.age < p.life else { continue }
            p.vy += p.g * dt
            p.x += p.vx * dt
            p.y += p.vy * dt
            if p.g > 0 && p.y > Self.ground {
                p.y = Self.ground
                p.vy *= -0.35
                p.vx *= 0.65
            }
            particles[kept] = p
            kept += 1
        }
        if kept < particles.count {
            particles.removeLast(particles.count - kept)
        }

        if var s = seq {
            s.age += dt
            if !s.peakDone && s.age >= s.dur * 0.5 {
                s.peakDone = true
                tier = s.toTier
                let ceremonial = s.kind == .lts || s.kind == .ga
                let tones: [TuningTone] = style?.rainbow == true
                    ? [.rainbow(0), .rainbow(1), .rainbow(2), .rainbow(3), .white]
                    : [.fx, .light, .white] + (ceremonial ? [.gold] : [])
                spawn(
                    x: Self.agentX, y: Self.agentY, count: s.kind == .ga ? 28 : 14, tones: tones,
                    speed: s.kind == .ga ? 60 : 40, gravity: 30, life: 0.8
                )
                if !reduced && s.kind != .minor { shake = 0.18 }
                callout = PixelText(text: s.label, tone: ceremonial ? .goldLight : .light, life: s.dur * 0.6)
            }
            if s.age >= s.dur {
                seq = nil
                cooldown = 0.5
            } else {
                seq = s
            }
            return
        }
        if var c = charge {
            c.age += dt
            // A result that never comes must not hold the charge forever.
            charge = c.age > c.dur + 8 ? nil : c
            return
        }
        if castAge >= 0 {
            castAge += dt
            let p = (castAge - windup) / castDur
            while hitIdx < hits.count && p >= hits[hitIdx].p {
                fireHit(hits[hitIdx])
                hitIdx += 1
                if hitstop > 0 { break }
            }
            if p >= 1 {
                castAge = -1
                cooldown = max(0.65, autoCastPeriod - castDur - windup)
            }
        } else if autoCast {
            cooldown -= dt
            if cooldown <= 0 {
                triggerCast(big: false)
            }
        }
    }
}
