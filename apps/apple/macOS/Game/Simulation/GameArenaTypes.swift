import CoreGraphics
import Foundation
import SartoProtocol

extension GameArenaScene {
    // Logical stage coordinates in pixel-art units. Hero stands on the left, target on the right;
    // the renderer scales by integer pixel size (1pt compact, 2pt Expedition) and centers the stage.
    static let stageWidth: CGFloat = 200
    static let stageHeight: CGFloat = 52
    static let groundY: CGFloat = 46
    static let heroX: CGFloat = 6
    static let heroY: CGFloat = 24
    static let dummyX: CGFloat = 174
    static let dummyY: CGFloat = 30
    static let targetCenterX: CGFloat = 176
    static let targetCenterY: CGFloat = 38

    struct ImpactPayload {
        var damage: Int?
        var kind: String
        var crit: Bool
        var perfect: Bool
        var hpAfter: Int?
        var maxHp: Int?
        var monster: String?
        var elite: Bool
        var killed: Bool = false
    }

    struct Projectile {
        var id: Int
        var sprite: String?
        var from: CGPoint
        var to: CGPoint
        var duration: Double
        var age: Double
        var arc: CGFloat = 0
        var scale: CGFloat = 1
        var backDuration: Double = 0
        var backArc: CGFloat? = nil
        var stay: Double = 0
        var hold: Double = 0
        var accel: Bool = false
        var spin: Bool = false
        var ghost: Bool = false
        var landed: Bool = false
        var after: Double = 0
        var trailKind: TrailKind = .none
        var impactAction: ImpactAction = .none
        var payload: ImpactPayload? = nil
    }

    enum TrailKind {
        case none
        case whaleBubbles
        case waterDroplets
        case qwenSparks
        case mcpSpark
    }

    enum ImpactAction {
        case none
        case clawdCubeBurst
        case clawdStomp
        case codexGlyphBurst(variant: Int)
        case antigravityLift(hold: Double, high: CGFloat, big: Bool)
        case whaleSplash(big: Bool)
        case shieldHit(big: Bool)
        case piBlockDrop(big: Bool, isLast: Bool, scale: CGFloat)
        case qwenSlash(big: Bool)
        case gooseFeathers(big: Bool, crit: Bool)
        case clineBurst(big: Bool)
        case mcpBurst
        case heroBoltBurst
    }

    struct Particle {
        var x: CGFloat
        var y: CGFloat
        var vx: CGFloat
        var vy: CGFloat
        var gravity: CGFloat
        var life: Double
        var age: Double = 0
        var color: SpriteRGBA?
        var useSuccessToken: Bool = false
        var useAmberToken: Bool = false
        var useCobaltToken: Bool = false
        var useIrisToken: Bool = false
        var size: CGFloat = 1
        var isBubble: Bool = false
        var sprite: String? = nil
        var sway: CGFloat = 0
    }

    enum EffectKind {
        case ring(x: CGFloat, y: CGFloat, r0: CGFloat, r1: CGFloat, color: SpriteRGBA, sy: CGFloat)
        case square(x: CGFloat, y: CGFloat, r0: CGFloat, r1: CGFloat, color: SpriteRGBA, shadow: SpriteRGBA)
        case squareWave(x: CGFloat, y: CGFloat, targetX: CGFloat, light: SpriteRGBA, mid: SpriteRGBA, outline: SpriteRGBA)
        case cut(x: CGFloat, y: CGFloat, color: SpriteRGBA, color2: SpriteRGBA, big: Bool)
        case rainbow(x: CGFloat, y: CGFloat, targetX: CGFloat, targetY: CGFloat, colors: [SpriteRGBA], big: Bool)
        case sound(x: CGFloat, y: CGFloat, targetX: CGFloat, targetY: CGFloat, color: SpriteRGBA, color2: SpriteRGBA)
        case spout(x: CGFloat, y: CGFloat, light: SpriteRGBA, mid: SpriteRGBA)
        case laser(eye1: CGPoint, eye2: CGPoint, targetX: CGFloat, targetY: CGFloat, outer: SpriteRGBA, glow: SpriteRGBA, core: SpriteRGBA, big: Bool)
        case cloudOver(targetX: CGFloat)
        case lineClear
    }

    struct Effect {
        var kind: EffectKind
        var age: Double
        var life: Double
    }

    struct PixelCallout {
        var text: String
        /// Localization key for `text`; a translation the pixel font cannot draw is drawn as text.
        var key: String? = nil
        var x: CGFloat
        var y: CGFloat
        var age: Double = 0
        var life: Double = 0.9
        var color: SpriteRGBA?
        var useAmberToken: Bool = false
    }

    struct FallingCrate {
        var x: CGFloat
        var y: CGFloat
        var targetY: CGFloat
        var vy: CGFloat
        var rewardCoins: Int
        var droppedCrate: Bool
    }

    struct UltState {
        var age: Double = 0
        var perfect: Bool
        var fired: Bool = false
        var pendingPayload: ImpactPayload?
        var weaponId: String?
    }

    enum BarrageTone: Sendable, Hashable {
        case sprite(SpriteRGBA)
        case cobalt
        case iris
        case amber
        case coral
        case success
    }

    struct OrbitalBeam {
        var x: CGFloat
        var age: Double = 0
        var delay: Double = 0
        var duration: Double
        var tone: BarrageTone
        var width: CGFloat
    }

    enum BarrageShape: Sendable, Hashable {
        case pixel
        case beam
        case meteor
        case zigzag
        case helix
        case confetti
        case petal
        case diamond
        case matrix
        case spear
        case ribbon
        case glitch
    }

    struct BarrageBolt {
        var x: CGFloat
        var y: CGFloat
        var vx: CGFloat
        var vy: CGFloat
        var gravity: CGFloat
        var targetX: CGFloat
        var tone: BarrageTone
        var tailLength: Int
        var thick: Bool
        var delay: Double = 0
        var shape: BarrageShape = .pixel
        var waveAmp: CGFloat = 0
        var waveFreq: CGFloat = 0
        var phase: CGFloat = 0
        var age: Double = 0
    }

    struct BarrageWave {
        var originX: CGFloat
        var targetX: CGFloat
        var y: CGFloat
        var age: Double = 0
        var duration: Double
        var primary: BarrageTone
        var accent: BarrageTone
    }

    struct PendingLand {
        var big: Bool
        var weaponId: String
        var payload: ImpactPayload?
    }

    /// An active tier-scaled weapon attack or finisher played on the live battle arena using the
    /// same choreography and VFX tiers as the Weapon Tuning stage.
    struct TuningArenaCast {
        let agentId: String
        let tier: Int
        let major: Int
        let big: Bool
        var age: Double = 0
        let windup: Double
        let dur: Double
        let hits: [TuningStageScene.Hit]
        var hitIdx: Int = 0
        /// Index into `hits` where the server-authoritative `payload` lands.
        let deliveryHitIdx: Int
        var payload: ImpactPayload?
        var payloadDelivered: Bool = false

        var progress: Double {
            guard dur > 0 else { return 1 }
            return max(0, min(1, (age - windup) / dur))
        }

        var isWinding: Bool { age < windup }
        var isFinished: Bool { age >= windup + dur }

        var bodyLaunches: Bool {
            !isWinding && (
                (agentId == "claude-code" && big)
                    || (agentId == "deepseek" && big)
                    || agentId == "qwen"
                    || (agentId == "goose" && big)
                    || (agentId == "antigravity" && big)
            )
        }
    }
}
