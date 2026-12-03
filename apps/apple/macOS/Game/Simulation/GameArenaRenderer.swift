import CoreGraphics
import Foundation
import PrismDesign
import SartoProtocol
import SwiftUI

/// Crisp pixel-art battle canvas renderer shared across Expedition window, Running Rail and Dynamic Island.
/// Batches bolts, shockwaves and particles into grouped `CGMutablePath`s to keep per-frame overhead minimal.
enum GameArenaRenderer {
    private static let pixelFont: [Character: [UInt8]] = {
        let raw: [Character: String] = [
            "0": "111101101101111", "1": "010110010010111", "2": "111001111100111",
            "3": "111001111001111", "4": "101101111001001", "5": "111100111001111",
            "6": "111100111101111", "7": "111001010010010", "8": "111101111101111",
            "9": "111101111001111", "S": "111100111001111", "H": "101101111101101",
            "I": "111010010010111", "P": "111101111100100", "T": "111010010010010",
            "C": "111100100100111", "L": "100100100100111", "E": "111100111100111",
            "A": "010101111101101", "R": "110101110101101", "/": "001001010100100",
            "!": "010010010000010", "O": "111101101101111", "N": "101111111101101",
            "K": "101110110101101", "X": "101101010101101", "M": "101111111101101",
            "B": "110101110101110", ".": "000000000000010",
            "+": "000010111010000", "-": "000000111000000", " ": "000000000000000",
        ]
        return raw.mapValues { $0.map { $0 == "1" ? 1 : 0 } }
    }()

    static func draw(
        context: inout GraphicsContext,
        size: CGSize,
        display: GameStore.Display,
        weaponHarness: String?,
        heroAvatar: GameHeroAvatar? = nil,
        arenaTheme: GameArenaThemeId = .classicTerminal,
        tokens: PrismTokens,
        l10n: PrismL10n,
        now: Date,
        still: Bool,
        compact: Bool
    ) {
        guard let atlas = GameSpriteAtlas.loadedIfReady else { return }
        let scene = display.scene
        let px: CGFloat = {
            if compact { return 1.0 }
            if size.width >= 620 && size.height >= 150 { return 3.0 }
            if size.width >= 420 { return 2.0 }
            return 1.0
        }()
        let virtualW = floor(size.width / px)
        let virtualH = floor(size.height / px)
        let groundY = virtualH - (compact ? 5 : 6)
        let originX = floor((virtualW - GameArenaScene.stageWidth) / 2)
        let originY = groundY - GameArenaScene.groundY

        let activeWeaponId = GameSpriteAtlas.canonicalHarness(weaponHarness) ?? scene.weaponId
        let activeSpec = activeWeaponId.flatMap { GameSpriteAtlas.weaponSpecs[$0] }

        // Pixel-art Arena Stage Theme backdrop & parallax environment (distinct from Weapon Tuning).
        drawArenaThemeBackdrop(
            arenaTheme,
            virtualW: virtualW,
            virtualH: virtualH,
            groundY: groundY,
            px: px,
            t: still ? 0 : scene.t,
            compact: compact,
            size: size,
            tokens: tokens,
            in: &context
        )

        // Subtle Ship it! full-arena color wash.
        if !still, let ult = scene.ult, ult.age < 1.4 {
            // One fade, not a flicker: a 5 Hz strobe over the whole arena is hard on the eyes.
            let washAlpha = 0.15 * max(0, 1 - ult.age / 1.4)
            let washColor: Color = {
                if activeWeaponId == "goose" {
                    return tokens.mutedForeground
                }
                if let wid = activeWeaponId,
                   let c = atlas.paletteColor(sprite: wid, role: "3") ?? atlas.paletteColor(sprite: wid, role: "g")
                {
                    return c.swiftUIColor
                }
                return tokens.prismAmber
            }()
            context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(washColor.opacity(washAlpha)))
        }

        let shakePx: CGFloat = (!still && scene.shake > 0)
            ? round(CGFloat(sin(scene.t * 90)) * (scene.shake > 0.2 ? 2 : 1))
            : 0
        let sx = originX + shakePx
        let sy = originY

        // Full-width ground baseline and themed scrolling floor dashes as hero advances right.
        let groundPtY = groundY * px
        drawArenaThemeGround(
            arenaTheme,
            virtualW: virtualW,
            groundY: groundY,
            px: px,
            t: still ? 0 : scene.t,
            size: size,
            tokens: tokens,
            in: &context
        )

        // Full-canvas prism sweep during Plan Clear finisher.
        if !still && scene.todoPlanFlash > 0 {
            let progress = max(0, min(1, 1.0 - scene.todoPlanFlash / 1.65))
            let washAlpha = max(0, (1.0 - progress) * 0.16)
            context.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .color(tokens.prismIris.opacity(washAlpha))
            )
            let bandX = CGFloat(progress) * (size.width + 60) - 30
            context.fill(
                Path(CGRect(x: bandX, y: 0, width: 22, height: size.height)),
                with: .color(tokens.prismAmber.opacity(washAlpha * 1.4))
            )
        }

        // Bottom-up energy conduit linking completed Todo cards below into the Hero & Wingman above.
        if !still && scene.todoConduit > 0 {
            let intensity = min(1.0, scene.todoConduit / 0.85)
            let beamCenterX = (sx + GameArenaScene.heroX + 10) * px
            let beamTopY = (sy + GameArenaScene.heroY - 4) * px
            let beamH = max(4, size.height - beamTopY)
            context.fill(
                Path(CGRect(x: beamCenterX - 9 * px, y: beamTopY, width: 18 * px, height: beamH)),
                with: .color(tokens.success.opacity(0.22 * intensity))
            )
            context.fill(
                Path(CGRect(x: beamCenterX - 4 * px, y: beamTopY, width: 8 * px, height: beamH)),
                with: .color(tokens.prismCobalt.opacity(0.36 * intensity))
            )
            context.fill(
                Path(CGRect(x: beamCenterX - 1.5 * px, y: beamTopY, width: 3 * px, height: beamH)),
                with: .color(tokens.foreground.opacity(0.45 * intensity))
            )
            // Glowing bottom-edge conduit anchor line
            context.fill(
                Path(CGRect(x: 0, y: size.height - 2 * px, width: size.width, height: 2 * px)),
                with: .color(tokens.prismAmber.opacity(0.65 * intensity))
            )
        }

        // Hero power-up aura pillar behind the hero when combat power jumps.
        if !still && scene.powerAura > 0 {
            let intensity = min(1.0, scene.powerAura / 0.85)
            let auraX = (sx + GameArenaScene.heroX - 3) * px
            let auraY = (sy + GameArenaScene.heroY - 6) * px
            context.fill(
                Path(CGRect(x: auraX, y: auraY, width: 22 * px, height: 28 * px)),
                with: .color(tokens.prismAmber.opacity(0.28 * intensity))
            )
            context.fill(
                Path(CGRect(x: auraX + 5 * px, y: auraY + 2 * px, width: 12 * px, height: 26 * px)),
                with: .color(tokens.foreground.opacity(0.20 * intensity))
            )
        }

        // Where the agent stands and which frame it shows, shared by its tuning aura and its sprite.
        let activeCast = still ? nil : scene.tuningCast
        let agentPose: (spec: GameWeaponSpec, home: CGPoint, key: String)? = activeSpec.map { spec in
            var home = still ? spec.home : scene.weaponHome(for: spec)
            if !still {
                if let cast = activeCast, cast.agentId == spec.id, !cast.isWinding, !cast.bodyLaunches, cast.progress < 0.25 {
                    home.x += round(CGFloat(sin(cast.progress * 4 * .pi) * 4))
                } else if scene.lunge > 0 {
                    home.x += 2
                }
                if scene.hop > 0 {
                    home.y -= round(CGFloat(sin((1 - scene.hop / 0.28) * .pi)) * 5)
                }
            }
            var key = spec.id
            if !still {
                if spec.kind == .clawd && Int(floor(scene.t * 4)) % 2 == 1 {
                    key = "claude-code:step"
                } else if spec.kind == .laser && (scene.lit > 0 || activeCast?.agentId == "cline") {
                    key = "cline:lit"
                } else if spec.kind == .spinner {
                    let frames = ["qwen", "qwen:30", "qwen:60", "qwen:90"]
                    let major = TuningVFX.major(ofTier: TuningVFX.clampedTier(scene.tuningTier))
                    let spinRate: Double = activeCast?.agentId == "qwen" ? 18 : 5 + Double(major) * 2
                    key = frames[Int(floor(scene.t * spinRate)) % 4]
                }
            }
            return (spec, home, key)
        }
        let agentShown = still || (scene.hidden <= 0 && activeCast?.bodyLaunches != true)
        let auraTime = still ? 0 : scene.t

        // Master proficiency floor emblem under the agent.
        if let pose = agentPose, scene.tuningMarks.master {
            let sprW = CGFloat(atlas.sprite(pose.key)?.width ?? atlas.sprite(pose.spec.id)?.width ?? 16)
            TuningStageRenderer.drawArenaEmblem(
                context: context,
                atlas: atlas,
                agentId: pose.spec.id,
                centerX: pose.home.x + sprW / 2,
                groundY: GameArenaScene.groundY,
                offset: CGPoint(x: sx * px, y: sy * px),
                px: px
            )
        }

        // The tuning tier's aura behind the hero and the agent, so both stay in front of it.
        if let pose = agentPose, agentShown, scene.tuningTier > 0 {
            TuningStageRenderer.drawArenaAura(
                context: context,
                atlas: atlas,
                agentId: pose.spec.id,
                tier: TuningVFX.clampedTier(scene.tuningTier),
                spriteKey: atlas.sprite(pose.key) != nil ? pose.key : pose.spec.id,
                topLeft: pose.home,
                groundY: GameArenaScene.groundY,
                offset: CGPoint(x: sx * px, y: sy * px),
                px: px,
                t: auraTime,
                crownMinTop: -Double(sy),
                layer: .behind
            )
        }

        // Hero sprite on the left.
        let heroBob: CGFloat = still ? 0 : round(CGFloat(sin(scene.t * 4)) * 0.6)
        let heroLunge: CGFloat = (!still && scene.lunge > 0) ? 2 : 0
        if let hero = atlas.heroSprite(for: heroAvatar) {
            drawSprite(
                hero,
                at: CGPoint(x: sx + GameArenaScene.heroX + heroLunge, y: sy + GameArenaScene.heroY + heroBob),
                pixelSize: px, scale: 1, in: &context
            )
        }

        // Falling pixel Todo airdrop parachute crates.
        if !still && !scene.fallingCrates.isEmpty {
            for crate in scene.fallingCrates {
                let cx = round(sx + crate.x) * px
                let cy = round(sy + crate.y) * px
                // Parachute canopy
                context.fill(
                    Path(CGRect(x: cx - 4 * px, y: cy - 6 * px, width: 8 * px, height: 2 * px)),
                    with: .color(tokens.foreground.opacity(0.92))
                )
                // Parachute lines
                context.fill(
                    Path(CGRect(x: cx - 3 * px, y: cy - 4 * px, width: px, height: 4 * px)),
                    with: .color(tokens.prismAmber.opacity(0.8))
                )
                context.fill(
                    Path(CGRect(x: cx + 2 * px, y: cy - 4 * px, width: px, height: 4 * px)),
                    with: .color(tokens.prismAmber.opacity(0.8))
                )
                // Golden pixel supply box with ribbon
                context.fill(
                    Path(CGRect(x: cx - 3 * px, y: cy, width: 6 * px, height: 5 * px)),
                    with: .color(crate.droppedCrate ? tokens.prismCoral : tokens.prismAmber)
                )
                context.fill(
                    Path(CGRect(x: cx - px * 0.5, y: cy, width: px, height: 5 * px)),
                    with: .color(tokens.foreground)
                )
                context.fill(
                    Path(CGRect(x: cx - 3 * px, y: cy + 2 * px, width: 6 * px, height: px)),
                    with: .color(tokens.foreground)
                )
            }
        }

        // Active Agent companion at home.
        if let pose = agentPose {
            let (spec, home, key) = pose
            if agentShown {
                if scene.tuningTier > 0 {
                    TuningStageRenderer.drawArenaAura(
                        context: context,
                        atlas: atlas,
                        agentId: spec.id,
                        tier: TuningVFX.clampedTier(scene.tuningTier),
                        spriteKey: atlas.sprite(key) != nil ? key : spec.id,
                        topLeft: home,
                        groundY: GameArenaScene.groundY,
                        offset: CGPoint(x: sx * px, y: sy * px),
                        px: px,
                        t: auraTime,
                        layer: .outline
                    )
                }

                if !still, let ult = scene.ult, ult.age < 0.6, Int(floor(ult.age * 16)) % 2 == 0,
                   let glow = atlas.sprite("\(key):glow") ?? atlas.sprite("\(spec.id):glow")
                {
                    for offset in [CGPoint(x: -1, y: 0), CGPoint(x: 1, y: 0), CGPoint(x: 0, y: -1), CGPoint(x: 0, y: 1)] {
                        drawSprite(
                            glow,
                            at: CGPoint(x: sx + home.x + offset.x, y: sy + home.y + offset.y),
                            pixelSize: px, scale: 1, in: &context
                        )
                    }
                }

                if let spr = atlas.sprite(key) ?? atlas.sprite(spec.id) {
                    let flicker = !still && spec.kind == .drop && scene.lit > 0 && Int(floor(scene.t * 20)) % 2 == 1
                    drawSprite(
                        spr,
                        at: CGPoint(x: sx + home.x, y: sy + home.y),
                        pixelSize: px, scale: 1, alpha: flicker ? 0.4 : 1.0, in: &context
                    )
                }

                if spec.kind == .lift {
                    let pal = atlas.palette("antigravity")
                    let rainbow = ["R", "Y", "G", "b"].compactMap { pal[$0] }
                    if !rainbow.isEmpty {
                        let phase = still ? 0 : Int(floor(scene.t * 6))
                        let jitter = still ? 0 : (Int(floor(scene.t * 8)) % 2)
                        for k in 0..<3 {
                            let c = rainbow[(k + phase) % rainbow.count].swiftUIColor.opacity(0.55 - Double(k) * 0.15)
                            let rect = CGRect(
                                x: (sx + home.x + 4 + CGFloat(k)) * px,
                                y: (sy + home.y + 20 + CGFloat(k * 2 + jitter)) * px,
                                width: CGFloat(11 - k * 2) * px,
                                height: px
                            )
                            context.fill(Path(rect), with: .color(c))
                        }
                    }
                }
            }
        }

        // Antigravity lift effect (from either legacy rise or unified tuning cast).
        var lift: CGFloat = 0
        if let cast = activeCast, !cast.isWinding, cast.agentId == "antigravity" {
            lift = max(lift, CGFloat(TuningStageRenderer.antigravityTargetLift(
                major: cast.major,
                big: cast.big,
                progress: cast.progress,
                arenaScale: 0.78
            )))
        }
        if !still && scene.rise > 0 && scene.riseMax > 0 {
            let k = 1.0 - scene.rise / scene.riseMax
            let factor = k < 0.75 ? min(1.0, k / 0.35) : max(0.0, 1.0 - (k - 0.75) / 0.25)
            lift = round(scene.riseHigh * CGFloat(factor))
            if k < 0.75 {
                let pal = atlas.palette("antigravity")
                let rainbow = ["R", "Y", "G", "b"].compactMap { pal[$0] }
                if !rainbow.isEmpty {
                    let c = rainbow[Int(floor(scene.t * 12)) % rainbow.count].swiftUIColor
                    let path = CGMutablePath()
                    var x = Int(GameArenaScene.targetCenterX) - 1
                    while x < Int(GameArenaScene.targetCenterX) + 18 {
                        let shimmerY = GameArenaScene.groundY - 2 - CGFloat((x + Int(floor(scene.t * 20))) % 4)
                        path.addRect(CGRect(x: (sx + CGFloat(x)) * px, y: (sy + shimmerY) * px, width: px, height: px))
                        x += 3
                    }
                    context.fill(Path(path), with: .color(c))
                }
            }
        }

        // Target (monster / elite / boss).
        let targetAnchorPtX = (sx + GameArenaScene.targetCenterX + 7) * px
        let currentTarget = (still || scene.dead <= 0) ? scene.target : nil
        let isCurrentBoss = currentTarget.map {
            GameSpriteAtlas.enemySpec(for: $0.name)?.isBoss == true
        } ?? false
        if let target = currentTarget {
            let spec = GameSpriteAtlas.enemySpec(for: target.name)
            let isBoss = spec?.isBoss ?? false
            let targetScale: CGFloat = isBoss ? 1.0 : (target.elite ? 1.15 : 1.0)
            let knockDx: CGFloat = (!still && scene.knock > 0) ? 2 : 0
            let isHovering = (spec?.hoverY ?? 0) > 0
            let bobAmp = spec?.bobAmp ?? 0.6
            let bob: CGFloat = still ? 0 : round(CGFloat(sin(scene.t * (isHovering ? 4.2 : 3.2))) * bobAmp)
            let baseHover: CGFloat = {
                guard let h = spec?.hoverY, h > 0 else { return 0 }
                return target.elite ? min(h, 2) : h
            }()

            if let enemy = atlas.enemySprite(
                for: target.name,
                flash: !still && scene.flash > 0,
                animated: !still,
                time: scene.t
            ) {
                let drawW = CGFloat(enemy.width) * targetScale
                let drawH = CGFloat(enemy.height) * targetScale
                let baseX = min(
                    GameArenaScene.stageWidth - 2 - drawW,
                    GameArenaScene.dummyX + 9.5 - drawW / 2
                ) + knockDx
                let baseY = GameArenaScene.groundY - drawH - baseHover + bob - lift

                drawSprite(enemy, at: CGPoint(x: sx + baseX, y: sy + baseY), pixelSize: px, scale: targetScale, in: &context)

                if isBoss || target.elite {
                    drawCrown(
                        centeredAtX: sx + baseX + drawW / 2,
                        bottomY: sy + baseY - 1,
                        pixelSize: px,
                        color: isBoss ? tokens.danger : tokens.prismAmber,
                        in: &context
                    )
                }
            }
        }

        // Active FX, batched shockwaves, batched bolts, projectiles, batched particles, and callouts.
        if !still {
            for fx in scene.effects where fx.age >= 0 {
                drawEffect(fx, sx: sx, sy: sy, virtualW: virtualW, px: px, atlas: atlas, tokens: tokens, in: &context)
            }
            drawOrbitalBeams(scene.orbitalBeams, sx: sx, sy: sy, groundY: groundY, px: px, tokens: tokens, in: &context)
            drawBarrageWaves(scene.barrageWaves, sx: sx, sy: sy, px: px, tokens: tokens, in: &context)
            drawBarrageBolts(scene.barrageBolts, sx: sx, sy: sy, px: px, tokens: tokens, in: &context)

            for shot in scene.shots {
                guard let pos = GameArenaScene.projectilePosition(shot), let sprKey = shot.sprite else { continue }
                var key = sprKey
                if shot.spin {
                    let frames = ["qwen", "qwen:30", "qwen:60", "qwen:90"]
                    key = frames[Int(floor((shot.age + shot.after) * 22)) % 4]
                } else if key == "claude-code" && Int(floor(scene.t * 8)) % 2 == 1 {
                    key = "claude-code:step"
                }
                guard let img = atlas.sprite(key) ?? atlas.sprite(sprKey) else { continue }

                if shot.ghost && !shot.landed {
                    for (lag, alpha) in [(0.18, 0.4), (0.34, 0.2)] {
                        let kk = max(0, shot.age / max(0.001, shot.duration) - lag)
                        let gx = round(shot.from.x + (shot.to.x - shot.from.x) * CGFloat(kk))
                        let gy = round(shot.from.y + (shot.to.y - shot.from.y) * CGFloat(kk))
                        drawSprite(img, at: CGPoint(x: sx + gx, y: sy + gy), pixelSize: px, scale: shot.scale, alpha: alpha, in: &context)
                    }
                }
                drawSprite(img, at: CGPoint(x: sx + pos.x, y: sy + pos.y), pixelSize: px, scale: shot.scale, in: &context)
            }

            drawParticles(scene.particles, sx: sx, sy: sy, px: px, atlas: atlas, tokens: tokens, in: &context)

            if let cast = activeCast {
                let castSpec = GameSpriteAtlas.weaponSpecs[cast.agentId]
                let castHome: CGPoint = {
                    if let pose = agentPose, pose.spec.id == cast.agentId { return pose.home }
                    if let spec = castSpec { return scene.weaponHome(for: spec) }
                    return CGPoint(x: 28, y: 20)
                }()
                let castKey: String = {
                    if let pose = agentPose, pose.spec.id == cast.agentId { return pose.key }
                    return cast.agentId
                }()
                let castSprite = atlas.sprite(castKey) ?? atlas.sprite(cast.agentId)
                let agentCenter = CGPoint(
                    x: castHome.x + CGFloat(castSprite?.width ?? 16) / 2,
                    y: castHome.y + CGFloat(castSprite?.height ?? 16) / 2
                )
                TuningStageRenderer.drawArenaAttack(
                    context: context,
                    atlas: atlas,
                    cast: cast,
                    spriteKey: castKey,
                    agentCenter: agentCenter,
                    targetCenter: CGPoint(x: GameArenaScene.targetCenterX + 4, y: GameArenaScene.targetCenterY),
                    groundY: GameArenaScene.groundY,
                    stageWidth: GameArenaScene.stageWidth,
                    offset: CGPoint(x: sx * px, y: sy * px),
                    px: px,
                    t: scene.t
                )
            }
            if !scene.tuningParticles.isEmpty, let particleAgent = activeCast?.agentId ?? activeWeaponId {
                TuningStageRenderer.drawArenaParticles(
                    context: context,
                    atlas: atlas,
                    agentId: particleAgent,
                    particles: scene.tuningParticles,
                    offset: CGPoint(x: sx * px, y: sy * px),
                    px: px
                )
            }

            let edgeColor = (atlas.palette("dummy")["o"]?.swiftUIColor) ?? tokens.background
            for callout in scene.callouts {
                let alpha = callout.age > 0.6 ? max(0, (callout.life - callout.age) / 0.3) : 1.0
                let baseFill: Color = callout.useAmberToken
                    ? tokens.prismAmber
                    : (callout.color?.swiftUIColor ?? tokens.foreground)
                let text = callout.key.flatMap { l10n.lookup($0) } ?? callout.text
                let origin = CGPoint(x: sx + callout.x, y: sy + callout.y - round(CGFloat(callout.age * 14)))
                if text.uppercased().allSatisfy({ pixelFont[$0] != nil }) {
                    drawPixelText(
                        text,
                        at: origin,
                        pixelSize: max(1.0, px),
                        fill: baseFill.opacity(alpha),
                        edge: edgeColor.opacity(alpha),
                        in: &context
                    )
                } else {
                    drawCalloutText(
                        text,
                        at: CGPoint(x: origin.x * px, y: origin.y * px),
                        size: max(9, 7 * px),
                        fill: baseFill.opacity(alpha),
                        edge: edgeColor.opacity(alpha),
                        in: &context
                    )
                }
            }
        }

        // Damage popups (clamped below compact top HUD bar so Boss popups never collide with HP/name).
        let popupBaseOffset: CGFloat = compact ? (isCurrentBoss ? 24 : 20) : (isCurrentBoss ? 60 : 42)
        for (i, popup) in scene.popups.enumerated() {
            let age = now.timeIntervalSince(popup.born)
            let risePt = still ? 0 : CGFloat(age) * (compact ? 14 : 26)
            let x = min(size.width - 28, max(28, targetAnchorPtX - (compact ? 14 : 22) + CGFloat((i * 13) % 30)))
            let minY: CGFloat = compact ? 22 : 16
            let y = max(minY, groundPtY - popupBaseOffset - risePt)
            var popupCtx = context
            popupCtx.opacity = max(0, 1 - age / 0.9)
            let color: Color = {
                switch popup.label {
                case .tool: return tokens.success
                case .miss: return tokens.mutedForeground
                case .damage: return popup.crit ? tokens.prismAmber : tokens.foreground
                }
            }()
            popupCtx.draw(
                Text(popupText(popup.label, l10n: l10n))
                    .font(.system(
                        size: (popup.big ? 13.5 : popup.crit ? 11.5 : 10) * (compact ? 0.95 : 1.15),
                        weight: .bold,
                        design: .monospaced
                    ))
                    .foregroundStyle(color),
                at: CGPoint(x: x, y: y)
            )
        }

        // Target HP bar & localized name.
        if let target = currentTarget {
            let barW: CGFloat = compact ? 76 : 148
            let barH: CGFloat = compact ? 3.5 : 5
            let bar = CGRect(x: size.width - barW - (compact ? 8 : 12), y: compact ? 5 : 10, width: barW, height: barH)
            context.fill(Path(roundedRect: bar, cornerRadius: 2), with: .color(tokens.border))
            let share = max(0, min(1, CGFloat(target.hp) / CGFloat(max(1, target.maxHp))))
            context.fill(
                Path(roundedRect: CGRect(x: bar.minX, y: bar.minY, width: bar.width * share, height: bar.height), cornerRadius: 2),
                with: .color(tokens.danger)
            )
            let monsterName = l10n.lookup("game.monster.\(target.name)") ?? target.name
            let hpLabel = "\(GameFormatting.formatCompact(target.hp))/\(GameFormatting.formatCompact(target.maxHp))"
            context.draw(
                Text(compact ? monsterName : "\(monsterName)  \(hpLabel)")
                    .font(.system(size: compact ? 9 : 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(tokens.secondaryForeground),
                at: CGPoint(x: bar.maxX, y: bar.maxY + (compact ? 8 : 11)),
                anchor: .trailing
            )
        }

        // Ultimate / adept callout / phase / stageClear banner.
        if !still, let ult = scene.ult, (scene.tuningCallout == nil || ult.age < 0.65) {
            let k = min(1.0, ult.age / 0.18)
            let label = ult.perfect ? "SHIP IT! X1.5" : "SHIP IT!"
            let fontPx: CGFloat = compact ? 1.5 : 2.0
            let w = CGFloat(label.count * 4 - 1)
            let startX = round((size.width / fontPx - w) / 2)
            let startY = round(-6 + 10 * CGFloat(k))
            let fill: Color = {
                if activeWeaponId == "goose" {
                    return (atlas.palette("goose")["W"]?.swiftUIColor) ?? tokens.prismAmber
                }
                if let wid = activeWeaponId, let c4 = atlas.paletteColor(sprite: wid, role: "4") {
                    return c4.swiftUIColor
                }
                return tokens.prismAmber
            }()
            let edge = (atlas.palette("dummy")["o"]?.swiftUIColor) ?? tokens.background
            drawPixelText(label, at: CGPoint(x: startX, y: startY), pixelSize: fontPx, fill: fill, edge: edge, in: &context)
        } else if !still, let callout = scene.tuningCallout, let wid = activeCast?.agentId ?? activeWeaponId {
            TuningStageRenderer.drawArenaCallout(
                context: context,
                atlas: atlas,
                agentId: wid,
                callout: callout,
                stageWidth: GameArenaScene.stageWidth,
                offset: CGPoint(x: sx * px, y: sy * px),
                px: px,
                tokens: tokens
            )
        } else if let banner = scene.banner {
            context.draw(
                Text(bannerText(banner.kind, l10n: l10n))
                    .font(.system(size: compact ? 10.5 : 13, weight: .bold))
                    .foregroundStyle(tokens.prismAmber),
                at: CGPoint(x: size.width / 2, y: compact ? 11 : 17)
            )
        }

        // Top-left kills counter (compact strip only; full OLED viewport renders stage & kills in its top HUD chip).
        if compact {
            context.draw(
                Text(l10n.tr("game.strip.kills", "\(scene.kills)"))
                    .font(.system(size: 9, design: .monospaced))
                    .foregroundStyle(tokens.mutedForeground),
                at: CGPoint(x: 8, y: 9),
                anchor: .leading
            )
        }
    }

    // MARK: - Batched Primitive Draws

    private static func drawOrbitalBeams(
        _ beams: [GameArenaScene.OrbitalBeam],
        sx: CGFloat,
        sy: CGFloat,
        groundY: CGFloat,
        px: CGFloat,
        tokens: PrismTokens,
        in context: inout GraphicsContext
    ) {
        guard !beams.isEmpty else { return }
        for beam in beams where beam.delay <= 0 {
            let p = min(1.0, max(0.0, beam.age / max(0.01, beam.duration)))
            let alpha = p < 0.2 ? (p / 0.2) : max(0, (1.0 - p) / 0.8)
            let cx = round(sx + beam.x) * px
            let curW = max(1, beam.width * CGFloat(p < 0.25 ? 1.0 : (1.15 - p * 0.7))) * px
            let bottomPt = groundY * px
            let toneColor = resolveBarrageTone(beam.tone, tokens: tokens)
            // Outer glow column
            context.fill(
                Path(CGRect(x: cx - curW * 0.9, y: 0, width: curW * 1.8, height: bottomPt)),
                with: .color(toneColor.opacity(alpha * 0.34))
            )
            // Solid energy shaft
            context.fill(
                Path(CGRect(x: cx - curW * 0.45, y: 0, width: curW * 0.9, height: bottomPt)),
                with: .color(toneColor.opacity(alpha * 0.85))
            )
            // White-hot pixel core
            context.fill(
                Path(CGRect(x: cx - px * 0.5, y: 0, width: px, height: bottomPt)),
                with: .color(tokens.foreground.opacity(alpha * 0.92))
            )
            // Ground impact flare
            let splashW = curW * CGFloat(1.6 + p * 2.2)
            context.fill(
                Path(CGRect(x: cx - splashW * 0.5, y: bottomPt - 2.5 * px, width: splashW, height: 3 * px)),
                with: .color(toneColor.opacity(alpha * 0.75))
            )
        }
    }

    private static func drawBarrageWaves(
        _ waves: [GameArenaScene.BarrageWave],
        sx: CGFloat,
        sy: CGFloat,
        px: CGFloat,
        tokens: PrismTokens,
        in context: inout GraphicsContext
    ) {
        for wave in waves {
            let p = CGFloat(min(1.0, max(0.0, wave.age / max(0.01, wave.duration))))
            let fade = Double(1.0 - p) * 0.92
            let arcHalfH: CGFloat = 5.0 + p * 8.0
            let arcDepth: CGFloat = arcHalfH * 0.44
            let frontX = wave.originX + p * (wave.targetX - wave.originX)
            let primaryPath = CGMutablePath()
            let accentPath = CGMutablePath()
            let side = 1.5 * px
            var dy = -arcHalfH
            while dy <= arcHalfH {
                let u = dy / max(1, arcHalfH)
                let wx = round(frontX - arcDepth * u * u)
                let wy = round(wave.y + dy)
                if wx >= GameArenaScene.heroX + 18 && wx <= GameArenaScene.targetCenterX + 8 && wy >= 1 && wy < GameArenaScene.groundY {
                    primaryPath.addRect(CGRect(x: (sx + wx) * px, y: (sy + wy) * px, width: side, height: side))
                    if abs(u) < 0.55 {
                        accentPath.addRect(CGRect(x: (sx + wx - 1.5) * px, y: (sy + wy) * px, width: side, height: side))
                    }
                }
                dy += 1.5
            }
            if !primaryPath.isEmpty {
                context.fill(Path(primaryPath), with: .color(resolveBarrageTone(wave.primary, tokens: tokens).opacity(fade)))
            }
            if !accentPath.isEmpty {
                context.fill(Path(accentPath), with: .color(resolveBarrageTone(wave.accent, tokens: tokens).opacity(fade * 0.65)))
            }
        }
    }

    private struct BoltBucketKey: Hashable {
        let tone: GameArenaScene.BarrageTone
        let seg: Int
    }

    private static func drawBarrageBolts(
        _ bolts: [GameArenaScene.BarrageBolt],
        sx: CGFloat,
        sy: CGFloat,
        px: CGFloat,
        tokens: PrismTokens,
        in context: inout GraphicsContext
    ) {
        guard !bolts.isEmpty else { return }
        var buckets: [BoltBucketKey: CGMutablePath] = [:]
        var glitchCyanPath: CGMutablePath?
        var glitchCoralPath: CGMutablePath?
        var whiteCorePath: CGMutablePath?

        func addRect(_ tone: GameArenaScene.BarrageTone, seg: Int, rect: CGRect) {
            let key = BoltBucketKey(tone: tone, seg: seg)
            let path = buckets[key] ?? {
                let p = CGMutablePath()
                buckets[key] = p
                return p
            }()
            path.addRect(rect)
        }

        for bolt in bolts where bolt.delay <= 0 {
            let speedMag = max(1, hypot(bolt.vx, bolt.vy))
            let ux = bolt.vx / speedMag
            let uy = bolt.vy / speedMag

            switch bolt.shape {
            case .zigzag:
                let side = 1.5 * px
                for seg in 0..<bolt.tailLength {
                    let jitter: CGFloat = (seg % 2 == 0) ? -1.4 : 1.4
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.4)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.4 + (seg == 0 ? 0 : jitter))
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    addRect(bolt.tone, seg: seg, rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: side, height: side))
                    if seg == 0 {
                        let p = whiteCorePath ?? { let m = CGMutablePath(); whiteCorePath = m; return m }()
                        p.addRect(CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: px, height: px))
                    }
                }
            case .diamond:
                let bx0 = round(bolt.x)
                let by0 = round(bolt.y)
                if bx0 >= GameArenaScene.heroX + 12, bx0 <= GameArenaScene.targetCenterX + 4,
                   by0 >= 2, by0 < GameArenaScene.groundY - 1
                {
                    // Crisp 3x3 pixel diamond head
                    addRect(bolt.tone, seg: 0, rect: CGRect(x: (sx + bx0) * px, y: (sy + by0 - 1) * px, width: px, height: 3 * px))
                    addRect(bolt.tone, seg: 0, rect: CGRect(x: (sx + bx0 - 1) * px, y: (sy + by0) * px, width: 3 * px, height: px))
                    let p = whiteCorePath ?? { let m = CGMutablePath(); whiteCorePath = m; return m }()
                    p.addRect(CGRect(x: (sx + bx0) * px, y: (sy + by0) * px, width: px, height: px))
                }
                for seg in 1..<bolt.tailLength {
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.3)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.3)
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    addRect(bolt.tone, seg: seg, rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: px, height: px))
                }
            case .petal:
                let bx0 = round(bolt.x)
                let by0 = round(bolt.y)
                if bx0 >= GameArenaScene.heroX + 12, bx0 <= GameArenaScene.targetCenterX + 4,
                   by0 >= 2, by0 < GameArenaScene.groundY - 1
                {
                    let flip = Int(floor(bolt.age * 10)) % 2 == 0
                    addRect(bolt.tone, seg: 0, rect: CGRect(x: (sx + bx0) * px, y: (sy + by0) * px, width: 2 * px, height: px))
                    addRect(bolt.tone, seg: 0, rect: CGRect(x: (sx + bx0 + (flip ? 1 : 0)) * px, y: (sy + by0 + (flip ? -1 : 1)) * px, width: px, height: px))
                }
                for seg in 1..<bolt.tailLength {
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.5)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.5)
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    addRect(bolt.tone, seg: min(3, seg + 1), rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: px, height: px))
                }
            case .matrix:
                for seg in 0..<bolt.tailLength {
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.4)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.4)
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY - 1
                    else { continue }
                    let h: CGFloat = (seg == 0 || seg % 2 == 0) ? 2.0 * px : 1.0 * px
                    addRect(bolt.tone, seg: seg, rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: px, height: h))
                }
            case .spear:
                for seg in 0..<bolt.tailLength {
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.0)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.0)
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    let w: CGFloat = (seg == 0 ? 3.0 : 2.0) * px
                    let h: CGFloat = (seg == 0 ? 1.5 : 1.1) * px
                    addRect(bolt.tone, seg: seg, rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: w, height: h))
                    if seg == 0 {
                        let p = whiteCorePath ?? { let m = CGMutablePath(); whiteCorePath = m; return m }()
                        p.addRect(CGRect(x: (sx + bx + 1) * px, y: (sy + by) * px, width: 1.5 * px, height: px))
                    }
                }
            case .ribbon:
                for seg in 0..<bolt.tailLength {
                    let waveDy = round(sin(CGFloat(bolt.age) * 13 + bolt.phase - CGFloat(seg) * 0.7) * 1.6)
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.0)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.0 + waveDy)
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    let h: CGFloat = (seg < 2 ? 2.0 : 1.4) * px
                    addRect(bolt.tone, seg: min(3, seg), rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: 2.0 * px, height: h))
                }
            case .glitch:
                let bx0 = round(bolt.x)
                let by0 = round(bolt.y)
                if bx0 >= GameArenaScene.heroX + 12, bx0 <= GameArenaScene.targetCenterX + 4,
                   by0 >= 1, by0 < GameArenaScene.groundY
                {
                    let cPath = glitchCyanPath ?? { let m = CGMutablePath(); glitchCyanPath = m; return m }()
                    let rPath = glitchCoralPath ?? { let m = CGMutablePath(); glitchCoralPath = m; return m }()
                    let wPath = whiteCorePath ?? { let m = CGMutablePath(); whiteCorePath = m; return m }()
                    cPath.addRect(CGRect(x: (sx + bx0 - 2) * px, y: (sy + by0 - 0.5) * px, width: 2.2 * px, height: 1.3 * px))
                    rPath.addRect(CGRect(x: (sx + bx0 + 2) * px, y: (sy + by0 + 0.5) * px, width: 2.2 * px, height: 1.3 * px))
                    wPath.addRect(CGRect(x: (sx + bx0) * px, y: (sy + by0) * px, width: 2.0 * px, height: 1.3 * px))
                }
                for seg in 1..<bolt.tailLength {
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.6)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.6 + (seg % 2 == 0 ? 1 : -1))
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    addRect(bolt.tone, seg: seg, rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: 2.2 * px, height: px))
                }
            case .helix:
                for seg in 0..<bolt.tailLength {
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.1)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.1)
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    let side: CGFloat = (seg == 0 ? 2.0 : 1.35) * px
                    addRect(bolt.tone, seg: seg, rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: side, height: side))
                    if seg == 0 {
                        let echoY = by + (sin(CGFloat(bolt.age) * 19 + bolt.phase) >= 0 ? -2 : 2)
                        addRect(.coral, seg: 2, rect: CGRect(x: (sx + bx - 1) * px, y: (sy + echoY) * px, width: px, height: px))
                    }
                }
            case .meteor, .beam, .confetti, .pixel:
                let side: CGFloat = {
                    switch bolt.shape {
                    case .meteor: return 2.1 * px
                    case .beam: return 1.85 * px
                    default: return (bolt.thick ? 1.75 : 1.35) * px
                    }
                }()
                for seg in 0..<bolt.tailLength {
                    let bx = round(bolt.x - ux * CGFloat(seg) * 2.1)
                    let by = round(bolt.y - uy * CGFloat(seg) * 2.1)
                    guard bx >= GameArenaScene.heroX + 12, bx <= GameArenaScene.targetCenterX + 4,
                          by >= 1, by < GameArenaScene.groundY
                    else { continue }
                    let w: CGFloat = (bolt.shape == .beam) ? side * 1.5 : side
                    addRect(bolt.tone, seg: seg, rect: CGRect(x: (sx + bx) * px, y: (sy + by) * px, width: w, height: side))
                }
            }
        }
        for (key, path) in buckets {
            let alpha = max(0.22, 1.0 - Double(key.seg) * 0.22)
            context.fill(Path(path), with: .color(resolveBarrageTone(key.tone, tokens: tokens).opacity(alpha)))
        }
        if let cPath = glitchCyanPath {
            context.fill(Path(cPath), with: .color(tokens.prismCobalt.opacity(0.85)))
        }
        if let rPath = glitchCoralPath {
            context.fill(Path(rPath), with: .color(tokens.danger.opacity(0.85)))
        }
        if let wPath = whiteCorePath {
            context.fill(Path(wPath), with: .color(tokens.foreground.opacity(0.92)))
        }
    }

    // MARK: - Arena Stage Themes (6 Pixel-Art Worlds)

    private static func drawArenaThemeBackdrop(
        _ theme: GameArenaThemeId,
        virtualW: CGFloat,
        virtualH: CGFloat,
        groundY: CGFloat,
        px: CGFloat,
        t: Double,
        compact: Bool,
        size: CGSize,
        tokens: PrismTokens,
        in context: inout GraphicsContext
    ) {
        switch theme {
        case .classicTerminal:
            return
        case .neonArcade:
            // Subtle twilight gradient wash + parallax skyline silhouettes & glowing pixel windows
            context.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .linearGradient(
                    Gradient(colors: [tokens.prismIris.opacity(0.11), tokens.prismCobalt.opacity(0.05), .clear]),
                    startPoint: .zero,
                    endPoint: CGPoint(x: 0, y: size.height)
                )
            )
            let bldgPath = CGMutablePath()
            let winCobalt = CGMutablePath()
            let winAmber = CGMutablePath()
            let scroll = Int(floor(t * 2.5)) % 48
            let heights: [Int] = [14, 22, 10, 19, 13, 25, 11, 17]
            var bx = -scroll
            var idx = 0
            while CGFloat(bx) < virtualW + 16 {
                let h = CGFloat(compact ? max(6, heights[idx % heights.count] / 2) : heights[idx % heights.count])
                let w: CGFloat = 10
                let topY = groundY - h
                bldgPath.addRect(CGRect(x: CGFloat(bx) * px, y: topY * px, width: w * px, height: h * px))
                if !compact {
                    var wy = topY + 2
                    while wy < groundY - 3 {
                        for wxOff in [2, 6] {
                            let target = ((idx + Int(wy) + wxOff) % 3 == 0) ? winAmber : winCobalt
                            target.addRect(CGRect(x: (CGFloat(bx + wxOff)) * px, y: wy * px, width: px, height: px))
                        }
                        wy += 3
                    }
                }
                bx += 12
                idx += 1
            }
            context.fill(Path(bldgPath), with: .color(tokens.prismCobalt.opacity(0.10)))
            if !compact {
                context.fill(Path(winCobalt), with: .color(tokens.prismCobalt.opacity(0.32)))
                context.fill(Path(winAmber), with: .color(tokens.prismAmber.opacity(0.30)))
            }
        case .cyberMatrix:
            context.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .color(tokens.success.opacity(0.05))
            )
            let brightPath = CGMutablePath()
            let dimPath = CGMutablePath()
            let stepX: Int = compact ? 14 : 9
            var col = 4
            var seed = 1
            while CGFloat(col) < virtualW - 2 {
                let speed = 5.0 + Double((seed * 7) % 9)
                let span = max(12.0, Double(groundY - 2))
                let headY = floor((t * speed + Double((seed * 17) % 31)).truncatingRemainder(dividingBy: span))
                brightPath.addRect(CGRect(x: CGFloat(col) * px, y: CGFloat(headY) * px, width: px, height: px))
                for tail in 1...(compact ? 2 : 4) {
                    let ty = headY - Double(tail * 2)
                    if ty >= 1 {
                        dimPath.addRect(CGRect(x: CGFloat(col) * px, y: CGFloat(ty) * px, width: px, height: px))
                    }
                }
                col += stepX
                seed += 1
            }
            context.fill(Path(dimPath), with: .color(tokens.success.opacity(0.16)))
            context.fill(Path(brightPath), with: .color(tokens.success.opacity(0.40)))
        case .starlightObservatory:
            context.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .linearGradient(
                    Gradient(colors: [tokens.prismCobalt.opacity(0.11), tokens.prismIris.opacity(0.07), .clear]),
                    startPoint: .zero,
                    endPoint: CGPoint(x: 0, y: size.height)
                )
            )
            let starDim = CGMutablePath()
            let starBright = CGMutablePath()
            let starCount = compact ? 14 : 28
            for i in 0..<starCount {
                let rawX = Double((i * 37 + 11) % max(20, Int(virtualW))) - t * (i % 2 == 0 ? 1.8 : 0.9)
                let x = floor(((rawX.truncatingRemainder(dividingBy: Double(max(20, virtualW)))) + Double(max(20, virtualW))).truncatingRemainder(dividingBy: Double(max(20, virtualW))))
                let y = CGFloat(3 + ((i * 19 + 5) % max(8, Int(groundY - 8))))
                let twinkle = sin(t * 2.6 + Double(i) * 1.3) > 0.35
                let target = twinkle ? starBright : starDim
                target.addRect(CGRect(x: CGFloat(x) * px, y: y * px, width: px, height: px))
                if !compact && twinkle && i % 5 == 0 {
                    starDim.addRect(CGRect(x: CGFloat(x - 1) * px, y: y * px, width: 3 * px, height: px))
                    starDim.addRect(CGRect(x: CGFloat(x) * px, y: (y - 1) * px, width: px, height: 3 * px))
                }
            }
            context.fill(Path(starDim), with: .color(tokens.prismCobalt.opacity(0.25)))
            context.fill(Path(starBright), with: .color(tokens.foreground.opacity(0.50)))
            // Pixel crescent moon
            if !compact {
                let mx = floor(virtualW * 0.78)
                let my: CGFloat = 6
                let moon = CGMutablePath()
                moon.addRect(CGRect(x: mx * px, y: my * px, width: 3 * px, height: px))
                moon.addRect(CGRect(x: (mx - 1) * px, y: (my + 1) * px, width: 2 * px, height: 3 * px))
                moon.addRect(CGRect(x: mx * px, y: (my + 4) * px, width: 3 * px, height: px))
                context.fill(Path(moon), with: .color(tokens.prismAmber.opacity(0.45)))
            }
        case .sakuraShrine:
            context.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .linearGradient(
                    Gradient(colors: [tokens.prismCoral.opacity(0.10), tokens.prismAmber.opacity(0.05), .clear]),
                    startPoint: .zero,
                    endPoint: CGPoint(x: 0, y: size.height)
                )
            )
            // Distant pixel torii gate silhouette in center-back
            if !compact {
                let tx = floor(virtualW * 0.52)
                let ty = groundY - 18
                let torii = CGMutablePath()
                torii.addRect(CGRect(x: (tx - 10) * px, y: ty * px, width: 20 * px, height: 2 * px))
                torii.addRect(CGRect(x: (tx - 8) * px, y: (ty + 4) * px, width: 16 * px, height: px))
                torii.addRect(CGRect(x: (tx - 6) * px, y: (ty + 2) * px, width: 2 * px, height: 16 * px))
                torii.addRect(CGRect(x: (tx + 4) * px, y: (ty + 2) * px, width: 2 * px, height: 16 * px))
                context.fill(Path(torii), with: .color(tokens.prismCoral.opacity(0.16)))
            }
            // Gently drifting sakura petals
            let petals = CGMutablePath()
            let count = compact ? 10 : 20
            let wSpan = Double(max(24, virtualW))
            let hSpan = Double(max(12, groundY - 2))
            for i in 0..<count {
                let rx = (Double(i * 29 + 7) - t * (5.5 + Double(i % 3))) .truncatingRemainder(dividingBy: wSpan)
                let x = floor((rx + wSpan).truncatingRemainder(dividingBy: wSpan))
                let ry = (Double(i * 13 + 3) + t * (3.2 + Double(i % 2) * 1.4)).truncatingRemainder(dividingBy: hSpan)
                let sway = round(sin(t * 2.2 + Double(i)) * 1.5)
                petals.addRect(CGRect(x: CGFloat(x + sway) * px, y: CGFloat(floor(ry)) * px, width: (i % 3 == 0 ? 2 : 1) * px, height: px))
            }
            context.fill(Path(petals), with: .color(tokens.prismCoral.opacity(0.45)))
        case .singularityHorizon:
            context.fill(
                Path(CGRect(origin: .zero, size: size)),
                with: .linearGradient(
                    Gradient(colors: [tokens.prismIris.opacity(0.14), tokens.prismAmber.opacity(0.06), .clear]),
                    startPoint: .zero,
                    endPoint: CGPoint(x: 0, y: size.height)
                )
            )
            // Pixel event horizon & golden accretion ring behind arena midpoint
            let cx = floor(virtualW * 0.5)
            let cy = floor(groundY * 0.45)
            let r: CGFloat = compact ? 7 : 13
            let ringIris = CGMutablePath()
            let ringAmber = CGMutablePath()
            let segments = compact ? 16 : 28
            for i in 0..<segments {
                let ang = (Double(i) / Double(segments)) * .pi * 2 + t * 0.55
                let ox = round(cx + CGFloat(cos(ang)) * r * 1.45)
                let oy = round(cy + CGFloat(sin(ang)) * r * 0.48)
                guard oy >= 1 && oy < groundY - 1 else { continue }
                let target = (i % 2 == 0) ? ringAmber : ringIris
                target.addRect(CGRect(x: ox * px, y: oy * px, width: (compact ? 1 : 2) * px, height: px))
            }
            context.fill(Path(ringIris), with: .color(tokens.prismIris.opacity(0.32)))
            context.fill(Path(ringAmber), with: .color(tokens.prismAmber.opacity(0.38)))
        }
    }

    private static func drawArenaThemeGround(
        _ theme: GameArenaThemeId,
        virtualW: CGFloat,
        groundY: CGFloat,
        px: CGFloat,
        t: Double,
        size: CGSize,
        tokens: PrismTokens,
        in context: inout GraphicsContext
    ) {
        let groundPtY = groundY * px
        let lineColor: Color = {
            switch theme {
            case .classicTerminal: tokens.border
            case .neonArcade: tokens.prismCobalt.opacity(0.55)
            case .cyberMatrix: tokens.success.opacity(0.50)
            case .starlightObservatory: tokens.prismIris.opacity(0.48)
            case .sakuraShrine: tokens.prismCoral.opacity(0.45)
            case .singularityHorizon: tokens.prismAmber.opacity(0.55)
            }
        }()
        let dashColor: Color = {
            switch theme {
            case .classicTerminal: tokens.borderEtched
            case .neonArcade: tokens.prismIris.opacity(0.35)
            case .cyberMatrix: tokens.success.opacity(0.28)
            case .starlightObservatory: tokens.prismCobalt.opacity(0.32)
            case .sakuraShrine: tokens.prismAmber.opacity(0.30)
            case .singularityHorizon: tokens.prismIris.opacity(0.36)
            }
        }()
        context.fill(
            Path(CGRect(x: 0, y: groundPtY, width: size.width, height: px)),
            with: .color(lineColor)
        )
        let dashOffset = (6 - (Int(floor(t * 12)) % 6)) % 6
        let dashPath = CGMutablePath()
        var dx = dashOffset
        while CGFloat(dx) < virtualW {
            dashPath.addRect(CGRect(x: CGFloat(dx) * px, y: (groundY + 3) * px, width: 3 * px, height: px))
            dx += 6
        }
        context.fill(Path(dashPath), with: .color(dashColor))
    }

    private enum ParticleToneKey: Hashable {
        case amber
        case success
        case cobalt
        case iris
        case foreground
        case sprite(SpriteRGBA)
    }

    private struct ParticleBucketKey: Hashable {
        let tone: ParticleToneKey
        let alphaStep: Int
    }

    private static func drawParticles(
        _ particles: [GameArenaScene.Particle],
        sx: CGFloat,
        sy: CGFloat,
        px: CGFloat,
        atlas: GameSpriteAtlas,
        tokens: PrismTokens,
        in context: inout GraphicsContext
    ) {
        guard !particles.isEmpty else { return }
        var buckets: [ParticleBucketKey: CGMutablePath] = [:]
        for part in particles {
            let k = part.age / max(0.001, part.life)
            let alpha = k > 0.7 ? max(0, (1.0 - k) / 0.3) : 1.0
            let pxX = round(sx + part.x)
            let pxY = round(sy + part.y)
            if let spriteKey = part.sprite, let img = atlas.sprite(spriteKey) {
                drawSprite(img, at: CGPoint(x: pxX, y: pxY), pixelSize: px, scale: 1, alpha: alpha, in: &context)
                continue
            }
            let toneKey: ParticleToneKey = part.useAmberToken
                ? .amber
                : (part.useSuccessToken
                    ? .success
                    : (part.useCobaltToken
                        ? .cobalt
                        : (part.useIrisToken ? .iris : (part.color.map { .sprite($0) } ?? .foreground))))
            let alphaStep = max(1, min(4, Int((alpha * 4).rounded())))
            let key = ParticleBucketKey(tone: toneKey, alphaStep: alphaStep)
            let path = buckets[key] ?? {
                let p = CGMutablePath()
                buckets[key] = p
                return p
            }()
            if part.isBubble {
                path.addRect(CGRect(x: pxX * px, y: (pxY - 1) * px, width: px, height: px))
                path.addRect(CGRect(x: (pxX - 1) * px, y: pxY * px, width: px, height: px))
                path.addRect(CGRect(x: (pxX + 1) * px, y: pxY * px, width: px, height: px))
                path.addRect(CGRect(x: pxX * px, y: (pxY + 1) * px, width: px, height: px))
            } else {
                path.addRect(CGRect(x: pxX * px, y: pxY * px, width: part.size * px, height: part.size * px))
            }
        }
        for (key, path) in buckets {
            let alpha = Double(key.alphaStep) / 4.0
            let base: Color = {
                switch key.tone {
                case .amber: tokens.prismAmber
                case .success: tokens.success
                case .cobalt: tokens.prismCobalt
                case .iris: tokens.prismIris
                case .foreground: tokens.foreground
                case .sprite(let c): c.swiftUIColor
                }
            }()
            context.fill(Path(path), with: .color(base.opacity(alpha)))
        }
    }

    // MARK: - Low-level Crisp Pixel Primitives

    private static func resolveBarrageTone(_ tone: GameArenaScene.BarrageTone, tokens: PrismTokens) -> Color {
        switch tone {
        case .sprite(let rgba): rgba.swiftUIColor
        case .cobalt: tokens.prismCobalt
        case .iris: tokens.prismIris
        case .amber: tokens.prismAmber
        case .coral: tokens.prismCoral
        case .success: tokens.success
        }
    }

    private static func drawSprite(
        _ sprite: BakedSprite,
        at origin: CGPoint,
        pixelSize: CGFloat,
        scale: CGFloat,
        alpha: Double = 1.0,
        in context: inout GraphicsContext
    ) {
        let rect = CGRect(
            x: round(origin.x) * pixelSize,
            y: round(origin.y) * pixelSize,
            width: CGFloat(sprite.width) * pixelSize * scale,
            height: CGFloat(sprite.height) * pixelSize * scale
        )
        if alpha < 0.999 {
            var ctx = context
            ctx.opacity = alpha
            ctx.draw(sprite.swiftUIImage, in: rect)
        } else {
            context.draw(sprite.swiftUIImage, in: rect)
        }
    }

    private static func drawCrown(
        centeredAtX cx: CGFloat,
        bottomY: CGFloat,
        pixelSize px: CGFloat,
        color: Color,
        in context: inout GraphicsContext
    ) {
        let left = round(cx - 3.5)
        let path = CGMutablePath()
        let pixels: [(CGFloat, CGFloat)] = [
            (0, -3), (3, -4), (6, -3),
            (0, -2), (1, -2), (2, -2), (3, -2), (4, -2), (5, -2), (6, -2),
            (0, -1), (1, -1), (2, -1), (3, -1), (4, -1), (5, -1), (6, -1),
        ]
        for (dx, dy) in pixels {
            path.addRect(CGRect(x: (left + dx) * px, y: (bottomY + dy) * px, width: px, height: px))
        }
        context.fill(Path(path), with: .color(color))
    }

    private static func drawEffect(
        _ fx: GameArenaScene.Effect,
        sx: CGFloat,
        sy: CGFloat,
        virtualW: CGFloat,
        px: CGFloat,
        atlas: GameSpriteAtlas,
        tokens: PrismTokens,
        in context: inout GraphicsContext
    ) {
        let k = min(1.0, max(0.0, fx.age / max(0.001, fx.life)))
        switch fx.kind {
        case .ring(let x, let y, let r0, let r1, let color, let syScale):
            let r = r0 + (r1 - r0) * CGFloat(k)
            drawPixelArc(
                cx: sx + x, cy: sy + y, radius: r, from: 0, to: .pi * 2, sy: syScale, px: px,
                color: color.swiftUIColor.opacity(1.0 - k), in: &context
            )

        case .square(let x, let y, let r0, let r1, let color, let shadow):
            let r = r0 + (r1 - r0) * CGFloat(k)
            let alpha = 1.0 - k
            drawPixelSquare(cx: sx + x + 1, cy: sy + y + 1, radius: r, px: px, color: shadow.swiftUIColor.opacity(alpha), in: &context)
            drawPixelSquare(cx: sx + x, cy: sy + y, radius: r, px: px, color: color.swiftUIColor.opacity(alpha), in: &context)

        case .squareWave(let x0, let y0, let targetX, let light, let mid, let outline):
            let x = x0 + (targetX - x0) * CGFloat(k)
            let r = 2 + CGFloat(k) * 5
            let alpha = 1.0 - k * 0.5
            let stroke = (k < 0.5 ? light : mid).swiftUIColor.opacity(alpha)
            drawPixelSquare(cx: sx + x + 1, cy: sy + y0 + 1, radius: r, px: px, color: outline.swiftUIColor.opacity(alpha), in: &context)
            drawPixelSquare(cx: sx + x, cy: sy + y0, radius: r, px: px, color: stroke, in: &context)

        case .cut(let x, let y, let c1, let c2, let big):
            let len: CGFloat = big ? 10 : 6
            drawPixelLine(from: CGPoint(x: sx + x - len, y: sy + y - len), to: CGPoint(x: sx + x + len, y: sy + y + len), px: px, color: c2.swiftUIColor, in: &context)
            drawPixelLine(from: CGPoint(x: sx + x - len, y: sy + y + len), to: CGPoint(x: sx + x + len, y: sy + y - len), px: px, color: (k < 0.5 ? c1 : c2).swiftUIColor, in: &context)

        case .rainbow(let x0, let y0, let targetX, let targetY, let colors, let big):
            let x = x0 + (targetX - x0) * CGFloat(k)
            let y = y0 + (targetY - y0) * CGFloat(k)
            let r = 3 + CGFloat(k) * (big ? 10 : 6)
            for (n, col) in colors.enumerated() {
                drawPixelArc(
                    cx: sx + x - CGFloat(n), cy: sy + y, radius: max(1, r - CGFloat(n) * 0.8),
                    from: -1.1, to: 1.1, sy: 1, px: px, color: col.swiftUIColor, in: &context
                )
            }

        case .sound(let x0, let y0, let targetX, let targetY, let c1, let c2):
            let x = x0 + (targetX - 4 - x0) * CGFloat(k)
            let y = y0 + (targetY - 6 - y0) * CGFloat(k)
            let r = 2 + CGFloat(k) * 7
            let alpha = 1.0 - k * 0.6
            drawPixelArc(cx: sx + x, cy: sy + y, radius: r, from: -1.0, to: 1.0, sy: 1, px: px, color: c1.swiftUIColor.opacity(alpha), in: &context)
            drawPixelArc(cx: sx + x - 1, cy: sy + y, radius: r, from: -0.9, to: 0.9, sy: 1, px: px, color: c2.swiftUIColor.opacity(alpha), in: &context)

        case .spout(let x, let y, let light, let mid):
            let hgt = round(CGFloat(sin(k * .pi)) * 7)
            if hgt >= 1 {
                let col = (k < 0.5 ? light : mid).swiftUIColor
                let path = CGMutablePath()
                path.addRect(CGRect(x: (sx + x) * px, y: (sy + y - hgt) * px, width: px, height: hgt * px))
                path.addRect(CGRect(x: (sx + x - 1) * px, y: (sy + y - hgt) * px, width: 3 * px, height: px))
                path.addRect(CGRect(x: (sx + x - 2) * px, y: (sy + y - hgt + 1) * px, width: px, height: px))
                path.addRect(CGRect(x: (sx + x + 2) * px, y: (sy + y - hgt + 1) * px, width: px, height: px))
                context.fill(Path(path), with: .color(col))
            }

        case .laser(let eye1, let eye2, let targetX, let targetY, let outer, let glow, let core, let big):
            let th = big ? 1 : 0
            let sweep: CGFloat = big ? round(CGFloat(sin(fx.age * 18)) * 3) : 0
            let blink = Int(floor(fx.age * 30)) % 2 == 1
            for eye in [eye1, eye2] {
                for d in (-th - 2)...(th + 2) {
                    if abs(d) == th + 1 && blink { continue }
                    let col: SpriteRGBA = abs(d) > th + 1 ? outer : (abs(d) > th ? glow : core)
                    drawPixelLine(
                        from: CGPoint(x: sx + eye.x, y: sy + eye.y + CGFloat(d)),
                        to: CGPoint(x: sx + targetX, y: sy + targetY - 4 + (eye.y - eye1.y) + sweep + CGFloat(d)),
                        px: px, color: col.swiftUIColor, in: &context
                    )
                }
            }

        case .cloudOver(let targetX):
            if let codex = atlas.sprite("codex") {
                let y = round(-14 + min(1.0, k * 4.0) * 16)
                drawSprite(codex, at: CGPoint(x: sx + targetX - 4, y: sy + CGFloat(y)), pixelSize: px, scale: 1, in: &context)
            }

        case .lineClear:
            // Light-mode-safe flash color so Pi's line-clear sweep stays visible on Crystal and Alabaster.
            let base = tokens.palette.isDark
                ? (atlas.palette("pi")["W"]?.swiftUIColor ?? tokens.foreground)
                : tokens.prismCobalt
            context.fill(
                Path(CGRect(x: 0, y: (sy + GameArenaScene.groundY - 4) * px, width: virtualW * px, height: 3 * px)),
                with: .color(base.opacity(1.0 - k))
            )
        }
    }

    private static func drawPixelLine(
        from p0: CGPoint,
        to p1: CGPoint,
        px: CGFloat,
        color: Color,
        in context: inout GraphicsContext
    ) {
        var x0 = Int(round(p0.x))
        var y0 = Int(round(p0.y))
        let x1 = Int(round(p1.x))
        let y1 = Int(round(p1.y))
        let dx = abs(x1 - x0)
        let dy = -abs(y1 - y0)
        let sx = x0 < x1 ? 1 : -1
        let sy = y0 < y1 ? 1 : -1
        var err = dx + dy
        let path = CGMutablePath()
        var steps = 0
        while steps < 512 {
            steps += 1
            path.addRect(CGRect(x: CGFloat(x0) * px, y: CGFloat(y0) * px, width: px, height: px))
            if x0 == x1 && y0 == y1 { break }
            let e2 = 2 * err
            if e2 >= dy {
                err += dy
                x0 += sx
            }
            if e2 <= dx {
                err += dx
                y0 += sy
            }
        }
        context.fill(Path(path), with: .color(color))
    }

    private static func drawPixelArc(
        cx: CGFloat,
        cy: CGFloat,
        radius: CGFloat,
        from: Double,
        to: Double,
        sy: CGFloat,
        px: CGFloat,
        color: Color,
        in context: inout GraphicsContext
    ) {
        let steps = max(8, Int(round(radius * 7)))
        let path = CGMutablePath()
        for i in 0...steps {
            let a = from + (to - from) * Double(i) / Double(steps)
            let x = round(cx + CGFloat(cos(a)) * radius)
            let y = round(cy + CGFloat(sin(a)) * radius * sy)
            path.addRect(CGRect(x: x * px, y: y * px, width: px, height: px))
        }
        context.fill(Path(path), with: .color(color))
    }

    private static func drawPixelSquare(
        cx: CGFloat,
        cy: CGFloat,
        radius: CGFloat,
        px: CGFloat,
        color: Color,
        in context: inout GraphicsContext
    ) {
        let x0 = round(cx - radius)
        let y0 = round(cy - radius * 1.25)
        let w = max(1, round(radius * 2))
        let h = max(1, round(radius * 2.5))
        let path = CGMutablePath()
        path.addRect(CGRect(x: x0 * px, y: y0 * px, width: w * px, height: px))
        path.addRect(CGRect(x: x0 * px, y: (y0 + h) * px, width: (w + 1) * px, height: px))
        path.addRect(CGRect(x: x0 * px, y: y0 * px, width: px, height: h * px))
        path.addRect(CGRect(x: (x0 + w) * px, y: y0 * px, width: px, height: h * px))
        context.fill(Path(path), with: .color(color))
    }

    /// Builds the glyph path once and stamps its outline via CGAffineTransform translations.
    private static func drawPixelText(
        _ string: String,
        at origin: CGPoint,
        pixelSize px: CGFloat,
        fill: Color,
        edge: Color,
        in context: inout GraphicsContext
    ) {
        let basePath = CGMutablePath()
        for (n, ch) in string.uppercased().enumerated() {
            let glyph = pixelFont[ch] ?? pixelFont[" "]!
            for i in 0..<min(15, glyph.count) where glyph[i] == 1 {
                let gx = origin.x + CGFloat(n * 4 + (i % 3))
                let gy = origin.y + CGFloat(i / 3)
                basePath.addRect(CGRect(x: gx * px, y: gy * px, width: px, height: px))
            }
        }
        let baseSwiftUI = Path(basePath)
        for (ox, oy) in [(-1, 0), (1, 0), (0, -1), (0, 1), (1, 1)] as [(CGFloat, CGFloat)] {
            context.fill(baseSwiftUI.applying(CGAffineTransform(translationX: ox * px, y: oy * px)), with: .color(edge))
        }
        context.fill(baseSwiftUI, with: .color(fill))
    }

    /// A callout in a script the pixel font has no glyphs for, outlined the same way.
    private static func drawCalloutText(
        _ string: String,
        at origin: CGPoint,
        size: CGFloat,
        fill: Color,
        edge: Color,
        in context: inout GraphicsContext
    ) {
        let font = Font.system(size: size, weight: .black, design: .rounded)
        let edgeText = context.resolve(Text(string).font(font).foregroundStyle(edge))
        for (ox, oy) in [(-1, 0), (1, 0), (0, -1), (0, 1), (1, 1)] as [(CGFloat, CGFloat)] {
            context.draw(edgeText, at: CGPoint(x: origin.x + ox, y: origin.y + oy), anchor: .topLeading)
        }
        context.draw(Text(string).font(font).foregroundStyle(fill), at: origin, anchor: .topLeading)
    }

    private static func popupText(_ label: GameStore.Popup.Label, l10n: PrismL10n) -> String {
        switch label {
        case .damage(let damage): GameFormatting.formatCompact(damage)
        case .tool(let damage): l10n.tr("game.popup.tool", GameFormatting.formatCompact(damage))
        case .miss: l10n.tr("game.popup.miss")
        }
    }

    private static func bannerText(_ kind: GameStore.Banner.Kind, l10n: PrismL10n) -> String {
        switch kind {
        case .phase(let phase): l10n.lookup("game.phase.\(phase)") ?? phase
        case .ult(let perfect): l10n.tr(perfect ? "game.ult.bannerPerfect" : "game.ult.name")
        case .stageClear(let stage): "\(stage) ✓"
        case .todoNode(let done, let total): l10n.tr("game.todo.bannerNode", "\(done)", "\(total)")
        case .planClear: l10n.tr("game.todo.bannerPlanClear")
        }
    }
}
