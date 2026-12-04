import CoreGraphics
import Foundation
import PrismDesign
import SartoProtocol

/// Server-driven pixel-art battle animation engine mirroring `services/game/sprites/agents/arena.cjs`.
/// The game service remains authoritative for every hit, HP value, kill and phase; this scene turns
/// those events into each agent's signature pixel choreography.
struct GameArenaScene {
    var t: Double = 0
    var lastStepDate: Date?
    var weaponId: String?
    var target: GameTarget?
    var kills: Int = 0
    var ultCharge: Int?
    var popups: [GameStore.Popup] = []
    var banner: GameStore.Banner?
    /// Weapon tuning's looks tier (0...9, `TuningVFX.tierIndex(forLevel:)` of the tuning level),
    /// driving both the agent's aura and its live attack/finisher VFX.
    var tuningTier: Int = 0
    /// Cosmetic proficiency marks of the active weapon (adept finisher callout, master floor emblem).
    var tuningMarks = TuningAgentMarks(adept: false, master: false)
    var tuningCast: TuningArenaCast?
    var tuningParticles: [TuningStageScene.Particle] = []
    var tuningCallout: TuningStageScene.PixelText?

    var shots: [Projectile] = []
    var barrageBolts: [BarrageBolt] = []
    var barrageWaves: [BarrageWave] = []
    var particles: [Particle] = []
    var effects: [Effect] = []
    var callouts: [PixelCallout] = []
    var fallingCrates: [FallingCrate] = []
    var orbitalBeams: [OrbitalBeam] = []

    var flash: Double = 0
    var knock: Double = 0
    var shake: Double = 0
    var powerAura: Double = 0
    var todoConduit: Double = 0
    var todoPlanFlash: Double = 0
    var activeAttackVfx: String = "default"
    var hop: Double = 0
    var lunge: Double = 0
    var lit: Double = 0
    var hidden: Double = 0
    var rise: Double = 0
    var riseMax: Double = 0
    var riseHigh: CGFloat = 0
    var dead: Double = 0
    var ult: UltState?
    var pendingLand: PendingLand?

    var nextProjectileId: Int = 1
    var lastLethalCandidateId: Int?
    var barrageCarry: Double = 0.45
    var barrageCounter: Int = 0
    var combatHeat: Double = 0
    private var lastLocalTodoSpectacleAt: Date = .distantPast
    private var rngState: UInt64 = 12345
    private var cachedBarrageTones: [BarrageTone] = [.cobalt, .iris, .amber]
    private var cachedBarrageWeaponId: String? = "__uninitialized__"
    private var cachedBarrageVfxId: String = "__uninitialized__"

    mutating func rand() -> Double {
        rngState = (rngState &* 1_103_515_245 &+ 12345) & 0x7FFF_FFFF
        return Double(rngState) / Double(0x7FFF_FFFF)
    }

    mutating func syncWeapon(_ harness: String?) {
        let next = GameSpriteAtlas.canonicalHarness(harness)
        if next != weaponId {
            weaponId = next
            hidden = 0
            lit = 0
        }
        rebuildBarragePaletteIfNeeded()
    }

    mutating func syncAttackVfx(_ vfx: String) {
        let normalized = vfx.isEmpty ? "default" : vfx
        if normalized != activeAttackVfx {
            activeAttackVfx = normalized
        }
        rebuildBarragePaletteIfNeeded()
    }

    private mutating func rebuildBarragePaletteIfNeeded() {
        guard cachedBarrageWeaponId != weaponId || cachedBarrageVfxId != activeAttackVfx else { return }
        cachedBarrageWeaponId = weaponId
        cachedBarrageVfxId = activeAttackVfx
        cachedBarrageTones = Self.computeBarragePaletteTones(weaponId: weaponId, attackVfx: activeAttackVfx)
    }

    /// Strong visual spectacle linking a completed Todo node (or full plan clear) from the cards
    /// directly below into the top battle arena: rising energy conduit, orbital beam strike, themed
    /// barrage volley, fireworks, and crisp banner feedback (zero impact on combat stats).
    mutating func triggerTodoNodeSpectacle(
        done: Int?,
        total: Int?,
        planCompleted: Bool,
        rewardCoins: Int?,
        isCrate: Bool,
        now: Date,
        fromClient: Bool = false
    ) {
        if fromClient {
            lastLocalTodoSpectacleAt = now
        }
        let targetX = Self.targetCenterX + 7

        if planCompleted {
            todoConduit = max(todoConduit, 1.45)
            todoPlanFlash = max(todoPlanFlash, 1.65)
            powerAura = max(powerAura, 1.75)
            hop = max(hop, 0.34)
            lunge = max(lunge, 0.22)
            shake = max(shake, 0.36)
            combatHeat = max(combatHeat, 4.0)
            banner = GameStore.Banner(kind: .planClear, born: now)

            // 5 staggered prism orbital laser pillars across the enemy zone
            let tones: [BarrageTone] = [.cobalt, .iris, .amber, .success, .coral]
            for i in 0..<5 where orbitalBeams.count < 8 {
                let offset = CGFloat(i - 2) * 5.5
                orbitalBeams.append(OrbitalBeam(
                    x: min(Self.stageWidth - 6, max(Self.heroX + 36, targetX + offset)),
                    age: 0,
                    delay: Double(i) * 0.08,
                    duration: 0.56,
                    tone: tones[i % tones.count],
                    width: i == 2 ? 6 : 4
                ))
            }

            launchEventBarrageVolley(count: 14, heavy: true, withWave: true, waveTone: .amber)
            spawnBarrageWave(primary: .iris, accent: .success, duration: 0.42)

            // Festive multi-color pixel fireworks across the top arena (bounded by 120-particle cap)
            for i in 0..<30 where particles.count < 120 {
                let burstX = Self.heroX + 18 + CGFloat(rand()) * (Self.stageWidth - Self.heroX - 28)
                let burstY = 8 + CGFloat(rand()) * 16
                let ang = rand() * .pi * 2
                let sp = 18 + rand() * 44
                particles.append(Particle(
                    x: burstX,
                    y: burstY,
                    vx: CGFloat(cos(ang) * sp),
                    vy: CGFloat(sin(ang) * sp) - 10,
                    gravity: 42,
                    life: 0.55 + rand() * 0.45,
                    color: nil,
                    useSuccessToken: i % 4 == 0,
                    useAmberToken: i % 4 == 1,
                    useCobaltToken: i % 4 == 2,
                    useIrisToken: i % 4 == 3,
                    size: i % 3 == 0 ? 2 : 1
                ))
            }

            callouts.append(PixelCallout(
                text: "CLEAR!",
                key: "game.arena.clear",
                x: Self.heroX + 2,
                y: Self.heroY - 10,
                life: 1.35,
                color: nil,
                useAmberToken: true
            ))
            return
        }

        // Single Todo node completed: bottom-up energy conduit into Hero + Orbital Node Strike
        todoConduit = max(todoConduit, 0.90)
        powerAura = max(powerAura, isCrate ? 1.35 : 1.0)
        hop = max(hop, 0.28)
        lunge = max(lunge, 0.16)
        shake = max(shake, isCrate ? 0.24 : 0.14)
        combatHeat = max(combatHeat, 2.8)

        if let done, let total, total > 0 {
            banner = GameStore.Banner(kind: .todoNode(done: done, total: total), born: now)
        }

        if orbitalBeams.count < 8 {
            orbitalBeams.append(OrbitalBeam(
                x: targetX,
                age: 0,
                delay: 0.06,
                duration: 0.42,
                tone: isCrate ? .amber : .cobalt,
                width: isCrate ? 6 : 4
            ))
        }

        launchEventBarrageVolley(
            count: isCrate ? 10 : 6,
            heavy: isCrate,
            withWave: true,
            waveTone: isCrate ? .amber : .success
        )

        // Rising conduit energy sparks around the Hero from the bottom edge
        for i in 0..<(isCrate ? 16 : 11) where particles.count < 120 {
            particles.append(Particle(
                x: Self.heroX + 2 + CGFloat(rand()) * 16,
                y: Self.groundY + 2 - CGFloat(rand()) * 6,
                vx: (CGFloat(rand()) - 0.5) * 18,
                vy: -(28 + CGFloat(rand()) * 34),
                gravity: 16,
                life: 0.42 + rand() * 0.28,
                color: nil,
                useSuccessToken: i % 3 == 0,
                useAmberToken: i % 3 == 1,
                useCobaltToken: i % 3 == 2,
                size: isCrate && i % 4 == 0 ? 2 : 1
            ))
        }

        if let coins = rewardCoins, coins > 0 {
            fallingCrates.append(FallingCrate(
                x: Self.heroX + 8 + CGFloat(rand() - 0.5) * 8,
                y: -8,
                targetY: Self.heroY + 4,
                vy: 46,
                rewardCoins: coins,
                droppedCrate: isCrate
            ))
        } else if let done, let total, total > 0 {
            callouts.append(PixelCallout(
                text: "\(done)/\(total)",
                x: Self.heroX + 2,
                y: Self.heroY - 9,
                life: 1.05,
                color: nil,
                useAmberToken: true
            ))
        }
    }

    /// Fires a golden pixel charge aura, rising sparks and amber delta callout around the hero
    /// when a card equip, reorder, patch or merge increases combat power.
    mutating func triggerPowerUp(delta: Int, big: Bool) {
        guard delta > 0 else { return }
        powerAura = max(powerAura, big ? 1.15 : 0.85)
        shake = max(shake, big ? 0.22 : 0.10)
        combatHeat = max(combatHeat, 2.2)

        let sparkCount = big ? 20 : 12
        for i in 0..<sparkCount where particles.count < 120 {
            let sx = Self.heroX + 2 + CGFloat(rand()) * 14
            let sy = Self.heroY + 6 + CGFloat(rand()) * 16
            let vx = (CGFloat(rand()) - 0.5) * 26
            let vy = -(22 + CGFloat(rand()) * 32)
            particles.append(Particle(
                x: sx,
                y: sy,
                vx: vx,
                vy: vy,
                gravity: 24,
                life: 0.45 + rand() * 0.35,
                color: nil,
                useSuccessToken: i % 3 == 0,
                useAmberToken: i % 3 != 0,
                size: (big && i % 4 == 0) ? 2 : 1
            ))
        }
        callouts.append(PixelCallout(
            text: "+\(GameFormatting.formatCompact(delta))",
            x: Self.heroX + 1,
            y: Self.heroY - 8,
            life: big ? 1.1 : 0.85,
            color: nil,
            useAmberToken: true
        ))
    }

    mutating func step(to now: Date, still: Bool) {
        if still {
            lastStepDate = now
            flushAllPendingImpacts(now: now)
            popups.removeAll { now.timeIntervalSince($0.born) > 0.9 }
            if let b = banner, now.timeIntervalSince(b.born) > 1.8 { banner = nil }
            ult = nil
            tuningCast = nil
            tuningParticles.removeAll()
            tuningCallout = nil
            barrageBolts.removeAll()
            barrageWaves.removeAll()
            effects.removeAll()
            particles.removeAll()
            callouts.removeAll()
            fallingCrates.removeAll()
            orbitalBeams.removeAll()
            flash = 0
            knock = 0
            shake = 0
            powerAura = 0
            todoConduit = 0
            todoPlanFlash = 0
            hop = 0
            lunge = 0
            lit = 0
            hidden = 0
            rise = 0
            dead = 0
            return
        }
        guard let prev = lastStepDate else {
            lastStepDate = now
            return
        }
        let rawDt = now.timeIntervalSince(prev)
        guard rawDt > 0 else { return }
        lastStepDate = now

        // Allow up to 0.14s so 10 FPS ambient ticks (0.10s interval) advance at 1:1 wall-clock speed.
        let dt = min(0.14, rawDt)
        t += dt

        flash = max(0, flash - dt)
        knock = max(0, knock - dt)
        lunge = max(0, lunge - dt)
        hop = max(0, hop - dt)
        lit = max(0, lit - dt)
        hidden = max(0, hidden - dt)
        shake = max(0, shake - dt)
        powerAura = max(0, powerAura - dt)
        todoConduit = max(0, todoConduit - dt)
        todoPlanFlash = max(0, todoPlanFlash - dt)
        dead = max(0, dead - dt)
        combatHeat = max(0, combatHeat - dt)

        if target != nil && dead <= 0 {
            let ambientRate = combatHeat > 0 ? 4.2 : 2.6
            barrageCarry += ambientRate * dt
            if barrageCarry >= 1.0 {
                barrageCarry -= 1.0
                spawnAmbientBarrageBolt()
            }
        }

        if rise > 0 {
            rise -= dt
            if rise <= 0 {
                rise = 0
                if let land = pendingLand {
                    pendingLand = nil
                    finishAntigravityLand(land, now: now)
                }
            }
        }

        if var activeUlt = ult {
            activeUlt.age += dt
            if !activeUlt.fired && activeUlt.age >= 0.22 {
                activeUlt.fired = true
                let payload = activeUlt.pendingPayload
                activeUlt.pendingPayload = nil
                let wid = activeUlt.weaponId ?? weaponId
                ult = activeUlt
                if let payload {
                    launchWeaponAttack(weaponId: wid, big: true, payload: payload, now: now)
                }
            } else if activeUlt.age >= 1.65 {
                ult = nil
            } else {
                ult = activeUlt
            }
        }

        for i in shots.indices {
            shots[i].age += dt
            if shots[i].age < 0 { continue }
            if !shots[i].landed && shots[i].age >= shots[i].duration {
                shots[i].landed = true
                let landPos = Self.projectilePosition(shots[i], atAge: shots[i].duration) ?? shots[i].to
                let action = shots[i].impactAction
                let payload = shots[i].payload
                shots[i].payload = nil
                handleImpact(action: action, payload: payload, at: landPos, now: now)
            }
            if shots[i].landed {
                shots[i].after += dt
            } else if shots[i].trailKind != .none, let p = Self.projectilePosition(shots[i]) {
                emitTrail(shots[i].trailKind, at: p)
            }
        }
        shots.removeAll { s in
            guard s.landed else { return false }
            let wait = s.stay + s.hold
            return s.backDuration > 0 ? s.after >= wait + s.backDuration : s.after >= wait
        }

        var survivingBolts: [BarrageBolt] = []
        survivingBolts.reserveCapacity(barrageBolts.count)
        for var bolt in barrageBolts {
            if bolt.delay > 0 {
                bolt.delay -= dt
                survivingBolts.append(bolt)
                continue
            }
            bolt.age += dt
            bolt.vy += bolt.gravity * CGFloat(dt)
            bolt.x += bolt.vx * CGFloat(dt)
            let waveStep: CGFloat = bolt.waveAmp > 0
                ? cos(CGFloat(bolt.age) * bolt.waveFreq + bolt.phase) * bolt.waveAmp * bolt.waveFreq * CGFloat(dt)
                : 0
            bolt.y += bolt.vy * CGFloat(dt) + waveStep
            if bolt.x >= bolt.targetX {
                if target != nil && dead <= 0 {
                    emitBarrageImpactSparks(
                        at: CGPoint(x: bolt.targetX, y: bolt.y),
                        tone: bolt.tone,
                        thick: bolt.thick,
                        shape: bolt.shape
                    )
                }
            } else if bolt.x > -8 && bolt.x < Self.stageWidth + 12 && bolt.y > -12 && bolt.y < Self.stageHeight + 8 {
                survivingBolts.append(bolt)
            }
        }
        barrageBolts = survivingBolts

        for i in barrageWaves.indices {
            barrageWaves[i].age += dt
        }
        barrageWaves.removeAll { $0.age >= $0.duration }

        for i in particles.indices {
            particles[i].age += dt
            particles[i].vy += particles[i].gravity * CGFloat(dt)
            let swayDx = particles[i].sway != 0
                ? sin(particles[i].age * 7) * Double(particles[i].sway) * dt * 10
                : 0
            particles[i].x += particles[i].vx * CGFloat(dt) + CGFloat(swayDx)
            particles[i].y += particles[i].vy * CGFloat(dt)
        }
        particles.removeAll { $0.age >= $0.life || $0.y > Self.stageHeight + 8 }

        for i in effects.indices {
            effects[i].age += dt
        }
        effects.removeAll { $0.age >= $0.life }

        for i in callouts.indices {
            callouts[i].age += dt
        }
        callouts.removeAll { $0.age >= $0.life }

        for i in orbitalBeams.indices {
            if orbitalBeams[i].delay > 0 {
                orbitalBeams[i].delay = max(0, orbitalBeams[i].delay - dt)
            } else {
                orbitalBeams[i].age += dt
            }
        }
        orbitalBeams.removeAll { $0.delay <= 0 && $0.age >= $0.duration }

        var survivingCrates: [FallingCrate] = []
        for var crate in fallingCrates {
            crate.y += crate.vy * CGFloat(dt)
            if crate.y >= crate.targetY {
                powerAura = max(powerAura, crate.droppedCrate ? 0.9 : 0.45)
                for i in 0..<(crate.droppedCrate ? 16 : 9) where particles.count < 120 {
                    particles.append(Particle(
                        x: crate.x + CGFloat(rand() - 0.5) * 6,
                        y: crate.targetY,
                        vx: CGFloat(rand() - 0.5) * 32,
                        vy: -(18 + CGFloat(rand()) * 26),
                        gravity: 34,
                        life: 0.45 + rand() * 0.3,
                        color: nil,
                        useSuccessToken: i % 3 == 0,
                        useAmberToken: i % 3 != 0,
                        size: crate.droppedCrate && i % 4 == 0 ? 2 : 1
                    ))
                }
                callouts.append(PixelCallout(
                    text: crate.droppedCrate ? "+\(crate.rewardCoins)!" : "+\(crate.rewardCoins)",
                    x: crate.x - 4,
                    y: crate.targetY - 9,
                    life: 1.05,
                    color: nil,
                    useAmberToken: true
                ))
            } else {
                survivingCrates.append(crate)
            }
        }
        fallingCrates = survivingCrates

        stepTuningEffects(dt: dt, now: now)

        popups.removeAll { now.timeIntervalSince($0.born) > 0.9 }
        if let b = banner, now.timeIntervalSince(b.born) > 1.8 { banner = nil }
    }

    // MARK: - Tuning Attack Simulation

    mutating func launchTuningAttack(agentId: String, big: Bool, payload: ImpactPayload, now: Date) {
        // Flush any undelivered impact from an interrupted prior cast so HP and kills stay exact.
        if let prior = tuningCast, !prior.payloadDelivered, let oldPayload = prior.payload {
            applyImpact(oldPayload, now: now, still: false)
        }
        let tier = TuningVFX.clampedTier(tuningTier)
        let major = TuningVFX.major(ofTier: tier)
        let windup = big ? 0.0 : 0.0
        let dur: Double = big
            ? (major >= 5 ? 1.38 : (major >= 4 ? 1.22 : 1.05))
            : (major >= 3 ? 0.78 : 0.68)
        let hits = TuningStageScene.hitTimes(agentId: agentId, major: major, big: big)
        let deliveryIdx = hits.lastIndex(where: \.main) ?? max(0, hits.count - 1)
        tuningCast = TuningArenaCast(
            agentId: agentId,
            tier: tier,
            major: major,
            big: big,
            age: 0,
            windup: windup,
            dur: dur,
            hits: hits,
            hitIdx: 0,
            deliveryHitIdx: deliveryIdx,
            payload: payload,
            payloadDelivered: false
        )
        if agentId == "claude-code" && !big {
            hop = max(hop, 0.28)
        } else if agentId == "cline" {
            lit = max(lit, dur)
        } else if !big {
            lunge = max(lunge, 0.16)
        }
    }

    private mutating func stepTuningEffects(dt: Double, now: Date) {
        if var c = tuningCallout {
            c.age += dt
            tuningCallout = c.age >= c.life ? nil : c
        }

        if !tuningParticles.isEmpty {
            var kept = 0
            let floorY = Double(Self.groundY)
            for i in tuningParticles.indices {
                var p = tuningParticles[i]
                p.age += dt
                guard p.age < p.life else { continue }
                p.vy += p.g * dt
                p.x += p.vx * dt
                p.y += p.vy * dt
                if p.g > 0 && p.y > floorY {
                    p.y = floorY
                    p.vy *= -0.35
                    p.vx *= 0.65
                }
                tuningParticles[kept] = p
                kept += 1
            }
            if kept < tuningParticles.count {
                tuningParticles.removeLast(tuningParticles.count - kept)
            }
        }

        guard var cast = tuningCast else { return }
        cast.age += dt
        let p = cast.progress
        while cast.hitIdx < cast.hits.count && p >= cast.hits[cast.hitIdx].p {
            let idx = cast.hitIdx
            let hit = cast.hits[idx]
            cast.hitIdx += 1
            let shouldDeliver = !cast.payloadDelivered && idx == cast.deliveryHitIdx
            let deliveryPayload: ImpactPayload?
            if shouldDeliver {
                deliveryPayload = cast.payload
                cast.payload = nil
                cast.payloadDelivered = true
            } else {
                deliveryPayload = nil
            }
            // Write back before applyImpact so any reads stay coherent.
            tuningCast = cast
            fireTuningHit(hit, cast: cast, deliveryPayload: deliveryPayload, now: now)
            // Reload in case future logic modifies cast.
            if let current = tuningCast { cast = current }
        }
        if cast.isFinished {
            if !cast.payloadDelivered, let leftover = cast.payload {
                cast.payload = nil
                cast.payloadDelivered = true
                tuningCast = nil
                applyImpact(leftover, now: now, still: false)
            } else {
                tuningCast = nil
            }
        } else {
            tuningCast = cast
        }
    }

    private mutating func fireTuningHit(
        _ hit: TuningStageScene.Hit,
        cast: TuningArenaCast,
        deliveryPayload: ImpactPayload?,
        now: Date
    ) {
        let m = cast.major
        let heavy = cast.big && hit.main
        flash = max(flash, heavy ? 0.14 : (hit.main ? 0.09 : 0.06))
        knock = max(knock, heavy ? 0.2 : (hit.main ? 0.12 : 0.07))
        if heavy && m >= 3 {
            shake = max(shake, m >= 5 ? 0.28 : 0.18)
        }

        let style = TuningVFX.styles[cast.agentId]
        var tones: [TuningTone] = style?.rainbow == true
            ? [.rainbow(0), .rainbow(1), .rainbow(2), .rainbow(3), .white]
            : [.fx, .light, .white]
        if heavy && hit.final && m >= 4 { tones.append(.gold) }
        let count = (hit.main ? (cast.big ? 12 : 6) : 3) + m * (cast.big ? 2 : 1)
        let sprite: String? = cast.agentId == "goose" ? "feather" : (cast.agentId == "pi" ? "cell" : nil)
        let feather = sprite == "feather"
        spawnTuningParticles(
            x: Double(Self.targetCenterX),
            y: Double(Self.targetCenterY) - 4,
            count: count,
            tones: tones,
            speed: cast.big ? 48 : 30,
            gravity: feather ? 18 : 105,
            life: feather ? 0.95 : 0.5,
            sprite: sprite
        )

        if let payload = deliveryPayload {
            applyImpact(payload, now: now, still: false)
        }

        if cast.big && hit.final {
            let text: String?
            if tuningMarks.adept, let style {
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
                tuningCallout = TuningStageScene.PixelText(
                    text: text,
                    tone: m >= 4 ? .goldLight : .light,
                    life: 0.95
                )
            }
        }
    }

    private mutating func spawnTuningParticles(
        x: Double,
        y: Double,
        count: Int,
        tones: [TuningTone],
        speed: Double,
        gravity: Double,
        life: Double,
        sprite: String?
    ) {
        guard !tones.isEmpty else { return }
        for i in 0..<count {
            let a = rand() * .pi * 2
            let s = speed * (0.4 + rand() * 0.8)
            let size = rand() < 0.3 ? 2 : 1
            tuningParticles.append(TuningStageScene.Particle(
                x: x,
                y: y,
                vx: cos(a) * s,
                vy: sin(a) * s - speed * 0.35,
                g: gravity,
                tone: tones[i % tones.count],
                sprite: sprite,
                size: size,
                life: life * (0.7 + rand() * 0.5)
            ))
        }
        if tuningParticles.count > TuningStageScene.particleCap {
            tuningParticles.removeFirst(tuningParticles.count - TuningStageScene.particleCap)
        }
    }

    // MARK: - Event Playback

    mutating func play(event: GameBattleEvent, weaponHarness: String?, now: Date, still: Bool) {
        syncWeapon(weaponHarness)
        if let u = event.ult {
            ultCharge = u
        }

        switch event.kind {
        case "spawn", "bossStart":
            if var cast = tuningCast, cast.payload?.killed == true {
                cast.payload?.killed = false
                tuningCast = cast
                emitTargetDeathBurst()
            } else if let candidate = lastLethalCandidateId,
                      let idx = shots.firstIndex(where: { $0.id == candidate }),
                      shots[idx].payload?.killed == true
            {
                shots[idx].payload?.killed = false
                emitTargetDeathBurst()
            }
            lastLethalCandidateId = nil
            dead = 0
            rise = 0
            pendingLand = nil
            let fallbackBossName = event.lane == "run" ? "429-colossus" : "merge-conflict-hydra"
            let monsterName: String = {
                if let m = event.monster, !m.isEmpty { return m }
                return event.kind == "bossStart" ? fallbackBossName : ""
            }()
            target = GameTarget(
                name: monsterName,
                hp: event.hp ?? 1,
                maxHp: max(1, event.maxHp ?? 1),
                elite: event.elite || event.kind == "bossStart",
                push: event.push ?? true,
                startedAt: event.startedAt,
                deadline: event.deadline
            )
            if event.kind == "bossStart" && !still {
                shake = max(shake, 0.22)
            }

        case "bossPhase":
            if let phase = event.text {
                banner = GameStore.Banner(kind: .phase(phase), born: now)
                if !still { shake = max(shake, 0.16) }
            }

        case "todoDrop":
            guard !still else { return }
            let coins = max(0, event.damage ?? 0)
            let isPlanClear = event.text == "planClear"
            let isCrate = event.text == "crate"
            let recentClientFire = now.timeIntervalSince(lastLocalTodoSpectacleAt) < 1.8
            if isPlanClear {
                if !recentClientFire {
                    triggerTodoNodeSpectacle(done: nil, total: nil, planCompleted: true, rewardCoins: nil, isCrate: false, now: now)
                }
            } else if recentClientFire {
                // Client already fired instant node spectacle; still drop the server coin/crate box!
                if coins > 0 || isCrate {
                    fallingCrates.append(FallingCrate(
                        x: Self.heroX + 8 + CGFloat(rand() - 0.5) * 8,
                        y: -8,
                        targetY: Self.heroY + 4,
                        vy: 46,
                        rewardCoins: max(1, coins),
                        droppedCrate: isCrate
                    ))
                }
            } else {
                triggerTodoNodeSpectacle(
                    done: nil,
                    total: nil,
                    planCompleted: false,
                    rewardCoins: coins > 0 ? coins : nil,
                    isCrate: isCrate,
                    now: now
                )
            }

        case "hit", "double", "tool", "ult", "miss":
            let payload = ImpactPayload(
                damage: event.damage,
                kind: event.kind,
                crit: event.crit || event.kind == "ult",
                perfect: event.perfect,
                hpAfter: event.hp,
                maxHp: event.maxHp,
                monster: event.monster,
                elite: event.elite
            )

            if still {
                applyImpact(payload, now: now, still: true)
                return
            }

            if event.kind == "ult" {
                combatHeat = max(combatHeat, 2.6)
                banner = GameStore.Banner(kind: .ult(perfect: event.perfect), born: now)
                ult = UltState(age: 0, perfect: event.perfect, fired: false, pendingPayload: payload, weaponId: weaponId)
                launchEventBarrageVolley(count: 10, heavy: true, withWave: true, waveTone: .amber)
                lastLethalCandidateId = nil
                return
            }

            if event.kind == "tool" {
                combatHeat = max(combatHeat, 2.0)
                launchMcpToolAttack(payload: payload)
                launchEventBarrageVolley(count: 4, heavy: false, withWave: false, waveTone: .cobalt)
                return
            }

            combatHeat = max(combatHeat, 2.2)
            launchWeaponAttack(weaponId: weaponId, big: false, payload: payload, now: now)
            let isBigBarrage = payload.crit || payload.kind == "double"
            launchEventBarrageVolley(
                count: payload.crit ? 6 : (payload.kind == "double" ? 5 : 3),
                heavy: isBigBarrage,
                withWave: payload.crit,
                waveTone: payload.crit ? .amber : .cobalt
            )

        case "kill":
            kills += 1
            if still {
                target = nil
                return
            }
            if var activeUlt = ult, !activeUlt.fired, var p = activeUlt.pendingPayload {
                p.killed = true
                activeUlt.pendingPayload = p
                ult = activeUlt
            } else if var cast = tuningCast, !cast.payloadDelivered, var p = cast.payload {
                p.killed = true
                cast.payload = p
                tuningCast = cast
            } else if var land = pendingLand, var p = land.payload {
                p.killed = true
                land.payload = p
                pendingLand = land
            } else if let candidate = lastLethalCandidateId,
                      let idx = shots.firstIndex(where: { $0.id == candidate && !$0.landed }),
                      var p = shots[idx].payload
            {
                p.killed = true
                shots[idx].payload = p
            } else {
                emitTargetDeathBurst()
                dead = 0.42
                target = nil
            }

        case "stageClear":
            banner = GameStore.Banner(kind: .stageClear(event.text ?? ""), born: now)
            if !still, let atlas = GameSpriteAtlas.loadedIfReady {
                let pal = atlas.palette("antigravity")
                let colors = ["R", "Y", "G", "b"].compactMap { pal[$0] }
                if !colors.isEmpty {
                    burst(at: CGPoint(x: Self.stageWidth * 0.5, y: 18), count: 16, colors: colors, speed: 46, up: 18, gravity: 75, life: 0.7)
                }
            }

        case "bossEnd", "waveEnd":
            lastLethalCandidateId = nil
            target = nil

        default:
            break
        }
    }

    mutating func applyImpact(_ payload: ImpactPayload, now: Date, still: Bool) {
        if payload.kind == "miss" {
            popups.append(GameStore.Popup(label: .miss, crit: false, big: false, born: now))
        } else {
            if let hp = payload.hpAfter {
                if target == nil {
                    // Never resurrect a dead monster from a late-arriving zero-HP impact packet.
                    if hp > 0 && !payload.killed, let maxHp = payload.maxHp {
                        target = GameTarget(
                            name: payload.monster ?? "",
                            hp: hp,
                            maxHp: max(1, maxHp),
                            elite: payload.elite
                        )
                    }
                } else {
                    target?.hp = max(0, hp)
                }
            }
            if !still {
                let isBig = payload.kind == "ult"
                flash = 0.085
                knock = isBig ? 0.2 : 0.12
                shake = max(shake, isBig ? 0.28 : (payload.crit ? 0.13 : 0))
            }
            if let dmg = payload.damage {
                popups.append(GameStore.Popup(
                    label: payload.kind == "tool" ? .tool(dmg) : .damage(dmg),
                    crit: payload.crit || payload.kind == "ult",
                    big: payload.kind == "ult",
                    born: now
                ))
            }
            if payload.killed {
                if !still {
                    emitTargetDeathBurst(monsterName: payload.monster ?? target?.name)
                    dead = 0.42
                }
                target = nil
            }
        }
        if popups.count > 8 {
            popups.removeFirst(popups.count - 8)
        }
    }

    private mutating func flushAllPendingImpacts(now: Date) {
        if let pending = ult?.pendingPayload {
            ult?.pendingPayload = nil
            applyImpact(pending, now: now, still: true)
        }
        if let cast = tuningCast, !cast.payloadDelivered, let p = cast.payload {
            tuningCast = nil
            applyImpact(p, now: now, still: true)
        } else {
            tuningCast = nil
        }
        if let land = pendingLand {
            pendingLand = nil
            if let p = land.payload {
                applyImpact(p, now: now, still: true)
            }
        }
        for i in shots.indices {
            if let p = shots[i].payload {
                shots[i].payload = nil
                applyImpact(p, now: now, still: true)
            }
        }
        shots.removeAll()
    }

    mutating func emitTargetDeathBurst(monsterName: String? = nil) {
        if let atlas = GameSpriteAtlas.loadedIfReady {
            let p = atlas.enemyPalette(for: monsterName ?? target?.name)
            burst(
                at: CGPoint(x: Self.targetCenterX + 7, y: Self.targetCenterY),
                count: 22,
                colors: ["3", "4", "2", "5"].compactMap { p[$0] },
                speed: 44,
                up: 20,
                gravity: 60,
                life: 0.6
            )
        }
        spawnBarrageWave(primary: .success, accent: .amber, duration: 0.34)
    }

    // MARK: - Pixel Barrage Helpers

    private func barrageOrigin() -> (hero: CGPoint, agent: CGPoint) {
        let heroPos = CGPoint(x: Self.heroX + 15, y: Self.heroY + 9)
        if let wid = weaponId, let spec = GameSpriteAtlas.weaponSpecs[wid] {
            let home = weaponHome(for: spec)
            let size = GameSpriteAtlas.loadedIfReady?.sprite(wid)?.size ?? CGSize(width: 16, height: 16)
            return (heroPos, CGPoint(x: home.x + size.width * 0.8, y: home.y + size.height * 0.5))
        }
        return (heroPos, CGPoint(x: Self.heroX + 20, y: Self.heroY + 8))
    }

    private static func computeBarragePaletteTones(weaponId: String?, attackVfx: String = "default") -> [BarrageTone] {
        switch attackVfx {
        case "prism-beam":
            return [.cobalt, .iris, .amber, .success, .coral]
        case "meteor-rain":
            return [.amber, .coral, .amber, .coral]
        case "cyber-lightning":
            return [.cobalt, .iris, .cobalt, .success]
        case "void-nova":
            return [.iris, .cobalt, .iris, .coral]
        case "pixel-confetti":
            return [.success, .amber, .cobalt, .iris, .coral]
        case "sakura-blade":
            return [.coral, .iris, .coral, .amber]
        case "frost-shard":
            return [.cobalt, .iris, .cobalt]
        case "binary-matrix":
            return [.success, .success, .cobalt]
        case "solar-flare":
            return [.amber, .amber, .coral]
        case "aurora-ribbon":
            return [.success, .cobalt, .iris]
        case "chrono-glitch":
            return [.cobalt, .coral, .iris]
        default:
            break
        }
        var tones: [BarrageTone] = []
        if let wid = weaponId, let atlas = GameSpriteAtlas.loadedIfReady {
            let pal = atlas.palette(wid)
            for key in pal.keys.sorted() {
                guard let c = pal[key] else { continue }
                let luma = 0.299 * Double(c.r) + 0.587 * Double(c.g) + 0.114 * Double(c.b)
                let spread = Int(max(c.r, max(c.g, c.b))) - Int(min(c.r, min(c.g, c.b)))
                if luma < 220 && (spread >= 28 || luma < 90) {
                    tones.append(.sprite(c))
                }
            }
        } else if weaponId != nil {
            GameSpriteAtlas.preloadIfNeeded()
        }
        if tones.isEmpty {
            return [.cobalt, .iris, .amber]
        }
        tones.append(.cobalt)
        return tones
    }

    private static func barrageShape(for attackVfx: String) -> BarrageShape {
        switch attackVfx {
        case "prism-beam": .beam
        case "meteor-rain": .meteor
        case "cyber-lightning": .zigzag
        case "void-nova": .helix
        case "pixel-confetti": .confetti
        case "sakura-blade": .petal
        case "frost-shard": .diamond
        case "binary-matrix": .matrix
        case "solar-flare": .spear
        case "aurora-ribbon": .ribbon
        case "chrono-glitch": .glitch
        default: .pixel
        }
    }

    private mutating func spawnAmbientBarrageBolt() {
        guard barrageBolts.count < 30 else { return }
        barrageCounter &+= 1
        let origins = barrageOrigin()
        let tones = cachedBarrageTones
        let tone = tones[barrageCounter % tones.count]
        let shape = Self.barrageShape(for: activeAttackVfx)
        let destX = Self.targetCenterX - 2
        let destY = Self.targetCenterY - 2 + CGFloat(rand() * 10 - 5)

        switch shape {
        case .meteor:
            let from = CGPoint(x: origins.hero.x, y: origins.hero.y - 3)
            let speed = CGFloat(205 + rand() * 45)
            let flight = max(0.12, (destX - from.x) / speed)
            let gravity: CGFloat = 350
            let vy = ((destY - from.y) - 0.5 * gravity * flight * flight) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: gravity,
                targetX: destX, tone: tone, tailLength: 5, thick: true, delay: 0, shape: .meteor
            ))
        case .zigzag:
            let from = CGPoint(x: origins.agent.x, y: origins.agent.y + CGFloat(rand() * 6 - 3))
            let speed = CGFloat(390 + rand() * 75)
            let flight = max(0.09, (destX - from.x) / speed)
            let vy = (destY - from.y) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                targetX: destX, tone: tone, tailLength: 6, thick: true, delay: 0, shape: .zigzag
            ))
        case .helix:
            let from = CGPoint(x: origins.agent.x, y: origins.agent.y)
            let speed = CGFloat(250 + rand() * 45)
            let flight = max(0.12, (destX - from.x) / speed)
            let vy = (destY - from.y) / flight
            let phase: CGFloat = (barrageCounter % 2 == 0) ? 0 : .pi
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                targetX: destX, tone: tone, tailLength: 4, thick: true, delay: 0,
                shape: .helix, waveAmp: 3.4, waveFreq: 19, phase: phase
            ))
        case .petal:
            let from = CGPoint(x: origins.agent.x, y: origins.agent.y + CGFloat(rand() * 8 - 5))
            let speed = CGFloat(195 + rand() * 50)
            let flight = max(0.14, (destX - from.x) / speed)
            let vy = (destY - from.y) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                targetX: destX, tone: tone, tailLength: 3, thick: false, delay: 0,
                shape: .petal, waveAmp: 4.0, waveFreq: 11, phase: CGFloat(rand() * .pi * 2)
            ))
        case .diamond:
            let from = CGPoint(x: origins.agent.x, y: origins.agent.y + CGFloat(rand() * 6 - 3))
            let speed = CGFloat(345 + rand() * 65)
            let flight = max(0.10, (destX - from.x) / speed)
            let vy = (destY - from.y) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                targetX: destX, tone: tone, tailLength: 4, thick: true, delay: 0, shape: .diamond
            ))
        case .matrix:
            let from = CGPoint(x: origins.agent.x, y: origins.agent.y + CGFloat(rand() * 8 - 4))
            let speed = CGFloat(310 + rand() * 60)
            let flight = max(0.10, (destX - from.x) / speed)
            let vy = (destY - from.y) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                targetX: destX, tone: tone, tailLength: 5, thick: false, delay: 0, shape: .matrix
            ))
        case .spear:
            let offsets: [CGFloat] = [-2.5, 2.5]
            let speed = CGFloat(355 + rand() * 55)
            for (idx, dy) in offsets.enumerated() where barrageBolts.count < 30 {
                let from = CGPoint(x: origins.agent.x, y: origins.agent.y + dy)
                let flight = max(0.10, (destX - from.x) / speed)
                let vy = (destY + dy * 0.5 - from.y) / flight
                barrageBolts.append(BarrageBolt(
                    x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                    targetX: destX, tone: idx == 0 ? .amber : tone,
                    tailLength: 5, thick: true, delay: Double(idx) * 0.03, shape: .spear
                ))
            }
        case .ribbon:
            let from = CGPoint(x: origins.agent.x, y: origins.agent.y)
            let speed = CGFloat(235 + rand() * 45)
            let flight = max(0.12, (destX - from.x) / speed)
            let vy = (destY - from.y) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                targetX: destX, tone: tone, tailLength: 6, thick: true, delay: 0,
                shape: .ribbon, waveAmp: 3.6, waveFreq: 13, phase: CGFloat(barrageCounter) * 0.9
            ))
        case .glitch:
            let from = CGPoint(x: origins.agent.x, y: origins.agent.y + CGFloat(rand() * 8 - 4))
            let speed = CGFloat(365 + rand() * 80)
            let flight = max(0.09, (destX - from.x) / speed)
            let vy = (destY - from.y) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                targetX: destX, tone: tone, tailLength: 4, thick: true, delay: 0, shape: .glitch
            ))
        case .confetti:
            let from = CGPoint(x: origins.hero.x, y: origins.hero.y - 2)
            let speed = CGFloat(220 + rand() * 55)
            let flight = max(0.12, (destX - from.x) / speed)
            let gravity: CGFloat = 220
            let vy = ((destY - from.y) - 0.5 * gravity * flight * flight) / flight
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: gravity,
                targetX: destX, tone: tone, tailLength: 4, thick: true, delay: 0, shape: .confetti
            ))
        case .beam, .pixel:
            if barrageCounter % 4 == 0 {
                let from = CGPoint(x: origins.hero.x, y: origins.hero.y - 2)
                let speed = CGFloat(240 + rand() * 45)
                let flight = max(0.12, (destX - from.x) / speed)
                let gravity: CGFloat = 240
                let vy = ((destY - from.y) - 0.5 * gravity * flight * flight) / flight
                barrageBolts.append(BarrageBolt(
                    x: from.x, y: from.y, vx: speed, vy: vy, gravity: gravity,
                    targetX: destX, tone: shape == .beam ? tone : .cobalt,
                    tailLength: shape == .beam ? 5 : 3, thick: shape == .beam, delay: 0, shape: shape
                ))
            } else {
                let from = CGPoint(x: origins.agent.x, y: origins.agent.y + CGFloat(rand() * 6 - 3))
                let speed = CGFloat(290 + rand() * 75)
                let flight = max(0.10, (destX - from.x) / speed)
                let vy = (destY - from.y) / flight
                barrageBolts.append(BarrageBolt(
                    x: from.x, y: from.y, vx: speed, vy: vy, gravity: 0,
                    targetX: destX, tone: tone,
                    tailLength: shape == .beam ? 5 : 3,
                    thick: shape == .beam || barrageCounter % 6 == 0, delay: 0, shape: shape
                ))
            }
        }
    }

    private mutating func launchEventBarrageVolley(
        count: Int,
        heavy: Bool,
        withWave: Bool,
        waveTone: BarrageTone
    ) {
        let origins = barrageOrigin()
        let tones = cachedBarrageTones
        let shape = Self.barrageShape(for: activeAttackVfx)
        let destX = Self.targetCenterX - 1

        for i in 0..<count {
            guard barrageBolts.count < 32 else { break }
            barrageCounter &+= 1
            let fromHero = i % 3 == 0
            let base = fromHero ? origins.hero : origins.agent
            let from = CGPoint(x: base.x, y: base.y + CGFloat(rand() * 8 - 4))
            let destY = Self.targetCenterY - 3 + CGFloat(rand() * 12 - 6)
            let speed = CGFloat((heavy ? 340 : 300) + rand() * 70)
            let flight = max(0.10, (destX - from.x) / speed)
            let gravity: CGFloat = (fromHero || shape == .meteor || shape == .confetti) ? 210 : 0
            let vy = ((destY - from.y) - 0.5 * gravity * flight * flight) / flight
            let tone = (heavy && i == 0) ? .amber : tones[barrageCounter % tones.count]
            let wavy = (shape == .helix || shape == .petal || shape == .ribbon)
            barrageBolts.append(BarrageBolt(
                x: from.x, y: from.y, vx: speed, vy: vy, gravity: gravity,
                targetX: destX, tone: tone, tailLength: heavy ? 5 : 4,
                thick: heavy || i % 2 == 0, delay: Double(i) * 0.035,
                shape: shape,
                waveAmp: wavy ? 3.2 : 0,
                waveFreq: wavy ? 14 : 0,
                phase: CGFloat(i) * 1.1
            ))
        }

        if withWave {
            spawnBarrageWave(primary: waveTone, accent: tones[barrageCounter % tones.count], duration: 0.30)
            if count >= 8 {
                spawnBarrageWave(primary: .cobalt, accent: .iris, duration: 0.38)
            }
        }
    }

    private mutating func spawnBarrageWave(primary: BarrageTone, accent: BarrageTone, duration: Double) {
        guard barrageWaves.count < 6 else { return }
        let origin = barrageOrigin().agent
        barrageWaves.append(BarrageWave(
            originX: max(origin.x + 4, Self.heroX + 26),
            targetX: Self.targetCenterX + 4,
            y: Self.targetCenterY - 2,
            age: 0,
            duration: duration,
            primary: primary,
            accent: accent
        ))
    }

    private mutating func emitBarrageImpactSparks(
        at pos: CGPoint,
        tone: BarrageTone,
        thick: Bool,
        shape: BarrageShape = .pixel
    ) {
        guard particles.count < 110 else { return }
        let spriteColor: SpriteRGBA? = {
            if case .sprite(let c) = tone { return c }
            return nil
        }()
        let useSuccess = {
            if case .success = tone { return true }
            return false
        }()
        let useCobalt = {
            if case .cobalt = tone { return true }
            return false
        }()
        let useIris = {
            if case .iris = tone { return true }
            return false
        }()
        let useAmber = {
            if case .amber = tone { return true }
            return false
        }()
        let sparkCount: Int = {
            switch shape {
            case .confetti, .meteor, .spear: return thick ? 4 : 2
            case .petal, .diamond, .matrix, .glitch, .ribbon: return thick ? 3 : 2
            default: return thick ? 3 : 1
            }
        }()
        for _ in 0..<sparkCount where particles.count < 110 {
            let (vx, vy, grav, life, sz): (CGFloat, CGFloat, CGFloat, Double, CGFloat) = {
                switch shape {
                case .petal:
                    return (-CGFloat(12 + rand() * 28), CGFloat(rand() * 24 - 18), 18, 0.34 + rand() * 0.20, 1.2)
                case .matrix:
                    return (CGFloat(rand() * 14 - 7), CGFloat(14 + rand() * 34), 70, 0.24 + rand() * 0.16, 1.0)
                case .diamond:
                    return (-CGFloat(32 + rand() * 48), CGFloat(rand() * 46 - 24), 40, 0.22 + rand() * 0.14, 1.4)
                case .ribbon:
                    return (-CGFloat(16 + rand() * 26), -CGFloat(10 + rand() * 26), 12, 0.30 + rand() * 0.18, 1.2)
                case .glitch:
                    return (CGFloat(rand() * 90 - 45), CGFloat(rand() * 26 - 13), 0, 0.12 + rand() * 0.10, 1.6)
                case .confetti:
                    return (-CGFloat(18 + rand() * 44), -CGFloat(22 + rand() * 34), 95, 0.28 + rand() * 0.18, 1.5)
                default:
                    return (-CGFloat(26 + rand() * 52), CGFloat(rand() * 54 - 34), 110, 0.16 + rand() * 0.14, thick ? 1.5 : 1.0)
                }
            }()
            particles.append(Particle(
                x: pos.x - 1,
                y: pos.y,
                vx: vx,
                vy: vy,
                gravity: grav,
                life: life,
                color: spriteColor,
                useSuccessToken: useSuccess,
                useAmberToken: useAmber,
                useCobaltToken: useCobalt,
                useIrisToken: useIris,
                size: sz,
                sway: shape == .petal ? 14 : 0
            ))
        }
    }

    mutating func spark(
        at p: CGPoint,
        color: SpriteRGBA?,
        useSuccessToken: Bool = false,
        speed: CGFloat = 30,
        up: CGFloat = 0,
        gravity: CGFloat = 60,
        life: Double = 0.4,
        size: CGFloat = 1,
        isBubble: Bool = false,
        sprite: String? = nil,
        sway: CGFloat = 0
    ) {
        let ang = rand() * .pi * 2
        let sp = Double(speed) * (0.5 + rand())
        particles.append(Particle(
            x: p.x,
            y: p.y,
            vx: CGFloat(cos(ang) * sp),
            vy: CGFloat(sin(ang) * sp) - up,
            gravity: gravity,
            life: life * (0.6 + rand() * 0.8),
            age: 0,
            color: color,
            useSuccessToken: useSuccessToken,
            size: size,
            isBubble: isBubble,
            sprite: sprite,
            sway: sway
        ))
        if particles.count > 120 {
            particles.removeFirst(particles.count - 120)
        }
    }

    mutating func burst(
        at p: CGPoint,
        count: Int,
        colors: [SpriteRGBA],
        speed: CGFloat = 30,
        up: CGFloat = 0,
        gravity: CGFloat = 60,
        life: Double = 0.4,
        size: CGFloat = 1,
        sprite: String? = nil,
        sway: CGFloat = 0
    ) {
        for k in 0..<count {
            let col = colors.isEmpty ? nil : colors[k % colors.count]
            spark(
                at: p,
                color: col,
                speed: speed,
                up: up,
                gravity: gravity,
                life: life,
                size: size,
                sprite: sprite,
                sway: sway
            )
        }
    }

    // MARK: - Projectile Interpolation

    static func projectilePosition(_ s: Projectile, atAge overrideAge: Double? = nil) -> CGPoint? {
        let age = overrideAge ?? s.age
        if age < 0 { return nil }
        var from = s.from
        var to = s.to
        var k = min(1.0, age / max(0.001, s.duration))
        var arc = s.arc

        if s.landed && overrideAge == nil {
            let wait = s.stay + s.hold
            if s.backDuration <= 0 || s.after <= wait {
                return CGPoint(x: round(to.x), y: round(to.y))
            }
            from = s.to
            to = s.from
            k = min(1.0, (s.after - wait) / max(0.001, s.backDuration))
            arc = s.backArc ?? s.arc
        }

        let eased = (s.accel && !s.landed) ? (k * k) : k
        let x = from.x + (to.x - from.x) * CGFloat(eased)
        let y = from.y + (to.y - from.y) * CGFloat(eased) + CGFloat(sin(.pi * k)) * arc
        return CGPoint(x: round(x), y: round(y))
    }
}
