import AppKit
import SwiftUI

/// Tells a game surface whether it is on screen: its window shown, not miniaturized, and not
/// occluded (plus active app when `requiresActiveApp` is true). When given a `GameStore`, registers
/// the surface only while visible so the daemon streams battle frames strictly on demand.
struct GameSurfaceProbe: NSViewRepresentable {
    var store: GameStore? = nil
    var requiresActiveApp: Bool
    @Binding var onScreen: Bool

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView()
        update(view)
        return view
    }

    func updateNSView(_ view: ProbeView, context: Context) {
        update(view)
    }

    static func dismantleNSView(_ view: ProbeView, coordinator: ()) {
        view.stop()
    }

    private func update(_ view: ProbeView) {
        let storeChanged = view.store !== store
        if storeChanged {
            if let oldStore = view.store {
                oldStore.setSurface(ObjectIdentifier(view), shown: false)
            }
            if view.isReportedShown {
                store?.setSurface(ObjectIdentifier(view), shown: true)
            }
        }
        let needsEval = view.requiresActiveApp != requiresActiveApp || storeChanged
        view.store = store
        view.requiresActiveApp = requiresActiveApp
        let binding = $onScreen
        view.report = { binding.wrappedValue = $0 }
        if needsEval {
            Task { @MainActor [weak view] in view?.evaluate() }
        }
    }

    final class ProbeView: NSView {
        weak var store: GameStore?
        var requiresActiveApp = false
        var report: ((Bool) -> Void)?
        private var reported = false
        private var stopped = false
        private nonisolated(unsafe) var observers: [NSObjectProtocol] = []
        private weak var observedWindow: NSWindow?

        deinit {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            observe(window)
            Task { @MainActor [weak self] in self?.evaluate() }
        }

        var isReportedShown: Bool { reported }

        func stop() {
            stopped = true
            removeObservers()
            observedWindow = nil
            guard reported else { return }
            reported = false
            let id = ObjectIdentifier(self)
            let rep = report
            report = nil
            Task { @MainActor [store] in
                store?.setSurface(id, shown: false)
                rep?(false)
            }
        }

        func evaluate() {
            guard !stopped else { return }
            let shown: Bool = {
                guard let window,
                      window.isVisible,
                      !window.isMiniaturized,
                      window.occlusionState.contains(.visible)
                else { return false }
                return !requiresActiveApp || NSApp.isActive
            }()
            guard shown != reported else { return }
            reported = shown
            store?.setSurface(ObjectIdentifier(self), shown: shown)
            report?(shown)
        }

        private func removeObservers() {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
            observers.removeAll()
        }

        private func observe(_ next: NSWindow?) {
            guard next !== observedWindow || observers.isEmpty else { return }
            removeObservers()
            observedWindow = next
            var sources: [(Notification.Name, AnyObject?)] = [
                (NSApplication.didBecomeActiveNotification, NSApp),
                (NSApplication.didResignActiveNotification, NSApp),
            ]
            if let next {
                sources.append((NSWindow.didChangeOcclusionStateNotification, next))
                sources.append((NSWindow.didMiniaturizeNotification, next))
                sources.append((NSWindow.didDeminiaturizeNotification, next))
                sources.append((NSWindow.willCloseNotification, next))
            }
            observers = sources.map { name, object in
                let isWillClose = name == NSWindow.willCloseNotification
                return NotificationCenter.default.addObserver(forName: name, object: object, queue: .main) { [weak self] _ in
                    MainActor.assumeIsolated {
                        if isWillClose {
                            self?.handleWindowClosed()
                        } else {
                            self?.evaluate()
                        }
                    }
                }
            }
        }

        private func handleWindowClosed() {
            guard !stopped, reported else { return }
            reported = false
            store?.setSurface(ObjectIdentifier(self), shown: false)
            report?(false)
        }
    }
}
