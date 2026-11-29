import PrismDesign
import SartoProtocol
import SwiftUI

/// Pure path utilities for remote hosts (POSIX and Windows) backed by `paths.complete`.
enum RemotePathHelper {
    static func isWindows(_ platform: String) -> Bool {
        let lower = platform.lowercased()
        return lower == "win32" || lower == "windows"
    }

    static func separator(for platform: String) -> String {
        isWindows(platform) ? "\\" : "/"
    }

    static func isSeparator(_ ch: Character, platform: String) -> Bool {
        ch == "/" || (isWindows(platform) && ch == "\\")
    }

    static func endsWithSeparator(_ path: String, platform: String) -> Bool {
        guard let last = path.last else { return false }
        return isSeparator(last, platform: platform)
    }

    static func isHomePath(_ path: String, platform: String) -> Bool {
        path == "~" || path.hasPrefix("~/") || (isWindows(platform) && path.hasPrefix("~\\"))
    }

    static func isAbsolutePath(_ path: String, platform: String) -> Bool {
        if isWindows(platform) {
            if path.hasPrefix("\\\\") || path.hasPrefix("//") { return true }
            let chars = Array(path)
            return chars.count >= 3
                && chars[0].isASCII && chars[0].isLetter
                && chars[1] == ":"
                && (chars[2] == "\\" || chars[2] == "/")
        }
        return path.hasPrefix("/")
    }

    static func isCompletablePath(_ path: String, platform: String) -> Bool {
        isAbsolutePath(path, platform: platform) || isHomePath(path, platform: platform)
    }

    static func withTrailingSeparator(_ path: String, platform: String) -> String {
        guard !path.isEmpty else { return separator(for: platform) }
        return endsWithSeparator(path, platform: platform) ? path : path + separator(for: platform)
    }

    static func strippingTrailingSeparators(_ path: String, platform: String) -> String {
        var result = path
        while result.count > 1, let last = result.last, isSeparator(last, platform: platform) {
            if isWindows(platform), result.count == 3 {
                let chars = Array(result)
                if chars[0].isASCII && chars[0].isLetter && chars[1] == ":" {
                    break
                }
            }
            if isWindows(platform), result.count == 2, (result == "\\\\" || result == "//") {
                break
            }
            result.removeLast()
        }
        return result
    }

    static func join(folder: String, child: String, platform: String) -> String {
        guard !folder.isEmpty else { return child }
        if endsWithSeparator(folder, platform: platform) {
            return folder + child
        }
        return folder + separator(for: platform) + child
    }

    static func parentFolder(of folder: String, platform: String) -> String? {
        let clean = strippingTrailingSeparators(folder, platform: platform)
        guard !clean.isEmpty else { return nil }
        if isWindows(platform) {
            if clean.hasPrefix("\\\\") || clean.hasPrefix("//") {
                let body = clean.dropFirst(2)
                let parts = body.split(whereSeparator: { $0 == "\\" || $0 == "/" }).map(String.init)
                // Do not climb above a UNC share root (`\\server\share`).
                guard parts.count > 2 else { return nil }
                return "\\\\" + parts.dropLast().joined(separator: "\\") + "\\"
            }
            if clean.count <= 3 {
                let chars = Array(clean)
                if chars.count >= 2 && chars[0].isASCII && chars[0].isLetter && chars[1] == ":" {
                    return nil
                }
            }
            guard let idx = clean.lastIndex(where: { $0 == "\\" || $0 == "/" }) else { return nil }
            let prefix = String(clean[..<idx])
            if prefix.count == 2 && prefix.last == ":" {
                return prefix + "\\"
            }
            return prefix.isEmpty ? nil : withTrailingSeparator(prefix, platform: platform)
        } else {
            guard clean != "/" else { return nil }
            guard let idx = clean.lastIndex(of: "/") else { return nil }
            if idx == clean.startIndex { return "/" }
            return String(clean[..<idx]) + "/"
        }
    }

    /// Preferred starting browse folder for picking a sibling project directory.
    static func startingBrowsePath(from referencePath: String?, platform: String) -> String? {
        guard let referencePath else { return nil }
        let trimmed = referencePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, isCompletablePath(trimmed, platform: platform) else { return nil }
        if let parent = parentFolder(of: trimmed, platform: platform) {
            return parent
        }
        return withTrailingSeparator(trimmed, platform: platform)
    }

    /// Resolves the canonical absolute folder path when `paths.complete` reports `exact?.isFolder == true`.
    static func resolveExactFolder(typed: String, completionFolder: String, platform: String) -> String {
        let trimmed = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "~" || endsWithSeparator(trimmed, platform: platform) {
            return strippingTrailingSeparators(completionFolder, platform: platform)
        }
        if let idx = trimmed.lastIndex(where: { isSeparator($0, platform: platform) }) {
            let tail = String(trimmed[trimmed.index(after: idx)...])
            if tail.isEmpty || tail == "." {
                return strippingTrailingSeparators(completionFolder, platform: platform)
            }
            if tail == ".." {
                if let parent = parentFolder(of: completionFolder, platform: platform) {
                    return strippingTrailingSeparators(parent, platform: platform)
                }
                return strippingTrailingSeparators(completionFolder, platform: platform)
            }
            return join(folder: completionFolder, child: tail, platform: platform)
        }
        return strippingTrailingSeparators(completionFolder, platform: platform)
    }

    /// Extracts the last path component for display, handling both POSIX and Windows paths.
    static func displayName(for path: String) -> String {
        let trimmed = path.trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
        guard !trimmed.isEmpty else { return path }
        if let idx = trimmed.lastIndex(where: { $0 == "/" || $0 == "\\" }) {
            let name = String(trimmed[trimmed.index(after: idx)...])
            return name.isEmpty ? path : name
        }
        return trimmed
    }
}

/// Identifiable target payload for presenting `RemoteFolderPickerSheet`.
struct RemoteFolderPickerTarget: Identifiable, Equatable {
    let id = UUID()
    let hostId: String
    let initialPath: String?
    let confirmLabel: String?
    let setAsNewSessionProject: Bool

    init(
        hostId: String,
        initialPath: String? = nil,
        confirmLabel: String? = nil,
        setAsNewSessionProject: Bool = false
    ) {
        self.hostId = hostId
        self.initialPath = initialPath
        self.confirmLabel = confirmLabel
        self.setAsNewSessionProject = setAsNewSessionProject
    }
}

/// Remote folder browser backed by the target host's `paths.complete` RPC.
struct RemoteFolderPickerSheet: View {
    @Environment(\.prismTokens) private var tokens
    @Environment(\.prismL10n) private var l10n
    @Environment(\.dismiss) private var dismiss

    @Bindable var state: SartoState
    let hostId: String
    let initialPath: String?
    let confirmLabel: String?
    let onSelect: (String) -> Void

    @State private var pathInput: String = "~/"
    @State private var completion: PathCompletionInfo? = nil
    @State private var completedQuery: String? = nil
    @State private var highlightedPath: String? = nil
    @State private var hoveredPath: String? = nil
    @State private var isLoading: Bool = false
    @State private var errorMessage: String? = nil
    @State private var browseUnsupported: Bool = false
    @State private var requestGeneration: Int = 0
    @State private var debounceTask: Task<Void, Never>? = nil
    @State private var suppressNextInputChange: Bool = false
    @State private var shouldFallbackInitialToHome: Bool = false

    private var hostDisplay: (name: String, platform: String, symbolName: String) {
        state.hostDisplayInfo(for: hostId)
    }

    private var hostName: String { hostDisplay.name }
    private var hostPlatform: String { hostDisplay.platform }
    private var hostSymbol: String { hostDisplay.symbolName }

    private var currentNormalizedQuery: String {
        normalizedQuery(for: pathInput)
    }

    private var hasFreshCompletion: Bool {
        !isLoading && completion != nil && completedQuery == currentNormalizedQuery
    }

    private var isFilteringByPrefix: Bool {
        let q = currentNormalizedQuery
        return !q.isEmpty && !RemotePathHelper.endsWithSeparator(q, platform: hostPlatform)
    }

    private var folderEntries: [PathCompletionEntry] {
        (completion?.entries ?? []).filter(\.isFolder)
    }

    private var currentFolder: String? {
        completion?.folder
    }

    private var canGoUp: Bool {
        guard let currentFolder else { return false }
        return RemotePathHelper.parentFolder(of: currentFolder, platform: hostPlatform) != nil
    }

    private var resolvedTargetPath: String? {
        if let highlightedPath, !highlightedPath.isEmpty {
            return highlightedPath
        }
        let trimmed = pathInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if browseUnsupported {
            guard RemotePathHelper.isAbsolutePath(trimmed, platform: hostPlatform) else { return nil }
            return RemotePathHelper.strippingTrailingSeparators(trimmed, platform: hostPlatform)
        }
        guard hasFreshCompletion, let completion, completion.exact?.isFolder == true else {
            return nil
        }
        return RemotePathHelper.resolveExactFolder(
            typed: trimmed,
            completionFolder: completion.folder,
            platform: hostPlatform
        )
    }

    private var footerHint: String? {
        let trimmed = pathInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return nil }
        if browseUnsupported {
            return RemotePathHelper.isAbsolutePath(trimmed, platform: hostPlatform)
                ? nil
                : l10n.tr("remoteFolder.absolutePathRequired")
        }
        if !RemotePathHelper.isCompletablePath(trimmed, platform: hostPlatform) {
            return l10n.tr("remoteFolder.invalidPath")
        }
        if hasFreshCompletion, let completion {
            if let exact = completion.exact, !exact.isFolder {
                return l10n.tr("remoteFolder.notAFolder")
            }
            if completion.exact == nil && RemotePathHelper.endsWithSeparator(currentNormalizedQuery, platform: hostPlatform) {
                return l10n.tr("remoteFolder.notFound")
            }
        }
        return nil
    }

    private var emptyListMessage: String {
        if browseUnsupported {
            return l10n.tr("remoteFolder.browseUnsupported")
        }
        if hasFreshCompletion, let completion {
            if completion.exact == nil && RemotePathHelper.endsWithSeparator(currentNormalizedQuery, platform: hostPlatform) {
                return l10n.tr("remoteFolder.notFound")
            }
            if isFilteringByPrefix {
                return l10n.tr("remoteFolder.noMatch")
            }
        }
        return l10n.tr("remoteFolder.empty")
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 10) {
                Image(systemName: hostSymbol)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(tokens.prismCobalt)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 2) {
                    Text(l10n.tr("remoteFolder.title"))
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(tokens.foreground)
                    Text(l10n.tr("remoteFolder.subtitle", hostName))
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

            // Path bar
            HStack(spacing: 6) {
                Button {
                    goUp()
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(canGoUp ? tokens.secondaryForeground : tokens.placeholder)
                        .frame(width: 26, height: 26)
                        .background(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).fill(tokens.hoverWash))
                }
                .buttonStyle(.plain)
                .disabled(!canGoUp || isLoading)
                .opacity(canGoUp ? 1.0 : 0.45)
                .help(l10n.tr("remoteFolder.upParent"))

                Button {
                    navigate(to: "~/")
                } label: {
                    Image(systemName: "house")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                        .frame(width: 26, height: 26)
                        .background(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).fill(tokens.hoverWash))
                }
                .buttonStyle(.plain)
                .disabled(isLoading)
                .help(l10n.tr("remoteFolder.home"))

                HStack(spacing: 6) {
                    TextField(l10n.tr("remoteFolder.pathPlaceholder"), text: $pathInput)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(tokens.foreground)
                        .onSubmit {
                            handleSubmit()
                        }

                    if isLoading {
                        ProgressView()
                            .controlSize(.mini)
                            .scaleEffect(0.7)
                    }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5.5)
                .background(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .fill(tokens.codeBackground)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                        .strokeBorder(tokens.borderEtched, lineWidth: 1)
                )

                Button {
                    scheduleCompletion(immediate: true)
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(tokens.secondaryForeground)
                        .frame(width: 26, height: 26)
                        .background(RoundedRectangle(cornerRadius: tokens.rXS, style: .continuous).fill(tokens.hoverWash))
                }
                .buttonStyle(.plain)
                .disabled(isLoading)
                .help(l10n.tr("popover.refresh"))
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

            // Folder listing
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2.5) {
                    if isLoading && completion == nil {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(l10n.tr("remoteFolder.loading"))
                                .font(.system(size: 12))
                                .foregroundStyle(tokens.mutedForeground)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 56)
                    } else if folderEntries.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "folder")
                                .font(.system(size: 24))
                                .foregroundStyle(tokens.placeholder)
                            Text(emptyListMessage)
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(tokens.mutedForeground)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 24)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 56)
                    } else if let currentFolder {
                        ForEach(folderEntries) { entry in
                            let fullPath = RemotePathHelper.join(
                                folder: currentFolder,
                                child: entry.name,
                                platform: hostPlatform
                            )
                            folderRow(entry: entry, fullPath: fullPath)
                        }
                    }
                }
                .padding(12)
            }
            .background(tokens.background)

            Rectangle().fill(tokens.borderEtched).frame(height: 1)

            // Footer
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    if let target = resolvedTargetPath {
                        Text(target)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(tokens.secondaryForeground)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    } else if let hint = footerHint {
                        Text(hint)
                            .font(.system(size: 11))
                            .foregroundStyle(tokens.warning)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 8)

                Button(l10n.tr("remoteFolder.cancel")) {
                    dismiss()
                }
                .buttonStyle(.plain)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(tokens.secondaryForeground)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.hoverWash))

                Button {
                    confirmSelection()
                } label: {
                    Text(confirmLabel ?? l10n.tr("remoteFolder.confirm"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(tokens.onPrimary)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 6)
                        .background(RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous).fill(tokens.primary))
                }
                .buttonStyle(.plain)
                .disabled(resolvedTargetPath == nil)
                .opacity(resolvedTargetPath == nil ? 0.45 : 1.0)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .background(tokens.surface1)
        }
        .frame(width: 560, height: 460)
        .background(tokens.background)
        .preferredColorScheme(state.palette.colorScheme)
        .onAppear {
            if let initialPath,
               !initialPath.isEmpty,
               RemotePathHelper.isCompletablePath(initialPath, platform: hostPlatform) {
                shouldFallbackInitialToHome = true
                setPathInputProgrammatically(RemotePathHelper.withTrailingSeparator(initialPath, platform: hostPlatform))
            } else {
                shouldFallbackInitialToHome = false
                setPathInputProgrammatically("~/")
            }
            scheduleCompletion(immediate: true)
        }
        .onChange(of: pathInput) { _, _ in
            if suppressNextInputChange {
                suppressNextInputChange = false
                return
            }
            highlightedPath = nil
            shouldFallbackInitialToHome = false
            let query = currentNormalizedQuery
            if !browseUnsupported && (query.isEmpty || !RemotePathHelper.isCompletablePath(query, platform: hostPlatform)) {
                debounceTask?.cancel()
                debounceTask = nil
                requestGeneration &+= 1
                completion = nil
                completedQuery = nil
                isLoading = false
                errorMessage = nil
                return
            }
            scheduleCompletion(immediate: false)
        }
        .onDisappear {
            debounceTask?.cancel()
            debounceTask = nil
        }
    }

    private func normalizedQuery(for raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "~" || trimmed == "~\\" {
            return "~/"
        }
        return trimmed
    }

    private func folderRow(entry: PathCompletionEntry, fullPath: String) -> some View {
        let isSelected = highlightedPath == fullPath
        let isHovered = hoveredPath == fullPath

        return HStack(spacing: 8) {
            Button {
                // Dispatch single- vs double-click deterministically instead of racing a
                // simultaneous TapGesture(count: 2) against Button's action.
                if NSApp.currentEvent?.clickCount == 2 {
                    navigate(to: fullPath)
                } else {
                    highlightedPath = fullPath
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: entry.isGitRepo ? "folder.fill.badge.gearshape" : "folder.fill")
                        .font(.system(size: 12.5))
                        .foregroundStyle(entry.isGitRepo ? tokens.prismCobalt : tokens.secondaryForeground)
                        .frame(width: 18)

                    Text(entry.name)
                        .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                        .foregroundStyle(tokens.foreground)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    if entry.isGitRepo {
                        Text(l10n.tr("remoteFolder.gitRepo"))
                            .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(tokens.prismCobalt)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(tokens.primarySoft))
                    }

                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                navigate(to: fullPath)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(isHovered || isSelected ? tokens.secondaryForeground : tokens.placeholder)
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(l10n.tr("remoteFolder.openSubfolder"))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .fill(isSelected ? tokens.activeWash : (isHovered ? tokens.hoverWash : Color.clear))
        )
        .overlay(
            RoundedRectangle(cornerRadius: tokens.rSM, style: .continuous)
                .strokeBorder(isSelected ? tokens.primaryBorder : Color.clear, lineWidth: 1)
        )
        .onHover { inside in
            hoveredPath = inside ? fullPath : (hoveredPath == fullPath ? nil : hoveredPath)
        }
    }

    private func setPathInputProgrammatically(_ value: String) {
        if pathInput == value { return }
        suppressNextInputChange = true
        pathInput = value
    }

    private func navigate(to folderPath: String) {
        highlightedPath = nil
        shouldFallbackInitialToHome = false
        let target = folderPath == "~" || folderPath == "~/"
            ? "~/"
            : RemotePathHelper.withTrailingSeparator(folderPath, platform: hostPlatform)
        setPathInputProgrammatically(target)
        scheduleCompletion(immediate: true)
    }

    private func goUp() {
        guard let currentFolder,
              let parent = RemotePathHelper.parentFolder(of: currentFolder, platform: hostPlatform)
        else { return }
        navigate(to: parent)
    }

    private func handleSubmit() {
        let trimmed = pathInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if browseUnsupported {
            confirmSelection()
            return
        }
        if let target = resolvedTargetPath {
            if highlightedPath != nil || !RemotePathHelper.endsWithSeparator(trimmed, platform: hostPlatform) {
                navigate(to: target)
            } else {
                confirmSelection()
            }
        } else {
            scheduleCompletion(immediate: true)
        }
    }

    private func confirmSelection() {
        guard let path = resolvedTargetPath else { return }
        dismiss()
        onSelect(path)
    }

    private func scheduleCompletion(immediate: Bool) {
        debounceTask?.cancel()
        debounceTask = Task { @MainActor in
            if !immediate {
                try? await Task.sleep(for: .milliseconds(160))
                if Task.isCancelled { return }
            }
            await fetchCompletion()
        }
    }

    private func fetchCompletion() async {
        let query = currentNormalizedQuery
        guard !query.isEmpty, RemotePathHelper.isCompletablePath(query, platform: hostPlatform) else {
            completion = nil
            completedQuery = nil
            errorMessage = nil
            isLoading = false
            return
        }

        requestGeneration &+= 1
        let gen = requestGeneration
        isLoading = true
        errorMessage = nil

        guard let host = await state.ensureHostSession(for: hostId) else {
            guard gen == requestGeneration else { return }
            completion = nil
            completedQuery = nil
            errorMessage = l10n.tr("remoteFolder.hostOffline")
            isLoading = false
            return
        }
        guard gen == requestGeneration else { return }

        do {
            let result = try await host.completePath(path: query)
            guard gen == requestGeneration else { return }

            if shouldFallbackInitialToHome {
                shouldFallbackInitialToHome = false
                if result.exact == nil && result.entries.isEmpty && query != "~/" {
                    navigate(to: "~/")
                    return
                }
            }

            browseUnsupported = false
            highlightedPath = nil
            completion = result
            isLoading = false

            // Expand `~/` into the resolved remote home path so users see and navigate absolute paths.
            if query == "~/" && !result.folder.isEmpty {
                let expanded = RemotePathHelper.withTrailingSeparator(result.folder, platform: hostPlatform)
                completedQuery = expanded
                setPathInputProgrammatically(expanded)
            } else {
                completedQuery = query
            }
        } catch let err as PortRPCError where err.code == "unknown_method" || err.code == "method_not_found" {
            guard gen == requestGeneration else { return }
            shouldFallbackInitialToHome = false
            browseUnsupported = true
            completion = nil
            completedQuery = nil
            isLoading = false
            errorMessage = nil
        } catch {
            guard gen == requestGeneration else { return }
            shouldFallbackInitialToHome = false
            completion = nil
            completedQuery = nil
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }
}
