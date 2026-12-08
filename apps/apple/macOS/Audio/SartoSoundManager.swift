import AppKit
import Foundation
import UserNotifications

/// Logical audio channels controlled by independent user preferences.
enum SoundCategory: Sendable {
    /// Agent workflow notifications (approvals, completed turns, errors, low-quota alerts).
    case notification
    /// Idle game / Expedition companion feedback (Todo crates, cleared plans, tuning, rewards).
    case game
}

/// Underlying audio asset descriptor. Using an enum allows swapping any cue from a built-in
/// macOS system sound to a custom bundled `.caf`/`.aiff` file without changing callers.
enum SoundSource: Hashable, Sendable {
    /// Built-in macOS alert sound under `/System/Library/Sounds/<name>.aiff`.
    case system(String)
    /// App-bundled audio file (`Bundle.main`).
    case bundled(name: String, ext: String)

    func loadSound() -> NSSound? {
        switch self {
        case .system(let name):
            return NSSound(named: NSSound.Name(name))
        case .bundled(let name, let ext):
            guard let url = Bundle.main.url(forResource: name, withExtension: ext) else {
                return nil
            }
            return NSSound(contentsOf: url, byReference: true)
        }
    }

    var notificationSound: UNNotificationSound {
        switch self {
        case .system:
            // macOS `UNNotificationSound(named:)` only searches the app bundle and container
            // Library/Sounds (not `/System/Library/Sounds`), so system cues defer to `.default`
            // and automatically honor macOS Focus / Do Not Disturb settings.
            return .default
        case .bundled(let name, let ext):
            return UNNotificationSound(named: UNNotificationSoundName("\(name).\(ext)"))
        }
    }
}

/// Standardized semantic sound cues across SartoMac.
enum SartoSoundCue: String, CaseIterable, Sendable {
    // MARK: - Notification Channel

    /// Agent paused waiting for user approval or interactive input.
    case approvalNeeded
    /// Background session failed or hit a hard provider/plan limit.
    case sessionError
    /// Background session finished its turn and became unread.
    case turnCompleted
    /// Provider quota dropped below the configured warning threshold.
    case quotaLow

    // MARK: - Idle Game Channel

    /// Todo progress dropped a new supply crate.
    case gameCrateDropped
    /// Local multi-step Todo plan was fully cleared.
    case gamePlanCompleted
    /// Weapon tuning attempt succeeded (star lit or level up).
    case gameTuningSuccess
    /// Weapon tuning broke through to a new visual tier (or ascended title).
    case gameTuningBreakthrough
    /// Weapon tuning attempt missed (pity built).
    case gameTuningMiss
    /// Claimed idle vault, bounty, Todo crate choice, chip pack card, or card merge.
    case gameRewardClaim

    var category: SoundCategory {
        switch self {
        case .approvalNeeded, .sessionError, .turnCompleted, .quotaLow:
            return .notification
        case .gameCrateDropped, .gamePlanCompleted,
             .gameTuningSuccess, .gameTuningBreakthrough, .gameTuningMiss, .gameRewardClaim:
            return .game
        }
    }

    var source: SoundSource {
        switch self {
        case .approvalNeeded:
            return .system("Ping")
        case .sessionError:
            return .system("Basso")
        case .turnCompleted:
            return .system("Glass")
        case .quotaLow:
            return .system("Submarine")
        case .gameCrateDropped:
            return .system("Pop")
        case .gamePlanCompleted:
            return .system("Hero")
        case .gameTuningSuccess:
            return .system("Tink")
        case .gameTuningBreakthrough:
            return .system("Hero")
        case .gameTuningMiss:
            return .system("Funk")
        case .gameRewardClaim:
            return .system("Bottle")
        }
    }

    /// Relative gain applied to `NSSound.volume` so loud system alerts stay balanced.
    var volume: Float {
        switch self {
        case .approvalNeeded: return 0.85
        case .sessionError: return 0.80
        case .turnCompleted: return 0.70
        case .quotaLow: return 0.65
        case .gameCrateDropped: return 0.65
        case .gamePlanCompleted: return 0.75
        case .gameTuningSuccess: return 0.65
        case .gameTuningBreakthrough: return 0.80
        case .gameTuningMiss: return 0.50
        case .gameRewardClaim: return 0.65
        }
    }

    /// Used when multiple cues fire in the same sync tick or overlap window; higher wins.
    /// Notification cues sit in a strictly higher band (10..40) than game cues (1..3) so
    /// idle-game SFX can never suppress agent approval, completion, error, or quota alerts.
    var priority: Int {
        switch self {
        case .approvalNeeded: return 40
        case .sessionError: return 30
        case .turnCompleted: return 20
        case .quotaLow: return 10
        case .gamePlanCompleted, .gameTuningBreakthrough: return 3
        case .gameCrateDropped, .gameTuningSuccess, .gameRewardClaim: return 2
        case .gameTuningMiss: return 1
        }
    }

    /// Minimum interval between consecutive plays of the same cue.
    var cooldown: TimeInterval {
        switch self {
        case .approvalNeeded: return 1.5
        case .sessionError: return 2.0
        case .turnCompleted: return 2.0
        case .quotaLow: return 60.0
        case .gameCrateDropped: return 2.0
        case .gamePlanCompleted: return 3.0
        case .gameTuningSuccess: return 0.25
        case .gameTuningBreakthrough: return 1.0
        case .gameTuningMiss: return 0.25
        case .gameRewardClaim: return 0.40
        }
    }

    var notificationSound: UNNotificationSound {
        source.notificationSound
    }

    /// Maps an `IslandProjector` pop kind (`permission`, `turn-ended`, `error`, `limit-reached`, `limit-near`)
    /// to its standardized notification sound cue.
    static func forIslandPopKind(_ kind: String) -> SartoSoundCue? {
        switch kind {
        case "permission":
            return .approvalNeeded
        case "error", "limit-reached":
            return .sessionError
        case "turn-ended":
            return .turnCompleted
        case "limit-near":
            return .quotaLow
        default:
            return nil
        }
    }
}

/// Centralized, channel-aware sound coordinator for SartoMac.
///
/// - Separates notification sounds from idle game sounds via independent user switches.
/// - Coalesces same-tick events by priority and enforces per-cue cooldowns + a short global
///   anti-overlap window so bursts never turn into cacophony.
/// - Caches loaded `NSSound` templates to avoid repeated disk lookups on the main actor and
///   retains overlapping copies until playback finishes.
@MainActor
final class SartoSoundManager: NSObject, NSSoundDelegate {
    static let shared = SartoSoundManager()

    private static let globalOverlapWindow: TimeInterval = 0.12
    private static let maxConcurrentCopies = 8

    private var notificationSoundEnabledProvider: () -> Bool = { true }
    private var gameSoundEnabledProvider: () -> Bool = { true }

    private var templates: [SoundSource: NSSound] = [:]
    private var activeCopies: [ObjectIdentifier: NSSound] = [:]
    private var previewSound: NSSound?
    private var lastPlayedByCue: [SartoSoundCue: TimeInterval] = [:]
    private var lastGlobalPlay: (uptime: TimeInterval, priority: Int)?

    private override init() {
        super.init()
    }

    /// Wires live preference readers once during app startup.
    func configure(
        notificationSoundEnabled: @escaping () -> Bool,
        gameSoundEnabled: @escaping () -> Bool
    ) {
        self.notificationSoundEnabledProvider = notificationSoundEnabled
        self.gameSoundEnabledProvider = gameSoundEnabled
    }

    func isEnabled(for category: SoundCategory) -> Bool {
        switch category {
        case .notification:
            return notificationSoundEnabledProvider()
        case .game:
            return gameSoundEnabledProvider()
        }
    }

    /// Plays a single cue if its channel is enabled and cooldown/anti-overlap checks pass.
    func play(_ cue: SartoSoundCue) {
        let now = ProcessInfo.processInfo.systemUptime
        play(cue, now: now)
    }

    /// Selects and plays at most one cue from a batch (highest priority among enabled,
    /// non-cooled-down cues). Ideal for coalesced `IslandCoordinator` sync cycles.
    func playHighestPriority(_ cues: [SartoSoundCue]) {
        guard !cues.isEmpty else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let eligible = cues.filter { cue in
            guard isEnabled(for: cue.category) else { return false }
            if let last = lastPlayedByCue[cue], now - last < cue.cooldown {
                return false
            }
            return true
        }
        guard let best = eligible.max(by: { $0.priority < $1.priority }) else { return }
        play(best, now: now)
    }

    /// Plays a cue immediately for Settings preview buttons, bypassing channel mute and cooldowns.
    func preview(_ cue: SartoSoundCue) {
        if let oldPreview = previewSound {
            oldPreview.delegate = nil
            oldPreview.stop()
            previewSound = nil
        }
        guard let template = resolvedTemplate(for: cue.source) else { return }
        if template.isPlaying {
            template.stop()
        }
        let instance = (template.copy() as? NSSound) ?? template
        instance.volume = cue.volume
        if instance !== template {
            instance.delegate = self
            if instance.play() {
                previewSound = instance
            } else {
                instance.delegate = nil
            }
        } else {
            _ = instance.play()
        }
    }

    /// Resolves the `UNNotificationSound` for a system notification, or `nil` when its channel is muted.
    func notificationSound(for cue: SartoSoundCue) -> UNNotificationSound? {
        guard isEnabled(for: cue.category) else { return nil }
        return cue.notificationSound
    }

    // MARK: - Playback Internals

    private func play(_ cue: SartoSoundCue, now: TimeInterval) {
        guard isEnabled(for: cue.category) else { return }
        if let last = lastPlayedByCue[cue], now - last < cue.cooldown {
            return
        }
        if let global = lastGlobalPlay,
           now - global.uptime < Self.globalOverlapWindow,
           cue.priority <= global.priority
        {
            return
        }
        guard let template = resolvedTemplate(for: cue.source) else { return }

        if !template.isPlaying {
            template.volume = cue.volume
            if template.play() {
                lastPlayedByCue[cue] = now
                lastGlobalPlay = (now, cue.priority)
            }
            return
        }

        // Template is already mid-playback (e.g. rapid tuning clicks or different cue sharing
        // the same system asset): spawn a retained copy so playback isn't cut short.
        if activeCopies.count >= Self.maxConcurrentCopies {
            for copy in activeCopies.values {
                copy.delegate = nil
                copy.stop()
            }
            activeCopies.removeAll()
        }
        if let copy = template.copy() as? NSSound {
            copy.volume = cue.volume
            copy.delegate = self
            if copy.play() {
                activeCopies[ObjectIdentifier(copy)] = copy
                lastPlayedByCue[cue] = now
                lastGlobalPlay = (now, cue.priority)
            } else {
                copy.delegate = nil
            }
        } else {
            template.stop()
            template.volume = cue.volume
            if template.play() {
                lastPlayedByCue[cue] = now
                lastGlobalPlay = (now, cue.priority)
            }
        }
    }

    private func resolvedTemplate(for source: SoundSource) -> NSSound? {
        if let cached = templates[source] {
            return cached
        }
        guard let loaded = source.loadSound() else { return nil }
        templates[source] = loaded
        return loaded
    }

    // MARK: - NSSoundDelegate

    nonisolated func sound(_ sound: NSSound, didFinishPlaying flag: Bool) {
        let id = ObjectIdentifier(sound)
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.activeCopies.removeValue(forKey: id)
            if let currentPreview = self.previewSound, ObjectIdentifier(currentPreview) == id {
                self.previewSound = nil
            }
        }
    }
}
