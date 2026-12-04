import AppKit
import Observation
import SartoProtocol
import PrismDesign
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Hover Preview Payload

struct SidebarHoverPreview: Equatable {
    let hostId: String
    let hostName: String?
    let hostOnline: Bool
    let node: SidebarSessionNode
    let rowMidY: CGFloat
}

/// Per-host session index caches stored outside SwiftUI value state so body passes stay O(1)
/// when a host's session list has not changed.
@MainActor
private final class MultiHostSidebarIndexCache {
    private var byHost: [String: SidebarSessionIndexCache] = [:]

    func index(for hostId: String, sessions: [SessionSummary]) -> SidebarSessionIndex {
        let cache: SidebarSessionIndexCache
        if let existing = byHost[hostId] {
            cache = existing
        } else {
            cache = SidebarSessionIndexCache()
            byHost[hostId] = cache
        }
        return cache.index(for: sessions)
    }
}

/// One computer's part of the multi-host sidebar. It reads only its own host's snapshot, so it
/// redraws as that host changes. Its content comes from the sidebar as a closure, never as a copy
/// of the sidebar view: SwiftUI would give a copied view's `@State` storage of its own here, and
/// the sidebar's alerts and folds would stop seeing what the rows set.
private struct MacSidebarHostLeaf<Content: View>: View {
    let state: SartoState
    let hostId: String
    @ViewBuilder let content: (UnifiedHostSnapshot) -> Content

    var body: some View {
        if let host = state.sidebarHostSnapshot(hostId) {
            content(host)
        }
    }
}

/// Reads snapshots for a set of hosts inside its own leaf so cross-host header strips and global
/// sections update without forcing `MacSidebarView.body` to observe every host's sessions.
private struct MacSidebarMultiHostLeaf<Content: View>: View {
    let state: SartoState
    let hostIDs: [String]
    @ViewBuilder let content: ([UnifiedHostSnapshot]) -> Content

    var body: some View {
        let hosts = hostIDs.compactMap { state.sidebarHostSnapshot($0) }
        content(hosts)
    }
}

private struct SidebarScopedSessionItem: Identifiable {
    let host: UnifiedHostSnapshot
    let node: SidebarSessionNode
    var id: String { "\(host.id)::\(node.id)" }
}

private struct SidebarPinnedProjectItem: Identifiable {
    let host: UnifiedHostSnapshot
    /// `nil` represents a pinned "No project" scratch folder.
    let project: ProjectInfo?
    let hint: String?
    let nodes: [SidebarSessionNode]
    let pinnedAt: Double
    var id: String { "\(host.id)::\(project?.path ?? "__no_project__")" }
}

private struct SidebarDragPayload: Equatable {
    let groupKey: String
    let itemID: String
}

private struct SidebarDropIndicator: Equatable {
    let groupKey: String
    let targetID: String
    let placeAfter: Bool
}

private struct SidebarFolderDragConfig {
    let groupKey: String
    let itemID: String
    let onReorder: (_ movedID: String, _ targetID: String, _ placeAfter: Bool) -> Void
}

private struct SidebarDefaultModelChoice: Identifiable, Equatable {
    let value: String
    let shownAs: String?
    let label: String
    var id: String { value }

    func matches(_ configuredModel: String) -> Bool {
        configuredModel == value || (shownAs != nil && configuredModel == shownAs)
    }
}

private struct SidebarDefaultModelAgentGroup: Identifiable, Equatable {
    let agentId: String
    let agentName: String
    let models: [SidebarDefaultModelChoice]
    var id: String { agentId }
}

/// Isolated drag-and-drop state stored outside `MacSidebarView`'s value state so moving across
/// rows or finishing a drop re-renders ONLY the 1–2 affected `SidebarDropIndicatorOverlay` leaves
/// instead of invalidating the entire sidebar tree.
@MainActor
@Observable
private final class SidebarDragState {
    @ObservationIgnored var activeDrag: SidebarDragPayload? = nil
    var dropIndicator: SidebarDropIndicator? = nil
}

/// Tiny leaf view that observes ONLY `dragState.dropIndicator` so drop-line updates never redraw
/// surrounding sidebar rows.
private struct SidebarDropIndicatorOverlay: View {
    @Environment(\.prismTokens) private var tokens
    let dragState: SidebarDragState
    let groupKey: String
    let targetID: String

    var body: some View {
        if let indicator = dragState.dropIndicator,
           indicator.groupKey == groupKey,
           indicator.targetID == targetID {
            VStack(spacing: 0) {
                if indicator.placeAfter { Spacer(minLength: 0) }
                HStack(spacing: 0) {
                    Circle()
                        .fill(tokens.primary)
                        .frame(width: 5, height: 5)
                    Rectangle()
                        .fill(tokens.primary)
                        .frame(height: 1.5)
                }
                .padding(.horizontal, 4)
                if !indicator.placeAfter { Spacer(minLength: 0) }
            }
            .allowsHitTesting(false)
        }
    }
}

private let sidebarReorderUTType = UTType(importedAs: "dev.sarto.sidebar-reorder", conformingTo: .data)

private func makeSidebarDragProvider(groupKey: String, itemID: String) -> NSItemProvider {
    let provider = NSItemProvider()
    let payload = Data("\(groupKey)\0\(itemID)".utf8)
    provider.registerDataRepresentation(forTypeIdentifier: sidebarReorderUTType.identifier, visibility: .ownProcess) { completion in
        completion(payload, nil)
        return nil
    }
    return provider
}

private struct SidebarReorderDropDelegate: DropDelegate {
    let groupKey: String
    let targetID: String
    let rowHeight: CGFloat
    let dragState: SidebarDragState
    let onReorder: (_ movedID: String, _ targetID: String, _ placeAfter: Bool) -> Void

    private func shouldPlaceAfter(_ info: DropInfo) -> Bool {
        info.location.y >= rowHeight * 0.5
    }

    func validateDrop(info: DropInfo) -> Bool {
        guard info.hasItemsConforming(to: [sidebarReorderUTType]) else {
            if dragState.activeDrag != nil {
                dragState.activeDrag = nil
                dragState.dropIndicator = nil
            }
            return false
        }
        guard let drag = dragState.activeDrag else { return false }
        return drag.groupKey == groupKey && drag.itemID != targetID
    }

    func dropEntered(info: DropInfo) {
        guard validateDrop(info: info) else { return }
        let next = SidebarDropIndicator(
            groupKey: groupKey,
            targetID: targetID,
            placeAfter: shouldPlaceAfter(info)
        )
        if dragState.dropIndicator != next {
            dragState.dropIndicator = next
        }
    }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        guard validateDrop(info: info) else {
            if dragState.dropIndicator?.groupKey == groupKey && dragState.dropIndicator?.targetID == targetID {
                dragState.dropIndicator = nil
            }
            return DropProposal(operation: .cancel)
        }
        let next = SidebarDropIndicator(
            groupKey: groupKey,
            targetID: targetID,
            placeAfter: shouldPlaceAfter(info)
        )
        if dragState.dropIndicator != next {
            dragState.dropIndicator = next
        }
        return DropProposal(operation: .move)
    }

    func dropExited(info: DropInfo) {
        if dragState.dropIndicator?.groupKey == groupKey && dragState.dropIndicator?.targetID == targetID {
            dragState.dropIndicator = nil
        }
    }

    func performDrop(info: DropInfo) -> Bool {
        guard info.hasItemsConforming(to: [sidebarReorderUTType]),
              let drag = dragState.activeDrag,
              drag.groupKey == groupKey,
              drag.itemID != targetID
        else {
            dragState.activeDrag = nil
            dragState.dropIndicator = nil
            return false
        }
        let after = shouldPlaceAfter(info)
        dragState.activeDrag = nil
        dragState.dropIndicator = nil
        onReorder(drag.itemID, targetID, after)
        return true
    }
}

// MARK: - Main macOS Sidebar

/// Obsidian Prism left sidebar for macOS:
/// - Collapsible Zen Rail (`56pt`) or resizable full sidebar (`200...360pt`)
/// - Multi-host filter strip (`All | This Mac | Remote...`) pinned above the scroll area
/// - Cross-host Active section (waiting, running, background, unread, failed; auto-hides when idle)
/// - Global Pinned group (pinned project folders + pinned sessions across scoped hosts)
/// - Project folders with `+ Add Project`, hover `+ New Session` / `•••` / right-click menu,
///   disambiguated duplicate names, `No project` scratch group, and 5-row cap + "Show N more"
///   (while keeping running, waiting, and active sessions in sight)
/// - Parent/child session trees with `TreeLine` connectors; agent subagents folded into compact
///   row badges with interactive popover lists
/// - Compact single-line rows with Agent brand mark (desaturated when prompt cache expired),
///   priority status slot, inline rename via context menu, full right-click actions, and floating hover card
struct MacSidebarView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.prismMotionTier) private var motionTier
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Bindable var state: SartoState
    @Binding var isCollapsed: Bool
    let onOpenNewSession: (String?, String?, Bool, String?) -> Void
    let onOpenSettings: () -> Void
    let onOpenAccountSettings: () -> Void
    let onOpenRemoteSettings: () -> Void
    let onOpenProjectTerminal: (String, String) -> Void
    let onOpenRemoteFolderPicker: (String, String?) -> Void
    let onClosePopovers: () -> Void
    let onHoverPreviewChanged: (SidebarHoverPreview?) -> Void

    @AppStorage("sarto.sidebar.hostFilter") private var hostFilterRaw: String = ""
    @State private var collapsedHosts: Set<String> = MacSidebarView.loadCollapsedHosts()
    @State private var collapsedGroups: Set<String> = []
    @State private var expandedAllGroups: Set<String> = []
    @State private var expandedArchivedHosts: Set<String> = []
    @State private var expandedParents: [String: Bool] = [:]
    @State private var showFinishedSubagents = false
    @State private var inlineRenamingKey: String? = nil
    @State private var inlineRenameDraft: String = ""
    @State private var pendingDeleteTarget: (hostId: String, session: SessionSummary)? = nil
    @State private var pendingRemoveTarget: (hostId: String, project: ProjectInfo)? = nil
    @State private var addProjectHovered = false
    @State private var activeHeaderHovered = false
    @State private var dragState = SidebarDragState()
    @State private var indexCachePool = MultiHostSidebarIndexCache()

    private static let collapsedHostsDefaultsKey = "sarto.sidebar.collapsedHosts"
    private static let activeGroupKey = "__active__"
    private static let pinnedGroupKey = "__pinned__"
    private static let noProjectGroupKey = "__no_project__"

    private static func loadCollapsedHosts() -> Set<String> {
        Set(UserDefaults.standard.stringArray(forKey: collapsedHostsDefaultsKey) ?? [])
    }

    private static func saveCollapsedHosts(_ set: Set<String>) {
        UserDefaults.standard.set(Array(set), forKey: collapsedHostsDefaultsKey)
    }

    private var shownSessionID: String? {
        state.showStudioHome ? nil : state.selectedSessionSummary?.id
    }

    private func scopedKey(hostId: String, _ raw: String) -> String {
        state.hasMultipleHosts ? "\(hostId)::\(raw)" : raw
    }

    private func resolvedHostFilter(in hostIDs: [String]) -> String? {
        guard !hostFilterRaw.isEmpty, hostIDs.contains(hostFilterRaw) else { return nil }
        return hostFilterRaw
    }

    var body: some View {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let multiHost = state.hasMultipleHosts
        let allHostIDs = multiHost ? state.unifiedHostIDs : [state.activeHostID]
        let effectiveFilter = multiHost ? resolvedHostFilter(in: allHostIDs) : nil
        let visibleHostIDs = effectiveFilter.map { [$0] } ?? allHostIDs
        let isFilteredSingleHost = multiHost && effectiveFilter != nil

        VStack(spacing: 0) {
            sidebarHeader()

            VStack(spacing: 2) {
                sidebarNavButton(
                    title: l10n.tr("sidebar.newChat"),
                    icon: "square.and.pencil",
                    shortcut: "⌘N",
                    isActive: state.showStudioHome
                ) {
                    onHoverPreviewChanged(nil)
                    withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                        onClosePopovers()
                        let targetHostID: String = {
                            if let filtered = effectiveFilter,
                               let snap = state.sidebarHostSnapshot(filtered),
                               snap.isLocal || snap.isOnline {
                                return filtered
                            }
                            return state.activeHostID
                        }()
                        onOpenNewSession(targetHostID, nil, false, nil)
                    }
                }

                sidebarNavButton(
                    title: l10n.tr("sidebar.searchSessions"),
                    icon: "magnifyingglass",
                    shortcut: "⌘K",
                    isActive: state.showGlobalSearchSheet
                ) {
                    onHoverPreviewChanged(nil)
                    onClosePopovers()
                    state.showGlobalSearchSheet = true
                }

                sidebarNavButton(
                    title: l10n.tr("sidebar.importCli"),
                    icon: "square.and.arrow.down",
                    shortcut: nil,
                    isActive: state.showImportSessionsSheet
                ) {
                    onHoverPreviewChanged(nil)
                    onClosePopovers()
                    state.showImportSessionsSheet = true
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 10)

            Rectangle().fill(tokens.borderEtched).frame(height: 1).padding(.horizontal, 12)

            if !isCollapsed && multiHost {
                MacSidebarMultiHostLeaf(state: state, hostIDs: allHostIDs) { hosts in
                    MacSidebarHostFilterBar(
                        hosts: hosts,
                        indexCachePool: indexCachePool,
                        selectedHostID: effectiveFilter,
                        onSelect: { next in
                            onHoverPreviewChanged(nil)
                            withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                hostFilterRaw = next ?? ""
                            }
                        }
                    )
                }
            }

            ScrollView {
                if isCollapsed {
                    collapsedZenRailList(multiHost: multiHost, nowMs: nowMs)
                } else if multiHost {
                    // Top cross-host Active + Pinned leaves observe only scoped hosts; each host
                    // tree leaf below reads only its own host, so untouched hosts stay quiet.
                    LazyVStack(alignment: .leading, spacing: 2) {
                        MacSidebarMultiHostLeaf(state: state, hostIDs: visibleHostIDs) { scopedHosts in
                            let leafNowMs = Date().timeIntervalSince1970 * 1000.0
                            activeSectionView(
                                hosts: scopedHosts,
                                showHostBadges: !isFilteredSingleHost,
                                nowMs: leafNowMs
                            )
                            globalPinnedSectionView(
                                hosts: scopedHosts,
                                showHostBadges: !isFilteredSingleHost,
                                nowMs: leafNowMs
                            )
                        }

                        BotSidebarSectionView(state: state)

                        ForEach(Array(visibleHostIDs.enumerated()), id: \.element) { idx, hostId in
                            MacSidebarHostLeaf(state: state, hostId: hostId) { host in
                                hostSectionView(
                                    host: host,
                                    isFirst: idx == 0,
                                    isFilteredSingleHost: isFilteredSingleHost,
                                    nowMs: Date().timeIntervalSince1970 * 1000.0
                                )
                            }
                        }
                    }
                    .padding(.horizontal, 7)
                    .padding(.top, 8)
                    .padding(.bottom, 14)
                } else {
                    singleHostTreeContent(host: state.activeHostSnapshot, nowMs: nowMs)
                        .padding(.horizontal, 7)
                        .padding(.top, 8)
                        .padding(.bottom, 14)
                }
            }
            .scrollIndicators(.hidden)

            Spacer(minLength: 0)

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            sidebarFooter()
        }
        .alert(
            l10n.tr(
                "sidebar.deleteConfirmTitle",
                pendingDeleteTarget?.session.title ?? l10n.tr("sidebar.untitledSession")
            ),
            isPresented: Binding(
                get: { pendingDeleteTarget != nil },
                set: { if !$0 { pendingDeleteTarget = nil } }
            )
        ) {
            Button(l10n.tr("sidebar.cancel"), role: .cancel) {
                pendingDeleteTarget = nil
            }
            Button(l10n.tr("sidebar.confirmDelete"), role: .destructive) {
                if let target = pendingDeleteTarget {
                    pendingDeleteTarget = nil
                    Task { await state.deleteSession(id: target.session.id, onHost: target.hostId) }
                }
            }
        } message: {
            Text(l10n.tr("sidebar.deleteConfirmMessage"))
        }
        .alert(
            l10n.tr("sidebar.projectRemoveTitle", pendingRemoveTarget?.project.name ?? ""),
            isPresented: Binding(
                get: { pendingRemoveTarget != nil },
                set: { if !$0 { pendingRemoveTarget = nil } }
            )
        ) {
            Button(l10n.tr("sidebar.cancel"), role: .cancel) {
                pendingRemoveTarget = nil
            }
            Button(l10n.tr("sidebar.confirmRemove"), role: .destructive) {
                if let target = pendingRemoveTarget {
                    pendingRemoveTarget = nil
                    Task { await state.removeProject(path: target.project.path, onHost: target.hostId) }
                }
            }
        } message: {
            Text(l10n.tr("sidebar.projectRemoveMessage"))
        }
    }

    // MARK: - Single-Host & Unified Multi-Host Tree Builders

    @ViewBuilder
    private func singleHostTreeContent(host: UnifiedHostSnapshot, nowMs: Double) -> some View {
        let index = indexCachePool.index(for: host.id, sessions: host.sessions)
        let allProjects = host.projects + index.orphanProjects(knownProjects: host.projects)
        let nameHints = SidebarTreeBuilder.projectNameHints(for: allProjects)
        let hasNoProject = index.hasNoProject
        let noProjectPinned = host.noProjectInfo.pinnedAt != nil
        let pinnedProjects = allProjects.filter(\.isPinned)
        let regularProjects = allProjects.filter { !$0.isPinned }
        let pinnedSessions = index.pinned
        let hasPinnedContent = !pinnedProjects.isEmpty || (noProjectPinned && hasNoProject) || !pinnedSessions.isEmpty
        let archivedList = index.archived

        LazyVStack(alignment: .leading, spacing: 2) {
            activeSectionView(
                hosts: [host],
                showHostBadges: false,
                nowMs: nowMs
            )

            if hasPinnedContent {
                pinnedSectionView(
                    host: host,
                    index: index,
                    pinnedProjects: pinnedProjects,
                    noProjectPinned: noProjectPinned && hasNoProject,
                    nameHints: nameHints,
                    nowMs: nowMs
                )
            }

            BotSidebarSectionView(state: state)

            projectsSectionHeader()

            if regularProjects.isEmpty && (!hasNoProject || noProjectPinned) && !hasPinnedContent {
                Text(l10n.tr("sidebar.emptyProjects"))
                    .font(.system(size: 11.5))
                    .foregroundStyle(tokens.placeholder)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
            }

            if hasNoProject && !noProjectPinned {
                projectFolderSection(
                    host: host,
                    project: nil,
                    hint: nil,
                    nodes: index.scratch,
                    nowMs: nowMs
                )
            }

            let knownProjectPaths = Set(host.projects.map(\.path))
            let draggableRegularPaths = regularProjects.filter { knownProjectPaths.contains($0.path) }.map(\.path)
            ForEach(regularProjects) { project in
                let folderDrag: SidebarFolderDragConfig? = knownProjectPaths.contains(project.path)
                    ? SidebarFolderDragConfig(
                        groupKey: "regproj::\(host.id)",
                        itemID: project.path,
                        onReorder: { movedPath, targetPath, placeAfter in
                            guard let nextOrder = SidebarTreeBuilder.reorderRowIDs(
                                draggableRegularPaths,
                                movedID: movedPath,
                                targetID: targetPath,
                                placeAfter: placeAfter
                            ),
                                  let idx = nextOrder.firstIndex(of: movedPath)
                            else { return }
                            let beforePath: String? = (idx + 1 < nextOrder.count) ? nextOrder[idx + 1] : nil
                            withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                state.reorderProject(path: movedPath, before: beforePath, onHost: host.id)
                            }
                        }
                    )
                    : nil
                projectFolderSection(
                    host: host,
                    project: project,
                    hint: nameHints[project.path],
                    nodes: index.nodes(forProject: project.path),
                    folderDrag: folderDrag,
                    nowMs: nowMs
                )
            }

            if !archivedList.isEmpty {
                archivedSectionView(host: host, archived: archivedList, nowMs: nowMs)
            }
        }
    }

    @ViewBuilder
    private func hostSectionView(
        host: UnifiedHostSnapshot,
        isFirst: Bool,
        isFilteredSingleHost: Bool,
        nowMs: Double
    ) -> some View {
        let isOpen = isFilteredSingleHost || !collapsedHosts.contains(host.id)
        let isActiveHost = state.activeHostID == host.id
        let index = indexCachePool.index(for: host.id, sessions: host.sessions)
        let allProjects = host.projects + index.orphanProjects(knownProjects: host.projects)
        let nameHints = SidebarTreeBuilder.projectNameHints(for: allProjects)
        let hasNoProject = index.hasNoProject
        let noProjectPinned = host.noProjectInfo.pinnedAt != nil
        let pinnedProjects = allProjects.filter(\.isPinned)
        let regularProjects = allProjects.filter { !$0.isPinned }
        let pinnedSessions = index.pinned
        let hasPinnedContent = !pinnedProjects.isEmpty || (noProjectPinned && hasNoProject) || !pinnedSessions.isEmpty
        let archivedList = index.archived

        if !isFirst {
            Rectangle()
                .fill(tokens.borderEtched)
                .frame(height: 1)
                .padding(.horizontal, 8)
                .padding(.top, 7)
                .padding(.bottom, 5)
        }

        if isFilteredSingleHost && host.isLocal {
            projectsSectionHeader(forHost: host.id)
        } else {
            MacSidebarHostHeaderRow(
                host: host,
                isOpen: isOpen,
                isActiveHost: isActiveHost,
                isCollapsible: !isFilteredSingleHost,
                onToggle: {
                    guard !isFilteredSingleHost else { return }
                    toggleHost(host.id)
                },
                onNewSession: host.isOnline ? {
                    onHoverPreviewChanged(nil)
                    onClosePopovers()
                    onOpenNewSession(host.id, nil, false, nil)
                } : nil,
                onAddProject: (host.isLocal || host.isOnline) ? {
                    presentAddProjectPanel(forHost: host.id)
                } : nil,
                onManageDevices: {
                    onHoverPreviewChanged(nil)
                    onClosePopovers()
                    onOpenRemoteSettings()
                }
            )
        }

        if isOpen {
            if !host.isOnline && host.sessions.isEmpty && host.projects.isEmpty {
                HStack(spacing: 6) {
                    if host.isConnecting {
                        PrismTurnDotsView(phase: .thinking, size: 10)
                        Text(l10n.tr("sidebar.host.connecting"))
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.placeholder)
                    } else {
                        Text(host.error ?? l10n.tr("sidebar.host.offlineEmpty"))
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.placeholder)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 14)
                .frame(height: 26)
            } else if host.isOnline && !host.isLoaded && host.sessions.isEmpty && host.projects.isEmpty {
                HStack(spacing: 6) {
                    PrismTurnDotsView(phase: .thinking, size: 10)
                    Text(l10n.tr("sidebar.host.loading"))
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.placeholder)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 14)
                .frame(height: 26)
            } else {
                if regularProjects.isEmpty && (!hasNoProject || noProjectPinned) && !hasPinnedContent {
                    Text(l10n.tr("sidebar.emptyProjects"))
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.placeholder)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                }

                if hasNoProject && !noProjectPinned {
                    projectFolderSection(
                        host: host,
                        project: nil,
                        hint: nil,
                        nodes: index.scratch,
                        nowMs: nowMs
                    )
                }

                let knownProjectPaths = Set(host.projects.map(\.path))
                let draggableRegularPaths = regularProjects.filter { knownProjectPaths.contains($0.path) }.map(\.path)
                ForEach(regularProjects, id: \.path) { project in
                    let folderDrag: SidebarFolderDragConfig? = knownProjectPaths.contains(project.path)
                        ? SidebarFolderDragConfig(
                            groupKey: "regproj::\(host.id)",
                            itemID: project.path,
                            onReorder: { movedPath, targetPath, placeAfter in
                                guard let nextOrder = SidebarTreeBuilder.reorderRowIDs(
                                    draggableRegularPaths,
                                    movedID: movedPath,
                                    targetID: targetPath,
                                    placeAfter: placeAfter
                                ),
                                      let idx = nextOrder.firstIndex(of: movedPath)
                                else { return }
                                let beforePath: String? = (idx + 1 < nextOrder.count) ? nextOrder[idx + 1] : nil
                                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                    state.reorderProject(path: movedPath, before: beforePath, onHost: host.id)
                                }
                            }
                        )
                        : nil
                    projectFolderSection(
                        host: host,
                        project: project,
                        hint: nameHints[project.path],
                        nodes: index.nodes(forProject: project.path),
                        folderDrag: folderDrag,
                        nowMs: nowMs
                    )
                    .id("\(host.id)::proj::\(project.path)")
                }

                if !archivedList.isEmpty {
                    archivedSectionView(host: host, archived: archivedList, nowMs: nowMs)
                }
            }
        }
    }

    // MARK: - Header & Top Nav

    private func sidebarHeader() -> some View {
        HStack(spacing: 8) {
            if !isCollapsed {
                HStack(spacing: 7) {
                    SartoSpectrumEmblem(size: 19)
                    Text(SartoBrand.name)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                }
                .allowsHitTesting(false)
                Spacer()
            } else {
                Spacer()
            }

            Button {
                onHoverPreviewChanged(nil)
                withAnimation(PrismSpringSpec.default.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                    isCollapsed.toggle()
                }
            } label: {
                Image(systemName: isCollapsed ? "sidebar.right" : "sidebar.left")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(tokens.mutedForeground)
                    .frame(width: 28, height: 28)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(tokens.hoverWash.opacity(0.6))
                    )
            }
            .buttonStyle(.plain)
            .help(isCollapsed ? l10n.tr("sidebar.expandTooltip") : l10n.tr("sidebar.collapseTooltip"))

            if isCollapsed {
                Spacer()
            }
        }
        .padding(.horizontal, isCollapsed ? 0 : 12)
        .padding(.top, 38)
        .padding(.bottom, 10)
        .background(WindowTitleBarDragArea())
    }

    private func sidebarNavButton(
        title: String,
        icon: String,
        shortcut: String?,
        isActive: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(isActive ? tokens.primary : tokens.mutedForeground)
                    .frame(width: 18)
                if !isCollapsed {
                    Text(title)
                        .font(.system(size: 12.5, weight: isActive ? .semibold : .medium))
                        .foregroundStyle(isActive ? tokens.foreground : tokens.secondaryForeground)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let shortcut {
                        Text(shortcut)
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(tokens.placeholder)
                    }
                }
            }
            .padding(.horizontal, isCollapsed ? 0 : 9)
            .frame(maxWidth: .infinity, alignment: isCollapsed ? .center : .leading)
            .frame(height: 30)
            .background(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .fill(isActive ? tokens.activeWash : Color.clear)
            )
            .overlay(alignment: .leading) {
                if isActive && !isCollapsed {
                    Capsule()
                        .fill(tokens.primary)
                        .frame(width: 2.5, height: 15)
                        .shadow(color: tokens.primary.opacity(0.6), radius: 4)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(title)
    }

    // MARK: - Active, Pinned & Projects Sections

    @ViewBuilder
    private func activeSectionView(
        hosts: [UnifiedHostSnapshot],
        showHostBadges: Bool,
        nowMs: Double
    ) -> some View {
        let collected: (items: [SidebarScopedSessionItem], waiting: Int, running: Int) = {
            var list: [SidebarScopedSessionItem] = []
            var waiting = 0
            var running = 0
            for host in hosts where host.isOnline {
                let idx = indexCachePool.index(for: host.id, sessions: host.sessions)
                waiting += idx.activeWaitingCount
                running += idx.activeRunningCount
                for node in idx.active {
                    list.append(SidebarScopedSessionItem(host: host, node: node))
                }
            }
            if hosts.count > 1 {
                list.sort { lhs, rhs in
                    if SidebarTreeBuilder.isActiveBefore(lhs.node, rhs.node) { return true }
                    if SidebarTreeBuilder.isActiveBefore(rhs.node, lhs.node) { return false }
                    return lhs.id < rhs.id
                }
            }
            return (list, waiting, running)
        }()

        if !collected.items.isEmpty {
            let isOpen = !collapsedGroups.contains(Self.activeGroupKey)

            VStack(alignment: .leading, spacing: 1) {
                Button {
                    toggleGroup(Self.activeGroupKey)
                } label: {
                    HStack(spacing: 5) {
                        Text(l10n.tr("sidebar.activeSection"))
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .tracking(0.6)
                            .foregroundStyle(tokens.placeholder)
                            .lineLimit(1)
                            .fixedSize()

                        Text("\(collected.items.count)")
                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(tokens.primary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.primarySoft))

                        Image(systemName: "chevron.right")
                            .font(.system(size: 8, weight: .bold))
                            .foregroundStyle(tokens.placeholder.opacity(0.8))
                            .rotationEffect(.degrees(isOpen ? 90 : 0))

                        Spacer(minLength: 4)

                        if collected.waiting > 0 || collected.running > 0 {
                            HStack(spacing: 4) {
                                if collected.waiting > 0 {
                                    Text(l10n.tr("sidebar.activeSummary.waiting", collected.waiting))
                                        .foregroundStyle(tokens.warning)
                                }
                                if collected.waiting > 0 && collected.running > 0 {
                                    Text("·")
                                        .foregroundStyle(tokens.placeholder)
                                }
                                if collected.running > 0 {
                                    Text(l10n.tr("sidebar.activeSummary.running", collected.running))
                                        .foregroundStyle(tokens.primary)
                                }
                            }
                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .lineLimit(1)
                            .truncationMode(.tail)
                        }
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3.5)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(activeHeaderHovered ? tokens.hoverWash : Color.clear)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { activeHeaderHovered = $0 }
                .onDisappear { activeHeaderHovered = false }

                if isOpen {
                    ForEach(collected.items) { item in
                        sessionTreeNodeView(
                            host: item.host,
                            node: item.node,
                            indent: false,
                            sectionTag: "active",
                            hostBadgeName: (showHostBadges && !item.host.isLocal) ? item.host.name : nil,
                            nowMs: nowMs
                        )
                        .id("active::\(item.id)")
                    }
                }
            }
            .padding(.horizontal, 3)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: tokens.rMD + 1, style: .continuous)
                    .fill(tokens.surface1.opacity(tokens.palette.isDark ? 0.62 : 0.72))
            )
            .overlay(
                RoundedRectangle(cornerRadius: tokens.rMD + 1, style: .continuous)
                    .strokeBorder(tokens.borderEtched, lineWidth: 1)
            )
            .padding(.bottom, 6)
        }
    }

    @ViewBuilder
    private func globalPinnedSectionView(
        hosts: [UnifiedHostSnapshot],
        showHostBadges: Bool,
        nowMs: Double
    ) -> some View {
        if !state.hasMultipleHosts, hosts.count == 1, let singleHost = hosts.first {
            let idx = indexCachePool.index(for: singleHost.id, sessions: singleHost.sessions)
            let allProjects = singleHost.projects + idx.orphanProjects(knownProjects: singleHost.projects)
            let nameHints = SidebarTreeBuilder.projectNameHints(for: allProjects)
            let hasNoProject = idx.hasNoProject
            let noProjectPinned = singleHost.noProjectInfo.pinnedAt != nil
            let pinnedProjects = allProjects.filter(\.isPinned)
            let hasPinnedContent = !pinnedProjects.isEmpty || (noProjectPinned && hasNoProject) || !idx.pinned.isEmpty
            if hasPinnedContent {
                pinnedSectionView(
                    host: singleHost,
                    index: idx,
                    pinnedProjects: pinnedProjects,
                    noProjectPinned: noProjectPinned && hasNoProject,
                    nameHints: nameHints,
                    nowMs: nowMs
                )
            }
        } else {
            let prefsHost = state.sidebarHostSnapshot(SartoState.localHostID) ?? hosts.first
            let prefsHostId = prefsHost?.id ?? state.activeHostID
            let pinnedSort = prefsHost?.noProjectInfo.pinnedSessionSort ?? .pin
            let savedPinnedSessionOrder = prefsHost?.noProjectInfo.pinnedSessionOrder
            let savedPinnedProjectOrder = prefsHost?.noProjectInfo.pinnedProjectOrder
            let untitledLabel = l10n.tr("sidebar.untitledSession")

            let collected: (projects: [SidebarPinnedProjectItem], sessions: [SidebarScopedSessionItem]) = {
                var rawProjects: [SidebarPinnedProjectItem] = []
                var rawSessions: [SidebarScopedSessionItem] = []
                for host in hosts {
                    let idx = indexCachePool.index(for: host.id, sessions: host.sessions)
                    let allProjects = host.projects + idx.orphanProjects(knownProjects: host.projects)
                    let nameHints = SidebarTreeBuilder.projectNameHints(for: allProjects)

                    if let scratchPin = host.noProjectInfo.pinnedAt, idx.hasNoProject {
                        rawProjects.append(
                            SidebarPinnedProjectItem(
                                host: host,
                                project: nil,
                                hint: nil,
                                nodes: idx.scratch,
                                pinnedAt: scratchPin
                            )
                        )
                    }
                    for project in allProjects where project.isPinned {
                        rawProjects.append(
                            SidebarPinnedProjectItem(
                                host: host,
                                project: project,
                                hint: nameHints[project.path],
                                nodes: idx.nodes(forProject: project.path),
                                pinnedAt: project.pinnedAt ?? 0
                            )
                        )
                    }
                    for node in idx.pinned {
                        rawSessions.append(SidebarScopedSessionItem(host: host, node: node))
                    }
                }
                let sortedProjects = SidebarTreeBuilder.sortPinnedGroups(
                    rawProjects,
                    pinnedOrder: savedPinnedProjectOrder,
                    keyOf: { pinnedProjectKey(host: $0.host, project: $0.project) },
                    pinnedAtOf: { $0.pinnedAt }
                )

                var sessionByKey: [String: SidebarScopedSessionItem] = [:]
                sessionByKey.reserveCapacity(rawSessions.count)
                var uniqueSessions: [SidebarScopedSessionItem] = []
                uniqueSessions.reserveCapacity(rawSessions.count)
                for item in rawSessions {
                    let compositeKey = pinnedSessionKey(host: item.host, sessionID: item.node.id)
                    if sessionByKey[compositeKey] == nil {
                        sessionByKey[compositeKey] = item
                        uniqueSessions.append(item)
                    }
                }

                let sortedSessions = sortScopedPinnedSessions(
                    uniqueSessions,
                    sessionByKey: sessionByKey,
                    mode: pinnedSort,
                    customOrder: savedPinnedSessionOrder,
                    untitledLabel: untitledLabel
                )
                return (sortedProjects, sortedSessions)
            }()

            if !collected.projects.isEmpty || !collected.sessions.isEmpty {
                let isOpen = !collapsedGroups.contains(Self.pinnedGroupKey)
                let allPinnedProjectKeys = collected.projects.map { pinnedProjectKey(host: $0.host, project: $0.project) }
                let allPinnedSessionKeys = collected.sessions.map { pinnedSessionKey(host: $0.host, sessionID: $0.node.id) }

                pinnedSectionHeaderRow(
                    isOpen: isOpen,
                    hasSessions: !collected.sessions.isEmpty,
                    currentSort: pinnedSort,
                    onToggle: { toggleGroup(Self.pinnedGroupKey) },
                    onSelectSort: { mode in
                        let initialOrder: [String]? = (mode == .custom && (savedPinnedSessionOrder?.isEmpty ?? true))
                            ? allPinnedSessionKeys
                            : nil
                        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                            state.reorderProjectSessions(
                                path: nil,
                                pinned: true,
                                sort: mode,
                                order: initialOrder,
                                onHost: prefsHostId
                            )
                        }
                    }
                )

                if isOpen {
                    ForEach(collected.projects) { item in
                        let itemKey = pinnedProjectKey(host: item.host, project: item.project)
                        let drag = SidebarFolderDragConfig(
                            groupKey: "global-pinproj",
                            itemID: itemKey,
                            onReorder: { movedID, targetID, placeAfter in
                                guard let nextOrder = SidebarTreeBuilder.reorderFilteredRowIDs(
                                    visibleIDs: allPinnedProjectKeys,
                                    existingOrder: savedPinnedProjectOrder,
                                    movedID: movedID,
                                    targetID: targetID,
                                    placeAfter: placeAfter
                                ) else { return }
                                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                    state.reorderPinnedProjects(nextOrder, onHost: prefsHostId)
                                }
                            }
                        )
                        projectFolderSection(
                            host: item.host,
                            project: item.project,
                            hint: item.hint,
                            nodes: item.nodes,
                            hostBadgeName: (showHostBadges && !item.host.isLocal) ? item.host.name : nil,
                            folderDrag: drag,
                            nowMs: nowMs
                        )
                        .id("global-pinproj::\(item.id)")
                    }
                    ForEach(collected.sessions) { item in
                        let sessionKey = pinnedSessionKey(host: item.host, sessionID: item.node.id)
                        sessionTreeNodeView(
                            host: item.host,
                            node: item.node,
                            indent: false,
                            sectionTag: "pinned",
                            hostBadgeName: (showHostBadges && !item.host.isLocal) ? item.host.name : nil,
                            nowMs: nowMs
                        )
                        .onDrag {
                            onHoverPreviewChanged(nil)
                            dragState.activeDrag = SidebarDragPayload(groupKey: "global-pinsess", itemID: sessionKey)
                            return makeSidebarDragProvider(groupKey: "global-pinsess", itemID: sessionKey)
                        }
                        .onDrop(
                            of: [sidebarReorderUTType],
                            delegate: SidebarReorderDropDelegate(
                                groupKey: "global-pinsess",
                                targetID: sessionKey,
                                rowHeight: 27,
                                dragState: dragState,
                                onReorder: { movedID, targetID, placeAfter in
                                    guard let nextOrder = SidebarTreeBuilder.reorderFilteredRowIDs(
                                        visibleIDs: allPinnedSessionKeys,
                                        existingOrder: savedPinnedSessionOrder,
                                        movedID: movedID,
                                        targetID: targetID,
                                        placeAfter: placeAfter
                                    ) else { return }
                                    withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                        state.reorderProjectSessions(
                                            path: nil,
                                            pinned: true,
                                            sort: .custom,
                                            order: nextOrder,
                                            onHost: prefsHostId
                                        )
                                    }
                                }
                            )
                        )
                        .overlay {
                            SidebarDropIndicatorOverlay(dragState: dragState, groupKey: "global-pinsess", targetID: sessionKey)
                        }
                        .id("global-pinsess::\(item.id)")
                    }
                    Spacer().frame(height: 6)
                }
            }
        }
    }

    @ViewBuilder
    private func pinnedSectionView(
        host: UnifiedHostSnapshot,
        index: SidebarSessionIndex,
        pinnedProjects: [ProjectInfo],
        noProjectPinned: Bool,
        nameHints: [String: String],
        nowMs: Double
    ) -> some View {
        let pinKey = scopedKey(hostId: host.id, Self.pinnedGroupKey)
        let isOpen = !collapsedGroups.contains(pinKey)
        let pinnedSort = host.noProjectInfo.pinnedSessionSort ?? .pin
        let savedPinnedSessionOrder = host.noProjectInfo.pinnedSessionOrder
        let untitledLabel = l10n.tr("sidebar.untitledSession")

        let sortedPinnedProjects: [SidebarPinnedProjectItem] = {
            var raw: [SidebarPinnedProjectItem] = []
            if noProjectPinned {
                raw.append(
                    SidebarPinnedProjectItem(
                        host: host,
                        project: nil,
                        hint: nil,
                        nodes: index.scratch,
                        pinnedAt: host.noProjectInfo.pinnedAt ?? 0
                    )
                )
            }
            for project in pinnedProjects {
                raw.append(
                    SidebarPinnedProjectItem(
                        host: host,
                        project: project,
                        hint: nameHints[project.path],
                        nodes: index.nodes(forProject: project.path),
                        pinnedAt: project.pinnedAt ?? 0
                    )
                )
            }
            return SidebarTreeBuilder.sortPinnedGroups(
                raw,
                pinnedOrder: host.noProjectInfo.pinnedProjectOrder,
                keyOf: { $0.project?.path ?? NoProjectInfo.pinnedKey },
                pinnedAtOf: { $0.pinnedAt }
            )
        }()

        let sortedPinnedSessions = SidebarTreeBuilder.sortPinnedNodes(
            index.pinned,
            mode: pinnedSort,
            customOrder: savedPinnedSessionOrder,
            unlistedPlacement: .bottom,
            untitledLabel: untitledLabel
        )
        let allPinnedProjectKeys = sortedPinnedProjects.map { $0.project?.path ?? NoProjectInfo.pinnedKey }
        let allPinnedSessionIDs = sortedPinnedSessions.map(\.id)

        pinnedSectionHeaderRow(
            isOpen: isOpen,
            hasSessions: !sortedPinnedSessions.isEmpty,
            currentSort: pinnedSort,
            onToggle: { toggleGroup(pinKey) },
            onSelectSort: { mode in
                let initialOrder: [String]? = (mode == .custom && (savedPinnedSessionOrder?.isEmpty ?? true))
                    ? allPinnedSessionIDs
                    : nil
                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                    state.reorderProjectSessions(
                        path: nil,
                        pinned: true,
                        sort: mode,
                        order: initialOrder,
                        onHost: host.id
                    )
                }
            }
        )

        if isOpen {
            ForEach(sortedPinnedProjects) { item in
                let itemKey = item.project?.path ?? NoProjectInfo.pinnedKey
                let drag = SidebarFolderDragConfig(
                    groupKey: "pinproj::\(host.id)",
                    itemID: itemKey,
                    onReorder: { movedID, targetID, placeAfter in
                        guard let nextOrder = SidebarTreeBuilder.reorderRowIDs(
                            allPinnedProjectKeys,
                            movedID: movedID,
                            targetID: targetID,
                            placeAfter: placeAfter
                        ) else { return }
                        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                            state.reorderPinnedProjects(nextOrder, onHost: host.id)
                        }
                    }
                )
                projectFolderSection(
                    host: host,
                    project: item.project,
                    hint: item.hint,
                    nodes: item.nodes,
                    folderDrag: drag,
                    nowMs: nowMs
                )
                .id("\(host.id)::pinproj::\(itemKey)")
            }
            ForEach(sortedPinnedSessions) { node in
                sessionTreeNodeView(host: host, node: node, indent: false, sectionTag: "pinned", nowMs: nowMs)
                    .onDrag {
                        onHoverPreviewChanged(nil)
                        dragState.activeDrag = SidebarDragPayload(groupKey: "pinsess::\(host.id)", itemID: node.id)
                        return makeSidebarDragProvider(groupKey: "pinsess::\(host.id)", itemID: node.id)
                    }
                    .onDrop(
                        of: [sidebarReorderUTType],
                        delegate: SidebarReorderDropDelegate(
                            groupKey: "pinsess::\(host.id)",
                            targetID: node.id,
                            rowHeight: 27,
                            dragState: dragState,
                            onReorder: { movedID, targetID, placeAfter in
                                guard let nextOrder = SidebarTreeBuilder.reorderRowIDs(
                                    allPinnedSessionIDs,
                                    movedID: movedID,
                                    targetID: targetID,
                                    placeAfter: placeAfter
                                ) else { return }
                                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                    state.reorderProjectSessions(
                                        path: nil,
                                        pinned: true,
                                        sort: .custom,
                                        order: nextOrder,
                                        onHost: host.id
                                    )
                                }
                            }
                        )
                    )
                    .overlay {
                        SidebarDropIndicatorOverlay(dragState: dragState, groupKey: "pinsess::\(host.id)", targetID: node.id)
                    }
                    .id("\(host.id)::pinsess::\(node.id)")
            }
            Spacer().frame(height: 6)
        }
    }

    private func pinnedSectionHeaderRow(
        isOpen: Bool,
        hasSessions: Bool,
        currentSort: PinnedSessionSortMode,
        onToggle: @escaping () -> Void,
        onSelectSort: @escaping (PinnedSessionSortMode) -> Void
    ) -> some View {
        PinnedSectionHeaderRow(
            isOpen: isOpen,
            hasSessions: hasSessions,
            currentSort: currentSort,
            sortLabel: { pinnedSortLabel(for: $0) },
            onToggle: onToggle,
            onSelectSort: onSelectSort
        )
    }

    private func projectsSectionHeader(forHost hostId: String? = nil) -> some View {
        let targetHostId = hostId ?? state.activeHostID
        let canAddProject = state.hostSession(for: targetHostId) != nil
            || state.sidebarHostSnapshot(targetHostId)?.isOnline == true
        return HStack(spacing: 6) {
            Text(l10n.tr("sidebar.projectsSection"))
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .tracking(0.6)
                .foregroundStyle(tokens.placeholder)
            Spacer()
            Button {
                presentAddProjectPanel(forHost: targetHostId)
            } label: {
                Image(systemName: "folder.badge.plus")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(addProjectHovered ? tokens.foreground : tokens.mutedForeground)
                    .frame(width: 22, height: 22)
                    .background(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .fill(addProjectHovered ? tokens.hoverWash : Color.clear)
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!canAddProject)
            .opacity(canAddProject ? 1.0 : 0.45)
            .onHover { addProjectHovered = canAddProject && $0 }
            .help(l10n.tr("sidebar.addProject"))
        }
        .padding(.horizontal, 9)
        .padding(.top, 4)
        .padding(.bottom, 3)
    }

    @ViewBuilder
    private func projectFolderSection(
        host: UnifiedHostSnapshot,
        project: ProjectInfo?,
        hint: String?,
        nodes: [SidebarSessionNode],
        hostBadgeName: String? = nil,
        folderDrag: SidebarFolderDragConfig? = nil,
        nowMs: Double
    ) -> some View {
        let rawGroupKey = project?.path ?? Self.noProjectGroupKey
        let groupKey = scopedKey(hostId: host.id, rawGroupKey)
        let isOpen = !collapsedGroups.contains(groupKey)
        let showAll = expandedAllGroups.contains(groupKey)
        let activeShownInHost: String? = (host.id == state.activeHostID) ? shownSessionID : nil
        let currentSort: ProjectSessionSortMode = project != nil
            ? (project?.sessionSort ?? .activity)
            : (host.noProjectInfo.sessionSort ?? .activity)
        let savedOrder: [String]? = project != nil ? project?.sessionOrder : host.noProjectInfo.sessionOrder
        let sortedNodes = SidebarTreeBuilder.sortNodes(
            nodes,
            mode: currentSort,
            customOrder: savedOrder,
            untitledLabel: l10n.tr("sidebar.untitledSession")
        )
        let allSortedIDs = sortedNodes.map(\.id)
        let limited = SidebarTreeBuilder.limitRows(sortedNodes, showAll: showAll, shownSessionID: activeShownInHost)
        let isPinned = project?.isPinned ?? (host.noProjectInfo.pinnedAt != nil)
        let isPersistedProject = project.map { proj in host.projects.contains(where: { $0.path == proj.path }) } ?? false
        let modelLabel = isPersistedProject ? defaultModelDisplayLabel(for: host, project: project) : nil
        let sessionDragGroup = "sess::\(host.id)::\(rawGroupKey)"

        let headerRow = MacSidebarProjectHeaderRow(
            project: project,
            hint: hint,
            hostBadgeName: hostBadgeName,
            isOpen: isOpen,
            isPinned: isPinned,
            sessionCount: sortedNodes.count,
            sessionSort: currentSort,
            defaultModelLabel: modelLabel,
            defaultModelGroups: {
                isPersistedProject ? defaultModelGroups(for: host, project: project) : []
            },
            onToggle: { toggleGroup(groupKey) },
            onNewSession: {
                onHoverPreviewChanged(nil)
                onClosePopovers()
                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                    onOpenNewSession(host.id, project?.path, project == nil, nil)
                }
            },
            onTogglePin: {
                Task { await state.pinProject(path: project?.path, pinned: !isPinned, onHost: host.id) }
            },
            onSelectSessionSort: { mode in
                let pinnedMode = PinnedSessionSortMode(rawValue: mode.rawValue) ?? .activity
                let initialOrder: [String]? = (mode == .custom && (savedOrder?.isEmpty ?? true))
                    ? allSortedIDs
                    : nil
                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                    state.reorderProjectSessions(
                        path: project?.path,
                        pinned: false,
                        sort: pinnedMode,
                        order: initialOrder,
                        onHost: host.id
                    )
                }
            },
            onSelectDefaultModel: (isPersistedProject && project != nil) ? { chosen in
                guard let projPath = project?.path else { return }
                Task { await state.setProjectDefaultModel(path: projPath, defaultModel: chosen, onHost: host.id) }
            } : nil,
            onPrepareDefaultModelMenu: (isPersistedProject && project != nil) ? {
                prepareDefaultModelOptions(for: host, projectPath: project?.path)
            } : nil,
            onRevealInFinder: host.isLocal ? project.map { proj in
                {
                    NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: proj.path)
                }
            } : nil,
            onOpenTerminal: host.allowsTerminal ? project.map { proj in
                {
                    onOpenProjectTerminal(host.id, proj.path)
                }
            } : nil,
            onRemove: project.map { proj in
                {
                    pendingRemoveTarget = (host.id, proj)
                }
            }
        )

        if let folderDrag {
            headerRow
                .onDrag {
                    onHoverPreviewChanged(nil)
                    dragState.activeDrag = SidebarDragPayload(groupKey: folderDrag.groupKey, itemID: folderDrag.itemID)
                    return makeSidebarDragProvider(groupKey: folderDrag.groupKey, itemID: folderDrag.itemID)
                }
                .onDrop(
                    of: [sidebarReorderUTType],
                    delegate: SidebarReorderDropDelegate(
                        groupKey: folderDrag.groupKey,
                        targetID: folderDrag.itemID,
                        rowHeight: 29,
                        dragState: dragState,
                        onReorder: folderDrag.onReorder
                    )
                )
                .overlay {
                    SidebarDropIndicatorOverlay(dragState: dragState, groupKey: folderDrag.groupKey, targetID: folderDrag.itemID)
                }
        } else {
            headerRow
        }

        if isOpen && !sortedNodes.isEmpty {
            ForEach(limited.visible) { node in
                sessionTreeNodeView(host: host, node: node, indent: true, sectionTag: "proj", nowMs: nowMs)
                    .onDrag {
                        onHoverPreviewChanged(nil)
                        dragState.activeDrag = SidebarDragPayload(groupKey: sessionDragGroup, itemID: node.id)
                        return makeSidebarDragProvider(groupKey: sessionDragGroup, itemID: node.id)
                    }
                    .onDrop(
                        of: [sidebarReorderUTType],
                        delegate: SidebarReorderDropDelegate(
                            groupKey: sessionDragGroup,
                            targetID: node.id,
                            rowHeight: 27,
                            dragState: dragState,
                            onReorder: { movedID, targetID, placeAfter in
                                guard let nextOrder = SidebarTreeBuilder.reorderRowIDs(
                                    allSortedIDs,
                                    movedID: movedID,
                                    targetID: targetID,
                                    placeAfter: placeAfter
                                ) else { return }
                                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                                    state.reorderProjectSessions(
                                        path: project?.path,
                                        pinned: false,
                                        sort: .custom,
                                        order: nextOrder,
                                        onHost: host.id
                                    )
                                }
                            }
                        )
                    )
                    .overlay {
                        SidebarDropIndicatorOverlay(dragState: dragState, groupKey: sessionDragGroup, targetID: node.id)
                    }
                    .id("\(host.id)::sess::\(node.id)")
            }

            if limited.hiddenCount > 0 || (showAll && sortedNodes.count > SidebarTreeBuilder.rowsShownPerProject) {
                Button {
                    withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                        if showAll {
                            expandedAllGroups.remove(groupKey)
                        } else {
                            expandedAllGroups.insert(groupKey)
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        Text(
                            showAll
                                ? l10n.tr("sidebar.showLessRows")
                                : l10n.tr("sidebar.showMoreRows", limited.hiddenCount)
                        )
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(tokens.placeholder)
                        Spacer()
                    }
                    .padding(.leading, 30)
                    .padding(.trailing, 8)
                    .frame(height: 25)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    // MARK: - Sorting, Drag-to-Reorder & Project Default Model Helpers

    private func pinnedProjectKey(host: UnifiedHostSnapshot, project: ProjectInfo?) -> String {
        if host.isLocal {
            return project?.path ?? NoProjectInfo.pinnedKey
        }
        if let path = project?.path {
            return "sarto-host:\(host.id):\(path)"
        }
        return "\(NoProjectInfo.pinnedKey):\(host.id)"
    }

    private func pinnedSessionKey(host: UnifiedHostSnapshot, sessionID: String) -> String {
        host.isLocal ? sessionID : "sarto-host:\(host.id):\(sessionID)"
    }

    private func sortScopedPinnedSessions(
        _ items: [SidebarScopedSessionItem],
        sessionByKey: [String: SidebarScopedSessionItem],
        mode: PinnedSessionSortMode,
        customOrder: [String]?,
        untitledLabel: String
    ) -> [SidebarScopedSessionItem] {
        guard items.count > 1 else { return items }

        func compareNonCustom(_ lhs: SidebarScopedSessionItem, _ rhs: SidebarScopedSessionItem, sortMode: PinnedSessionSortMode) -> Bool {
            let ls = lhs.node.summary
            let rs = rhs.node.summary
            switch sortMode {
            case .pin, .custom:
                let lp = ls.pinnedAt ?? 0
                let rp = rs.pinnedAt ?? 0
                if lp != rp { return lp < rp }
                if ls.updatedAt != rs.updatedAt { return ls.updatedAt > rs.updatedAt }
                return lhs.id < rhs.id
            case .activity:
                if ls.updatedAt != rs.updatedAt { return ls.updatedAt > rs.updatedAt }
                return lhs.id < rhs.id
            case .created:
                if ls.createdAt != rs.createdAt { return ls.createdAt > rs.createdAt }
                return lhs.id < rhs.id
            case .name:
                let lt = (ls.title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? untitledLabel
                let rt = (rs.title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? untitledLabel
                let cmp = lt.localizedStandardCompare(rt)
                if cmp != .orderedSame { return cmp == .orderedAscending }
                if ls.updatedAt != rs.updatedAt { return ls.updatedAt > rs.updatedAt }
                return lhs.id < rhs.id
            }
        }

        if mode == .custom {
            var orderIndex: [String: Int] = [:]
            if let customOrder {
                for (idx, key) in customOrder.enumerated() where orderIndex[key] == nil {
                    orderIndex[key] = idx
                }
            }
            var listed: [(rank: Int, item: SidebarScopedSessionItem)] = []
            var unlisted: [SidebarScopedSessionItem] = []
            for item in items {
                let compositeKey = pinnedSessionKey(host: item.host, sessionID: item.node.id)
                if let rank = orderIndex[compositeKey] ?? orderIndex[item.node.id] {
                    listed.append((rank, item))
                } else {
                    unlisted.append(item)
                }
            }
            listed.sort { lhs, rhs in
                lhs.rank != rhs.rank ? lhs.rank < rhs.rank : lhs.item.id < rhs.item.id
            }
            unlisted.sort { compareNonCustom($0, $1, sortMode: .pin) }
            return listed.map(\.item) + unlisted
        }

        // Fast path when all pinned session IDs across hosts are distinct: delegate to SidebarTreeBuilder.
        var keyByRawID: [String: String] = [:]
        keyByRawID.reserveCapacity(items.count)
        var hasDuplicateRawID = false
        for item in items {
            let compositeKey = pinnedSessionKey(host: item.host, sessionID: item.node.id)
            if keyByRawID.updateValue(compositeKey, forKey: item.node.id) != nil {
                hasDuplicateRawID = true
                break
            }
        }
        if !hasDuplicateRawID {
            let sortedNodes = SidebarTreeBuilder.sortPinnedNodes(
                items.map(\.node),
                mode: mode,
                customOrder: nil,
                unlistedPlacement: .bottom,
                untitledLabel: untitledLabel
            )
            return sortedNodes.compactMap { node in
                keyByRawID[node.id].flatMap { sessionByKey[$0] }
            }
        }

        return items.sorted { compareNonCustom($0, $1, sortMode: mode) }
    }

    private func pinnedSortLabel(for mode: PinnedSessionSortMode) -> String {
        switch mode {
        case .pin: return l10n.tr("sidebar.sort.pin")
        case .activity: return l10n.tr("sidebar.sort.activity")
        case .created: return l10n.tr("sidebar.sort.created")
        case .name: return l10n.tr("sidebar.sort.name")
        case .custom: return l10n.tr("sidebar.sort.custom")
        }
    }

    private func defaultModelGroups(
        for host: UnifiedHostSnapshot,
        project: ProjectInfo?
    ) -> [SidebarDefaultModelAgentGroup] {
        guard let project else { return [] }
        let optionsByAgent = state.agentOptions(forHost: host.id)
        let enabledAgents = PrismSettingsStore.visibleAgents(from: host.agents).filter { agent in
            (agent.disabled ?? false) == false
        }
        var groups: [SidebarDefaultModelAgentGroup] = []
        var seenAgentIds: Set<String> = []

        for agent in enabledAgents {
            let modelOption = optionsByAgent[agent.id]?.config.first { $0.category == "model" }
            var models: [SidebarDefaultModelChoice] = (modelOption?.choices ?? []).map { choice in
                SidebarDefaultModelChoice(
                    value: choice.value,
                    shownAs: choice.shownAs,
                    label: choice.name.isEmpty ? choice.value : choice.name
                )
            }
            if let configured = project.defaultModel,
               configured.agentId == agent.id,
               !models.contains(where: { $0.matches(configured.model) }) {
                models.insert(
                    SidebarDefaultModelChoice(value: configured.model, shownAs: nil, label: configured.model),
                    at: 0
                )
            }
            guard !models.isEmpty else { continue }
            seenAgentIds.insert(agent.id)
            groups.append(
                SidebarDefaultModelAgentGroup(
                    agentId: agent.id,
                    agentName: agent.name,
                    models: models
                )
            )
        }

        if let configured = project.defaultModel, !seenAgentIds.contains(configured.agentId) {
            let agentName = host.agents.first(where: { $0.id == configured.agentId })?.name ?? configured.agentId
            groups.append(
                SidebarDefaultModelAgentGroup(
                    agentId: configured.agentId,
                    agentName: agentName,
                    models: [
                        SidebarDefaultModelChoice(value: configured.model, shownAs: nil, label: configured.model),
                    ]
                )
            )
        }
        return groups
    }

    private func defaultModelDisplayLabel(
        for host: UnifiedHostSnapshot,
        project: ProjectInfo?
    ) -> String? {
        guard let configured = project?.defaultModel else { return nil }
        let agentName = host.agents.first(where: { $0.id == configured.agentId })?.name ?? configured.agentId
        let modelOption = state.agentOptions(forHost: host.id)[configured.agentId]?.config.first { $0.category == "model" }
        let modelName = modelOption?.choices?.first {
            $0.value == configured.model || ($0.shownAs != nil && $0.shownAs == configured.model)
        }?.name
        let resolvedModel = (modelName?.isEmpty == false) ? modelName! : configured.model
        return "\(agentName) · \(resolvedModel)"
    }

    private func prepareDefaultModelOptions(for host: UnifiedHostSnapshot, projectPath: String?) {
        let enabledAgents = PrismSettingsStore.visibleAgents(from: host.agents).filter { agent in
            (agent.disabled ?? false) == false
        }
        for agent in enabledAgents {
            state.ensureAgentOptionsLoaded(for: agent.id, onHost: host.id, projectPath: projectPath)
        }
    }

    // MARK: - Session Tree Node (Parent + Collapsible User Sub-Sessions)

    private func sessionTreeNodeView(
        host: UnifiedHostSnapshot,
        node: SidebarSessionNode,
        indent: Bool,
        sectionTag: String = "proj",
        hostBadgeName: String? = nil,
        nowMs: Double
    ) -> some View {
        let hasChildren = !node.children.isEmpty
        let childActive = node.children.contains { $0.activePriority != nil }
        let parentKey = "\(sectionTag)::\(scopedKey(hostId: host.id, node.id))"
        let isExpanded = hasChildren && (expandedParents[parentKey] ?? childActive)

        return VStack(alignment: .leading, spacing: 1) {
            singleSessionRow(
                host: host,
                node: node,
                indent: indent,
                branch: nil,
                hasChildren: hasChildren,
                isExpanded: isExpanded,
                sectionTag: sectionTag,
                hostBadgeName: hostBadgeName,
                onToggleExpand: hasChildren ? {
                    withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                        expandedParents[parentKey] = !isExpanded
                    }
                } : nil,
                nowMs: nowMs
            )

            if isExpanded {
                ForEach(Array(node.children.enumerated()), id: \.element.id) { idx, child in
                    let branch: SidebarTreeBranch = (idx == node.children.count - 1) ? .last : .middle
                    singleSessionRow(
                        host: host,
                        node: child,
                        indent: indent,
                        branch: branch,
                        hasChildren: false,
                        isExpanded: false,
                        sectionTag: sectionTag,
                        hostBadgeName: nil,
                        onToggleExpand: nil,
                        nowMs: nowMs
                    )
                }
            }
        }
    }

    private func singleSessionRow(
        host: UnifiedHostSnapshot,
        node: SidebarSessionNode,
        indent: Bool,
        branch: SidebarTreeBranch?,
        hasChildren: Bool,
        isExpanded: Bool,
        sectionTag: String = "proj",
        hostBadgeName: String? = nil,
        onToggleExpand: (() -> Void)?,
        nowMs: Double
    ) -> some View {
        let summary = node.summary
        let isHostActive = host.id == state.activeHostID
        let isSelected = isHostActive && shownSessionID != nil
            && (shownSessionID == summary.id || node.subagents.contains(where: { $0.id == shownSessionID }))
        let status = node.rowStatus(rolledUp: hasChildren && !isExpanded, nowMs: nowMs, hostOnline: host.isOnline)
        let canFork = summary.parentId == nil
            && summary.origin != "subagent"
            && host.agents.first(where: { $0.id == summary.agentId })?.capabilities?.forkSession == true
        let renameKey = "\(sectionTag)::\(host.id)::\(summary.id)"
        let isRenaming = inlineRenamingKey == renameKey
        let isRegeneratingTitle = state.isRegeneratingSessionTitle(id: summary.id, onHost: host.id)
        let previewHostName: String? = (state.hasMultipleHosts && !host.isLocal) ? host.name : nil

        return MacSidebarCompactSessionRow(
            hostId: host.id,
            hostName: previewHostName,
            hostOnline: host.isOnline,
            hostBadgeName: hostBadgeName,
            node: node,
            status: status,
            isSelected: isSelected,
            indent: indent,
            branch: branch,
            hasChildren: hasChildren,
            isExpanded: isExpanded,
            canFork: canFork,
            isRenaming: isRenaming,
            isRegeneratingTitle: isRegeneratingTitle,
            renameText: $inlineRenameDraft,
            showFinishedSubagents: $showFinishedSubagents,
            onToggleExpand: onToggleExpand,
            onSelect: {
                onHoverPreviewChanged(nil)
                onClosePopovers()
                Task { await state.selectSession(summary.id, onHost: host.id) }
            },
            onOpenSubagent: { sid in
                onHoverPreviewChanged(nil)
                onClosePopovers()
                Task { await state.selectSession(sid, onHost: host.id) }
            },
            onStartInlineRename: {
                onHoverPreviewChanged(nil)
                inlineRenameDraft = summary.title ?? ""
                inlineRenamingKey = renameKey
            },
            onCommitInlineRename: {
                let targetId = summary.id
                let targetHost = host.id
                let next = inlineRenameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                inlineRenamingKey = nil
                Task { await state.renameSession(id: targetId, title: next.isEmpty ? nil : next, onHost: targetHost) }
            },
            onCancelInlineRename: {
                inlineRenamingKey = nil
            },
            onRegenerateTitle: {
                onHoverPreviewChanged(nil)
                Task { await state.regenerateSessionTitle(id: summary.id, onHost: host.id) }
            },
            onStop: {
                Task { await state.cancelTurn(sessionId: summary.id, onHost: host.id) }
            },
            onRetry: {
                Task { await state.retryTurn(sessionId: summary.id, onHost: host.id) }
            },
            onTogglePin: {
                Task { await state.pinSession(id: summary.id, pinned: summary.pinnedAt == nil, onHost: host.id) }
            },
            onToggleUnread: {
                Task { await state.markSessionUnread(id: summary.id, unread: summary.attention != "unread", onHost: host.id) }
            },
            onFork: {
                Task { await state.forkSession(id: summary.id, onHost: host.id) }
            },
            onNewSubSession: {
                onHoverPreviewChanged(nil)
                onClosePopovers()
                withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
                    onOpenNewSession(
                        host.id,
                        summary.scratch == true ? nil : summary.projectPath,
                        summary.scratch == true,
                        summary.parentId ?? summary.id
                    )
                }
            },
            onRevealInFinder: (host.isLocal && !summary.projectPath.isEmpty) ? {
                NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: summary.projectPath)
            } : nil,
            onCopyResume: SidebarTreeBuilder.resumeCommand(for: summary).map { cmd in
                {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(cmd, forType: .string)
                }
            },
            onExportMarkdown: {
                Task { await state.exportSessionMarkdown(sessionId: summary.id, onHost: host.id) }
            },
            onToggleArchive: {
                Task {
                    if summary.archivedAt != nil {
                        await state.unarchiveSession(id: summary.id, onHost: host.id)
                    } else {
                        await state.archiveSession(id: summary.id, onHost: host.id)
                    }
                }
            },
            onRequestDelete: {
                pendingDeleteTarget = (host.id, summary)
            },
            onHoverPreview: onHoverPreviewChanged
        )
    }

    // MARK: - Archived Section

    @ViewBuilder
    private func archivedSectionView(host: UnifiedHostSnapshot, archived: [SessionSummary], nowMs: Double) -> some View {
        let isArchivedOpen = state.hasMultipleHosts
            ? expandedArchivedHosts.contains(host.id)
            : state.showArchivedSessions

        Spacer().frame(height: 6)
        Button {
            // The rows come in without an animation: in the lazy stack, everything below them
            // would slide over them as they fade in, and every row of the list would be animated.
            withTransaction(Transaction(animation: nil)) {
                if state.hasMultipleHosts {
                    if expandedArchivedHosts.contains(host.id) {
                        expandedArchivedHosts.remove(host.id)
                    } else {
                        expandedArchivedHosts.insert(host.id)
                    }
                } else {
                    state.showArchivedSessions.toggle()
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "archivebox")
                    .font(.system(size: 10.5))
                Text(
                    isArchivedOpen
                        ? l10n.tr("sidebar.hideArchived")
                        : l10n.tr("sidebar.showArchived", archived.count)
                )
                .font(.system(size: 11, weight: .medium))
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 8.5, weight: .semibold))
                    .rotationEffect(.degrees(isArchivedOpen ? 90 : 0))
                    .animation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion), value: isArchivedOpen)
            }
            .foregroundStyle(tokens.placeholder)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if isArchivedOpen {
            ForEach(archived) { summary in
                let node = SidebarSessionNode(
                    summary: summary,
                    children: [],
                    subagents: [],
                    ownWaiting: summary.permissionCount,
                    ownRunning: summary.status == .running,
                    totalWaiting: summary.permissionCount,
                    totalRunning: summary.status == .running
                )
                singleSessionRow(
                    host: host,
                    node: node,
                    indent: false,
                    branch: nil,
                    hasChildren: false,
                    isExpanded: false,
                    sectionTag: "arch",
                    onToggleExpand: nil,
                    nowMs: nowMs
                )
                .id("\(host.id)::arch::\(summary.id)")
                .opacity(0.68)
            }
        }
    }

    // MARK: - Collapsed Zen Rail

    private func collapsedZenRailList(multiHost: Bool, nowMs: Double) -> some View {
        LazyVStack(spacing: 4) {
            if multiHost {
                // A computer's part reads its host alone, as the expanded tree's do.
                ForEach(Array(state.unifiedHostIDs.enumerated()), id: \.element) { idx, hostId in
                    MacSidebarHostLeaf(state: state, hostId: hostId) { host in
                        collapsedHostRail(
                            host: host,
                            isFirst: idx == 0,
                            multiHost: true,
                            nowMs: Date().timeIntervalSince1970 * 1000.0
                        )
                    }
                }
            } else {
                collapsedHostRail(host: state.activeHostSnapshot, isFirst: true, multiHost: false, nowMs: nowMs)
            }
        }
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private func collapsedHostRail(
        host: UnifiedHostSnapshot,
        isFirst: Bool,
        multiHost: Bool,
        nowMs: Double
    ) -> some View {
        let index = indexCachePool.index(for: host.id, sessions: host.sessions)
        let allProjects = host.projects + index.orphanProjects(knownProjects: host.projects)
        let maxPerHost = multiHost ? 8 : 16
        let flatRecent: [SidebarSessionNode] = {
            var list: [SidebarSessionNode] = []
            var seen = Set<String>()
            if host.isOnline {
                for node in index.active where seen.insert(node.id).inserted {
                    list.append(node)
                }
            }
            for node in index.pinned where seen.insert(node.id).inserted {
                list.append(node)
            }
            let projectNodes = allProjects.flatMap { index.nodes(forProject: $0.path) }
            let scratchNodes = index.hasNoProject ? index.scratch : []
            let rest = (projectNodes + scratchNodes)
                .filter { seen.insert($0.id).inserted }
                .sorted { $0.summary.updatedAt > $1.summary.updatedAt }
            list.append(contentsOf: rest.prefix(maxPerHost))
            return list
        }()

        if multiHost {
            if !isFirst {
                Rectangle()
                    .fill(tokens.borderEtched)
                    .frame(width: 20, height: 1)
                    .padding(.vertical, 4)
            }
            Button {
                onClosePopovers()
                guard host.isOnline || host.isLocal else {
                    onOpenRemoteSettings()
                    return
                }
                Task { _ = await state.switchActiveHost(to: host.id) }
            } label: {
                ZStack(alignment: .bottomTrailing) {
                    Image(systemName: host.deviceSymbolName)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(
                            state.activeHostID == host.id
                                ? tokens.foreground
                                : (host.isOnline ? tokens.mutedForeground : tokens.placeholder)
                        )
                        .frame(width: 30, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous)
                                .fill(state.activeHostID == host.id ? tokens.activeWash : Color.clear)
                        )
                    Circle()
                        .fill(
                            host.isOnline
                                ? (host.isLocal ? tokens.success : tokens.prismCobalt)
                                : (host.isConnecting ? tokens.warning : tokens.placeholder.opacity(0.6))
                        )
                        .frame(width: 5, height: 5)
                        .offset(x: -3, y: -2)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(host.name)
        }

        ForEach(flatRecent) { node in
            let isSelected = state.activeHostID == host.id && shownSessionID == node.id
            let status = node.rowStatus(rolledUp: true, nowMs: nowMs, hostOnline: host.isOnline)
            let stillRunning = (host.isOnline && !status.running && !status.starting)
                ? SidebarStillRunning.effective(for: node, rolledUp: true)
                : nil
            Button {
                onClosePopovers()
                Task { await state.selectSession(node.id, onHost: host.id) }
            } label: {
                ZStack(alignment: .topTrailing) {
                    SidebarAgentMarkView(
                        agentId: node.summary.agentId,
                        dimmed: status.cacheExpired,
                        size: 18
                    )
                    .frame(width: 34, height: 32)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(isSelected ? tokens.activeWash : Color.clear)
                    )
                    if status.waiting > 0 {
                        Circle()
                            .fill(tokens.warning)
                            .frame(width: 6.5, height: 6.5)
                            .offset(x: -3, y: 3)
                    } else if status.running || status.starting {
                        PrismTurnDotsView(phase: status.running ? .working : .thinking, size: 10)
                            .offset(x: -2, y: 2)
                    } else if status.failed {
                        Circle()
                            .fill(tokens.danger)
                            .frame(width: 5.5, height: 5.5)
                            .offset(x: -3, y: 3)
                    } else if stillRunning != nil {
                        PrismStepPulseDot(size: 8)
                            .offset(x: -2.5, y: 2.5)
                    } else if status.unread {
                        Circle()
                            .fill(tokens.primary)
                            .frame(width: 5.5, height: 5.5)
                            .offset(x: -3, y: 3)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(railHelp(node: node, host: multiHost ? host : nil, status: status, stillRunning: stillRunning, nowMs: nowMs))
            .id("\(host.id)::rail-sess::\(node.id)")
        }
    }

    /// The rail's tooltip: the title, optional host name, still-running work, and how the last turn ended.
    private func railHelp(
        node: SidebarSessionNode,
        host: UnifiedHostSnapshot?,
        status: SidebarRowStatus,
        stillRunning: StillRunningInfo?,
        nowMs: Double
    ) -> String {
        let baseTitle = node.summary.title ?? l10n.tr("sidebar.untitledSession")
        let title = host.map { "\(baseTitle) · \($0.name)" } ?? baseTitle
        guard status.waiting == 0, !status.running, !status.starting else {
            return title
        }
        var lines = [title]
        if let stillRunning, stillRunning.hasWork {
            lines.append(SidebarStillRunning.description(stillRunning, l10n: l10n))
        }
        if let ending = status.ending {
            lines.append(ending.summaryLine(l10n: l10n, nowMs: nowMs))
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Footer

    private func sidebarFooter() -> some View {
        MacSidebarFooterView(
            state: state,
            isCollapsed: isCollapsed,
            onOpenAccountSettings: {
                onHoverPreviewChanged(nil)
                onClosePopovers()
                onOpenAccountSettings()
            },
            onOpenSettings: {
                onHoverPreviewChanged(nil)
                onClosePopovers()
                onOpenSettings()
            }
        )
    }

    // MARK: - Helpers

    private func toggleHost(_ hostId: String) {
        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
            if collapsedHosts.contains(hostId) {
                collapsedHosts.remove(hostId)
            } else {
                collapsedHosts.insert(hostId)
            }
            Self.saveCollapsedHosts(collapsedHosts)
        }
    }

    private func toggleGroup(_ key: String) {
        withAnimation(PrismSpringSpec.snappy.animation(tier: motionTier, reduceMotion: reduceMotion)) {
            if collapsedGroups.contains(key) {
                collapsedGroups.remove(key)
            } else {
                collapsedGroups.insert(key)
            }
        }
    }

    private func presentAddProjectPanel(forHost hostId: String) {
        if state.isRemoteHost(hostId) {
            let platform = state.hostDisplayInfo(for: hostId).platform
            let existingPath = state.sidebarHostSnapshot(hostId)?.projects.first(where: { !$0.isMissing })?.path
            let initialPath = RemotePathHelper.startingBrowsePath(from: existingPath, platform: platform)
            onOpenRemoteFolderPicker(hostId, initialPath)
            return
        }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.resolvesAliases = true
        panel.prompt = l10n.tr("sidebar.addProject")
        if panel.runModal() == .OK, let url = panel.url {
            Task { _ = await state.addProject(path: url.path, onHost: hostId) }
        }
    }
}

// MARK: - Sidebar Footer Leaf View

private struct MacSidebarFooterButtonStyle: ButtonStyle {
    let tokens: PrismTokens
    let isHovered: Bool
    let cornerRadius: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(
                        configuration.isPressed
                            ? tokens.activeWash
                            : (isHovered ? tokens.hoverWash : Color.clear)
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }
}

private struct MacSidebarFooterView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    @Bindable var state: SartoState
    let isCollapsed: Bool
    let onOpenAccountSettings: () -> Void
    let onOpenSettings: () -> Void

    @State private var isAccountHovered = false
    @State private var isSettingsHovered = false

    private var accountState: CloudAccountStateInfo {
        state.cloudAccountStatus.account
    }

    private var displayName: String {
        let profile = accountState.account
        if let name = profile?.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        if let email = profile?.email.trimmingCharacters(in: .whitespacesAndNewlines), !email.isEmpty {
            return email
        }
        return "Sarto"
    }

    private var avatarInitial: String {
        String(displayName.prefix(1)).uppercased()
    }

    private var relayDotColor: Color {
        if let ms = state.relayLatencyMs {
            if ms < 150 { return tokens.success }
            if ms <= 350 { return tokens.warning }
            return tokens.danger
        }
        if state.relayLatencyFailed {
            return tokens.danger
        }
        return state.connectionMode.isLive ? tokens.success : tokens.warning
    }

    private var relayLatencyLabel: String {
        if let ms = state.relayLatencyMs {
            return l10n.tr("sidebar.footer.relayLatency", ms)
        }
        if state.relayLatencyFailed {
            return l10n.tr("sidebar.footer.relayOffline")
        }
        return l10n.tr("sidebar.footer.relayProbing")
    }

    private var relayLatencyColor: Color {
        if let ms = state.relayLatencyMs {
            if ms < 150 { return tokens.mutedForeground }
            if ms <= 350 { return tokens.warning }
            return tokens.danger
        }
        if state.relayLatencyFailed {
            return tokens.danger
        }
        return tokens.placeholder
    }

    private var onlineDevicesLabel: String {
        let count = state.onlineDevicesCount
        if count > 0 {
            return l10n.tr("sidebar.host.onlineCount", count)
        }
        return l10n.tr("sidebar.host.offline")
    }

    private var accountHelpText: String {
        if accountState.isSignedIn {
            let email = accountState.account?.email.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let identity = (!email.isEmpty && email != displayName) ? "\(displayName) (\(email))" : displayName
            return "\(identity)\n\(relayLatencyLabel) · \(onlineDevicesLabel)"
        }
        if accountState.isSigningIn {
            return l10n.tr("sidebar.footer.signingIn")
        }
        return l10n.tr("sidebar.footer.signIn")
    }

    var body: some View {
        if isCollapsed {
            collapsedFooter
        } else {
            expandedFooter
        }
    }

    private var expandedFooter: some View {
        HStack(spacing: 4) {
            Button(action: onOpenAccountSettings) {
                HStack(spacing: 9) {
                    accountBadge(size: 24)

                    VStack(alignment: .leading, spacing: 2) {
                        if accountState.isSignedIn {
                            Text(displayName)
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                                .lineLimit(1)
                                .truncationMode(.tail)

                            HStack(spacing: 4) {
                                Text(relayLatencyLabel)
                                    .foregroundStyle(relayLatencyColor)
                                Text("·")
                                    .foregroundStyle(tokens.placeholder)
                                Text(onlineDevicesLabel)
                                    .foregroundStyle(
                                        state.onlineDevicesCount > 0 ? tokens.mutedForeground : tokens.placeholder
                                    )
                            }
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .lineLimit(1)
                            .minimumScaleFactor(0.86)
                        } else if accountState.isSigningIn {
                            Text(l10n.tr("sidebar.footer.signingIn"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                                .lineLimit(1)
                            Text(l10n.tr("sidebar.footer.signingInSub"))
                                .font(.system(size: 10))
                                .foregroundStyle(tokens.placeholder)
                                .lineLimit(1)
                        } else {
                            Text(l10n.tr("sidebar.footer.signIn"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(tokens.foreground)
                                .lineLimit(1)
                            Text(
                                state.connectionMode.isLive
                                    ? l10n.tr("sidebar.footer.signInSub")
                                    : l10n.tr("sidebar.footer.daemonOffline")
                            )
                            .font(.system(size: 10))
                            .foregroundStyle(state.connectionMode.isLive ? tokens.placeholder : tokens.warning)
                            .lineLimit(1)
                        }
                    }

                    Spacer(minLength: 2)

                    if !accountState.isSignedIn && !accountState.isSigningIn {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(isAccountHovered ? tokens.secondaryForeground : tokens.placeholder)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
            }
            .buttonStyle(MacSidebarFooterButtonStyle(tokens: tokens, isHovered: isAccountHovered, cornerRadius: tokens.rSM))
            .onHover { isAccountHovered = $0 }
            .help(accountHelpText)

            Button(action: onOpenSettings) {
                Image(systemName: "gearshape")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(isSettingsHovered ? tokens.foreground : tokens.mutedForeground)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(MacSidebarFooterButtonStyle(tokens: tokens, isHovered: isSettingsHovered, cornerRadius: tokens.rSM))
            .onHover { isSettingsHovered = $0 }
            .help(l10n.tr("sidebar.footer.settingsTooltip"))
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 6)
    }

    private var collapsedFooter: some View {
        VStack(spacing: 4) {
            Button(action: onOpenAccountSettings) {
                accountBadge(size: 22)
                    .frame(width: 34, height: 32)
            }
            .buttonStyle(MacSidebarFooterButtonStyle(tokens: tokens, isHovered: isAccountHovered, cornerRadius: tokens.rSM))
            .onHover { isAccountHovered = $0 }
            .help(accountHelpText)

            Button(action: onOpenSettings) {
                Image(systemName: "gearshape")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(isSettingsHovered ? tokens.foreground : tokens.mutedForeground)
                    .frame(width: 34, height: 28)
            }
            .buttonStyle(MacSidebarFooterButtonStyle(tokens: tokens, isHovered: isSettingsHovered, cornerRadius: tokens.rSM))
            .onHover { isSettingsHovered = $0 }
            .help(l10n.tr("sidebar.footer.settingsTooltip"))
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
    }

    @ViewBuilder
    private func accountBadge(size: CGFloat) -> some View {
        if accountState.isSignedIn {
            ZStack(alignment: .bottomTrailing) {
                Circle()
                    .fill(tokens.primarySoft)
                    .overlay(
                        Circle()
                            .strokeBorder(tokens.primary.opacity(0.22), lineWidth: 1)
                    )
                    .frame(width: size, height: size)
                    .overlay(
                        Text(avatarInitial)
                            .font(.system(size: size * 0.46, weight: .semibold))
                            .foregroundStyle(tokens.primary)
                    )

                Circle()
                    .fill(relayDotColor)
                    .frame(width: 7, height: 7)
                    .overlay(
                        Circle()
                            .strokeBorder(tokens.sidebar, lineWidth: 1.5)
                    )
                    .offset(x: 1, y: 1)
            }
            .frame(width: size, height: size)
        } else if accountState.isSigningIn {
            Circle()
                .fill(tokens.primarySoft)
                .frame(width: size, height: size)
                .overlay(PrismTurnDotsView(phase: .thinking, size: 11))
        } else {
            Circle()
                .fill(isAccountHovered ? tokens.primarySoft : tokens.surface2)
                .overlay(
                    Circle()
                        .strokeBorder(
                            isAccountHovered ? tokens.primary.opacity(0.24) : tokens.borderEtched,
                            lineWidth: 1
                        )
                )
                .frame(width: size, height: size)
                .overlay(
                    Image(systemName: "person.crop.circle")
                        .font(.system(size: size * 0.56, weight: .medium))
                        .foregroundStyle(isAccountHovered ? tokens.primary : tokens.secondaryForeground)
                )
        }
    }
}

// MARK: - Multi-Host Filter Strip & Recessed Remote Host Badge

private struct MacSidebarHostFilterBar: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let hosts: [UnifiedHostSnapshot]
    let indexCachePool: MultiHostSidebarIndexCache
    let selectedHostID: String?
    let onSelect: (String?) -> Void

    private struct HostChipModel: Identifiable {
        let host: UnifiedHostSnapshot
        let activeCount: Int
        let highestPriority: SidebarActivePriority?
        var id: String { host.id }
    }

    var body: some View {
        let chipModels: [HostChipModel] = hosts.map { host in
            guard host.isOnline else {
                return HostChipModel(host: host, activeCount: 0, highestPriority: nil)
            }
            let idx = indexCachePool.index(for: host.id, sessions: host.sessions)
            return HostChipModel(
                host: host,
                activeCount: idx.active.count,
                highestPriority: idx.activeHighestPriority
            )
        }
        let totalActive = chipModels.reduce(0) { $0 + $1.activeCount }
        let overallHighestPriority = chipModels.compactMap(\.highestPriority).min()
        let singleRemoteMode = chipModels.count <= 2

        Group {
            if singleRemoteMode {
                HStack(spacing: 2) {
                    pillsContent(
                        chipModels: chipModels,
                        totalActive: totalActive,
                        overallHighestPriority: overallHighestPriority,
                        expandRemoteToFill: true
                    )
                }
                .padding(2)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rSM + 2, style: .continuous)
                        .fill(tokens.hoverWash)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rSM + 2, style: .continuous)
                        .strokeBorder(tokens.borderEtched, lineWidth: 0.75)
                )
                .padding(.horizontal, 8)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        pillsContent(
                            chipModels: chipModels,
                            totalActive: totalActive,
                            overallHighestPriority: overallHighestPriority,
                            expandRemoteToFill: false
                        )
                    }
                    .padding(2)
                    .background(
                        RoundedRectangle(cornerRadius: tokens.rSM + 2, style: .continuous)
                            .fill(tokens.hoverWash)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: tokens.rSM + 2, style: .continuous)
                            .strokeBorder(tokens.borderEtched, lineWidth: 0.75)
                    )
                    .padding(.horizontal, 8)
                }
            }
        }
        .padding(.top, 7)
        .padding(.bottom, 6)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.borderEtched).frame(height: 1)
        }
    }

    @ViewBuilder
    private func pillsContent(
        chipModels: [HostChipModel],
        totalActive: Int,
        overallHighestPriority: SidebarActivePriority?,
        expandRemoteToFill: Bool
    ) -> some View {
        MacSidebarHostFilterPill(
            title: l10n.tr("sidebar.hostFilter.all"),
            dotColor: nil,
            count: totalActive,
            countColor: countColor(for: overallHighestPriority, isSelected: selectedHostID == nil),
            isSelected: selectedHostID == nil,
            isDimmed: false,
            widthMode: .compact,
            tooltip: l10n.tr("sidebar.hostFilter.allTooltip"),
            action: { onSelect(nil) }
        )

        ForEach(chipModels) { model in
            let host = model.host
            let isSelected = selectedHostID == host.id
            let label = host.isLocal ? l10n.tr("sidebar.host.thisMac") : host.name
            let widthMode: MacSidebarHostFilterPill.WidthMode = if host.isLocal {
                .compact
            } else if expandRemoteToFill {
                .flexible
            } else {
                .capped(136)
            }
            MacSidebarHostFilterPill(
                title: label,
                dotColor: hostDotColor(for: host),
                count: model.activeCount,
                countColor: countColor(for: model.highestPriority, isSelected: isSelected),
                isSelected: isSelected,
                isDimmed: !host.isOnline && !host.isLocal,
                widthMode: widthMode,
                tooltip: l10n.tr("sidebar.hostFilter.hostTooltip", host.fullName),
                action: { onSelect(host.id) }
            )
        }
    }

    /// Keeps host identity colors consistent with `MacSidebarHostHeaderRow` (green for this Mac,
    /// cobalt for online remote hosts, amber while connecting, muted when offline).
    private func hostDotColor(for host: UnifiedHostSnapshot) -> Color {
        if host.isOnline {
            return host.isLocal ? tokens.success : tokens.prismCobalt
        }
        return host.isConnecting ? tokens.warning : tokens.placeholder.opacity(0.55)
    }

    /// Tints the active counter by urgency while honoring the active palette's primary accent.
    private func countColor(for priority: SidebarActivePriority?, isSelected: Bool) -> Color {
        switch priority {
        case .waiting:
            return tokens.warning
        case .failed:
            return tokens.danger
        case .running, .background, .unread:
            return tokens.primary
        case .none:
            return isSelected ? tokens.mutedForeground : tokens.placeholder
        }
    }
}

private struct MacSidebarHostFilterPillStyle: ButtonStyle {
    let tokens: PrismTokens
    let isSelected: Bool
    let isHovered: Bool

    func makeBody(configuration: Configuration) -> some View {
        let selectedFill = tokens.palette.isDark ? tokens.surface2 : tokens.surface1
        let fill: Color = if configuration.isPressed {
            tokens.activeWash
        } else if isSelected {
            selectedFill
        } else if isHovered {
            tokens.hoverWash
        } else {
            Color.clear
        }
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .fill(fill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                    .strokeBorder(isSelected ? tokens.border : Color.clear, lineWidth: 0.75)
            )
            .shadow(
                color: isSelected
                    ? tokens.foreground.opacity(tokens.palette.isDark ? 0.24 : 0.08)
                    : Color.clear,
                radius: 1.5,
                y: 0.5
            )
            .contentShape(Rectangle())
    }
}

private struct MacSidebarHostFilterPill: View {
    enum WidthMode {
        case compact
        case flexible
        case capped(CGFloat)
    }

    @Environment(\.prismTokens) private var tokens

    let title: String
    let dotColor: Color?
    let count: Int
    let countColor: Color
    let isSelected: Bool
    let isDimmed: Bool
    let widthMode: WidthMode
    let tooltip: String
    let action: () -> Void

    @State private var isHovered = false

    private var labelContent: some View {
        HStack(spacing: 4) {
            if let dotColor {
                Circle()
                    .fill(dotColor)
                    .frame(width: 5.5, height: 5.5)
                    .fixedSize()
            }
            Text(title)
                .font(.system(size: 11, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(
                    isSelected
                        ? tokens.foreground
                        : (isDimmed ? tokens.placeholder : (isHovered ? tokens.secondaryForeground : tokens.mutedForeground))
                )
                .lineLimit(1)
                .truncationMode(.tail)
            if count > 0 {
                Text("\(count)")
                    .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(countColor)
                    .fixedSize()
            }
        }
        .padding(.horizontal, 7)
        .frame(height: 24)
    }

    var body: some View {
        Button(action: action) {
            switch widthMode {
            case .compact:
                labelContent
                    .fixedSize(horizontal: true, vertical: false)
            case .flexible:
                labelContent
                    .frame(maxWidth: .infinity)
            case .capped(let maxWidth):
                CappedHorizontalWidthLayout(maxWidth: maxWidth) {
                    labelContent
                }
            }
        }
        .buttonStyle(MacSidebarHostFilterPillStyle(tokens: tokens, isSelected: isSelected, isHovered: isHovered))
        .onHover { isHovered = $0 }
        .help(tooltip)
    }
}

/// Hugs its child's natural width while capping it at `maxWidth` so short host names stay tight
/// and long host names truncate without squeezing session titles.
private struct CappedHorizontalWidthLayout: Layout {
    let maxWidth: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let cap = proposal.width.map { min($0, maxWidth) } ?? maxWidth
        let size = child.sizeThatFits(ProposedViewSize(width: cap, height: proposal.height))
        return CGSize(width: min(size.width, maxWidth), height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

private struct SidebarRemoteHostBadge: View {
    @Environment(\.prismTokens) private var tokens
    let name: String

    var body: some View {
        CappedHorizontalWidthLayout(maxWidth: 78) {
            HStack(spacing: 3.5) {
                Circle()
                    .fill(tokens.prismCobalt)
                    .frame(width: 4, height: 4)
                    .fixedSize()
                Text(name)
                    .font(.system(size: 9, weight: .medium, design: .monospaced))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .padding(.horizontal, 4.5)
            .padding(.vertical, 1.5)
            .background(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(tokens.hoverWash)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .strokeBorder(tokens.borderEtched, lineWidth: 0.75)
            )
        }
    }
}

// MARK: - Unified Tree Computer Section Header Row

private struct MacSidebarHostHeaderRow: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let host: UnifiedHostSnapshot
    let isOpen: Bool
    let isActiveHost: Bool
    let isCollapsible: Bool
    let onToggle: () -> Void
    let onNewSession: (() -> Void)?
    let onAddProject: (() -> Void)?
    let onManageDevices: () -> Void

    @State private var isHovered = false

    private var statusColor: Color {
        if host.isOnline {
            return host.isLocal ? tokens.success : tokens.prismCobalt
        }
        return host.isConnecting ? tokens.warning : tokens.placeholder.opacity(0.55)
    }

    private var route: HostRoute { HostRoute.of(host) }

    private var menuItems: [SidebarRowMenuItem] {
        var list: [SidebarRowMenuItem] = []
        if let onNewSession {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.host.newSession"),
                symbolName: "square.and.pencil",
                action: onNewSession
            ))
        }
        if let onAddProject {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.addProject"),
                symbolName: "folder.badge.plus",
                action: onAddProject
            ))
        }
        list.append(SidebarRowMenuItem(
            title: l10n.tr("sidebar.host.manageDevices"),
            symbolName: "slider.horizontal.3",
            isSeparatorBefore: !list.isEmpty,
            action: onManageDevices
        ))
        return list
    }

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(statusColor)
                .frame(width: 5.5, height: 5.5)

            Image(systemName: host.deviceSymbolName)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(
                    !host.isOnline && !host.isLocal
                        ? tokens.placeholder
                        : (isActiveHost ? tokens.secondaryForeground : tokens.mutedForeground)
                )
                .frame(width: 14)

            Text(host.name)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(
                    !host.isOnline && !host.isLocal
                        ? tokens.placeholder
                        : (isActiveHost ? tokens.foreground : tokens.secondaryForeground)
                )
                .lineLimit(1)
                .truncationMode(.tail)

            if isCollapsible {
                Image(systemName: "chevron.right")
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(tokens.placeholder)
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
                    .opacity(isHovered ? 0.9 : 0.45)
            }

            Spacer(minLength: 4)

            if isHovered {
                HStack(spacing: 2) {
                    Menu {
                        if let onNewSession {
                            Button(action: onNewSession) {
                                Label(l10n.tr("sidebar.host.newSession"), systemImage: "square.and.pencil")
                            }
                        }
                        if let onAddProject {
                            Button(action: onAddProject) {
                                Label(l10n.tr("sidebar.addProject"), systemImage: "folder.badge.plus")
                            }
                        }
                        if onNewSession != nil || onAddProject != nil {
                            Divider()
                        }
                        Button(action: onManageDevices) {
                            Label(l10n.tr("sidebar.host.manageDevices"), systemImage: "slider.horizontal.3")
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(tokens.secondaryForeground)
                            .frame(width: 20, height: 20)
                            .background(RoundedRectangle(cornerRadius: 4.5, style: .continuous).fill(tokens.surface2.opacity(0.85)))
                            .contentShape(Rectangle())
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()

                    if let onAddProject {
                        Button(action: onAddProject) {
                            Image(systemName: "folder.badge.plus")
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(tokens.secondaryForeground)
                                .frame(width: 20, height: 20)
                                .background(RoundedRectangle(cornerRadius: 4.5, style: .continuous).fill(tokens.surface2.opacity(0.85)))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help(l10n.tr("sidebar.addProject"))
                    }

                    if let onNewSession {
                        Button(action: onNewSession) {
                            Image(systemName: "plus")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(tokens.secondaryForeground)
                                .frame(width: 20, height: 20)
                                .background(RoundedRectangle(cornerRadius: 4.5, style: .continuous).fill(tokens.surface2.opacity(0.85)))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help(l10n.tr("sidebar.host.newSession"))
                    }
                }
            } else if !isOpen && host.waitingCount > 0 {
                HStack(spacing: 3) {
                    Circle()
                        .fill(tokens.warning)
                        .frame(width: 6, height: 6)
                    Text("\(host.waitingCount)")
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(tokens.warning)
                }
            } else if !isOpen && host.runningCount > 0 {
                PrismTurnDotsView(phase: .working, size: 10)
            } else {
                if route.symbolName != nil {
                    HostRouteLabel(route: route, compact: true, fontSize: 9.5, quiet: true)
                        .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                } else {
                    Text(route.label(l10n, compact: true))
                        .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(tokens.placeholder)
                        .lineLimit(1)
                }
            }
        }
        .padding(.horizontal, 8)
        .frame(height: 30)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .fill(isHovered ? tokens.hoverWash.opacity(0.55) : Color.clear)
        )
        .contentShape(Rectangle())
        .onTapGesture { onToggle() }
        .onHover { isHovered = $0 }
        .overlay {
            SidebarRowRightClickOverlay(items: menuItems)
        }
        .help("\(host.fullName) · \(route.help(l10n))")
    }
}

/// Holds a row's last measured position outside SwiftUI's state, read only when its hover card opens.
@MainActor
private final class SidebarRowGeometry {
    var midY: CGFloat = 0
}

// MARK: - Project Folder Header Row

private struct MacSidebarProjectHeaderRow: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let project: ProjectInfo?
    let hint: String?
    let hostBadgeName: String?
    let isOpen: Bool
    let isPinned: Bool
    let sessionCount: Int
    let sessionSort: ProjectSessionSortMode
    let defaultModelLabel: String?
    let defaultModelGroups: () -> [SidebarDefaultModelAgentGroup]
    let onToggle: () -> Void
    let onNewSession: () -> Void
    let onTogglePin: () -> Void
    let onSelectSessionSort: (ProjectSessionSortMode) -> Void
    let onSelectDefaultModel: ((ProjectDefaultModel?) -> Void)?
    let onPrepareDefaultModelMenu: (() -> Void)?
    let onRevealInFinder: (() -> Void)?
    let onOpenTerminal: (() -> Void)?
    let onRemove: (() -> Void)?

    @State private var isHovered = false

    private var title: String {
        project?.name ?? l10n.tr("sidebar.noProject")
    }

    private var isMissing: Bool {
        project?.isMissing == true
    }

    private func sortLabel(for mode: ProjectSessionSortMode) -> String {
        switch mode {
        case .activity: return l10n.tr("sidebar.sort.activity")
        case .created: return l10n.tr("sidebar.sort.created")
        case .name: return l10n.tr("sidebar.sort.name")
        case .custom: return l10n.tr("sidebar.sort.custom")
        }
    }

    private var tooltipText: String {
        let base = project?.path ?? l10n.tr("sidebar.noProject")
        if let defaultModelLabel, !defaultModelLabel.isEmpty {
            return "\(base)\n\(l10n.tr("sidebar.projectDefaultModelBadge", defaultModelLabel))"
        }
        return base
    }

    private var menuItems: [SidebarRowMenuItem] {
        var list: [SidebarRowMenuItem] = []
        if !isMissing {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.projectNewSession"),
                symbolName: "square.and.pencil",
                action: onNewSession
            ))
        }
        list.append(SidebarRowMenuItem(
            title: isPinned ? l10n.tr("sidebar.projectUnpin") : l10n.tr("sidebar.projectPin"),
            symbolName: isPinned ? "pin.slash" : "pin",
            action: onTogglePin
        ))
        list.append(SidebarRowMenuItem(
            title: l10n.tr("sidebar.sort.menu"),
            symbolName: "arrow.up.arrow.down",
            isSeparatorBefore: true,
            children: ProjectSessionSortMode.allCases.map { mode in
                SidebarRowMenuItem(
                    title: sortLabel(for: mode),
                    isChecked: mode == sessionSort,
                    action: { onSelectSessionSort(mode) }
                )
            }
        ))
        if let onSelectDefaultModel, let project, !isMissing {
            onPrepareDefaultModelMenu?()
            let configured = project.defaultModel
            var modelChildren: [SidebarRowMenuItem] = [
                SidebarRowMenuItem(
                    title: l10n.tr("sidebar.projectDefaultModelFollow"),
                    isChecked: configured == nil,
                    action: { onSelectDefaultModel(nil) }
                )
            ]
            let groups = defaultModelGroups()
            if groups.isEmpty {
                modelChildren.append(
                    SidebarRowMenuItem(
                        title: "\(l10n.tr("usage.plan.loading"))…",
                        isSeparatorBefore: true,
                        isEnabled: false,
                        action: {}
                    )
                )
            }
            for (groupIdx, group) in groups.enumerated() {
                let isAgentSelected = configured?.agentId == group.agentId
                modelChildren.append(
                    SidebarRowMenuItem(
                        title: group.agentName,
                        isSeparatorBefore: groupIdx == 0,
                        isChecked: isAgentSelected,
                        children: group.models.map { choice in
                            let isChoiceSelected = isAgentSelected
                                && configured.map { choice.matches($0.model) } == true
                            return SidebarRowMenuItem(
                                title: choice.label,
                                isChecked: isChoiceSelected,
                                action: {
                                    onSelectDefaultModel(
                                        ProjectDefaultModel(agentId: group.agentId, model: choice.value)
                                    )
                                }
                            )
                        }
                    )
                )
            }
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.projectDefaultModel"),
                symbolName: configured != nil ? "star.fill" : "star",
                children: modelChildren
            ))
        }
        if let onOpenTerminal, !isMissing {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.projectOpenTerminal"),
                symbolName: "terminal",
                isSeparatorBefore: true,
                action: onOpenTerminal
            ))
        }
        if let onRevealInFinder, !isMissing {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.projectShowInFinder"),
                symbolName: "folder",
                isSeparatorBefore: onOpenTerminal == nil,
                action: onRevealInFinder
            ))
        }
        if let onRemove {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.projectRemove"),
                symbolName: "folder.badge.minus",
                isDestructive: true,
                isSeparatorBefore: true,
                action: onRemove
            ))
        }
        return list
    }

    var body: some View {
        HStack(spacing: 6.5) {
            Image(systemName: project == nil ? "tray" : (isOpen ? "folder.fill" : "folder"))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(
                    isMissing ? tokens.placeholder
                        : (isOpen ? tokens.secondaryForeground : tokens.mutedForeground)
                )
                .frame(width: 16)

            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(isMissing ? tokens.placeholder : tokens.foreground.opacity(0.92))
                    .lineLimit(1)

                if let hint, !hint.isEmpty {
                    Text(hint)
                        .font(.system(size: 11))
                        .foregroundStyle(tokens.placeholder)
                        .lineLimit(1)
                }

                if project?.defaultModel != nil && !isMissing {
                    Image(systemName: "star.fill")
                        .font(.system(size: 7.5, weight: .semibold))
                        .foregroundStyle(tokens.primary.opacity(0.82))
                }

                if isMissing {
                    Text(l10n.tr("sidebar.projectMissing"))
                        .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(tokens.warning)
                }
            }

            Image(systemName: "chevron.right")
                .font(.system(size: 8.5, weight: .semibold))
                .foregroundStyle(tokens.placeholder)
                .rotationEffect(.degrees(isOpen ? 90 : 0))
                .opacity(isHovered ? 0.9 : 0.45)

            Spacer(minLength: 4)

            if isHovered {
                HStack(spacing: 2) {
                    Menu {
                        if !isMissing {
                            Button(action: onNewSession) {
                                Label(l10n.tr("sidebar.projectNewSession"), systemImage: "square.and.pencil")
                            }
                        }
                        Button(action: onTogglePin) {
                            Label(
                                isPinned ? l10n.tr("sidebar.projectUnpin") : l10n.tr("sidebar.projectPin"),
                                systemImage: isPinned ? "pin.slash" : "pin"
                            )
                        }
                        Divider()
                        Menu {
                            ForEach(ProjectSessionSortMode.allCases, id: \.self) { mode in
                                Button {
                                    onSelectSessionSort(mode)
                                } label: {
                                    if mode == sessionSort {
                                        Label(sortLabel(for: mode), systemImage: "checkmark")
                                    } else {
                                        Text(sortLabel(for: mode))
                                    }
                                }
                            }
                        } label: {
                            Label(l10n.tr("sidebar.sort.menu"), systemImage: "arrow.up.arrow.down")
                        }
                        if let onSelectDefaultModel, let project, !isMissing {
                            let configured = project.defaultModel
                            Menu {
                                Button {
                                    onSelectDefaultModel(nil)
                                } label: {
                                    if configured == nil {
                                        Label(l10n.tr("sidebar.projectDefaultModelFollow"), systemImage: "checkmark")
                                    } else {
                                        Text(l10n.tr("sidebar.projectDefaultModelFollow"))
                                    }
                                }
                                let groups = defaultModelGroups()
                                if groups.isEmpty {
                                    Divider()
                                    Text("\(l10n.tr("usage.plan.loading"))…")
                                } else {
                                    Divider()
                                    ForEach(groups) { group in
                                        let isAgentSelected = configured?.agentId == group.agentId
                                        Menu {
                                            ForEach(group.models) { choice in
                                                let isChoiceSelected = isAgentSelected
                                                    && configured.map { choice.matches($0.model) } == true
                                                Button {
                                                    onSelectDefaultModel(
                                                        ProjectDefaultModel(
                                                            agentId: group.agentId,
                                                            model: choice.value
                                                        )
                                                    )
                                                } label: {
                                                    if isChoiceSelected {
                                                        Label(choice.label, systemImage: "checkmark")
                                                    } else {
                                                        Text(choice.label)
                                                    }
                                                }
                                            }
                                        } label: {
                                            if isAgentSelected {
                                                Label(group.agentName, systemImage: "checkmark")
                                            } else {
                                                Text(group.agentName)
                                            }
                                        }
                                    }
                                }
                            } label: {
                                Label(
                                    l10n.tr("sidebar.projectDefaultModel"),
                                    systemImage: configured != nil ? "star.fill" : "star"
                                )
                            }
                        }
                        if onOpenTerminal != nil || onRevealInFinder != nil {
                            Divider()
                            if let onOpenTerminal, !isMissing {
                                Button(action: onOpenTerminal) {
                                    Label(l10n.tr("sidebar.projectOpenTerminal"), systemImage: "terminal")
                                }
                            }
                            if let onRevealInFinder, !isMissing {
                                Button(action: onRevealInFinder) {
                                    Label(l10n.tr("sidebar.projectShowInFinder"), systemImage: "folder")
                                }
                            }
                        }
                        if let onRemove {
                            Divider()
                            Button(role: .destructive, action: onRemove) {
                                Label(l10n.tr("sidebar.projectRemove"), systemImage: "folder.badge.minus")
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(tokens.secondaryForeground)
                            .frame(width: 20, height: 20)
                            .background(RoundedRectangle(cornerRadius: 4.5, style: .continuous).fill(tokens.surface2.opacity(0.85)))
                            .contentShape(Rectangle())
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()

                    if !isMissing {
                        Button(action: onNewSession) {
                            Image(systemName: "plus")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(tokens.secondaryForeground)
                                .frame(width: 20, height: 20)
                                .background(RoundedRectangle(cornerRadius: 4.5, style: .continuous).fill(tokens.surface2.opacity(0.85)))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help(l10n.tr("sidebar.projectNewSession"))
                    }
                }
            } else if let hostBadgeName, !hostBadgeName.isEmpty {
                HStack(spacing: 5) {
                    SidebarRemoteHostBadge(name: hostBadgeName)
                    if !isOpen && sessionCount > 0 {
                        Text("\(sessionCount)")
                            .font(.system(size: 10, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(tokens.placeholder)
                    }
                }
            } else if !isOpen && sessionCount > 0 {
                Text("\(sessionCount)")
                    .font(.system(size: 10, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(tokens.placeholder)
            }
        }
        .padding(.horizontal, 8)
        .frame(height: 29)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .fill(isHovered ? tokens.hoverWash.opacity(0.65) : Color.clear)
        )
        .contentShape(Rectangle())
        .onTapGesture { onToggle() }
        .onHover { hovered in
            isHovered = hovered
            if hovered && project != nil && !isMissing {
                onPrepareDefaultModelMenu?()
            }
        }
        .onDisappear {
            isHovered = false
        }
        .overlay {
            SidebarRowRightClickOverlay(items: menuItems)
        }
        .help(tooltipText)
    }
}

// MARK: - Compact Single-Line Session Row (Sarto Fidelity)

enum SidebarTreeBranch {
    case middle
    case last
}

private struct MacSidebarCompactSessionRow: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let hostId: String
    let hostName: String?
    let hostOnline: Bool
    let hostBadgeName: String?
    let node: SidebarSessionNode
    let status: SidebarRowStatus
    let isSelected: Bool
    let indent: Bool
    let branch: SidebarTreeBranch?
    let hasChildren: Bool
    let isExpanded: Bool
    let canFork: Bool
    let isRenaming: Bool
    let isRegeneratingTitle: Bool
    @Binding var renameText: String
    @Binding var showFinishedSubagents: Bool
    let onToggleExpand: (() -> Void)?
    let onSelect: () -> Void
    let onOpenSubagent: (String) -> Void
    let onStartInlineRename: () -> Void
    let onCommitInlineRename: () -> Void
    let onCancelInlineRename: () -> Void
    let onRegenerateTitle: () -> Void
    let onStop: () -> Void
    let onRetry: () -> Void
    let onTogglePin: () -> Void
    let onToggleUnread: () -> Void
    let onFork: () -> Void
    let onNewSubSession: () -> Void
    let onRevealInFinder: (() -> Void)?
    let onCopyResume: (() -> Void)?
    let onExportMarkdown: () -> Void
    let onToggleArchive: () -> Void
    let onRequestDelete: () -> Void
    let onHoverPreview: (SidebarHoverPreview?) -> Void

    @State private var isHovered = false
    @State private var rowGeometry = SidebarRowGeometry()
    @State private var hoverPreviewTask: Task<Void, Never>? = nil
    @FocusState private var renameFocused: Bool

    private var summary: SessionSummary { node.summary }
    private var isPinned: Bool { summary.pinnedAt != nil }
    private var isArchived: Bool { summary.archivedAt != nil }
    private var isTopLevel: Bool { summary.parentId == nil }
    private var isLiveRunning: Bool {
        hostOnline && (summary.status == .running || summary.status == .awaitingPermission)
    }

    private var leadingPad: CGFloat {
        let base: CGFloat = indent ? 22 : 8
        return branch != nil ? base + 18 : base
    }

    private var menuItems: [SidebarRowMenuItem] {
        var list: [SidebarRowMenuItem] = []

        if isLiveRunning {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.stopTurn"),
                symbolName: "stop.circle",
                action: onStop
            ))
        } else if summary.status == .failed || summary.status == .authRequired {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.retryTurn"),
                symbolName: "arrow.clockwise",
                action: onRetry
            ))
        }

        let needSepBeforeCore = !list.isEmpty
        if isTopLevel && !isArchived {
            list.append(SidebarRowMenuItem(
                title: isPinned ? l10n.tr("sidebar.unpin") : l10n.tr("sidebar.pin"),
                symbolName: isPinned ? "pin.slash" : "pin",
                isSeparatorBefore: needSepBeforeCore,
                action: onTogglePin
            ))
        }
        if !isArchived {
            let isUnread = summary.attention == "unread"
            list.append(SidebarRowMenuItem(
                title: isUnread ? l10n.tr("sidebar.markRead") : l10n.tr("sidebar.markUnread"),
                symbolName: isUnread ? "checkmark.circle" : "circle.fill",
                isSeparatorBefore: !isTopLevel && needSepBeforeCore,
                action: onToggleUnread
            ))
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.rename"),
                symbolName: "pencil",
                isEnabled: !isRegeneratingTitle,
                action: onStartInlineRename
            ))
            list.append(SidebarRowMenuItem(
                title: isRegeneratingTitle ? l10n.tr("sidebar.regeneratingTitle") : l10n.tr("sidebar.regenerateTitle"),
                symbolName: "sparkles",
                isEnabled: !isRegeneratingTitle,
                action: onRegenerateTitle
            ))
        }

        if !isArchived {
            var addedBranchGroup = false
            if canFork {
                list.append(SidebarRowMenuItem(
                    title: l10n.tr("sidebar.fork"),
                    symbolName: "arrow.triangle.branch",
                    isSeparatorBefore: true,
                    action: onFork
                ))
                addedBranchGroup = true
            }
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.newSubSession"),
                symbolName: "arrow.turn.down.right",
                isSeparatorBefore: !addedBranchGroup,
                action: onNewSubSession
            ))
        }

        var addedSystemGroup = false
        if let onCopyResume {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.copyResumeCommand"),
                symbolName: "terminal",
                isSeparatorBefore: true,
                action: onCopyResume
            ))
            addedSystemGroup = true
        }
        if let onRevealInFinder, !summary.projectPath.isEmpty {
            list.append(SidebarRowMenuItem(
                title: l10n.tr("sidebar.showInFinder"),
                symbolName: "folder",
                isSeparatorBefore: !addedSystemGroup,
                action: onRevealInFinder
            ))
            addedSystemGroup = true
        }
        list.append(SidebarRowMenuItem(
            title: l10n.tr("session.exportMarkdown"),
            symbolName: "square.and.arrow.up",
            isSeparatorBefore: !addedSystemGroup,
            action: onExportMarkdown
        ))

        if isTopLevel {
            list.append(SidebarRowMenuItem(
                title: isArchived ? l10n.tr("sidebar.unarchive") : l10n.tr("sidebar.archive"),
                symbolName: isArchived ? "tray.and.arrow.up" : "archivebox",
                isSeparatorBefore: true,
                action: onToggleArchive
            ))
        }

        list.append(SidebarRowMenuItem(
            title: l10n.tr("sidebar.delete"),
            symbolName: "trash",
            isDestructive: true,
            isSeparatorBefore: !isTopLevel,
            action: onRequestDelete
        ))
        return list
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            ZStack(alignment: .leading) {
                if let branch {
                    SidebarTreeLineView(
                        isLast: branch == .last,
                        leftX: (indent ? 22 : 8) + 7,
                        color: tokens.borderStrong
                    )
                }

                HStack(spacing: 6) {
                    if hasChildren, let onToggleExpand {
                        Button(action: onToggleExpand) {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 8.5, weight: .semibold))
                                .foregroundStyle(tokens.placeholder)
                                .frame(width: 13, height: 18)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .padding(.leading, -14)
                    }

                    SidebarAgentMarkView(
                        agentId: summary.agentId,
                        dimmed: status.cacheExpired,
                        size: 15
                    )

                    if isRenaming {
                        TextField(l10n.tr("sidebar.untitledSession"), text: $renameText)
                            .textFieldStyle(.plain)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(tokens.foreground)
                            .focused($renameFocused)
                            .onSubmit { onCommitInlineRename() }
                            .onExitCommand { onCancelInlineRename() }
                            .onAppear { renameFocused = true }
                            .padding(.horizontal, 4)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .fill(tokens.codeBackground)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .strokeBorder(tokens.primaryBorder, lineWidth: 1)
                            )
                    } else {
                        if isRegeneratingTitle {
                            HStack(spacing: 5) {
                                PrismTurnDotsView(phase: .working, size: 11)
                                Text(l10n.tr("sidebar.regeneratingTitle"))
                                    .font(.system(size: 12, weight: .regular))
                                    .foregroundStyle(tokens.mutedForeground)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        } else {
                            Text(summary.title ?? l10n.tr("sidebar.untitledSession"))
                                .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                                .foregroundStyle(
                                    isArchived ? tokens.mutedForeground
                                        : (isSelected ? tokens.foreground : tokens.secondaryForeground)
                                )
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }

                        if !node.subagents.isEmpty {
                            SidebarSubagentBadgeView(
                                subagents: node.subagents,
                                hostOnline: hostOnline,
                                showFinished: $showFinishedSubagents,
                                onOpenSubagent: onOpenSubagent,
                                onPopoverOpen: { cancelHoverPreview() }
                            )
                        }

                        if summary.worktree != nil {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.system(size: 9, weight: .medium))
                                .foregroundStyle(tokens.placeholder)
                        }

                        if hasChildren && !isExpanded {
                            Text("\(node.children.count)")
                                .font(.system(size: 10, design: .monospaced))
                                .monospacedDigit()
                                .foregroundStyle(tokens.placeholder)
                        }

                        Spacer(minLength: 4)

                        // Trailing fixed-width status / hover tool slot (zero layout shift on hover)
                        let stillRunning = (hostOnline && !status.running && !status.starting)
                            ? SidebarStillRunning.effective(for: node, rolledUp: hasChildren && !isExpanded)
                            : nil
                        ZStack(alignment: .trailing) {
                            HStack(spacing: 5) {
                                if let hostBadgeName, !hostBadgeName.isEmpty {
                                    SidebarRemoteHostBadge(name: hostBadgeName)
                                }
                                SidebarPriorityStatusSlot(status: status, stillRunning: stillRunning)
                            }
                            .opacity(isHovered ? 0 : 1)

                            if isHovered {
                                HStack(spacing: 2) {
                                    Menu {
                                        swiftUIMenuBody()
                                    } label: {
                                        Image(systemName: "ellipsis")
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .foregroundStyle(tokens.secondaryForeground)
                                            .frame(width: 20, height: 20)
                                            .background(
                                                RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                                                    .fill(tokens.surface2.opacity(0.9))
                                            )
                                            .contentShape(Rectangle())
                                    }
                                    .menuStyle(.borderlessButton)
                                    .menuIndicator(.hidden)
                                    .fixedSize()

                                    if isTopLevel && !isArchived {
                                        Button(action: onTogglePin) {
                                            Image(systemName: isPinned ? "pin.slash" : "pin")
                                                .font(.system(size: 9.5, weight: .medium))
                                                .foregroundStyle(isPinned ? tokens.prismCobalt : tokens.mutedForeground)
                                                .frame(width: 20, height: 20)
                                                .background(
                                                    RoundedRectangle(cornerRadius: 4.5, style: .continuous)
                                                        .fill(tokens.surface2.opacity(0.9))
                                                )
                                                .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .help(isPinned ? l10n.tr("sidebar.unpin") : l10n.tr("sidebar.pin"))
                                    }
                                }
                            }
                        }
                        .frame(minWidth: 16, alignment: .trailing)
                    }
                }
                .padding(.leading, leadingPad)
                .padding(.trailing, 7)
                .frame(height: 30)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(
                ZStack {
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(
                            isSelected ? tokens.activeWash
                                : (isHovered ? tokens.hoverWash.opacity(0.6) : tokens.sidebar.opacity(0.001))
                        )
                    if status.running {
                        RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                            .fill(
                                LinearGradient(
                                    colors: [tokens.prismCobalt.opacity(0.09), tokens.prismIris.opacity(0.04), Color.clear],
                                    startPoint: .leading,
                                    endPoint: .trailing
                                )
                            )
                    }
                }
            )
            .overlay(alignment: .leading) {
                if status.running {
                    PrismRunningRowBar()
                        .frame(height: 18)
                } else if isSelected {
                    Capsule()
                        .fill(tokens.primary)
                        .frame(width: 2.5, height: 16)
                        .shadow(color: tokens.primary.opacity(0.55), radius: 4)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture {
                guard !isRenaming else { return }
                onSelect()
            }
            .onHover { hovering in
                isHovered = hovering
                if hovering && !isRenaming {
                    scheduleHoverPreview()
                } else {
                    cancelHoverPreview()
                }
            }
            .onGeometryChange(for: Int.self) { proxy in
                Int((proxy.frame(in: .named("workbench-root")).midY / 4.0).rounded()) * 4
            } action: { _, midY in
                // A plain reference write: scrolling must not re-render the visible rows.
                rowGeometry.midY = CGFloat(midY)
            }
            .overlay {
                if !isRenaming {
                    SidebarRowRightClickOverlay(items: menuItems)
                }
            }
            .onDisappear {
                hoverPreviewTask?.cancel()
            }

            if isRenaming {
                Text(l10n.tr("sidebar.renameHint"))
                    .font(.system(size: 9.5))
                    .foregroundStyle(tokens.placeholder)
                    .padding(.leading, leadingPad + 20)
                    .padding(.bottom, 2)
            }
        }
    }

    @ViewBuilder
    private func swiftUIMenuBody() -> some View {
        if isLiveRunning {
            Button(action: onStop) {
                Label(l10n.tr("sidebar.stopTurn"), systemImage: "stop.circle")
            }
            Divider()
        } else if summary.status == .failed || summary.status == .authRequired {
            Button(action: onRetry) {
                Label(l10n.tr("sidebar.retryTurn"), systemImage: "arrow.clockwise")
            }
            Divider()
        }

        if isTopLevel && !isArchived {
            Button(action: onTogglePin) {
                Label(
                    isPinned ? l10n.tr("sidebar.unpin") : l10n.tr("sidebar.pin"),
                    systemImage: isPinned ? "pin.slash" : "pin"
                )
            }
        }
        if !isArchived {
            let isUnread = summary.attention == "unread"
            Button(action: onToggleUnread) {
                Label(
                    isUnread ? l10n.tr("sidebar.markRead") : l10n.tr("sidebar.markUnread"),
                    systemImage: isUnread ? "checkmark.circle" : "circle.fill"
                )
            }
            Button(action: onStartInlineRename) {
                Label(l10n.tr("sidebar.rename"), systemImage: "pencil")
            }
            .disabled(isRegeneratingTitle)
            Button(action: onRegenerateTitle) {
                Label(
                    isRegeneratingTitle ? l10n.tr("sidebar.regeneratingTitle") : l10n.tr("sidebar.regenerateTitle"),
                    systemImage: "sparkles"
                )
            }
            .disabled(isRegeneratingTitle)
            Divider()
            if canFork {
                Button(action: onFork) {
                    Label(l10n.tr("sidebar.fork"), systemImage: "arrow.triangle.branch")
                }
            }
            Button(action: onNewSubSession) {
                Label(l10n.tr("sidebar.newSubSession"), systemImage: "arrow.turn.down.right")
            }
        }

        Divider()
        if let onCopyResume {
            Button(action: onCopyResume) {
                Label(l10n.tr("sidebar.copyResumeCommand"), systemImage: "terminal")
            }
        }
        if let onRevealInFinder, !summary.projectPath.isEmpty {
            Button(action: onRevealInFinder) {
                Label(l10n.tr("sidebar.showInFinder"), systemImage: "folder")
            }
        }
        Button(action: onExportMarkdown) {
            Label(l10n.tr("session.exportMarkdown"), systemImage: "square.and.arrow.up")
        }

        Divider()
        if isTopLevel {
            Button(action: onToggleArchive) {
                Label(
                    isArchived ? l10n.tr("sidebar.unarchive") : l10n.tr("sidebar.archive"),
                    systemImage: isArchived ? "tray.and.arrow.up" : "archivebox"
                )
            }
        }
        Button(role: .destructive, action: onRequestDelete) {
            Label(l10n.tr("sidebar.delete"), systemImage: "trash")
        }
    }

    private func scheduleHoverPreview() {
        hoverPreviewTask?.cancel()
        hoverPreviewTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(520))
            guard !Task.isCancelled, isHovered, !isRenaming else { return }
            onHoverPreview(
                SidebarHoverPreview(
                    hostId: hostId,
                    hostName: hostName,
                    hostOnline: hostOnline,
                    node: node,
                    rowMidY: rowGeometry.midY
                )
            )
        }
    }

    private func cancelHoverPreview() {
        hoverPreviewTask?.cancel()
        hoverPreviewTask = nil
        onHoverPreview(nil)
    }
}

// MARK: - Priority Status Slot

private enum SidebarStillRunning {
    /// Background commands and sub-agents running after a session's turn ended.
    /// Rolls up non-running child sessions when a parent row is collapsed.
    static func effective(for node: SidebarSessionNode, rolledUp: Bool) -> StillRunningInfo? {
        var commands = 0
        var subagents = 0
        var reportsBack = false

        func accumulate(_ summary: SessionSummary) {
            guard summary.status != .running,
                  summary.status != .starting,
                  let still = summary.stillRunning,
                  still.hasWork
            else { return }
            commands += still.commands
            subagents += still.subagents
            reportsBack = reportsBack || still.reportsBack
        }

        accumulate(node.summary)
        if rolledUp {
            for child in node.children {
                accumulate(child.summary)
            }
        }
        guard commands > 0 || subagents > 0 else { return nil }
        return StillRunningInfo(commands: commands, subagents: subagents, reportsBack: reportsBack)
    }

    static func description(_ still: StillRunningInfo, l10n: PrismL10n) -> String {
        if still.commands > 0 && still.subagents > 0 {
            return l10n.tr("session.stillRunning.both", still.commands, still.subagents)
        } else if still.commands > 0 {
            return still.commands == 1
                ? l10n.tr("session.stillRunning.commands", 1)
                : l10n.tr("session.stillRunning.commandsPlural", still.commands)
        } else {
            return still.subagents == 1
                ? l10n.tr("session.stillRunning.subagents", 1)
                : l10n.tr("session.stillRunning.subagentsPlural", still.subagents)
        }
    }

    static func tooltip(_ still: StillRunningInfo, l10n: PrismL10n) -> String {
        let detail = description(still, l10n: l10n)
        if still.reportsBack {
            return "\(detail)\n\(l10n.tr("session.stillRunning.reportsBack"))"
        }
        return detail
    }
}

private struct SidebarPriorityStatusSlot: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    let status: SidebarRowStatus
    let stillRunning: StillRunningInfo?

    var body: some View {
        Group {
            if status.waiting > 0 {
                HStack(spacing: 3) {
                    Circle()
                        .fill(tokens.warning)
                        .frame(width: 7, height: 7)
                        .shadow(color: tokens.warning.opacity(0.65), radius: 4)
                    if status.waiting > 1 {
                        Text("\(status.waiting)")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(tokens.warning)
                    }
                }
            } else if status.failed {
                // A limit that refused the turn reads as the limit, anything else as a failure.
                let ending = status.ending.flatMap { $0.isError ? $0 : nil }
                let (symbol, color) = ending.map {
                    SidebarTurnEndingMark.appearance($0, unseen: true, nowMs: 0, tokens: tokens)
                } ?? ("exclamationmark.triangle.fill", tokens.danger)
                Image(systemName: symbol)
                    .font(.system(size: 11))
                    .foregroundStyle(color)
                    .accessibilityLabel(ending.map { $0.title(l10n: l10n) } ?? l10n.tr("sidebar.cardFailed"))
            } else if status.running || status.starting {
                PrismTurnDotsView(phase: status.running ? .working : .thinking, size: 12)
            } else if let still = stillRunning, still.hasWork {
                HStack(spacing: 4) {
                    PrismStepPulseDot(size: 8)
                    Text(l10n.tr("sidebar.stillRunningBadge"))
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(tokens.primary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 5.5)
                .padding(.vertical, 2)
                .background(Capsule().fill(tokens.primarySoft))
                .overlay(Capsule().strokeBorder(tokens.primaryBorder, lineWidth: 0.75))
                .fixedSize()
                .help(SidebarStillRunning.tooltip(still, l10n: l10n))
                .accessibilityLabel(SidebarStillRunning.tooltip(still, l10n: l10n))
            } else if let mins = status.cacheExpiringMinutes {
                Text("\(mins)m")
                    .font(.system(size: 9, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(tokens.warning)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(tokens.warningSoft))
            } else if status.unread {
                Circle()
                    .fill(tokens.primary)
                    .frame(width: 6, height: 6)
            } else if let ending = status.ending {
                SidebarTurnEndingMark(ending: ending)
            } else {
                Color.clear.frame(width: 14, height: 14)
            }
        }
    }
}

/// The quiet mark a seen session keeps for how its last turn ended, until its next turn starts.
private struct SidebarTurnEndingMark: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    let ending: SidebarTurnEnding

    var body: some View {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let (symbol, color) = Self.appearance(ending, unseen: false, nowMs: nowMs, tokens: tokens)
        Image(systemName: symbol)
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(color)
            .frame(width: 14, height: 14)
            .accessibilityLabel(ending.title(l10n: l10n))
    }

    /// An unseen error ending is drawn as loudly as a failure; a seen one, or a stop reason, quietly.
    static func appearance(
        _ ending: SidebarTurnEnding,
        unseen: Bool,
        nowMs: Double,
        tokens: PrismTokens
    ) -> (String, Color) {
        switch ending.kind {
        case .failed:
            return unseen
                ? ("exclamationmark.triangle.fill", tokens.danger)
                : ("exclamationmark.triangle", tokens.danger.opacity(0.8))
        case .limit:
            if unseen { return ("hourglass", tokens.danger) }
            return ("hourglass", ending.limitHolds(nowMs: nowMs) ? tokens.warning : tokens.placeholder)
        case .cancelled: return ("stop.circle", tokens.placeholder)
        case .maxTokens: return ("scissors", tokens.placeholder)
        case .maxTurnRequests: return ("gauge.with.dots.needle.100percent", tokens.placeholder)
        case .refusal: return ("hand.raised", tokens.placeholder)
        }
    }
}

// MARK: - Agent Brand Mark (Desaturates When Prompt Cache Expired)

struct SidebarAgentMarkView: View {
    @Environment(\.prismTokens) private var tokens

    let agentId: String
    let dimmed: Bool
    let size: CGFloat

    private var brandColor: Color {
        switch agentId {
        case "antigravity", "gemini": return Color(hex: 0x4C8DF6)
        case "claude-code": return Color(hex: 0xD97757)
        case "codex": return Color(hex: 0x669DF6)
        case "opencode": return Color(hex: 0x9B72CB)
        case "pi": return Color(hex: 0x50A37B)
        default: return tokens.success
        }
    }

    /// Every agent shows the first letter of its name; the brand color tells apart two that share one.
    private var monogram: String {
        String(agentId.prefix(1)).uppercased()
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: max(3.5, size * 0.28), style: .continuous)
                .fill(brandColor.opacity(dimmed ? 0.12 : 0.20))
                .overlay(
                    RoundedRectangle(cornerRadius: max(3.5, size * 0.28), style: .continuous)
                        .strokeBorder(brandColor.opacity(dimmed ? 0.22 : 0.45), lineWidth: 0.75)
                )

            Text(monogram)
                .font(.system(size: size * 0.60, weight: .bold, design: .rounded))
                .foregroundStyle(brandColor)
        }
        .frame(width: size, height: size)
        .saturation(dimmed ? 0.18 : 1.0)
        .opacity(dimmed ? 0.48 : 1.0)
    }
}

// MARK: - Subagent Compact Badge + Interactive Popover (Mirrors subagent-badge.tsx)

private struct SidebarSubagentBadgeView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let subagents: [SessionSummary]
    let hostOnline: Bool
    @Binding var showFinished: Bool
    let onOpenSubagent: (String) -> Void
    let onPopoverOpen: () -> Void

    @State private var isPopoverOpen = false

    private var runningSubagents: [SessionSummary] {
        guard hostOnline else { return [] }
        return subagents.filter {
            $0.status == .running || $0.status == .starting || $0.status == .awaitingPermission || $0.permissionCount > 0
        }
    }

    private var displayedSubagents: [SessionSummary] {
        showFinished ? subagents : (runningSubagents.isEmpty ? subagents : runningSubagents)
    }

    var body: some View {
        let runningCount = runningSubagents.count
        let badgeCount = runningCount > 0 ? runningCount : subagents.count

        Button {
            onPopoverOpen()
            isPopoverOpen.toggle()
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "cpu")
                    .font(.system(size: 8.5, weight: .medium))
                    .foregroundStyle(runningCount > 0 ? tokens.prismCobalt : tokens.placeholder)
                Text("\(badgeCount)")
                    .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(runningCount > 0 ? tokens.foreground : tokens.mutedForeground)
                if runningCount > 0 {
                    PrismTurnDotsView(phase: .working, size: 9)
                }
            }
            .padding(.horizontal, 5)
            .frame(height: 17)
            .background(Capsule().fill(runningCount > 0 ? tokens.primarySoft : tokens.surface2.opacity(0.75)))
            .overlay(
                Capsule().strokeBorder(
                    runningCount > 0 ? tokens.primaryBorder : tokens.borderEtched,
                    lineWidth: 0.75
                )
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .popover(isPresented: $isPopoverOpen, arrowEdge: .trailing) {
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(l10n.tr("sidebar.subagentsTitle"))
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(tokens.mutedForeground)
                    Spacer()
                    if runningCount > 0 {
                        Text(l10n.tr("sidebar.subagentsRunning", runningCount))
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                            .foregroundStyle(tokens.prismCobalt)
                    }
                }
                .padding(.horizontal, 4)

                ScrollView {
                    VStack(spacing: 3) {
                        ForEach(displayedSubagents) { child in
                            let isWaiting = hostOnline && (child.permissionCount > 0 || child.status == .awaitingPermission)
                            let isRunning = hostOnline && !isWaiting && (child.status == .running || child.status == .starting)
                            let isFailed = child.status == .failed || child.attention == "error"

                            Button {
                                isPopoverOpen = false
                                onOpenSubagent(child.id)
                            } label: {
                                HStack(spacing: 8) {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                            .fill(tokens.surface2)
                                            .frame(width: 22, height: 22)
                                        Image(systemName: "cpu")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(tokens.secondaryForeground)
                                    }

                                    VStack(alignment: .leading, spacing: 1.5) {
                                        Text(child.title ?? child.id)
                                            .font(.system(size: 12, weight: .medium))
                                            .foregroundStyle(tokens.foreground)
                                            .lineLimit(1)
                                        if let desc = child.description, !desc.isEmpty {
                                            Text(desc)
                                                .font(.system(size: 10.5))
                                                .foregroundStyle(tokens.mutedForeground)
                                                .lineLimit(1)
                                        }
                                    }

                                    Spacer(minLength: 4)

                                    if isWaiting {
                                        Circle().fill(tokens.warning).frame(width: 7, height: 7)
                                    } else if isRunning {
                                        PrismTurnDotsView(phase: .working, size: 11)
                                    } else if isFailed {
                                        Image(systemName: "exclamationmark.triangle.fill")
                                            .font(.system(size: 10))
                                            .foregroundStyle(tokens.danger)
                                    } else {
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(tokens.success.opacity(0.85))
                                    }
                                }
                                .padding(.horizontal, 7)
                                .padding(.vertical, 6)
                                .background(
                                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                                        .fill(tokens.hoverWash.opacity(0.45))
                                )
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 220)

                if runningCount > 0 && subagents.count > runningCount {
                    Rectangle().fill(tokens.borderEtched).frame(height: 1)
                    Toggle(l10n.tr("sidebar.subagentsShowFinished"), isOn: $showFinished)
                        .toggleStyle(.switch)
                        .controlSize(.mini)
                        .font(.system(size: 11.5))
                        .foregroundStyle(tokens.secondaryForeground)
                        .padding(.horizontal, 4)
                }
            }
            .padding(10)
            .frame(width: 280)
            .background(tokens.surface1)
            .focusEffectDisabled()
        }
    }
}

// MARK: - Child Session Tree Connector Line

private struct SidebarTreeLineView: View {
    let isLast: Bool
    let leftX: CGFloat
    let color: Color

    var body: some View {
        GeometryReader { geo in
            Path { path in
                let midY = geo.size.height * 0.5
                if isLast {
                    path.move(to: CGPoint(x: leftX, y: 0))
                    path.addLine(to: CGPoint(x: leftX, y: max(0, midY - 4)))
                    path.addQuadCurve(
                        to: CGPoint(x: leftX + 4, y: midY),
                        control: CGPoint(x: leftX, y: midY)
                    )
                    path.addLine(to: CGPoint(x: leftX + 9, y: midY))
                } else {
                    path.move(to: CGPoint(x: leftX, y: 0))
                    path.addLine(to: CGPoint(x: leftX, y: geo.size.height))
                    path.move(to: CGPoint(x: leftX, y: midY))
                    path.addLine(to: CGPoint(x: leftX + 9, y: midY))
                }
            }
            .stroke(color.opacity(0.75), lineWidth: 1)
        }
        .allowsHitTesting(false)
    }
}

// MARK: - Floating Hover Preview Card

struct SidebarSessionHoverCardView: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let preview: SidebarHoverPreview
    let agentDisplayName: String
    let onLoadOutputs: (String) async -> SessionOutputsInfo?

    @State private var outputs: SessionOutputsInfo? = nil

    private var summary: SessionSummary { preview.node.summary }

    var body: some View {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let status = preview.node.rowStatus(rolledUp: true, nowMs: nowMs, hostOnline: preview.hostOnline)

        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 5) {
                Text(summary.title ?? l10n.tr("sidebar.untitledSession"))
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(tokens.foreground)
                    .lineLimit(3)

                HStack(spacing: 6) {
                    SidebarAgentMarkView(agentId: summary.agentId, dimmed: false, size: 14)

                    Text(
                        summary.model.map { "\(agentDisplayName) · \($0)" } ?? agentDisplayName
                    )
                    .font(.system(size: 11))
                    .foregroundStyle(tokens.mutedForeground)
                    .lineLimit(1)

                    if let branch = summary.branch, !branch.isEmpty {
                        HStack(spacing: 3) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.system(size: 9.5))
                                .foregroundStyle(tokens.placeholder)
                            Text(branch)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(tokens.mutedForeground)
                                .lineLimit(1)
                        }
                    }

                    if let hostName = preview.hostName, !hostName.isEmpty {
                        Spacer(minLength: 4)
                        Text(hostName)
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(tokens.prismCobalt)
                            .lineLimit(1)
                    }
                }

                if summary.agentId == "claude-code", let modelHost = summary.modelHost {
                    HStack(spacing: 4) {
                        Image(systemName: "desktopcomputer")
                            .font(.system(size: 9.5, weight: .medium))
                        Text(l10n.tr("remoteClaude.sidebarModelOn", SartoState.cleanHostDisplayName(modelHost.hostName)))
                            .font(.system(size: 10.5, weight: .medium))
                            .lineLimit(1)
                    }
                    .foregroundStyle(tokens.prismCobalt)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 11)
            .padding(.bottom, 9)

            if let outputs, let reply = outputs.reply {
                let clean = SidebarTreeBuilder.plainPreviewExcerpt(reply)
                if !clean.isEmpty {
                    Text(clean)
                        .font(.system(size: 11.5))
                        .lineSpacing(3)
                        .foregroundStyle(tokens.secondaryForeground)
                        .lineLimit(3)
                        .padding(.horizontal, 12)
                        .padding(.bottom, 10)
                }
            }

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    stateFooter(status: status, nowMs: nowMs)
                    Spacer(minLength: 6)
                    cacheFooter(nowMs: nowMs)
                }
                if preview.hostOnline, status.waiting == 0, !status.running, !status.starting,
                   let still = SidebarStillRunning.effective(for: preview.node, rolledUp: true)
                {
                    HStack(spacing: 5) {
                        PrismStepPulseDot(size: 9)
                        Text(SidebarStillRunning.description(still, l10n: l10n))
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(tokens.secondaryForeground)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                if status.waiting == 0, !status.running, !status.starting,
                   let ending = status.ending,
                   let detail = ending.detail(l10n: l10n, nowMs: nowMs)
                {
                    Text(detail)
                        .font(.system(size: 10.5))
                        .foregroundStyle(ending.kind == .failed ? tokens.danger : tokens.mutedForeground)
                        .lineLimit(2)
                        .truncationMode(.tail)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7.5)
        }
        .frame(width: 312, alignment: .leading)
        .prismSurface(elevation: .popover, cornerRadius: tokens.rMD)
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rMD, style: .continuous)
                .strokeBorder(tokens.borderStrong, lineWidth: 1)
        )
        .allowsHitTesting(false)
        .task(id: summary.id) {
            outputs = nil
            outputs = await onLoadOutputs(summary.id)
        }
    }

    @ViewBuilder
    private func stateFooter(status: SidebarRowStatus, nowMs: Double) -> some View {
        if status.waiting > 0 {
            HStack(spacing: 5) {
                Circle().fill(tokens.warning).frame(width: 6.5, height: 6.5)
                Text(l10n.tr("sidebar.cardWaiting", status.waiting))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(tokens.warning)
            }
        } else if status.running || status.starting {
            HStack(spacing: 5) {
                PrismTurnDotsView(phase: status.running ? .working : .thinking, size: 10.5)
                Text(l10n.tr(status.running ? "sidebar.cardRunning" : "sidebar.cardStarting"))
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(tokens.prismCobalt)
            }
        } else {
            // An unseen failure the ending does not explain still reads as a plain failure.
            let ending = status.failed && status.ending?.isError != true ? nil : status.ending
            let endedAt = ending.map(\.endedAt).flatMap { $0 > 0 ? $0 : nil } ?? summary.updatedAt
            let rel = SidebarTreeBuilder.relativeTimeLabel(updatedAtMs: endedAt, nowMs: nowMs, l10n: l10n)
            let failed = status.failed || ending?.isError == true
            let tookStr: String? = (!failed ? outputs?.turnMs : nil).map {
                l10n.tr("sidebar.cardTook", ThreadTimelineBuilder.formatDuration($0))
            }
            let (symbol, color): (String, Color) = ending.map {
                SidebarTurnEndingMark.appearance($0, unseen: status.failed, nowMs: nowMs, tokens: tokens)
            } ?? (status.failed ? "exclamationmark.triangle.fill" : "checkmark.circle.fill", status.failed ? tokens.danger : tokens.success)
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 10.5))
                    .foregroundStyle(color)
                Text(
                    [ending?.title(l10n: l10n) ?? l10n.tr(status.failed ? "sidebar.cardFailed" : "sidebar.cardDone"), rel, tookStr]
                        .compactMap { $0 }
                        .joined(separator: " · ")
                )
                .font(.system(size: 10.5))
                .foregroundStyle(tokens.mutedForeground)
                .lineLimit(1)
            }
        }
    }

    @ViewBuilder
    private func cacheFooter(nowMs: Double) -> some View {
        if let cache = summary.cache {
            if let exp = cache.expiresAt {
                let remMs = exp - nowMs
                HStack(spacing: 4) {
                    Text(l10n.tr("sidebar.cardCache"))
                        .foregroundStyle(tokens.placeholder)
                    if remMs <= 0 {
                        Text(l10n.tr("sidebar.cardCacheExpired"))
                            .foregroundStyle(tokens.mutedForeground)
                    } else {
                        let mins = max(1, Int(ceil(remMs / 60_000.0)))
                        Text(l10n.tr("sidebar.cardCacheLeft", mins))
                            .foregroundStyle(remMs <= 5 * 60_000 ? tokens.warning : tokens.secondaryForeground)
                    }
                }
                .font(.system(size: 10, design: .monospaced))
                .monospacedDigit()
            }
        }
    }
}

// MARK: - Native AppKit Right-Click Menu Overlay

struct SidebarRowMenuItem {
    let title: String
    let symbolName: String
    var isDestructive: Bool = false
    var isSeparatorBefore: Bool = false
    var isChecked: Bool = false
    var isEnabled: Bool = true
    var children: [SidebarRowMenuItem] = []
    let action: () -> Void

    init(
        title: String,
        symbolName: String = "",
        isDestructive: Bool = false,
        isSeparatorBefore: Bool = false,
        isChecked: Bool = false,
        isEnabled: Bool = true,
        children: [SidebarRowMenuItem] = [],
        action: @escaping () -> Void = {}
    ) {
        self.title = title
        self.symbolName = symbolName
        self.isDestructive = isDestructive
        self.isSeparatorBefore = isSeparatorBefore
        self.isChecked = isChecked
        self.isEnabled = isEnabled
        self.children = children
        self.action = action
    }
}

/// Transparent AppKit hit-test overlay that claims ONLY right-click & Control-click events
/// to present a native `NSMenu`, passing all left-clicks, hovers, and scroll events untouched to SwiftUI.
/// Menu items are built lazily on demand when right-clicked so sidebar renders never allocate menus eagerly.
struct SidebarRowRightClickOverlay: NSViewRepresentable {
    let itemsProvider: @MainActor () -> [SidebarRowMenuItem]

    init(items: @MainActor @escaping @autoclosure () -> [SidebarRowMenuItem]) {
        self.itemsProvider = items
    }

    func makeNSView(context: Context) -> SidebarRightClickNSView {
        let view = SidebarRightClickNSView()
        view.itemsProvider = itemsProvider
        return view
    }

    func updateNSView(_ nsView: SidebarRightClickNSView, context: Context) {
        nsView.itemsProvider = itemsProvider
    }
}

@MainActor
final class SidebarRightClickNSView: NSView {
    var itemsProvider: () -> [SidebarRowMenuItem] = { [] }
    private var actionHandlers: [() -> Void] = []

    override var isOpaque: Bool { false }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let event = NSApp.currentEvent else { return nil }
        let isRightClick = event.type == .rightMouseDown
        let isCtrlClick = event.type == .leftMouseDown && event.modifierFlags.contains(.control)
        guard isRightClick || isCtrlClick else { return nil }
        return super.hitTest(point)
    }

    override func rightMouseDown(with event: NSEvent) {
        popUpMenu(with: event)
    }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) {
            popUpMenu(with: event)
            return
        }
        super.mouseDown(with: event)
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        buildMenu()
    }

    private func popUpMenu(with event: NSEvent) {
        let menu = buildMenu()
        NSMenu.popUpContextMenu(menu, with: event, for: self)
    }

    private func buildMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        actionHandlers = []
        populateMenu(menu, with: itemsProvider())
        return menu
    }

    private func populateMenu(_ menu: NSMenu, with specs: [SidebarRowMenuItem]) {
        for spec in specs {
            if spec.isSeparatorBefore {
                menu.addItem(.separator())
            }
            if !spec.children.isEmpty {
                let submenu = NSMenu(title: spec.title)
                submenu.autoenablesItems = false
                populateMenu(submenu, with: spec.children)

                let parentItem = NSMenuItem(title: spec.title, action: nil, keyEquivalent: "")
                parentItem.submenu = submenu
                parentItem.isEnabled = true
                if spec.isChecked {
                    parentItem.state = .on
                }
                if !spec.symbolName.isEmpty,
                   let baseImage = NSImage(systemSymbolName: spec.symbolName, accessibilityDescription: spec.title) {
                    parentItem.image = baseImage
                }
                menu.addItem(parentItem)
                continue
            }

            let tagIndex = actionHandlers.count
            actionHandlers.append(spec.action)

            let menuItem = NSMenuItem(
                title: spec.title,
                action: #selector(handleMenuItem(_:)),
                keyEquivalent: ""
            )
            menuItem.target = self
            menuItem.tag = tagIndex
            menuItem.isEnabled = spec.isEnabled
            menuItem.state = spec.isChecked ? .on : .off

            if !spec.symbolName.isEmpty,
               let baseImage = NSImage(systemSymbolName: spec.symbolName, accessibilityDescription: spec.title) {
                if spec.isDestructive {
                    let config = NSImage.SymbolConfiguration(hierarchicalColor: .systemRed)
                    menuItem.image = baseImage.withSymbolConfiguration(config) ?? baseImage
                } else {
                    menuItem.image = baseImage
                }
            }
            if spec.isDestructive {
                menuItem.attributedTitle = NSAttributedString(
                    string: spec.title,
                    attributes: [.foregroundColor: NSColor.systemRed]
                )
            }
            menu.addItem(menuItem)
        }
    }

    @objc private func handleMenuItem(_ sender: NSMenuItem) {
        guard actionHandlers.indices.contains(sender.tag) else { return }
        actionHandlers[sender.tag]()
    }
}

/// Isolated leaf view for the Pinned section header so hover changes never re-evaluate `MacSidebarView.body`.
private struct PinnedSectionHeaderRow: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n

    let isOpen: Bool
    let hasSessions: Bool
    let currentSort: PinnedSessionSortMode
    let sortLabel: (PinnedSessionSortMode) -> String
    let onToggle: () -> Void
    let onSelectSort: (PinnedSessionSortMode) -> Void

    @State private var isHovered = false

    private var rightClickItems: [SidebarRowMenuItem] {
        guard hasSessions else { return [] }
        return [
            SidebarRowMenuItem(
                title: l10n.tr("sidebar.sort.menu"),
                symbolName: "arrow.up.arrow.down",
                children: PinnedSessionSortMode.allCases.map { mode in
                    SidebarRowMenuItem(
                        title: sortLabel(mode),
                        isChecked: mode == currentSort,
                        action: { onSelectSort(mode) }
                    )
                }
            )
        ]
    }

    var body: some View {
        HStack(spacing: 5) {
            Button(action: onToggle) {
                HStack(spacing: 5) {
                    Text(l10n.tr("sidebar.pinnedSection"))
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .tracking(0.6)
                        .foregroundStyle(tokens.placeholder)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(tokens.placeholder.opacity(0.8))
                        .rotationEffect(.degrees(isOpen ? 90 : 0))
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if hasSessions && (isHovered || currentSort != .pin) {
                Menu {
                    ForEach(PinnedSessionSortMode.allCases, id: \.self) { mode in
                        Button {
                            onSelectSort(mode)
                        } label: {
                            if mode == currentSort {
                                Label(sortLabel(mode), systemImage: "checkmark")
                            } else {
                                Text(sortLabel(mode))
                            }
                        }
                    }
                } label: {
                    Image(systemName: "arrow.up.arrow.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(
                            currentSort != .pin ? tokens.primary : tokens.mutedForeground
                        )
                        .frame(width: 18, height: 18)
                        .background(
                            RoundedRectangle(cornerRadius: 4, style: .continuous)
                                .fill(isHovered ? tokens.hoverWash : Color.clear)
                        )
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("\(l10n.tr("sidebar.sort.menu")): \(sortLabel(currentSort))")
            }
        }
        .padding(.horizontal, 9)
        .padding(.top, 4)
        .padding(.bottom, 3)
        .onHover { isHovered = $0 }
        .onDisappear { isHovered = false }
        .overlay {
            if !rightClickItems.isEmpty {
                SidebarRowRightClickOverlay(items: rightClickItems)
            }
        }
    }
}
