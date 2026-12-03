import CoreGraphics
import Foundation

extension GameArenaScene {
    func weaponHome(for spec: GameWeaponSpec) -> CGPoint {
        let bob = spec.floatAmp > 0 ? round(sin(t * 3 + spec.phaseIndex) * Double(spec.floatAmp)) : 0
        return CGPoint(x: spec.home.x, y: spec.home.y + CGFloat(bob))
    }

    mutating func addShot(_ shot: Projectile) -> Int {
        var s = shot
        s.id = nextProjectileId
        nextProjectileId += 1
        shots.append(s)
        if s.payload != nil {
            lastLethalCandidateId = s.id
        }
        return s.id
    }

    mutating func launchMcpToolAttack(payload: ImpactPayload) {
        let from = CGPoint(x: Self.heroX + 16, y: 12)
        let to = CGPoint(x: Self.targetCenterX - 4, y: Self.targetCenterY - 6)
        _ = addShot(Projectile(
            id: 0, sprite: "shot:cell", from: from, to: to,
            duration: 0.24, age: 0, arc: -16, scale: 1,
            trailKind: .mcpSpark, impactAction: .mcpBurst, payload: payload
        ))
    }

    mutating func launchHeroFallbackAttack(big: Bool, payload: ImpactPayload) {
        lunge = big ? 0.22 : 0.14
        let from = CGPoint(x: Self.heroX + 16, y: Self.heroY + 9)
        let to = CGPoint(x: Self.targetCenterX - 4, y: Self.targetCenterY - 2)
        _ = addShot(Projectile(
            id: 0, sprite: "shot:prompt", from: from, to: to,
            duration: big ? 0.22 : 0.24, age: 0, arc: big ? -10 : -4, scale: big ? 2 : 1,
            ghost: true, impactAction: .heroBoltBurst, payload: payload
        ))
    }

    mutating func launchWeaponAttack(
        weaponId: String?,
        big: Bool,
        payload: ImpactPayload,
        now: Date
    ) {
        guard let atlas = GameSpriteAtlas.loadedIfReady,
              let wid = weaponId,
              let spec = GameSpriteAtlas.weaponSpecs[wid],
              atlas.isLoaded
        else {
            launchHeroFallbackAttack(big: big, payload: payload)
            return
        }

        // Play the unified tier-scaled choreography shared with the Weapon Tuning stage so the
        // Dynamic Island and right-hand rail show the exact upgraded attacks and finishers.
        if TuningVFX.styles[wid] != nil {
            launchTuningAttack(agentId: wid, big: big, payload: payload, now: now)
            return
        }

        let home = weaponHome(for: spec)
        let spriteSize = atlas.sprite(wid)?.size ?? CGSize(width: 16, height: 16)
        let sw = spriteSize.width
        let sh = spriteSize.height
        let tx = Self.targetCenterX
        let ty = Self.targetCenterY
        let ground = Self.groundY
        let pal = atlas.palette(wid)
        let yNudge: CGFloat = payload.kind == "double" ? -3 : 0

        switch spec.kind {
        case .clawd:
            if big {
                hidden = 1.05
                _ = addShot(Projectile(
                    id: 0, sprite: wid, from: home, to: CGPoint(x: tx - 14, y: ty - 14),
                    duration: 0.42, age: 0, arc: -24, scale: 2,
                    backDuration: 0.38, backArc: -10, impactAction: .clawdStomp, payload: payload
                ))
            } else {
                hop = 0.28
                for k in 0..<3 {
                    _ = addShot(Projectile(
                        id: 0, sprite: "shot:cube",
                        from: CGPoint(x: home.x + 14, y: home.y + 2 + yNudge),
                        to: CGPoint(x: tx - 2, y: ty - 3 + CGFloat(k)),
                        duration: 0.26, age: -(0.06 + Double(k) * 0.06), arc: -7 - CGFloat(k) * 2,
                        impactAction: .clawdCubeBurst, payload: k == 2 ? payload : nil
                    ))
                }
            }

        case .cloud:
            lunge = 0.15
            if big {
                for k in 0..<7 {
                    let col = CGFloat(k % 4) * 4
                    _ = addShot(Projectile(
                        id: 0, sprite: k % 2 == 1 ? "shot:under" : "shot:prompt",
                        from: CGPoint(x: tx - 8 + col, y: -8 - CGFloat(k) * 3),
                        to: CGPoint(x: tx - 6 + col, y: ty - 4),
                        duration: 0.26, age: -0.05 * Double(k),
                        impactAction: .codexGlyphBurst(variant: k % 2),
                        payload: k == 6 ? payload : nil
                    ))
                }
                effects.append(Effect(kind: .cloudOver(targetX: tx), age: 0, life: 0.9))
            } else {
                _ = addShot(Projectile(
                    id: 0, sprite: "shot:prompt",
                    from: CGPoint(x: home.x + sw - 2, y: home.y + 5 + yNudge),
                    to: CGPoint(x: tx - 4, y: ty - 4),
                    duration: 0.24, age: -0.05, ghost: true,
                    impactAction: .codexGlyphBurst(variant: 0), payload: nil
                ))
                _ = addShot(Projectile(
                    id: 0, sprite: "shot:under",
                    from: CGPoint(x: home.x + sw - 2, y: home.y + 9 + yNudge),
                    to: CGPoint(x: tx - 4, y: ty + 1),
                    duration: 0.24, age: -0.14, ghost: true,
                    impactAction: .codexGlyphBurst(variant: 1), payload: payload
                ))
            }

        case .lift:
            let hold = big ? 0.72 : 0.42
            let rainbowColors = ["R", "Y", "G", "b"].compactMap { pal[$0] }
            if !rainbowColors.isEmpty {
                effects.append(Effect(
                    kind: .rainbow(
                        x: home.x + sw, y: home.y + sh - 4,
                        targetX: tx, targetY: ty, colors: rainbowColors, big: big
                    ),
                    age: 0, life: 0.34
                ))
            }
            if big {
                hidden = 1.35
                _ = addShot(Projectile(
                    id: 0, sprite: wid, from: home, to: CGPoint(x: tx - 9, y: 0),
                    duration: 0.32, age: 0, backDuration: 0.32, hold: hold + 0.16
                ))
            }
            _ = addShot(Projectile(
                id: 0, sprite: nil, from: home, to: CGPoint(x: tx, y: ty),
                duration: 0.30, age: 0,
                impactAction: .antigravityLift(hold: hold, high: big ? 16 : 9, big: big),
                payload: payload
            ))

        case .whale:
            if big {
                hidden = 0.98
                _ = addShot(Projectile(
                    id: 0, sprite: wid, from: home, to: CGPoint(x: tx - 20, y: ty - 14),
                    duration: 0.36, age: 0, arc: 6, backDuration: 0.38,
                    trailKind: .whaleBubbles, impactAction: .whaleSplash(big: true), payload: payload
                ))
            } else {
                if let c5 = pal["5"], let c4 = pal["4"] {
                    effects.append(Effect(
                        kind: .spout(x: home.x + sw - 8, y: home.y + 1, light: c5, mid: c4),
                        age: 0, life: 0.28
                    ))
                }
                _ = addShot(Projectile(
                    id: 0, sprite: "shot:drop",
                    from: CGPoint(x: home.x + sw - 9, y: home.y - 6 + yNudge),
                    to: CGPoint(x: tx - 2, y: ty - 4),
                    duration: 0.36, age: -0.10, arc: -15,
                    trailKind: .waterDroplets, impactAction: .whaleSplash(big: false), payload: payload
                ))
            }

        case .shield:
            lunge = 0.18
            if big {
                _ = addShot(Projectile(
                    id: 0, sprite: wid,
                    from: CGPoint(x: tx - 6, y: -34), to: CGPoint(x: tx - 6, y: ty - 22),
                    duration: 0.30, age: -0.06, scale: 2, stay: 0.26,
                    impactAction: .shieldHit(big: true), payload: payload
                ))
            } else {
                if let c5 = pal["5"], let c3 = pal["3"], let co = pal["o"] {
                    for k in 0..<3 {
                        effects.append(Effect(
                            kind: .squareWave(
                                x: home.x + sw, y: home.y + sh / 2 + yNudge,
                                targetX: tx, light: c5, mid: c3, outline: co
                            ),
                            age: -(0.04 + Double(k) * 0.06), life: 0.32
                        ))
                    }
                }
                _ = addShot(Projectile(
                    id: 0, sprite: nil, from: .zero, to: CGPoint(x: tx, y: ty),
                    duration: 0.01, age: -0.34, impactAction: .shieldHit(big: false), payload: payload
                ))
            }

        case .drop:
            let delays: [Double] = big ? [0, 0.20, 0.40] : [0]
            lit = 0.25
            for (k, delay) in delays.enumerated() {
                let isLast = k == delays.count - 1
                let sc: CGFloat = (big && isLast) ? 2 : 1
                _ = addShot(Projectile(
                    id: 0, sprite: wid,
                    from: CGPoint(x: tx - (sw * sc) / 2 + 6, y: -sh * sc - 4),
                    to: CGPoint(x: tx - (sw * sc) / 2 + 6, y: ground - sh * sc),
                    duration: 0.28, age: -(0.08 + delay), scale: sc, stay: 0.20, accel: true,
                    impactAction: .piBlockDrop(big: big, isLast: isLast, scale: sc),
                    payload: isLast ? payload : nil
                ))
            }

        case .spinner:
            hidden = 0.72
            _ = addShot(Projectile(
                id: 0, sprite: wid, from: home, to: CGPoint(x: tx - 10, y: ty - 10),
                duration: 0.30, age: 0, arc: -11, scale: big ? 2 : 1,
                backDuration: 0.28, backArc: 8, spin: true,
                trailKind: .qwenSparks, impactAction: .qwenSlash(big: big), payload: payload
            ))

        case .honk:
            lunge = 0.12
            if big {
                hidden = 1.0
                _ = addShot(Projectile(
                    id: 0, sprite: wid, from: home, to: CGPoint(x: tx - 22, y: ty - 24),
                    duration: 0.36, age: 0, arc: 8, backDuration: 0.40, backArc: -6,
                    impactAction: .gooseFeathers(big: true, crit: payload.crit), payload: payload
                ))
            } else {
                let lightWave = pal["o"] ?? pal["W"] ?? pal.values.first ?? SpriteRGBA(r: 0, g: 0, b: 0, a: 0)
                let darkWave = pal["f"] ?? pal["1"] ?? lightWave
                for k in 0..<3 {
                    effects.append(Effect(
                        kind: .sound(
                            x: home.x + sw - 2, y: home.y + 5 + yNudge,
                            targetX: tx, targetY: ty, color: lightWave, color2: darkWave
                        ),
                        age: -Double(k) * 0.07, life: 0.36
                    ))
                }
                _ = addShot(Projectile(
                    id: 0, sprite: nil, from: .zero, to: CGPoint(x: tx, y: ty),
                    duration: 0.01, age: -0.34,
                    impactAction: .gooseFeathers(big: false, crit: payload.crit), payload: payload
                ))
            }

        case .laser:
            lit = big ? 0.68 : 0.36
            if let pl = pal["l"], let pg = pal["g"], let pc = pal["c"] {
                effects.append(Effect(
                    kind: .laser(
                        eye1: CGPoint(x: home.x + 6, y: home.y + 10),
                        eye2: CGPoint(x: home.x + 10, y: home.y + 10),
                        targetX: tx, targetY: ty,
                        outer: pl, glow: pg, core: pc, big: big
                    ),
                    age: -0.10, life: big ? 0.50 : 0.22
                ))
            }
            _ = addShot(Projectile(
                id: 0, sprite: nil, from: .zero, to: CGPoint(x: tx, y: ty),
                duration: 0.01, age: -0.14, impactAction: .clineBurst(big: big), payload: payload
            ))
        }
        _ = now
    }

    mutating func emitTrail(_ kind: TrailKind, at p: CGPoint) {
        guard let atlas = GameSpriteAtlas.loadedIfReady else { return }
        switch kind {
        case .none:
            break
        case .whaleBubbles:
            if rand() < 0.5, let c4 = atlas.palette("deepseek")["4"] {
                spark(at: CGPoint(x: p.x, y: p.y + 12), color: c4, speed: 6, gravity: -20, life: 0.5, isBubble: true)
            }
        case .waterDroplets:
            if rand() < 0.35, let c5 = atlas.palette("deepseek")["5"] {
                spark(at: CGPoint(x: p.x + 3, y: p.y + 3), color: c5, speed: 3, gravity: 30, life: 0.3)
            }
        case .qwenSparks:
            if let c3 = atlas.palette("qwen")["3"] {
                spark(at: CGPoint(x: p.x + 8, y: p.y + 8), color: c3, speed: 2, gravity: 0, life: 0.2)
            }
        case .mcpSpark:
            if rand() < 0.45 {
                spark(at: CGPoint(x: p.x + 2, y: p.y + 2), color: nil, useSuccessToken: true, speed: 8, gravity: 10, life: 0.22)
            }
        }
    }

    mutating func handleImpact(
        action: ImpactAction,
        payload: ImpactPayload?,
        at pos: CGPoint,
        now: Date
    ) {
        guard let atlas = GameSpriteAtlas.loadedIfReady else {
            if let payload {
                applyImpact(payload, now: now, still: false)
            }
            return
        }
        let tx = Self.targetCenterX
        let ty = Self.targetCenterY
        let ground = Self.groundY

        switch action {
        case .none:
            break

        case .clawdCubeBurst:
            let p = atlas.palette("claude-code")
            burst(
                at: CGPoint(x: pos.x + 2, y: pos.y + 2),
                count: 4, colors: ["3", "4", "2"].compactMap { p[$0] },
                speed: 30, gravity: 60, size: 2
            )

        case .clawdStomp:
            let p = atlas.palette("claude-code")
            if let c4 = p["4"] {
                effects.append(Effect(
                    kind: .ring(x: tx + 4, y: ground - 1, r0: 3, r1: 22, color: c4, sy: 0.35),
                    age: 0, life: 0.35
                ))
            }
            burst(
                at: CGPoint(x: tx + 4, y: ground - 2),
                count: 24, colors: ["3", "4", "2", "5"].compactMap { p[$0] },
                speed: 50, up: 30, gravity: 120, life: 0.6, size: 2
            )

        case .codexGlyphBurst(let variant):
            let p = atlas.palette("codex")
            let keys = variant == 0 ? ["W", "4", "2"] : ["W", "3", "d"]
            burst(
                at: CGPoint(x: pos.x + 2, y: pos.y + 2),
                count: 6, colors: keys.compactMap { p[$0] },
                speed: 30, gravity: 30
            )

        case .antigravityLift(let hold, let high, let big):
            if let existing = pendingLand?.payload {
                applyImpact(existing, now: now, still: false)
            }
            rise = hold
            riseMax = hold
            riseHigh = high
            pendingLand = PendingLand(big: big, weaponId: "antigravity", payload: payload)
            return

        case .whaleSplash(let big):
            let p = atlas.palette("deepseek")
            if let c4 = p["4"] {
                effects.append(Effect(
                    kind: .ring(
                        x: big ? tx + 6 : pos.x + 3, y: big ? ty : pos.y + 4,
                        r0: big ? 2 : 1, r1: big ? 20 : 9, color: c4, sy: big ? 0.7 : 0.6
                    ),
                    age: 0, life: big ? 0.35 : 0.3
                ))
            }
            burst(
                at: CGPoint(x: big ? tx + 6 : pos.x + 3, y: big ? ty - 4 : pos.y + 3),
                count: big ? 30 : 12,
                colors: (big ? ["4", "5", "L", "3"] : ["4", "5", "L"]).compactMap { p[$0] },
                speed: big ? 55 : 40, up: big ? 40 : 30,
                gravity: big ? 140 : 120, life: big ? 0.7 : 0.5
            )

        case .shieldHit(let big):
            let p = atlas.palette("opencode")
            if big, let c4 = p["4"], let co = p["o"] {
                effects.append(Effect(
                    kind: .square(x: tx + 6, y: ty, r0: 4, r1: 18, color: c4, shadow: co),
                    age: 0, life: 0.35
                ))
            }
            burst(
                at: CGPoint(x: big ? tx + 6 : tx, y: big ? ground - 2 : ty),
                count: big ? 22 : 8,
                colors: (big ? ["5", "3", "2"] : ["5", "3"]).compactMap { p[$0] },
                speed: big ? 50 : 34, up: big ? 30 : 0, gravity: big ? 120 : 40, size: 2
            )

        case .piBlockDrop(let big, let isLast, let sc):
            let p = atlas.palette("pi")
            burst(
                at: CGPoint(x: pos.x + 6 * sc, y: ground - 2),
                count: big ? 14 : 8, colors: ["3", "5", "2"].compactMap { p[$0] },
                speed: 30, up: 10, gravity: 80, sprite: "shot:cell"
            )
            shake = max(shake, 0.1)
            if big && isLast {
                effects.append(Effect(kind: .lineClear, age: 0, life: 0.3))
            }

        case .qwenSlash(let big):
            let p = atlas.palette("qwen")
            if let c5 = p["5"], let c3 = p["3"] {
                effects.append(Effect(
                    kind: .cut(x: tx + 4, y: ty - 2, color: c5, color2: c3, big: big),
                    age: 0, life: 0.16
                ))
            }
            burst(
                at: CGPoint(x: tx + 4, y: ty - 2),
                count: big ? 20 : 9, colors: ["4", "5", "2"].compactMap { p[$0] },
                speed: 40, gravity: 40
            )

        case .gooseFeathers(let big, let crit):
            let white = atlas.palette("goose")["W"]
            if big || crit {
                callouts.append(PixelCallout(
                    text: "HONK!", key: "game.arena.honk", x: tx - 38, y: big ? 8 : 10, color: white
                ))
            }
            burst(
                at: CGPoint(x: tx + 4, y: ty - (big ? 6 : 8)),
                count: big ? 10 : 4, colors: white.map { [$0] } ?? [],
                speed: big ? 14 : 10, up: big ? 8 : 6, gravity: 12,
                life: 1.1, sprite: "shot:feather", sway: 1.4
            )

        case .clineBurst(let big):
            let p = atlas.palette("cline")
            burst(
                at: CGPoint(x: tx, y: ty - 2),
                count: big ? 22 : 10, colors: ["g", "c", "5"].compactMap { p[$0] },
                speed: 34, gravity: 30
            )

        case .mcpBurst:
            for _ in 0..<8 {
                spark(at: CGPoint(x: tx, y: ty - 2), color: nil, useSuccessToken: true, speed: 34, up: 12, gravity: 55, life: 0.42)
            }

        case .heroBoltBurst:
            let p = atlas.palette("hero")
            burst(
                at: CGPoint(x: tx, y: ty - 2),
                count: 7, colors: ["G", "g", "D"].compactMap { p[$0] },
                speed: 32, gravity: 40
            )
        }

        if let payload {
            applyImpact(payload, now: now, still: false)
        }
    }

    mutating func finishAntigravityLand(_ land: PendingLand, now: Date) {
        guard let atlas = GameSpriteAtlas.loadedIfReady else {
            if let payload = land.payload {
                applyImpact(payload, now: now, still: false)
            }
            return
        }
        let p = atlas.palette("antigravity")
        let tx = Self.targetCenterX
        let ground = Self.groundY
        if let pb = p["B"] {
            effects.append(Effect(
                kind: .ring(x: tx + 7, y: ground - 1, r0: 2, r1: land.big ? 20 : 12, color: pb, sy: 0.35),
                age: 0, life: 0.3
            ))
        }
        burst(
            at: CGPoint(x: tx + 7, y: ground - 2),
            count: land.big ? 22 : 10,
            colors: ["R", "Y", "G", "b"].compactMap { p[$0] },
            speed: 40, up: 20, gravity: 90
        )
        if let payload = land.payload {
            applyImpact(payload, now: now, still: false)
        }
    }
}
