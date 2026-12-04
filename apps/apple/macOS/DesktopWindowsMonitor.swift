import AppKit
import Foundation

/// Tracks whether one of Sarto's own windows shows, so the daemon's device host stops listing
/// simulators and phones every few seconds while Sarto lives only in the menu bar, is hidden or
/// has every window minimized. The island and the menu bar's panels are not windows the devices
/// show in, so they do not count.
@MainActor
final class DesktopWindowsMonitor {
    var onVisibilityChanged: ((Bool) -> Void)?

    private var observers: [NSObjectProtocol] = []
    private var lastReported: Bool?
    private var evaluationPending = false

    func start() {
        guard observers.isEmpty else { return }
        let center = NotificationCenter.default
        let names: [Notification.Name] = [
            // Ordering a window in or out changes its occlusion state, which covers windows that
            // open or close without becoming key.
            NSWindow.didChangeOcclusionStateNotification,
            NSWindow.didBecomeKeyNotification,
            NSWindow.willCloseNotification,
            NSWindow.didMiniaturizeNotification,
            NSWindow.didDeminiaturizeNotification,
            NSApplication.didHideNotification,
            NSApplication.didUnhideNotification,
            NSApplication.didBecomeActiveNotification,
        ]
        for name in names {
            let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.scheduleEvaluation()
                }
            }
            observers.append(token)
        }
        evaluate()
    }

    func stop() {
        for token in observers {
            NotificationCenter.default.removeObserver(token)
        }
        observers.removeAll()
        lastReported = nil
        evaluationPending = false
    }

    /// Looks once the burst of notifications a single change raises has passed, and after a window
    /// that is closing has left the screen.
    private func scheduleEvaluation() {
        guard !evaluationPending else { return }
        evaluationPending = true
        Task { @MainActor [weak self] in
            guard let self, self.evaluationPending else { return }
            self.evaluationPending = false
            self.evaluate()
        }
    }

    private func evaluate() {
        guard !observers.isEmpty else { return }
        report(Self.anyWindowShows())
    }

    private func report(_ visible: Bool) {
        guard visible != lastReported else { return }
        lastReported = visible
        onVisibilityChanged?(visible)
    }

    private static let excludedWindowIdentifiers = ["prism-settings", "expedition"]

    private static func isWorkbenchWindow(_ window: NSWindow) -> Bool {
        guard !(window is NSPanel), window.canBecomeMain else { return false }
        if let rawID = window.identifier?.rawValue {
            for excluded in excludedWindowIdentifiers where rawID == excluded || rawID.hasPrefix("\(excluded)-") || rawID.contains(excluded) {
                return false
            }
        }
        return true
    }

    private static func anyWindowShows() -> Bool {
        guard !NSApp.isHidden else { return false }
        return NSApp.windows.contains { window in
            isWorkbenchWindow(window)
                && window.isVisible
                && !window.isMiniaturized
                && window.occlusionState.contains(.visible)
        }
    }
}
