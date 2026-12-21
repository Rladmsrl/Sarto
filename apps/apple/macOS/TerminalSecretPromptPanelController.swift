import AppKit
import Observation
import PrismDesign
import SartoProtocol
import SwiftUI

/// Presents a focused floating secure input modal on macOS whenever any terminal waits for
/// hidden/password input (`waiting == "password"`), replacing manual terminal hunting and fixing
/// blind echo-off submission feedback.
@MainActor
final class TerminalSecretPromptPanelController: NSObject, NSWindowDelegate {
    private var panel: NSPanel?
    private var hosting: NSHostingController<TerminalSecretPromptModalView>?
    private let model = TerminalSecretPromptModel()

    private var dismissedPromptKeys: Set<String> = []
    private var lastSubmittedTerminalID: String?
    private var lastSubmittedPrompt: String?
    private var lastSubmittedContext: [String]?
    private var submittedPromptKey: String?
    private var awaitingPostSubmitClear: Bool = false
    private var submissionRPCCompleted: Bool = false
    private var submissionGeneration: UInt64 = 0
    private var graceTask: Task<Void, Never>?
    private var autoCloseTask: Task<Void, Never>?
    private var resizeTask: Task<Void, Never>?

    private weak var boundState: SartoState?

    func sync(waitingTerminals: [TerminalInfo], state: SartoState) {
        boundState = state
        applyPresentationStyle(from: state)

        let resolvedWaiting = waitingTerminals
            .filter(\.isAgentWaitingForPassword)
            .map { resolvedTerminalInfo($0, state: state) }
        let activePromptKeys = Set(resolvedWaiting.map(Self.promptKey(for:)))
        dismissedPromptKeys = dismissedPromptKeys.intersection(activePromptKeys)
        model.terminals = resolvedWaiting

        // While waiting for a just-submitted secret's outcome, watch for a follow-up prompt or completion.
        if model.phase == .submitting, let targetID = lastSubmittedTerminalID {
            if let nextPrompt = resolvedWaiting.first(where: { $0.id == targetID }) {
                let samePrompt = Self.promptKey(for: nextPrompt) == submittedPromptKey
                    && nextPrompt.waitingPrompt == lastSubmittedPrompt
                    && nextPrompt.waitingContext == lastSubmittedContext
                // Do not abort .submitting while the pre-submit waiting flag has not cleared yet.
                if awaitingPostSubmitClear && samePrompt {
                    return
                }
                graceTask?.cancel()
                graceTask = nil
                clearSubmissionTracking()
                model.activeTerminal = nextPrompt
                model.sessionSubtitle = resolveSubtitle(for: nextPrompt, state: state)
                model.phase = .ready
                model.errorText = nil
                model.retryNotice = samePrompt
                model.stepCompletedNotice = !samePrompt
                model.clearInput()
                model.focusNonce &+= 1
                presentOrResizePanel(activateApp: false)
                return
            }

            awaitingPostSubmitClear = false
            // If the terminal already exited or returned to shell prompt after submission, finish right away.
            let latest = state.workspace.terminalInfo(for: targetID)
            if submissionRPCCompleted && (latest == nil || latest?.exitCode != nil || latest?.busy == false) {
                finishSubmission(state: state)
            }
            return
        }

        if model.phase == .completed {
            // If another prompt appeared while showing the completion check, pivot cleanly to it.
            if let next = resolvedWaiting.first(where: { !dismissedPromptKeys.contains(Self.promptKey(for: $0)) }) {
                autoCloseTask?.cancel()
                autoCloseTask = nil
                activateTerminal(next, state: state, resetProgress: true, forcePresent: true, activateApp: false)
            }
            return
        }

        let visible = resolvedWaiting.filter { !dismissedPromptKeys.contains(Self.promptKey(for: $0)) }
        guard !visible.isEmpty else {
            if panel?.isVisible == true {
                closePanel()
            } else {
                model.activeTerminal = nil
            }
            return
        }

        if let current = model.activeTerminal,
           let updated = visible.first(where: { $0.id == current.id }) {
            let promptChanged = updated.waitingPrompt != current.waitingPrompt
                || updated.waitingContext != current.waitingContext
            model.activeTerminal = updated
            model.sessionSubtitle = resolveSubtitle(for: updated, state: state)
            if promptChanged {
                model.focusNonce &+= 1
            }
            if panel?.isVisible != true {
                presentOrResizePanel(activateApp: false)
            } else if promptChanged {
                scheduleResizePanelToFit()
            }
            return
        }

        activateTerminal(visible[0], state: state, resetProgress: true, forcePresent: true, activateApp: false)
    }

    /// Re-opens the floating panel for a specific waiting terminal (e.g. from the terminal banner or top bar pill).
    func reopen(terminalID: String?, state: SartoState) {
        boundState = state
        applyPresentationStyle(from: state)
        let waiting = state.workspace.waitingPasswordTerminals.map { resolvedTerminalInfo($0, state: state) }
        guard !waiting.isEmpty else { return }
        let target = terminalID.flatMap { id in waiting.first(where: { $0.id == id }) } ?? waiting[0]
        dismissedPromptKeys.remove(Self.promptKey(for: target))
        model.terminals = waiting
        if model.phase == .submitting, target.id == model.activeTerminal?.id {
            presentOrResizePanel(activateApp: true)
            return
        }
        graceTask?.cancel()
        graceTask = nil
        autoCloseTask?.cancel()
        autoCloseTask = nil
        activateTerminal(target, state: state, resetProgress: true, forcePresent: true, activateApp: true)
    }

    /// Refreshes palette, language and motion tokens when the user changes appearance settings while open.
    func refreshAppearance(state: SartoState) {
        boundState = state
        applyPresentationStyle(from: state)
    }

    private func applyPresentationStyle(from state: SartoState) {
        model.tokens = state.tokens
        model.l10n = state.l10n
        model.colorScheme = state.palette.colorScheme
        model.motionTier = state.motionTier
    }

    private func clearSubmissionTracking() {
        submissionGeneration &+= 1
        lastSubmittedTerminalID = nil
        lastSubmittedPrompt = nil
        lastSubmittedContext = nil
        submittedPromptKey = nil
        awaitingPostSubmitClear = false
        submissionRPCCompleted = false
    }

    private func activateTerminal(
        _ info: TerminalInfo,
        state: SartoState,
        resetProgress: Bool,
        forcePresent: Bool,
        activateApp: Bool
    ) {
        let resolved = resolvedTerminalInfo(info, state: state)
        model.activeTerminal = resolved
        model.sessionSubtitle = resolveSubtitle(for: resolved, state: state)
        model.phase = .ready
        model.errorText = nil
        model.retryNotice = false
        if resetProgress {
            model.submittedCount = 0
            model.stepCompletedNotice = false
            clearSubmissionTracking()
        }
        model.clearInput()
        model.focusNonce &+= 1
        if forcePresent {
            presentOrResizePanel(activateApp: activateApp)
        } else {
            scheduleResizePanelToFit()
        }
    }

    private func presentOrResizePanel(activateApp: Bool) {
        ensurePanelExists()
        guard let panel else { return }
        let wasVisible = panel.isVisible
        if !wasVisible {
            resizePanelToFit(recenter: true)
        }
        if activateApp {
            if NSApp.activationPolicy() != .regular {
                _ = NSApp.setActivationPolicy(.regular)
            }
            panel.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        } else if NSApp.isActive {
            panel.makeKeyAndOrderFront(nil)
        } else if !wasVisible {
            // Avoid hijacking focus from password managers (e.g. 1Password) during background sync.
            panel.orderFront(nil)
        }
        scheduleResizePanelToFit(recenter: !wasVisible)
    }

    private func ensurePanelExists() {
        if panel != nil { return }
        let view = TerminalSecretPromptModalView(
            model: model,
            onSubmit: { [weak self] secret in
                self?.handleSubmit(secret)
            },
            onSelectTerminal: { [weak self] id in
                self?.handleSelectTerminal(id)
            },
            onOpenTerminal: { [weak self] in
                self?.handleOpenTerminal()
            },
            onStopCommand: { [weak self] in
                self?.handleStopCommand()
            },
            onDismiss: { [weak self] in
                self?.handleDismissCurrent()
            }
        )
        let controller = NSHostingController(rootView: view)
        let created = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 444, height: 340),
            styleMask: [.titled, .closable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        created.titleVisibility = .hidden
        created.titlebarAppearsTransparent = true
        created.isMovableByWindowBackground = true
        created.isReleasedWhenClosed = false
        created.hidesOnDeactivate = false
        created.level = .floating
        created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        created.standardWindowButton(.miniaturizeButton)?.isHidden = true
        created.standardWindowButton(.zoomButton)?.isHidden = true
        created.delegate = self
        created.contentViewController = controller
        hosting = controller
        panel = created
    }

    private func scheduleResizePanelToFit(recenter: Bool = false) {
        resizeTask?.cancel()
        resizeTask = Task { @MainActor [weak self] in
            // Let SwiftUI commit the updated view hierarchy before measuring fittingSize.
            await Task.yield()
            guard let self, !Task.isCancelled else { return }
            self.resizePanelToFit(recenter: recenter)
        }
    }

    private func resizePanelToFit(recenter: Bool = false) {
        guard let panel, let hosting else { return }
        hosting.view.layoutSubtreeIfNeeded()
        let fitting = hosting.view.fittingSize
        let targetWidth: CGFloat = 444
        let targetHeight = min(max(240, fitting.height), 560)
        let targetSize = NSSize(width: targetWidth, height: targetHeight)
        if recenter {
            panel.setContentSize(targetSize)
            if let screen = NSApp.keyWindow?.screen ?? NSScreen.main ?? NSScreen.screens.first {
                let frame = screen.visibleFrame
                let origin = NSPoint(
                    x: frame.midX - targetSize.width / 2,
                    y: frame.midY - targetSize.height / 2 + 48
                )
                panel.setFrameOrigin(origin)
            } else {
                panel.center()
            }
        } else {
            let oldFrame = panel.frame
            let newTop = oldFrame.maxY
            let newFrame = NSRect(
                x: oldFrame.origin.x,
                y: newTop - targetSize.height,
                width: targetSize.width,
                height: targetSize.height
            )
            panel.setFrame(newFrame, display: true, animate: false)
        }
    }

    private func handleSubmit(_ secret: String) {
        guard let state = boundState,
              let target = model.activeTerminal,
              model.phase == .ready
        else { return }

        graceTask?.cancel()
        graceTask = nil
        autoCloseTask?.cancel()
        autoCloseTask = nil
        submissionGeneration &+= 1
        let generation = submissionGeneration
        lastSubmittedTerminalID = target.id
        lastSubmittedPrompt = target.waitingPrompt
        lastSubmittedContext = target.waitingContext
        submittedPromptKey = Self.promptKey(for: target)
        awaitingPostSubmitClear = true
        submissionRPCCompleted = false
        model.submittedCount += 1
        model.phase = .submitting
        model.errorText = nil
        model.retryNotice = false
        model.stepCompletedNotice = false
        model.clearInput()
        scheduleResizePanelToFit()

        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await state.workspace.submitTerminalSecret(secret, terminalID: target.id)
                guard self.submissionGeneration == generation,
                      self.model.phase == .submitting,
                      self.lastSubmittedTerminalID == target.id
                else { return }
                self.submissionRPCCompleted = true
                if !state.workspace.waitingPasswordTerminals.contains(where: { $0.id == target.id }) {
                    self.awaitingPostSubmitClear = false
                    let latest = state.workspace.terminalInfo(for: target.id)
                    if latest == nil || latest?.exitCode != nil || latest?.busy == false {
                        self.finishSubmission(state: state)
                        return
                    }
                }
                self.scheduleSubmissionGraceTimer(terminalID: target.id, generation: generation, state: state)
            } catch {
                guard self.submissionGeneration == generation,
                      self.model.phase == .submitting,
                      self.lastSubmittedTerminalID == target.id
                else { return }
                self.clearSubmissionTracking()
                self.model.phase = .ready
                self.model.errorText = error.localizedDescription
                self.model.submittedCount = max(0, self.model.submittedCount - 1)
                self.model.focusNonce &+= 1
                self.scheduleResizePanelToFit()
            }
        }
    }

    private func scheduleSubmissionGraceTimer(terminalID: String, generation: UInt64, state: SartoState) {
        graceTask?.cancel()
        graceTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(2_300))
            guard let self, !Task.isCancelled else { return }
            guard self.submissionGeneration == generation,
                  self.model.phase == .submitting,
                  self.lastSubmittedTerminalID == terminalID
            else { return }
            if let stillWaiting = state.workspace.waitingPasswordTerminals.first(where: { $0.id == terminalID }) {
                self.clearSubmissionTracking()
                self.model.activeTerminal = self.resolvedTerminalInfo(stillWaiting, state: state)
                self.model.phase = .ready
                self.model.retryNotice = true
                self.model.focusNonce &+= 1
                self.scheduleResizePanelToFit()
                return
            }
            self.finishSubmission(state: state)
        }
    }

    private func finishSubmission(state: SartoState) {
        graceTask?.cancel()
        graceTask = nil
        clearSubmissionTracking()

        let waiting = state.workspace.waitingPasswordTerminals.map { resolvedTerminalInfo($0, state: state) }
        model.terminals = waiting
        let remaining = waiting.filter {
            !dismissedPromptKeys.contains(Self.promptKey(for: $0))
        }
        if let next = remaining.first {
            activateTerminal(next, state: state, resetProgress: true, forcePresent: true, activateApp: false)
            return
        }

        model.phase = .completed
        model.errorText = nil
        model.retryNotice = false
        model.stepCompletedNotice = false
        scheduleResizePanelToFit()

        autoCloseTask?.cancel()
        autoCloseTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(720))
            guard let self, !Task.isCancelled, self.model.phase == .completed else { return }
            self.closePanel()
        }
    }

    private func handleSelectTerminal(_ id: String) {
        guard let state = boundState,
              model.phase == .ready,
              let next = model.terminals.first(where: { $0.id == id })
        else { return }
        dismissedPromptKeys.remove(Self.promptKey(for: next))
        activateTerminal(next, state: state, resetProgress: true, forcePresent: false, activateApp: false)
    }

    private func handleOpenTerminal() {
        guard let state = boundState, let target = model.activeTerminal else { return }
        dismissedPromptKeys.insert(Self.promptKey(for: target))
        let targetID = target.id
        let sessionID = target.sessionId
        closePanel()
        state.onFocusTerminalTab?(targetID, sessionID)
    }

    private func handleStopCommand() {
        guard let state = boundState, let target = model.activeTerminal else { return }
        let targetID = target.id
        dismissedPromptKeys.insert(Self.promptKey(for: target))
        advanceOrClosePanel()
        Task { @MainActor in
            await state.workspace.cancelTerminalSecretPrompt(terminalID: targetID)
        }
    }

    private func handleDismissCurrent() {
        if let target = model.activeTerminal {
            dismissedPromptKeys.insert(Self.promptKey(for: target))
        }
        advanceOrClosePanel()
    }

    private func advanceOrClosePanel() {
        guard let state = boundState else {
            closePanel()
            return
        }
        let waiting = state.workspace.waitingPasswordTerminals.map { resolvedTerminalInfo($0, state: state) }
        model.terminals = waiting
        if let next = waiting.first(where: { !dismissedPromptKeys.contains(Self.promptKey(for: $0)) }) {
            graceTask?.cancel()
            graceTask = nil
            autoCloseTask?.cancel()
            autoCloseTask = nil
            activateTerminal(next, state: state, resetProgress: true, forcePresent: false, activateApp: false)
        } else {
            closePanel()
        }
    }

    private func closePanel() {
        graceTask?.cancel()
        graceTask = nil
        autoCloseTask?.cancel()
        autoCloseTask = nil
        resizeTask?.cancel()
        resizeTask = nil
        clearSubmissionTracking()
        model.phase = .ready
        model.errorText = nil
        model.retryNotice = false
        model.stepCompletedNotice = false
        model.submittedCount = 0
        // Synchronously clear secret text and flush any AppKit field editor before hiding the panel.
        model.clearInput()
        model.activeTerminal = nil
        panel?.makeFirstResponder(nil)
        panel?.orderOut(nil)
    }

    func windowWillClose(_ notification: Notification) {
        if let target = model.activeTerminal {
            dismissedPromptKeys.insert(Self.promptKey(for: target))
        }
        graceTask?.cancel()
        graceTask = nil
        autoCloseTask?.cancel()
        autoCloseTask = nil
        resizeTask?.cancel()
        resizeTask = nil
        clearSubmissionTracking()
        model.phase = .ready
        model.errorText = nil
        model.retryNotice = false
        model.stepCompletedNotice = false
        model.submittedCount = 0
        model.clearInput()
        model.activeTerminal = nil
        panel?.makeFirstResponder(nil)
    }

    private func resolvedTerminalInfo(_ info: TerminalInfo, state: SartoState) -> TerminalInfo {
        if let prompt = info.waitingPrompt, !prompt.isEmpty {
            return info
        }
        let fallback = state.workspace.fallbackPasswordPromptDetails(for: info.id)
        guard fallback.prompt != nil || fallback.context != nil else { return info }
        return TerminalInfo(
            id: info.id,
            projectPath: info.projectPath,
            sessionId: info.sessionId,
            shell: info.shell,
            title: info.title,
            name: info.name,
            namedBy: info.namedBy,
            busy: info.busy,
            exitCode: info.exitCode,
            createdAt: info.createdAt,
            owner: info.owner,
            agentAllowed: info.agentAllowed,
            agentAsks: info.agentAsks,
            control: info.control,
            waiting: info.waiting,
            waitingPrompt: fallback.prompt,
            waitingContext: info.waitingContext ?? fallback.context,
            waitingSource: info.waitingSource
        )
    }

    private func resolveSubtitle(for info: TerminalInfo, state: SartoState) -> String {
        if let sid = info.sessionId,
           let title = state.sessionSummary(for: sid)?.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        let folder = (info.projectPath as NSString).lastPathComponent
        if !folder.isEmpty && folder != "/" {
            return folder
        }
        return info.shell
    }

    private static func promptKey(for info: TerminalInfo) -> String {
        "\(info.id)|\(info.waitingPrompt ?? "")"
    }
}

@MainActor
@Observable
private final class TerminalSecretPromptModel {
    enum Phase: Equatable {
        case ready
        case submitting
        case completed
    }

    var terminals: [TerminalInfo] = []
    var activeTerminal: TerminalInfo?
    var sessionSubtitle: String = ""
    var phase: Phase = .ready
    var submittedCount: Int = 0
    var stepCompletedNotice: Bool = false
    var retryNotice: Bool = false
    var errorText: String?
    var focusNonce: Int = 0
    var secretText: String = ""
    var revealSecret: Bool = false
    var pastedToast: Bool = false
    @ObservationIgnored var pastedToastTask: Task<Void, Never>?

    var tokens: PrismTokens = PrismTokens.resolved(palette: .obsidian, accent: .model)
    var l10n: PrismL10n = PrismL10n(language: PrismLanguage.loadSaved())
    var colorScheme: ColorScheme = .dark
    var motionTier: PrismMotionTier = .standard

    func clearInput() {
        secretText = ""
        revealSecret = false
        pastedToastTask?.cancel()
        pastedToastTask = nil
        pastedToast = false
    }
}

private struct TerminalSecretPromptModalView: View {
    @Bindable var model: TerminalSecretPromptModel

    let onSubmit: (String) -> Void
    let onSelectTerminal: (String) -> Void
    let onOpenTerminal: () -> Void
    let onStopCommand: () -> Void
    let onDismiss: () -> Void

    @State private var isSubmitHovered: Bool = false
    @State private var isPasteHovered: Bool = false
    @State private var isOpenTerminalHovered: Bool = false
    @State private var isStopHovered: Bool = false
    @State private var isLaterHovered: Bool = false
    @FocusState private var isInputFocused: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tokens: PrismTokens { model.tokens }
    private var l10n: PrismL10n { model.l10n }
    private var spring: Animation? {
        PrismSpringSpec.snappy.animation(tier: model.motionTier, reduceMotion: reduceMotion)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            headerSection

            if model.phase == .completed {
                completedBody
                    .transition(.opacity.combined(with: .scale(scale: 0.98)))
            } else {
                if let context = activeContextLines, !context.isEmpty {
                    contextCard(lines: context)
                }

                if model.phase == .submitting {
                    submittingBody
                        .transition(.opacity)
                } else {
                    inputSection
                }

                if let errorText = model.errorText, !errorText.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 11))
                        Text(errorText)
                            .font(.system(size: 11.5))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(tokens.danger)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(tokens.dangerSoft)
                    )
                }

                footerSection
            }
        }
        .padding(.horizontal, 22)
        .padding(.top, 30)
        .padding(.bottom, 18)
        .frame(width: 444)
        .background(tokens.background)
        .preferredColorScheme(model.colorScheme)
        .animation(spring, value: model.phase)
        .animation(spring, value: model.stepCompletedNotice)
        .animation(spring, value: model.retryNotice)
        .onChange(of: model.focusNonce) { _, _ in
            Task { @MainActor in
                isInputFocused = true
            }
        }
        .onAppear {
            Task { @MainActor in
                isInputFocused = true
            }
        }
    }

    // MARK: - Header

    private var headerSection: some View {
        HStack(alignment: .top, spacing: 12) {
            ZStack(alignment: .bottomTrailing) {
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .fill(model.phase == .completed ? tokens.successSoft : tokens.warningSoft)
                    .frame(width: 44, height: 44)
                    .overlay(
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .strokeBorder(
                                (model.phase == .completed ? tokens.success : tokens.warning).opacity(0.32),
                                lineWidth: 1
                            )
                    )
                    .overlay(
                        Image(systemName: model.phase == .completed ? "checkmark.shield.fill" : "key.fill")
                            .font(.system(size: 19, weight: .semibold))
                            .foregroundStyle(model.phase == .completed ? tokens.success : tokens.warning)
                    )

                if model.phase != .completed {
                    Image(systemName: "lock.shield.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(tokens.success)
                        .padding(2)
                        .background(Circle().fill(tokens.background))
                        .offset(x: 4, y: 4)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .center, spacing: 6) {
                    Text(model.activeTerminal?.displayTitle ?? l10n.tr("terminalSecret.titleFallback"))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Spacer(minLength: 4)

                    if model.terminals.count > 1, model.phase == .ready {
                        terminalSwitcher
                    }
                }

                HStack(spacing: 6) {
                    if !model.sessionSubtitle.isEmpty {
                        Text(model.sessionSubtitle)
                            .font(.system(size: 11.5))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    HStack(spacing: 3.5) {
                        Image(systemName: "eye.slash.fill")
                            .font(.system(size: 8.5, weight: .semibold))
                        Text(l10n.tr("terminalSecret.privateBadge"))
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(tokens.success)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(tokens.successSoft))
                    .fixedSize()
                }
            }
        }
    }

    private var terminalSwitcher: some View {
        let index = model.terminals.firstIndex(where: { $0.id == model.activeTerminal?.id }) ?? 0
        return HStack(spacing: 2) {
            Button {
                let prev = (index - 1 + model.terminals.count) % model.terminals.count
                onSelectTerminal(model.terminals[prev].id)
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(tokens.secondaryForeground)
                    .frame(width: 18, height: 18)
            }
            .buttonStyle(.plain)

            Text("\(index + 1) / \(model.terminals.count)")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .monospacedDigit()
                .foregroundStyle(tokens.secondaryForeground)

            Button {
                let next = (index + 1) % model.terminals.count
                onSelectTerminal(model.terminals[next].id)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(tokens.secondaryForeground)
                    .frame(width: 18, height: 18)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 5)
        .padding(.vertical, 2)
        .background(Capsule().fill(tokens.surface2))
        .overlay(Capsule().strokeBorder(tokens.borderEtched, lineWidth: 1))
    }

    // MARK: - Context Card

    private var activeContextLines: [String]? {
        guard let lines = model.activeTerminal?.waitingContext else { return nil }
        let trimmed = lines
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return trimmed.isEmpty ? nil : trimmed
    }

    private func contextCard(lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line)
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.secondaryForeground)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .fill(tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.borderEtched, lineWidth: 1)
        )
    }

    // MARK: - Input Section

    private var promptTitle: String {
        if let raw = model.activeTerminal?.waitingPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty {
            return raw
        }
        return l10n.tr("terminalSecret.promptFallback")
    }

    private var inputSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            if model.stepCompletedNotice {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 11))
                    Text(l10n.tr("terminalSecret.stepSubmitted", model.submittedCount))
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(tokens.success)
                .padding(.horizontal, 9)
                .padding(.vertical, 4.5)
                .background(Capsule().fill(tokens.successSoft))
            } else if model.retryNotice {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.clockwise.circle.fill")
                        .font(.system(size: 11))
                    Text(l10n.tr("terminalSecret.stillWaitingHint"))
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(tokens.prismAmberInk)
                .padding(.horizontal, 9)
                .padding(.vertical, 4.5)
                .background(Capsule().fill(tokens.warningSoft))
            }

            Text(promptTitle)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(tokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)

            HStack(spacing: 8) {
                Group {
                    if model.revealSecret {
                        TextField(l10n.tr("terminalSecret.inputPlaceholder"), text: $model.secretText)
                    } else {
                        SecureField(l10n.tr("terminalSecret.inputPlaceholder"), text: $model.secretText)
                    }
                }
                .textFieldStyle(.plain)
                .font(.system(size: 13, design: .monospaced))
                .foregroundStyle(tokens.foreground)
                .focused($isInputFocused)
                .onSubmit {
                    submitNow()
                }

                Button {
                    model.revealSecret.toggle()
                    isInputFocused = true
                } label: {
                    Image(systemName: model.revealSecret ? "eye.slash" : "eye")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(l10n.tr(model.revealSecret ? "terminalSecret.hideTooltip" : "terminalSecret.revealTooltip"))

                Button {
                    pasteFromClipboard()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: model.pastedToast ? "checkmark" : "doc.on.clipboard")
                            .font(.system(size: 10.5, weight: .semibold))
                        Text(l10n.tr(model.pastedToast ? "terminalSecret.pasted" : "terminalSecret.paste"))
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(model.pastedToast ? tokens.success : tokens.secondaryForeground)
                    .padding(.horizontal, 8.5)
                    .padding(.vertical, 4.5)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                            .fill(model.pastedToast ? tokens.successSoft : (isPasteHovered ? tokens.activeWash : tokens.surface2))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                            .strokeBorder(model.pastedToast ? tokens.success.opacity(0.3) : tokens.borderEtched, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .onHover { isPasteHovered = $0 }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .fill(tokens.codeBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .strokeBorder(isInputFocused ? tokens.primary : tokens.borderEtched, lineWidth: isInputFocused ? 1.5 : 1)
            )

            Text(l10n.tr("terminalSecret.helperNote"))
                .font(.system(size: 11))
                .foregroundStyle(tokens.mutedForeground)
        }
    }

    // MARK: - Submitting / Completed States

    private var submittingBody: some View {
        HStack(spacing: 10) {
            ProgressView()
                .controlSize(.small)
            VStack(alignment: .leading, spacing: 2) {
                Text(l10n.tr("terminalSecret.submittingTitle"))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(tokens.foreground)
                Text(l10n.tr("terminalSecret.submittingDetail"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.mutedForeground)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 14)
        .background(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .fill(tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.borderEtched, lineWidth: 1)
        )
    }

    private var completedBody: some View {
        HStack(spacing: 10) {
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 18))
                .foregroundStyle(tokens.success)
            VStack(alignment: .leading, spacing: 2) {
                Text(l10n.tr("terminalSecret.completedTitle"))
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                Text(l10n.tr("terminalSecret.completedDetail"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.secondaryForeground)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 14)
        .background(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .fill(tokens.successSoft)
        )
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.success.opacity(0.28), lineWidth: 1)
        )
    }

    // MARK: - Footer

    private var footerSection: some View {
        HStack(spacing: 8) {
            Button(action: onOpenTerminal) {
                HStack(spacing: 4) {
                    Image(systemName: "terminal")
                        .font(.system(size: 10.5, weight: .medium))
                    Text(l10n.tr("terminalSecret.openTerminal"))
                        .font(.system(size: 11.5, weight: .medium))
                }
                .foregroundStyle(isOpenTerminalHovered ? tokens.foreground : tokens.mutedForeground)
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                        .fill(isOpenTerminalHovered ? tokens.hoverWash : Color.clear)
                )
            }
            .buttonStyle(.plain)
            .disabled(model.phase == .submitting)
            .onHover { isOpenTerminalHovered = $0 }

            Button(action: onStopCommand) {
                Text(l10n.tr("terminalSecret.stopCommand"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(isStopHovered ? tokens.danger : tokens.mutedForeground)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                            .fill(isStopHovered ? tokens.dangerSoft : Color.clear)
                    )
            }
            .buttonStyle(.plain)
            .disabled(model.phase == .submitting)
            .onHover { isStopHovered = $0 }

            Spacer(minLength: 8)

            Button(action: onDismiss) {
                Text(l10n.tr("terminalSecret.later"))
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(tokens.foreground)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 7)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(isLaterHovered ? tokens.activeWash : tokens.surface2)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .strokeBorder(tokens.borderEtched, lineWidth: 1)
                    )
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.cancelAction)
            .onHover { isLaterHovered = $0 }

            submitButton
        }
        .padding(.top, 2)
    }

    @ViewBuilder
    private var submitButton: some View {
        let base = Button(action: submitNow) {
            Text(l10n.tr("terminalSecret.submit"))
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(tokens.onPrimary)
                .padding(.horizontal, 16)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(tokens.primary.opacity(model.phase == .submitting ? 0.55 : (isSubmitHovered ? 0.9 : 1.0)))
                )
        }
        .buttonStyle(.plain)
        .disabled(model.phase == .submitting)
        .onHover { isSubmitHovered = $0 }

        // Avoid stealing Return during CJK IME composition in the plain TextField when revealed;
        // TextField.onSubmit still handles confirmed Return presses cleanly.
        if model.revealSecret {
            base
        } else {
            base.keyboardShortcut(.defaultAction)
        }
    }

    private func submitNow() {
        guard model.phase == .ready else { return }
        let value = model.secretText
        model.clearInput()
        onSubmit(value)
    }

    private func pasteFromClipboard() {
        guard let raw = NSPasteboard.general.string(forType: .string) else { return }
        // Take only the first non-empty line and drop control chars so multi-line clipboard text
        // cannot inject follow-up shell commands.
        guard let firstLine = raw.split(whereSeparator: \.isNewline).first(where: { !$0.isEmpty }) else { return }
        let cleaned = String(firstLine.unicodeScalars.filter { scalar in
            let v = scalar.value
            return v == 0x09 || (v >= 0x20 && v != 0x7F)
        })
        guard !cleaned.isEmpty else { return }
        model.secretText = cleaned
        model.pastedToast = true
        isInputFocused = true
        model.pastedToastTask?.cancel()
        model.pastedToastTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1_400))
            guard !Task.isCancelled else { return }
            model.pastedToast = false
        }
    }
}
