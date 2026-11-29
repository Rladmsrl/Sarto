#if os(macOS)
import AppKit
import SwiftUI

/// Background interaction surface for custom `.hiddenTitleBar` chrome strips.
/// Handles native window dragging and title-bar double-click zoom/minimize across the full
/// custom bar height without stealing hits from foreground SwiftUI controls.
public struct WindowTitleBarDragArea: NSViewRepresentable {
    public init() {}

    public func makeNSView(context: Context) -> WindowTitleBarInteractionView {
        WindowTitleBarInteractionView()
    }

    public func updateNSView(_ nsView: WindowTitleBarInteractionView, context: Context) {}
}

public final class WindowTitleBarInteractionView: NSView {
    private var pendingDragEvent: NSEvent?
    private var didStartDrag = false

    // Returning false lets AppKit route mouseDown/mouseDragged here across both the upper
    // system titlebar strip and the lower custom bar, avoiding conflicting server-side drags
    // on the first click of a double-click.
    public override var mouseDownCanMoveWindow: Bool { false }

    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    public override func viewWillMove(toWindow newWindow: NSWindow?) {
        pendingDragEvent = nil
        didStartDrag = false
        super.viewWillMove(toWindow: newWindow)
    }

    public override func shouldDelayWindowOrdering(for event: NSEvent) -> Bool {
        event.modifierFlags.intersection([.command, .option, .control, .shift]) == .command
    }

    public override func mouseDown(with event: NSEvent) {
        pendingDragEvent = nil
        didStartDrag = false
        guard window != nil else {
            super.mouseDown(with: event)
            return
        }

        let activeModifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])
        if activeModifiers.isEmpty || activeModifiers == .command {
            if activeModifiers == .command {
                NSApp.preventWindowOrdering()
            }
            pendingDragEvent = event
        }
    }

    public override func mouseDragged(with event: NSEvent) {
        guard let dragEvent = pendingDragEvent,
              let window,
              dragEvent.window === window,
              window.isMovable
        else {
            super.mouseDragged(with: event)
            return
        }

        // Require a small travel threshold before starting a native window drag so minor
        // trackpad jitter on the first click never swallows a double-click.
        let dx = event.locationInWindow.x - dragEvent.locationInWindow.x
        let dy = event.locationInWindow.y - dragEvent.locationInWindow.y
        guard hypot(dx, dy) >= 3 else { return }

        pendingDragEvent = nil
        didStartDrag = true
        window.performDrag(with: dragEvent)
    }

    public override func mouseUp(with event: NSEvent) {
        let dragged = didStartDrag
        pendingDragEvent = nil
        didStartDrag = false
        let activeModifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])
        if !dragged,
           let window,
           event.clickCount >= 2,
           event.clickCount.isMultiple(of: 2),
           activeModifiers.isEmpty {
            Self.performDoubleClickAction(on: window)
            return
        }
        super.mouseUp(with: event)
    }

    private static func performDoubleClickAction(on window: NSWindow) {
        guard !window.styleMask.contains(.fullScreen) else { return }
        switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
        case "None":
            return
        case "Minimize":
            if window.styleMask.contains(.miniaturizable) {
                window.performMiniaturize(nil)
            }
        default:
            // Covers "Maximize", "Fill", and the unset macOS default. performZoom toggles
            // between the screen's visibleFrame and the prior window frame without entering
            // native full-screen Space.
            if window.styleMask.contains(.resizable) {
                window.performZoom(nil)
            }
        }
    }
}
#endif
