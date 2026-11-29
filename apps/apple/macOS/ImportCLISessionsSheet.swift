import AppKit
import PrismDesign
import SartoProtocol
import SwiftUI

/// External CLI Session Import Sheet (`agents.listSessions` + `sessions.import`):
/// Scans sessions run outside Sarto (Claude Code, Codex, OpenCode, Pi, etc.) for a chosen
/// project folder on this Mac or a paired remote computer and imports them directly (or as a
/// safe fork if still held open in a terminal).
struct ImportCLISessionsSheet: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.dismiss) private var dismiss

    @Bindable var state: SartoState

    @State private var selectedHostId: String
    @State private var selectedProjectPath: String = ""
    @State private var selectedAgentId: String = ""
    @State private var customProjectsByHost: [String: [ProjectInfo]] = [:]
    @State private var remoteFolderTarget: RemoteFolderPickerTarget? = nil
    @State private var sessions: [ImportableSessionInfo] = []
    @State private var nextCursor: String? = nil
    @State private var isLoading: Bool = false
    @State private var loadGeneration: Int = 0
    @State private var refreshToken: Int = 0
    @State private var importingID: String? = nil
    @State private var errorMessage: String? = nil
    @State private var hoveredID: String? = nil
    @State private var didInitialize: Bool = false

    init(state: SartoState) {
        self.state = state
        _selectedHostId = State(initialValue: state.activeHostID)
    }

    private struct ScanTrigger: Equatable {
        let hostId: String
        let hasLiveSession: Bool
        let projectPath: String
        let agentId: String
        let refreshToken: Int
    }

    private var effectiveHostId: String {
        selectedHostId.isEmpty ? state.activeHostID : selectedHostId
    }

    private var hasLiveHostSession: Bool {
        if effectiveHostId == state.activeHostID {
            return state.connectionMode.isLive && state.hostSession(for: effectiveHostId) != nil
        }
        // Touch the host's observed snapshot cell so SwiftUI re-evaluates when a background slot connects.
        _ = selectedHostSnapshot
        return state.hostSession(for: effectiveHostId) != nil
    }

    private var scanTrigger: ScanTrigger {
        ScanTrigger(
            hostId: effectiveHostId,
            hasLiveSession: hasLiveHostSession,
            projectPath: selectedProjectPath,
            agentId: selectedAgentId,
            refreshToken: refreshToken
        )
    }

    private var selectableHosts: [UnifiedHostSnapshot] {
        var result = state.unifiedHosts.filter { $0.isLocal || $0.isOnline }
        if !selectedHostId.isEmpty,
           !result.contains(where: { $0.id == selectedHostId }),
           let current = state.sidebarHostSnapshot(selectedHostId) {
            result.append(current)
        }
        return result
    }

    private var selectedHostSnapshot: UnifiedHostSnapshot? {
        state.sidebarHostSnapshot(effectiveHostId)
    }

    private var isSelectedHostConnecting: Bool {
        guard !hasLiveHostSession else { return false }
        guard let snap = selectedHostSnapshot else { return false }
        return snap.isConnecting || (snap.isOnline && !snap.isLoaded)
    }

    private var isSelectedHostOnline: Bool {
        hasLiveHostSession
    }

    private var importableAgents: [AgentStatusInfo] {
        let hostAgents = selectedHostSnapshot?.agents ?? (effectiveHostId == state.activeHostID ? state.agents : [])
        let live = SartoState.orderedSelectableAgents(from: hostAgents).filter { $0.id != "fake-agent" }
        let capable = live.filter { $0.capabilities?.listSessions == true }
        return capable.isEmpty ? live : capable
    }

    private var availableProjects: [ProjectInfo] {
        var result: [ProjectInfo] = []
        var seen: Set<String> = []

        func appendUnique(_ project: ProjectInfo) {
            guard !project.path.isEmpty, !seen.contains(project.path) else { return }
            seen.insert(project.path)
            result.append(project)
        }

        let hostProjects = selectedHostSnapshot?.projects ?? (effectiveHostId == state.activeHostID ? state.projects : [])
        for project in hostProjects {
            appendUnique(project)
        }

        let hostSessions = selectedHostSnapshot?.sessions ?? (effectiveHostId == state.activeHostID ? state.sessions : [])
        for session in hostSessions where session.scratch != true && !session.projectPath.isEmpty {
            appendUnique(
                ProjectInfo(
                    path: session.projectPath,
                    name: RemotePathHelper.displayName(for: session.projectPath)
                )
            )
        }

        for custom in customProjectsByHost[effectiveHostId] ?? [] {
            appendUnique(custom)
        }

        return result
    }

    var body: some View {
        let projects = availableProjects
        let nameHints = SidebarTreeBuilder.projectNameHints(for: projects)
        let agents = importableAgents

        VStack(spacing: 0) {
            // Header
            HStack(spacing: 10) {
                Image(systemName: "square.and.arrow.down.on.square")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(tokens.prismCobalt)
                VStack(alignment: .leading, spacing: 2) {
                    Text(l10n.tr("importCli.title"))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Text(l10n.tr("importCli.subtitle"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.mutedForeground)
                }
                Spacer()
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                        .frame(width: 24, height: 24)
                        .background(Circle().fill(tokens.hoverWash))
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
            .background(tokens.surface1)

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            // Filter controls (optional Host + Project + Browse + Agent + Refresh)
            VStack(spacing: 8) {
                if state.hasMultipleHosts && selectableHosts.count > 1 {
                    HStack(spacing: 10) {
                        Picker(l10n.tr("importCli.host"), selection: $selectedHostId) {
                            ForEach(selectableHosts) { host in
                                Label(host.name, systemImage: host.deviceSymbolName).tag(host.id)
                            }
                        }
                        .pickerStyle(.menu)
                        .frame(maxWidth: 260)
                        Spacer()
                    }
                }

                HStack(spacing: 8) {
                    if projects.isEmpty {
                        Button {
                            presentFolderChooser()
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "folder.badge.plus")
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(tokens.prismCobalt)
                                Text(l10n.tr("importCli.chooseFolder"))
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(tokens.foreground)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                    .fill(tokens.hoverWash)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                    .strokeBorder(tokens.borderEtched, lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(!isSelectedHostOnline)
                        .opacity(isSelectedHostOnline ? 1.0 : 0.5)
                    } else {
                        Picker(l10n.tr("importCli.project"), selection: $selectedProjectPath) {
                            ForEach(projects) { project in
                                if let hint = nameHints[project.path] {
                                    Text("\(project.name) (\(hint))").tag(project.path)
                                } else {
                                    Text(project.name).tag(project.path)
                                }
                            }
                        }
                        .pickerStyle(.menu)
                        .frame(maxWidth: 230)

                        Button {
                            presentFolderChooser()
                        } label: {
                            Image(systemName: "folder.badge.plus")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(tokens.secondaryForeground)
                                .frame(width: 26, height: 24)
                                .background(
                                    RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                                        .fill(tokens.hoverWash)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!isSelectedHostOnline)
                        .opacity(isSelectedHostOnline ? 1.0 : 0.5)
                        .help(l10n.tr("importCli.chooseFolder"))
                    }

                    if !agents.isEmpty {
                        Picker(l10n.tr("importCli.agent"), selection: $selectedAgentId) {
                            ForEach(agents) { agent in
                                Text(agent.name).tag(agent.id)
                            }
                        }
                        .pickerStyle(.menu)
                        .frame(maxWidth: 190)
                    }

                    Spacer()

                    Button {
                        refreshToken &+= 1
                    } label: {
                        HStack(spacing: 5) {
                            if isLoading {
                                ProgressView()
                                    .controlSize(.mini)
                                    .scaleEffect(0.72)
                            } else {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 11, weight: .medium))
                            }
                            Text(l10n.tr("popover.refresh"))
                                .font(.system(size: 11.5, weight: .medium))
                        }
                        .foregroundStyle(tokens.foreground)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(tokens.hoverWash))
                    }
                    .buttonStyle(.plain)
                    .disabled(isLoading || !isSelectedHostOnline || selectedProjectPath.isEmpty || selectedAgentId.isEmpty)
                    .opacity(isLoading || !isSelectedHostOnline || selectedProjectPath.isEmpty || selectedAgentId.isEmpty ? 0.5 : 1.0)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .background(tokens.surface1.opacity(0.5))

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            if let errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(tokens.warning)
                    Text(errorMessage)
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.warning)
                    Spacer()
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 8)
                .background(tokens.warningSoft)
            }

            // Session list
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    if isSelectedHostConnecting {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(l10n.tr("sidebar.host.connecting"))
                                .font(.system(size: 12))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if !isSelectedHostOnline {
                        VStack(spacing: 8) {
                            Image(systemName: "wifi.slash")
                                .font(.system(size: 24))
                                .foregroundStyle(tokens.placeholder)
                            Text(l10n.tr("importCli.hostOffline"))
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if agents.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "cpu")
                                .font(.system(size: 24))
                                .foregroundStyle(tokens.placeholder)
                            Text(l10n.tr("importCli.noAgents"))
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(tokens.mutedForeground)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 32)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if selectedProjectPath.isEmpty {
                        VStack(spacing: 12) {
                            Image(systemName: "folder")
                                .font(.system(size: 24))
                                .foregroundStyle(tokens.placeholder)
                            Text(projects.isEmpty ? l10n.tr("importCli.noProjectsHint") : l10n.tr("importCli.noProjectSelected"))
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(tokens.mutedForeground)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 32)
                            Button {
                                presentFolderChooser()
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "folder.badge.plus")
                                        .font(.system(size: 11.5, weight: .medium))
                                    Text(l10n.tr("importCli.chooseFolder"))
                                        .font(.system(size: 12, weight: .semibold))
                                }
                                .foregroundStyle(tokens.onPrimary)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 7)
                                .background(Capsule().fill(tokens.primary))
                            }
                            .buttonStyle(.plain)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if isLoading && sessions.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(l10n.tr("importCli.scanning"))
                                .font(.system(size: 12))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if sessions.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "tray")
                                .font(.system(size: 24))
                                .foregroundStyle(tokens.placeholder)
                            Text(l10n.tr("importCli.empty"))
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else {
                        ForEach(sessions) { item in
                            sessionRow(item)
                        }
                        if nextCursor != nil {
                            Button {
                                Task { await loadSessions(reset: false) }
                            } label: {
                                Text(l10n.tr("importCli.loadMore"))
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(tokens.primary)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 8)
                                    .background(RoundedRectangle(cornerRadius: tokens.rSM).fill(tokens.hoverWash))
                            }
                            .buttonStyle(.plain)
                            .disabled(isLoading)
                        }
                    }
                }
                .padding(16)
            }
            .background(tokens.background)
        }
        .frame(width: 640, height: 490)
        .background(tokens.background)
        .preferredColorScheme(state.palette.colorScheme)
        .background {
            Color.clear
                .sheet(item: $remoteFolderTarget) { target in
                    RemoteFolderPickerSheet(
                        state: state,
                        hostId: target.hostId,
                        initialPath: target.initialPath,
                        confirmLabel: l10n.tr("remoteFolder.confirm")
                    ) { path in
                        selectChosenFolder(path, onHost: target.hostId)
                    }
                    .focusEffectDisabled()
                    .environment(\.prismTokens, tokens)
                    .environment(\.prismL10n, l10n)
                    .environment(\.locale, state.language.resolvedLocale)
                    .preferredColorScheme(state.palette.colorScheme)
                }
        }
        .onAppear {
            guard !didInitialize else { return }
            didInitialize = true
            syncSelectionsForCurrentHost()
        }
        .onChange(of: selectedHostId) { _, _ in
            guard didInitialize else { return }
            sessions = []
            nextCursor = nil
            errorMessage = nil
            selectedProjectPath = ""
            selectedAgentId = ""
            syncSelectionsForCurrentHost()
        }
        .onChange(of: projects.map(\.path)) { _, _ in
            guard didInitialize else { return }
            syncSelectionsForCurrentHost()
        }
        .onChange(of: agents.map(\.id)) { _, _ in
            guard didInitialize else { return }
            syncSelectionsForCurrentHost()
        }
        .task(id: scanTrigger) {
            guard didInitialize else { return }
            await loadSessions(reset: true)
        }
    }

    private func syncSelectionsForCurrentHost() {
        let hostId = effectiveHostId
        let projects = availableProjects

        if selectedProjectPath.isEmpty || !projects.contains(where: { $0.path == selectedProjectPath }) {
            var candidate: String? = nil
            if hostId == state.activeHostID {
                if let summary = state.selectedSessionSummary,
                   summary.scratch != true,
                   !summary.projectPath.isEmpty {
                    candidate = summary.projectPath
                } else if let newProj = state.effectiveNewSessionProjectPath,
                          !newProj.isEmpty {
                    candidate = newProj
                }
            }
            if let candidate, projects.contains(where: { $0.path == candidate }) {
                selectedProjectPath = candidate
            } else {
                selectedProjectPath = projects.first(where: { !$0.isMissing })?.path
                    ?? projects.first?.path
                    ?? ""
            }
        }

        let agents = importableAgents
        if selectedAgentId.isEmpty || !agents.contains(where: { $0.id == selectedAgentId }) {
            if hostId == state.activeHostID,
               let match = agents.first(where: { $0.id == state.selectedAgentID }) {
                selectedAgentId = match.id
            } else {
                selectedAgentId = agents.first?.id ?? ""
            }
        }
    }

    private func presentFolderChooser() {
        let hostId = effectiveHostId
        if state.isRemoteHost(hostId) {
            let platform = state.hostDisplayInfo(for: hostId).platform
            let initialPath = RemotePathHelper.startingBrowsePath(
                from: selectedProjectPath.isEmpty ? nil : selectedProjectPath,
                platform: platform
            )
            remoteFolderTarget = RemoteFolderPickerTarget(
                hostId: hostId,
                initialPath: initialPath
            )
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.resolvesAliases = true
        if !selectedProjectPath.isEmpty {
            panel.directoryURL = URL(fileURLWithPath: selectedProjectPath)
        }
        if panel.runModal() == .OK, let url = panel.url {
            selectChosenFolder(url.path, onHost: hostId)
        }
    }

    private func selectChosenFolder(_ path: String, onHost hostId: String) {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if !availableProjects.contains(where: { $0.path == trimmed }) {
            var list = customProjectsByHost[hostId] ?? []
            if !list.contains(where: { $0.path == trimmed }) {
                list.insert(ProjectInfo(path: trimmed, name: RemotePathHelper.displayName(for: trimmed)), at: 0)
                customProjectsByHost[hostId] = list
            }
        }
        if selectedProjectPath == trimmed {
            refreshToken &+= 1
        } else {
            selectedProjectPath = trimmed
        }
    }

    private func formattedRelativeTime(_ iso: String) -> String {
        let withFrac = ISO8601DateFormatter()
        withFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        guard let date = withFrac.date(from: iso) ?? plain.date(from: iso) else {
            return iso
        }
        let rel = RelativeDateTimeFormatter()
        rel.locale = state.language.resolvedLocale
        rel.unitsStyle = .abbreviated
        return rel.localizedString(for: date, relativeTo: Date())
    }

    private func sessionRow(_ item: ImportableSessionInfo) -> some View {
        let isImporting = importingID == item.acpSessionId
        let isHovered = hoveredID == item.acpSessionId
        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(item.title?.isEmpty == false ? item.title! : item.acpSessionId)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)

                    if item.imported {
                        Text(l10n.tr("importCli.alreadyImported"))
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.success)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.successSoft))
                    }
                    if item.held == true {
                        Text(l10n.tr("importCli.heldInTerminal"))
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(tokens.warning)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Capsule().fill(tokens.warningSoft))
                    }
                }

                HStack(spacing: 8) {
                    Text(item.acpSessionId)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(tokens.placeholder)
                        .lineLimit(1)
                    if let updated = item.updatedAt, !updated.isEmpty {
                        Text("· \(formattedRelativeTime(updated))")
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(tokens.mutedForeground)
                            .lineLimit(1)
                    }
                }
            }

            Spacer(minLength: 8)

            if isImporting {
                ProgressView()
                    .controlSize(.small)
                    .scaleEffect(0.75)
            } else if item.held == true {
                Button(l10n.tr("importCli.importFork")) {
                    Task { await performImport(item, fork: true) }
                }
                .buttonStyle(.plain)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(tokens.warning)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(tokens.warningSoft))
            } else {
                Button(item.imported ? l10n.tr("importCli.openExisting") : l10n.tr("importCli.importButton")) {
                    Task { await performImport(item, fork: false) }
                }
                .buttonStyle(.plain)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(item.imported ? tokens.secondaryForeground : tokens.prismCobalt)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(item.imported ? tokens.hoverWash : tokens.prismCobalt.opacity(0.14)))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .fill(isHovered ? tokens.hoverWash : tokens.surface1)
        )
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .strokeBorder(isHovered ? tokens.borderStrong : tokens.borderEtched, lineWidth: 1)
        )
        .onHover { inside in
            hoveredID = inside ? item.acpSessionId : (hoveredID == item.acpSessionId ? nil : hoveredID)
        }
    }

    private func loadSessions(reset: Bool) async {
        let hostId = effectiveHostId
        guard let host = state.hostSession(for: hostId),
              !selectedProjectPath.isEmpty,
              !selectedAgentId.isEmpty
        else {
            if reset {
                sessions = []
                nextCursor = nil
                isLoading = false
            }
            return
        }
        loadGeneration &+= 1
        let gen = loadGeneration
        if reset {
            nextCursor = nil
            sessions = []
        }
        isLoading = true
        errorMessage = nil
        do {
            let page = try await host.listAgentSessions(
                agentId: selectedAgentId,
                projectPath: selectedProjectPath,
                cursor: reset ? nil : nextCursor
            )
            guard gen == loadGeneration else { return }
            if reset {
                sessions = page.sessions
            } else {
                sessions.append(contentsOf: page.sessions)
            }
            nextCursor = page.nextCursor
            isLoading = false
        } catch is CancellationError {
            guard gen == loadGeneration else { return }
            isLoading = false
        } catch {
            guard gen == loadGeneration else { return }
            if Task.isCancelled {
                isLoading = false
                return
            }
            errorMessage = error.localizedDescription
            isLoading = false
        }
    }

    private func performImport(_ item: ImportableSessionInfo, fork: Bool) async {
        let hostId = effectiveHostId
        guard let host = state.hostSession(for: hostId) else { return }
        importingID = item.acpSessionId
        errorMessage = nil
        defer { importingID = nil }
        do {
            let summary = try await host.importSession(
                agentId: selectedAgentId,
                projectPath: selectedProjectPath,
                acpSessionId: item.acpSessionId,
                fork: fork
            )
            state.recordImportedSession(summary, onHost: hostId)
            dismiss()
            await state.selectSession(summary.id, onHost: hostId)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
