import Foundation

// MARK: - 1. FZF-Style Path & Folder Matching (mirrors src/renderer/src/features/files/paths.ts & mentions.ts)

public struct ComposerMentionRow: Sendable, Equatable, Identifiable {
    public var id: String { "\(isFolder ? "d" : "f"):\(path)" }
    public let path: String
    public let isFolder: Bool
    /// Character offsets into `path` (or `path + "/"` for folders) that matched the query.
    public let positions: [Int]

    public init(path: String, isFolder: Bool, positions: [Int] = []) {
        self.path = path
        self.isFolder = isFolder
        self.positions = positions
    }

    /// The token inserted into the prompt after `@`: filename, or folder name with trailing `/`.
    public var mentionName: String {
        let base = path.split(separator: "/").last.map(String.init) ?? path
        return isFolder ? "\(base)/" : base
    }

    /// Full workspace-relative path shown in tooltips and the autocomplete footer (with trailing `/` for folders).
    public var fullPath: String {
        isFolder ? "\(path)/" : path
    }
}

/// A slice of a mention row's parent directory, paired with its Character offset in `ComposerMentionRow.path`.
public struct ComposerMentionDirPart: Sendable, Equatable {
    public let text: String
    public let offset: Int

    public init(text: String, offset: Int) {
        self.text = text
        self.offset = offset
    }
}

/// Disambiguated parent directory breakdown for a duplicate-named `@` mention candidate.
public struct ComposerMentionDirDisambiguation: Sendable, Equatable {
    /// True when leading prefix segments were elided (rendered as `…/` before `prefix`).
    public let prefixElided: Bool
    /// Visible shared prefix before `diff` (includes trailing `/`), or nil.
    public let prefix: ComposerMentionDirPart?
    /// Minimal distinguishing parent directory segment(s).
    public let diff: ComposerMentionDirPart
    /// Trailing shared directory segment(s) after `diff` (includes leading `/`), or nil.
    public let suffix: ComposerMentionDirPart?

    public init(
        prefixElided: Bool,
        prefix: ComposerMentionDirPart?,
        diff: ComposerMentionDirPart,
        suffix: ComposerMentionDirPart?
    ) {
        self.prefixElided = prefixElided
        self.prefix = prefix
        self.diff = diff
        self.suffix = suffix
    }
}

public struct ComposerMarkedRun: Sendable, Equatable {
    public let text: String
    public let marked: Bool

    public init(text: String, marked: Bool) {
        self.text = text
        self.marked = marked
    }
}

public enum ComposerPathMatcher {
    public static let mentionLimit = 50
    private static let separators: Set<Character> = ["/", "-", "_", ".", " "]

    /// Every folder containing at least one file in `files`, with trailing `/`.
    public static func folders(of files: [String]) -> [String] {
        var seen = Set<String>()
        var result: [String] = []
        for file in files {
            var idx = file.lastIndex(of: "/")
            while let slash = idx, slash > file.startIndex {
                let folder = String(file[...slash])
                if !seen.insert(folder).inserted {
                    break
                }
                result.append(folder)
                let before = file.index(before: slash)
                idx = file[..<before].lastIndex(of: "/")
            }
        }
        return result
    }

    private struct ScoredPath {
        let path: String
        let isFolder: Bool
        let score: Double
        let positions: [Int]
    }

    private static func normalizeQuery(_ query: String) -> [Character] {
        Array(query.lowercased().filter { !$0.isWhitespace })
    }

    private static func normalizeASCIIQuery(_ query: String) -> [UInt8]? {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(query.utf8.count)
        for b in query.utf8 {
            if b >= 0x80 { return nil }
            if b == 32 || b == 9 || b == 10 || b == 13 { continue }
            bytes.append(b >= 65 && b <= 90 ? b + 32 : b)
        }
        return bytes
    }

    @inline(__always)
    private static func isASCIISeparator(_ b: UInt8) -> Bool {
        b == 47 || b == 45 || b == 95 || b == 46 || b == 32
    }

    /// Zero-allocation ASCII fast path for fzf-style scoring when both query and path are pure ASCII.
    /// Returns `.some(result)` when handled in ASCII (including `nil` for no match), or `.none`
    /// when `path` contains non-ASCII bytes and needs the Unicode fallback.
    private static func scoreASCIIPath(queryBytes q: [UInt8], path: String) -> (score: Double, positions: [Int])?? {
        let utf8 = path.utf8
        let count = utf8.count
        guard count > 0 else { return .some(nil) }

        var raw: [UInt8] = []
        raw.reserveCapacity(count)
        var nameStart = 0
        var idx = 0
        for b in utf8 {
            if b >= 0x80 { return .none }
            if b == 47 && idx < count - 1 {
                nameStart = idx + 1
            }
            raw.append(b)
            idx += 1
        }

        // Forward scan to end of first full subsequence match.
        var at = 0
        for qb in q {
            var found = false
            while at < count {
                let rb = raw[at]
                let lb = rb >= 65 && rb <= 90 ? rb + 32 : rb
                if lb == qb {
                    found = true
                    at += 1
                    break
                }
                at += 1
            }
            if !found { return .some(nil) }
        }
        at -= 1

        // Backward scan to tighten onto the shortest stretch ending at `at`.
        var positions = Array(repeating: 0, count: q.count)
        for i in stride(from: q.count - 1, through: 0, by: -1) {
            let qb = q[i]
            while true {
                let rb = raw[at]
                let lb = rb >= 65 && rb <= 90 ? rb + 32 : rb
                if lb == qb { break }
                at -= 1
            }
            positions[i] = at
            at -= 1
        }

        var score = 0.0
        for i in 0..<q.count {
            let pos = positions[i]
            score += 1
            if i > 0 && positions[i - 1] == pos - 1 { score += 5 }
            if pos == 0 || isASCIISeparator(raw[pos - 1]) { score += 4 }
            if pos >= nameStart { score += 2 }
        }
        return .some((score - Double(count) / 1000.0, positions))
    }

    private static func scoreUnicodePath(queryChars q: [Character], path: String) -> (score: Double, positions: [Int])? {
        let chars = Array(path)
        guard !chars.isEmpty else { return nil }
        let loweredAll = Array(path.lowercased())
        let lower: [Character] = loweredAll.count == chars.count
            ? loweredAll
            : chars.map { Character(String($0).lowercased()) }

        // Last '/' before the final character (ignoring a folder's trailing '/').
        var nameStart = 0
        if chars.count >= 2 {
            for i in stride(from: chars.count - 2, through: 0, by: -1) {
                if chars[i] == "/" {
                    nameStart = i + 1
                    break
                }
            }
        }

        // Forward scan to end of first full subsequence match.
        var at = 0
        for ch in q {
            var found = false
            while at < lower.count {
                if lower[at] == ch {
                    found = true
                    at += 1
                    break
                }
                at += 1
            }
            if !found { return nil }
        }
        at -= 1

        // Backward scan to tighten onto the shortest stretch ending at `at`.
        var positions = Array(repeating: 0, count: q.count)
        for i in stride(from: q.count - 1, through: 0, by: -1) {
            while lower[at] != q[i] {
                at -= 1
            }
            positions[i] = at
            at -= 1
        }

        var score = 0.0
        for i in 0..<q.count {
            let idx = positions[i]
            score += 1
            if i > 0 && positions[i - 1] == idx - 1 { score += 5 }
            if idx == 0 || separators.contains(chars[idx - 1]) { score += 4 }
            if idx >= nameStart { score += 2 }
        }
        return (score - Double(chars.count) / 1000.0, positions)
    }

    /// Fzf-style forward-then-backward shortest-stretch scoring with bonuses for consecutive matches,
    /// word boundaries and filename matches.
    public static func scorePath(query: String, path: String) -> (score: Double, positions: [Int])? {
        if let qBytes = normalizeASCIIQuery(query) {
            if qBytes.isEmpty { return (0, []) }
            if let asciiResult = scoreASCIIPath(queryBytes: qBytes, path: path) {
                return asciiResult
            }
        }
        let q = normalizeQuery(query)
        guard !q.isEmpty else { return (0, []) }
        return scoreUnicodePath(queryChars: q, path: path)
    }

    /// Best matching project files and folders for `query`, sorted by score descending then path ascending.
    public static func matchMentions(
        query: String,
        files: [String],
        folders: [String]? = nil,
        limit: Int = mentionLimit
    ) -> [ComposerMentionRow] {
        guard limit > 0 else { return [] }
        let folderList = folders ?? Self.folders(of: files)
        let qBytes = normalizeASCIIQuery(query)
        let qChars = normalizeQuery(query)
        var best: [ScoredPath] = []
        best.reserveCapacity(min(limit + 1, 64))

        func consider(_ rawPath: String, isFolder: Bool) {
            let scored: (score: Double, positions: [Int])
            if qChars.isEmpty {
                if best.count == limit, let tail = best.last, rawPath >= tail.path {
                    return
                }
                scored = (0, [])
            } else if let qBytes, let asciiResult = scoreASCIIPath(queryBytes: qBytes, path: rawPath) {
                guard let hit = asciiResult else { return }
                scored = hit
            } else if let hit = scoreUnicodePath(queryChars: qChars, path: rawPath) {
                scored = hit
            } else {
                return
            }
            let item = ScoredPath(path: rawPath, isFolder: isFolder, score: scored.score, positions: scored.positions)
            if best.count == limit, let tail = best.last, !ranksBefore(item, tail) {
                return
            }
            var low = 0
            var high = best.count
            while low < high {
                let mid = (low + high) >> 1
                if ranksBefore(item, best[mid]) {
                    high = mid
                } else {
                    low = mid + 1
                }
            }
            best.insert(item, at: low)
            if best.count > limit {
                best.removeLast()
            }
        }

        for file in files { consider(file, isFolder: false) }
        for folder in folderList { consider(folder, isFolder: true) }

        return best.map { item in
            let cleanPath = item.isFolder && item.path.hasSuffix("/")
                ? String(item.path.dropLast())
                : item.path
            return ComposerMentionRow(path: cleanPath, isFolder: item.isFolder, positions: item.positions)
        }
    }

    private static func ranksBefore(_ lhs: ScoredPath, _ rhs: ScoredPath) -> Bool {
        lhs.score > rhs.score || (lhs.score == rhs.score && lhs.path < rhs.path)
    }

    /// Splits `segment` (starting at character index `offset` in the full path) into runs of matched
    /// and unmatched characters for highlight rendering.
    public static func markedRuns(
        text: String,
        offset: Int,
        positions: [Int]
    ) -> [ComposerMarkedRun] {
        guard !text.isEmpty else { return [] }
        if positions.isEmpty { return [ComposerMarkedRun(text: text, marked: false)] }
        let marked = Set(positions)
        let chars = Array(text)
        var runs: [ComposerMarkedRun] = []
        var start = 0
        for i in 1...chars.count {
            if i < chars.count && marked.contains(offset + i) == marked.contains(offset + start) {
                continue
            }
            runs.append(ComposerMarkedRun(
                text: String(chars[start..<i]),
                marked: marked.contains(offset + start)
            ))
            start = i
        }
        return runs
    }

    private static let disambiguationPrefixMaxChars = 16
    private static let disambiguationMinElidedChars = 4
    private static let disambiguationMaxLooseDiffSegments = 2

    private static func commonPrefixLength(_ a: [String], _ b: [String]) -> Int {
        let limit = min(a.count, b.count)
        var i = 0
        while i < limit && a[i] == b[i] { i += 1 }
        return i
    }

    private static func commonSuffixLength(_ a: [String], _ b: [String]) -> Int {
        let limit = min(a.count, b.count)
        var i = 0
        while i < limit && a[a.count - 1 - i] == b[b.count - 1 - i] { i += 1 }
        return i
    }

    private static func endsWithSegments(_ haystack: [String], _ needle: ArraySlice<String>) -> Bool {
        if needle.isEmpty || needle.count > haystack.count { return false }
        let offset = haystack.count - needle.count
        for (i, seg) in needle.enumerated() {
            if haystack[offset + i] != seg { return false }
        }
        return true
    }

    /// Computes minimal distinguishing parent directory segments for rows that share the same
    /// basename in the current mention candidate list, left-truncating overly long shared prefixes
    /// while preserving exact Character offsets into `ComposerMentionRow.path` for match highlighting.
    /// Keyed by `ComposerMentionRow.id`.
    public static func disambiguateMentionDirs(
        _ rows: [ComposerMentionRow]
    ) -> [String: ComposerMentionDirDisambiguation] {
        var result: [String: ComposerMentionDirDisambiguation] = [:]
        guard rows.count >= 2 else { return result }

        struct ParsedEntry {
            let row: ComposerMentionRow
            let dir: String
            let dirChars: [Character]
            let segs: [String]
            let segOffsets: [Int]
        }

        var groups: [String: [ParsedEntry]] = [:]
        for row in rows {
            let name: String
            let dir: String
            if let slash = row.path.lastIndex(of: "/") {
                dir = String(row.path[..<slash])
                name = String(row.path[row.path.index(after: slash)...])
            } else {
                dir = ""
                name = row.path
            }
            let key = "\(row.isFolder ? "d" : "f")\u{0}\(name.lowercased())"
            var segs: [String] = []
            var segOffsets: [Int] = []
            if !dir.isEmpty {
                var pos = 0
                for rawPart in dir.split(separator: "/", omittingEmptySubsequences: false) {
                    let part = String(rawPart)
                    segs.append(part)
                    segOffsets.append(pos)
                    pos += part.count + 1
                }
            }
            groups[key, default: []].append(ParsedEntry(
                row: row,
                dir: dir,
                dirChars: Array(dir),
                segs: segs,
                segOffsets: segOffsets
            ))
        }

        for group in groups.values where group.count >= 2 {
            for entry in group {
                let peers = group
                    .filter { $0.row.id != entry.row.id && $0.dir != entry.dir }
                    .map(\.segs)
                guard !entry.segs.isEmpty, !peers.isEmpty else { continue }

                let m = entry.segs.count
                var maxLcp = 0
                for peer in peers {
                    let len = commonPrefixLength(entry.segs, peer)
                    if len > maxLcp { maxLcp = len }
                }
                var start = min(maxLcp, m - 1)
                for peer in peers {
                    let suffixLen = commonSuffixLength(entry.segs, peer)
                    if suffixLen >= m - start {
                        start = min(start, max(0, m - 1 - suffixLen))
                    }
                }

                var end = m - 1
                let samePrefixPeers = peers.filter { !$0.isEmpty && commonPrefixLength(entry.segs, $0) >= start }
                if !samePrefixPeers.isEmpty && end > start {
                    var maxTrim = end - start
                    for peer in samePrefixPeers {
                        let suffixLen = commonSuffixLength(entry.segs, peer)
                        if suffixLen < maxTrim { maxTrim = suffixLen }
                    }
                    while maxTrim > 0 {
                        let candidate = entry.segs[start..<(m - maxTrim)]
                        let ambiguous = peers.contains { peer in
                            commonSuffixLength(entry.segs, peer) < maxTrim && endsWithSegments(peer, candidate)
                        }
                        if !ambiguous { break }
                        maxTrim -= 1
                    }
                    end = m - 1 - maxTrim
                }

                if end - start + 1 > disambiguationMaxLooseDiffSegments {
                    var tightened = end - disambiguationMaxLooseDiffSegments + 1
                    while tightened > start {
                        let candidate = entry.segs[tightened...end]
                        let collides = peers.contains { peer in
                            let suffixLen = commonSuffixLength(entry.segs, peer)
                            return suffixLen >= m - tightened
                                || (suffixLen < m - 1 - end && endsWithSegments(peer, candidate))
                        }
                        if !collides { break }
                        tightened -= 1
                    }
                    start = tightened
                }

                var prefixElided = false
                var prefix: ComposerMentionDirPart? = nil
                if start > 0 {
                    let fullPrefixEnd = entry.segOffsets[start] - 1
                    if start >= 2 {
                        let lastPrefixOffset = entry.segOffsets[start - 1]
                        let elidedLen = lastPrefixOffset - 1
                        if (start > 2 || fullPrefixEnd > disambiguationPrefixMaxChars)
                            && elidedLen >= disambiguationMinElidedChars
                        {
                            prefixElided = true
                            prefix = ComposerMentionDirPart(
                                text: String(entry.dirChars[lastPrefixOffset..<(fullPrefixEnd + 1)]),
                                offset: lastPrefixOffset
                            )
                        }
                    }
                    if prefix == nil {
                        prefix = ComposerMentionDirPart(
                            text: String(entry.dirChars[0..<(fullPrefixEnd + 1)]),
                            offset: 0
                        )
                    }
                }

                let diffStartOffset = entry.segOffsets[start]
                let diffEndOffset = end == m - 1 ? entry.dirChars.count : entry.segOffsets[end + 1] - 1
                let diff = ComposerMentionDirPart(
                    text: String(entry.dirChars[diffStartOffset..<diffEndOffset]),
                    offset: diffStartOffset
                )
                let suffix: ComposerMentionDirPart? = end < m - 1
                    ? ComposerMentionDirPart(
                        text: String(entry.dirChars[diffEndOffset..<entry.dirChars.count]),
                        offset: diffEndOffset
                    )
                    : nil

                result[entry.row.id] = ComposerMentionDirDisambiguation(
                    prefixElided: prefixElided,
                    prefix: prefix,
                    diff: diff,
                    suffix: suffix
                )
            }
        }

        return result
    }

    /// Files the session's `read` / `edit` tool calls touched, most recent first, intersected with `known`.
    public static func usedFiles(
        from entries: [ThreadEntry],
        projectPath: String,
        known: Set<String>,
        limit: Int = mentionLimit
    ) -> [String] {
        guard !known.isEmpty, limit > 0 else { return [] }
        var used: [String] = []
        var seen = Set<String>()
        for entry in entries.reversed() {
            guard case .tool(let tool) = entry else { continue }
            guard tool.toolKind == "read" || tool.toolKind == "edit" else { continue }
            var candidates: [String] = tool.locations.map(\.path)
            for item in tool.content {
                switch item {
                case .diff(let path, _, _):
                    candidates.append(path)
                case .digest(_, let path?, _, _, _, _):
                    candidates.append(path)
                default:
                    break
                }
            }
            for raw in candidates {
                let rel = normalizeRelativePath(raw, projectPath: projectPath)
                guard !rel.isEmpty, known.contains(rel), seen.insert(rel).inserted else { continue }
                used.append(rel)
                if used.count >= limit { return used }
            }
        }
        return used
    }

    public static func normalizeRelativePath(_ path: String, projectPath: String) -> String {
        let normalized = path.replacingOccurrences(of: "\\", with: "/")
        let root = projectPath.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if !root.isEmpty {
            let prefix = "/\(root)/"
            if normalized.hasPrefix(prefix) {
                return String(normalized.dropFirst(prefix.count))
            }
            let rawPrefix = "\(root)/"
            if normalized.hasPrefix(rawPrefix) {
                return String(normalized.dropFirst(rawPrefix.count))
            }
        }
        if normalized.hasPrefix("./") {
            return String(normalized.dropFirst(2))
        }
        return normalized
    }
}

// MARK: - 2. Caret-Aware `@` & `/` Triggers + Replacement (mirrors trigger.ts, mentions.ts, slash.ts)

public struct ComposerMentionToken: Sendable, Equatable {
    public let startUTF16: Int
    public let endUTF16: Int
    public let query: String

    public init(startUTF16: Int, endUTF16: Int, query: String) {
        self.startUTF16 = startUTF16
        self.endUTF16 = endUTF16
        self.query = query
    }
}

public struct ComposerSlashToken: Sendable, Equatable {
    public let startUTF16: Int
    public let endUTF16: Int
    public let query: String

    public init(startUTF16: Int, endUTF16: Int, query: String) {
        self.startUTF16 = startUTF16
        self.endUTF16 = endUTF16
        self.query = query
    }
}

public struct ComposerTextEdit: Sendable, Equatable {
    public let text: String
    public let caretUTF16: Int

    public init(text: String, caretUTF16: Int) {
        self.text = text
        self.caretUTF16 = caretUTF16
    }
}

public enum ComposerTrigger {
    private static let asciiAt: UInt16 = 0x0040
    private static let fullWidthAt: UInt16 = 0xFF20
    private static let asciiSlash: UInt16 = 0x002F

    private static func isWhitespace(_ unit: UInt16) -> Bool {
        guard let scalar = UnicodeScalar(unit) else { return false }
        return CharacterSet.whitespacesAndNewlines.contains(scalar)
    }

    /// True at text start, after whitespace, or after any non-ASCII character (so Chinese text
    /// without spaces can trigger `@` or `/` directly, while `a@b` and `a/b` stay plain text).
    public static func startsWord(in units: [UInt16], at index: Int) -> Bool {
        guard index > 0 else { return true }
        let prev = units[index - 1]
        return isWhitespace(prev) || prev > 0x7F
    }

    public static func startsWord(in text: String, at utf16Index: Int) -> Bool {
        let units = Array(text.utf16)
        guard utf16Index >= 0 && utf16Index <= units.count else { return false }
        return startsWord(in: units, at: utf16Index)
    }

    /// The nearest `@` or full-width `@` before `caretUTF16` in the current word that starts a word.
    public static func mentionAt(text: String, caretUTF16: Int?) -> ComposerMentionToken? {
        guard let caret = caretUTF16 else { return nil }
        let units = Array(text.utf16)
        guard caret >= 0 && caret <= units.count else { return nil }
        var at = caret - 1
        while at >= 0 && !isWhitespace(units[at]) {
            if (units[at] == asciiAt || units[at] == fullWidthAt) && startsWord(in: units, at: at) {
                let query = String(decoding: units[(at + 1)..<caret], as: UTF16.self)
                return ComposerMentionToken(startUTF16: at, endUTF16: caret, query: query)
            }
            at -= 1
        }
        return nil
    }

    /// The nearest `/` before `caretUTF16` in the current word that starts a word, extending to the end of its word.
    public static func slashAt(text: String, caretUTF16: Int?) -> ComposerSlashToken? {
        guard let caret = caretUTF16 else { return nil }
        let units = Array(text.utf16)
        guard caret >= 0 && caret <= units.count else { return nil }
        var at = caret - 1
        while at >= 0 && !isWhitespace(units[at]) {
            if units[at] == asciiSlash && startsWord(in: units, at: at) {
                var end = caret
                while end < units.count && !isWhitespace(units[end]) {
                    end += 1
                }
                let query = String(decoding: units[(at + 1)..<end], as: UTF16.self)
                return ComposerSlashToken(startUTF16: at, endUTF16: end, query: query)
            }
            at -= 1
        }
        return nil
    }

    /// Prefix matches first, then name-substring matches, then description matches, preserving agent order within each tier.
    public static func orderSlashMatches(commands: [SlashCommand], query: String) -> [SlashCommand] {
        let needle = query.lowercased()
        if needle.isEmpty { return commands }
        var starts: [SlashCommand] = []
        var contains: [SlashCommand] = []
        var descMatches: [SlashCommand] = []
        for cmd in commands {
            let name = cmd.name.lowercased()
            if name.hasPrefix(needle) {
                starts.append(cmd)
            } else if name.contains(needle) {
                contains.append(cmd)
            } else if cmd.description.lowercased().contains(needle) {
                descMatches.append(cmd)
            }
        }
        return starts + contains + descMatches
    }

    /// UTF-16 length of the leading `/command` when it matches one of `names` exactly, else 0.
    public static func leadingCommandLengthUTF16(in text: String, names: [String]) -> Int {
        guard text.hasPrefix("/"), !names.isEmpty else { return 0 }
        let units = Array(text.utf16)
        var end = 1
        while end < units.count && !isWhitespace(units[end]) {
            end += 1
        }
        guard end > 1 else { return 0 }
        let name = String(decoding: units[1..<end], as: UTF16.self)
        return names.contains(name) ? end : 0
    }

    /// Replaces only the typed `@query` up to the caret with `@name `, preserving everything after the caret.
    public static func replaceMention(text: String, mention: ComposerMentionToken, name: String) -> ComposerTextEdit {
        let ns = text as NSString
        let safeStart = max(0, min(mention.startUTF16, ns.length))
        let safeEnd = max(safeStart, min(mention.endUTF16, ns.length))
        let prefix = ns.substring(to: safeStart)
        let after = ns.substring(from: safeEnd)
        let before = "\(prefix)@\(name)"
        let next = after.hasPrefix(" ") ? "\(before)\(after)" : "\(before) \(after)"
        return ComposerTextEdit(text: next, caretUTF16: (before as NSString).length + 1)
    }

    /// Replaces the typed `@query` up to the caret with a full mention token (such as `@[Session Title]`)
    /// followed by a space when needed, preserving everything after the caret.
    public static func replaceSessionMention(
        text: String,
        mention: ComposerMentionToken,
        token: String
    ) -> ComposerTextEdit {
        let ns = text as NSString
        let safeStart = max(0, min(mention.startUTF16, ns.length))
        let safeEnd = max(safeStart, min(mention.endUTF16, ns.length))
        let prefix = ns.substring(to: safeStart)
        let after = ns.substring(from: safeEnd)
        let before = "\(prefix)\(token)"
        let next = after.hasPrefix(" ") ? "\(before)\(after)" : "\(before) \(after)"
        return ComposerTextEdit(text: next, caretUTF16: (before as NSString).length + 1)
    }

    /// Places `/name ` at the start of `text`, removing the typed `/query` word and any previous leading command,
    /// keeping the caret right where the user was typing.
    public static func placeCommand(
        text: String,
        slash: ComposerSlashToken,
        name: String,
        knownNames: [String]
    ) -> ComposerTextEdit {
        let ns = text as NSString
        let safeStart = max(0, min(slash.startUTF16, ns.length))
        let safeEnd = max(safeStart, min(slash.endUTF16, ns.length))
        let head = "/\(name) "
        let headLen = (head as NSString).length
        if safeStart == 0 {
            let after = ns.substring(from: safeEnd)
            let trimmedAfter = after.hasPrefix(" ") ? String(after.dropFirst()) : after
            return ComposerTextEdit(text: "\(head)\(trimmedAfter)", caretUTF16: headLen)
        }
        let before = ns.substring(to: safeStart)
        let after = ns.substring(from: safeEnd)
        let joinedAfter = (before.hasSuffix(" ") && after.hasPrefix(" ")) ? String(after.dropFirst()) : after
        var rest = before + joinedAfter
        var caret = (before as NSString).length
        let led = leadingCommandLengthUTF16(in: rest, names: knownNames)
        if led > 0 {
            let restNS = rest as NSString
            let hasSpace = led < restNS.length && restNS.character(at: led) == 0x20
            let drop = hasSpace ? led + 1 : led
            rest = restNS.substring(from: drop)
            caret -= drop
        }
        let restUnits = Array(rest.utf16)
        var blank = 0
        while blank < restUnits.count && isWhitespace(restUnits[blank]) {
            blank += 1
        }
        let tail = (rest as NSString).substring(from: blank)
        return ComposerTextEdit(text: "\(head)\(tail)", caretUTF16: headLen + max(0, caret - blank))
    }

    /// Inserts `@` or `/` at the current selection with a leading space when not at a word boundary.
    public static func insertSign(text: String, fromUTF16: Int, toUTF16: Int, sign: String) -> ComposerTextEdit {
        let ns = text as NSString
        let safeFrom = max(0, min(fromUTF16, ns.length))
        let safeTo = max(safeFrom, min(toUTF16, ns.length))
        let before = ns.substring(to: safeFrom)
        let after = ns.substring(from: safeTo)
        let needsSpace = !before.isEmpty && !(before.last?.isWhitespace ?? false)
        let typed = needsSpace ? " \(sign)" : sign
        let next = before + typed + after
        return ComposerTextEdit(text: next, caretUTF16: safeFrom + (typed as NSString).length)
    }
}

// MARK: - 3. Inline Chips & Links Parser (mirrors chips.ts)

public struct ComposerGitHubRef: Sendable, Equatable, Hashable {
    public enum Kind: String, Sendable, Equatable, Hashable {
        case issue
        case pull
    }
    public let owner: String
    public let repo: String
    public let kind: Kind
    public let number: Int

    public init(owner: String, repo: String, kind: Kind, number: Int) {
        self.owner = owner
        self.repo = repo
        self.kind = kind
        self.number = number
    }

    public var shortLabel: String {
        "\(owner)/\(repo)#\(number)"
    }
}

public enum ComposerMentionKind: String, Sendable, Equatable, Hashable {
    case file
    case folder
    case image
}

public struct ComposerResolvedMention: Sendable, Equatable {
    public let kind: ComposerMentionKind
    public let path: String?
    public let attachmentKey: String?
    public let missing: Bool

    public init(
        kind: ComposerMentionKind,
        path: String? = nil,
        attachmentKey: String? = nil,
        missing: Bool = false
    ) {
        self.kind = kind
        self.path = path
        self.attachmentKey = attachmentKey
        self.missing = missing
    }
}

public struct ComposerDraftQuote: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
    public let entryId: String?
    public let turnNumber: Int?

    public init(
        id: String,
        text: String,
        entryId: String? = nil,
        turnNumber: Int? = nil
    ) {
        self.id = id
        self.text = text
        self.entryId = entryId
        self.turnNumber = turnNumber
    }
}

public struct ComposerClipboardQuotesPayload: Codable, Sendable, Equatable {
    public let raw: String
    public let quotes: [ComposerDraftQuote]
    public let sourceSessionId: String?

    public init(raw: String, quotes: [ComposerDraftQuote], sourceSessionId: String? = nil) {
        self.raw = raw
        self.quotes = quotes
        self.sourceSessionId = sourceSessionId
    }
}

public struct ComposerQuoteTokenMatch: Sendable, Equatable {
    public let fromUTF16: Int
    public let toUTF16: Int
    public let rawToken: String
    public let quote: ComposerDraftQuote
    public let label: String

    public init(
        fromUTF16: Int,
        toUTF16: Int,
        rawToken: String,
        quote: ComposerDraftQuote,
        label: String
    ) {
        self.fromUTF16 = fromUTF16
        self.toUTF16 = toUTF16
        self.rawToken = rawToken
        self.quote = quote
        self.label = label
    }
}

/// Inline passage quotes held in a composer draft: compact `[[quote:<id>]]` tokens that render as
/// atomic single-line chips in the editor and expand into standard Markdown blockquotes on send
/// or external clipboard copy (mirrors `draft-quotes.ts` & `selection-quote.ts`).
public enum ComposerQuoteLogic {
    /// Custom pasteboard identifier preserving inline quote chips across copy/cut/paste inside Sarto.
    public static let pasteboardTypeIdentifier = "dev.sarto.composer-quotes"
    public static let maxStoredQuotes = 64

    private static let quoteTokenRegex = try! NSRegularExpression(
        pattern: #"\[\[quote:([A-Za-z0-9_-]+)\]\]"#,
        options: []
    )
    private static let validQuoteIdRegex = try! NSRegularExpression(
        pattern: #"^[A-Za-z0-9_-]+$"#,
        options: []
    )
    private static let excessiveNewlinesRegex = try! NSRegularExpression(
        pattern: #"\n{3,}"#,
        options: []
    )
    private static let whitespaceRunRegex = try! NSRegularExpression(
        pattern: #"\s+"#,
        options: []
    )

    /// Normalizes line breaks (CRLF/CR -> LF), collapses 3+ consecutive newlines to 2, and trims outer whitespace.
    public static func normalizeQuoteText(_ text: String) -> String {
        let lf = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let full = NSRange(location: 0, length: (lf as NSString).length)
        let collapsed = excessiveNewlinesRegex.stringByReplacingMatches(in: lf, range: full, withTemplate: "\n\n")
        return collapsed.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Formats a selected passage as a Markdown blockquote without trailing blank lines, or `""` for blank input.
    public static func formatSelectionQuoteBlock(_ text: String) -> String {
        let normalized = normalizeQuoteText(text)
        guard !normalized.isEmpty else { return "" }
        return normalized
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { line in
                line.trimmingCharacters(in: .whitespaces).isEmpty ? ">" : "> \(line)"
            }
            .joined(separator: "\n")
    }

    /// The inline document token representing quote `id` inside the composer editor.
    public static func quoteToken(id: String) -> String {
        "[[quote:\(id)]]"
    }

    /// Single-line collapsed summary shown inside the compact inline quote chip.
    public static func quoteSummary(_ text: String) -> String {
        let full = NSRange(location: 0, length: (text as NSString).length)
        let single = whitespaceRunRegex.stringByReplacingMatches(in: text, range: full, withTemplate: " ")
        return single.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Computes the UTF-16 range to delete when removing an inline chip via its close button,
    /// swallowing one adjacent space so surrounding text does not keep double or dangling spaces.
    public static func chipRemovalRange(in doc: String, fromUTF16: Int, toUTF16: Int) -> NSRange {
        let ns = doc as NSString
        let safeFrom = max(0, min(fromUTF16, ns.length))
        let safeTo = max(safeFrom, min(toUTF16, ns.length))
        if safeTo < ns.length && ns.character(at: safeTo) == 0x20 {
            return NSRange(location: safeFrom, length: (safeTo + 1) - safeFrom)
        }
        if safeFrom > 0 && ns.character(at: safeFrom - 1) == 0x20 {
            return NSRange(location: safeFrom - 1, length: safeTo - (safeFrom - 1))
        }
        return NSRange(location: safeFrom, length: safeTo - safeFrom)
    }

    /// Inserts a quote token at `replacingUTF16` with clean single-space separation from adjacent non-whitespace.
    public static func insertQuoteToken(
        into text: String,
        replacingUTF16 range: NSRange,
        token: String
    ) -> ComposerTextEdit {
        let ns = text as NSString
        let safeFrom = max(0, min(range.location, ns.length))
        let safeTo = max(safeFrom, min(NSMaxRange(range), ns.length))
        let before = ns.substring(to: safeFrom)
        let after = ns.substring(from: safeTo)
        let needsLeadingSpace = !before.isEmpty && !(before.last?.isWhitespace ?? false)
        let needsTrailingSpace = after.isEmpty || !(after.first?.isWhitespace ?? false)
        let inserted = (needsLeadingSpace ? " " : "") + token + (needsTrailingSpace ? " " : "")
        let next = before + inserted + after
        // Step past an existing single space after the token so immediate typing does not glue onto `]]`.
        let stepPastExistingSpace = (!needsTrailingSpace && after.hasPrefix(" ")) ? 1 : 0
        return ComposerTextEdit(
            text: next,
            caretUTF16: safeFrom + (inserted as NSString).length + stepPastExistingSpace
        )
    }

    /// Finds every resolved inline quote token in `text`, in order.
    public static func findQuoteTokens(
        in text: String,
        resolve: (String) -> ComposerDraftQuote?
    ) -> [ComposerQuoteTokenMatch] {
        guard text.contains("[[quote:") else { return [] }
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)
        var out: [ComposerQuoteTokenMatch] = []
        for match in quoteTokenRegex.matches(in: text, range: full) {
            let id = ns.substring(with: match.range(at: 1))
            guard let quote = resolve(id) else { continue }
            let rawToken = ns.substring(with: match.range)
            out.append(ComposerQuoteTokenMatch(
                fromUTF16: match.range.location,
                toUTF16: NSMaxRange(match.range),
                rawToken: rawToken,
                quote: quote,
                label: quoteSummary(quote.text)
            ))
        }
        return out
    }

    /// Returns all quote token ids syntactically present in `text`.
    public static func tokenIDs(in text: String) -> Set<String> {
        guard text.contains("[[quote:") else { return [] }
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)
        var ids = Set<String>()
        for match in quoteTokenRegex.matches(in: text, range: full) {
            ids.insert(ns.substring(with: match.range(at: 1)))
        }
        return ids
    }

    /// Deduplicated list of quotes from `quotes` actually referenced in `text`, in order of appearance.
    public static func referencedQuotes(in text: String, from quotes: [ComposerDraftQuote]) -> [ComposerDraftQuote] {
        guard !quotes.isEmpty, text.contains("[[quote:") else { return [] }
        let byId = Dictionary(quotes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)
        var seen = Set<String>()
        var out: [ComposerDraftQuote] = []
        for match in quoteTokenRegex.matches(in: text, range: full) {
            let id = ns.substring(with: match.range(at: 1))
            guard seen.insert(id).inserted, let quote = byId[id] else { continue }
            out.append(quote)
        }
        return out
    }

    /// Expands resolved inline quote tokens in `text` into standard Markdown blockquotes separated by
    /// blank lines so sent messages and external clipboard text receive clean quote semantics.
    /// Text without resolved quote tokens is returned verbatim.
    public static func serialize(text: String, quotes: [ComposerDraftQuote]) -> String {
        guard !quotes.isEmpty, text.contains("[[quote:") else { return text }
        let byId = Dictionary(quotes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let tokens = findQuoteTokens(in: text) { byId[$0] }
        guard !tokens.isEmpty else { return text }

        let ns = text as NSString
        var parts: [String] = []
        var cursor = 0

        func pushText(_ raw: String, afterQuote: Bool, beforeQuote: Bool) {
            var slice = raw[...]
            if afterQuote {
                slice = slice.drop(while: \.isWhitespace)
            }
            if beforeQuote {
                while let last = slice.last, last.isWhitespace {
                    slice = slice.dropLast()
                }
            }
            if !slice.isEmpty {
                parts.append(String(slice))
            }
        }

        for (index, token) in tokens.enumerated() {
            let before = ns.substring(with: NSRange(location: cursor, length: token.fromUTF16 - cursor))
            pushText(before, afterQuote: index > 0, beforeQuote: true)
            let block = formatSelectionQuoteBlock(token.quote.text)
            if !block.isEmpty {
                parts.append(block)
            }
            cursor = token.toUTF16
        }
        let tail = ns.substring(from: cursor)
        pushText(tail, afterQuote: true, beforeQuote: false)
        return parts.joined(separator: "\n\n")
    }

    public static func nextQuoteId(used: Set<String>) -> String {
        for _ in 0..<8 {
            let hex = UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(8).lowercased()
            let candidate = "q\(hex)"
            if !used.contains(candidate) { return candidate }
        }
        var n = 1
        while used.contains("q\(n)") { n += 1 }
        return "q\(n)"
    }

    /// Keeps referenced quotes plus the most recent unreferenced ones up to `limit` so Cmd+Z restores deleted chips.
    public static func pruneOverflow(
        items: [ComposerDraftQuote],
        referencingText text: String,
        limit: Int = maxStoredQuotes
    ) -> [ComposerDraftQuote] {
        guard items.count > limit else { return items }
        let referenced = tokenIDs(in: text)
        let kept = items.filter { referenced.contains($0.id) }
        let unreferenced = items.filter { !referenced.contains($0.id) }
        let budget = max(0, limit - kept.count)
        return Array(unreferenced.suffix(budget)) + kept
    }

    /// Encodes selected composer text and its referenced quotes for internal clipboard transfer.
    public static func encodeClipboardPayload(
        raw: String,
        quotes: [ComposerDraftQuote],
        sourceSessionId: String? = nil
    ) -> Data? {
        let referenced = referencedQuotes(in: raw, from: quotes)
        guard !referenced.isEmpty else { return nil }
        return try? JSONEncoder().encode(
            ComposerClipboardQuotesPayload(raw: raw, quotes: referenced, sourceSessionId: sourceSessionId)
        )
    }

    /// Decodes and sanitizes an internal clipboard quote payload, returning nil on invalid or empty input.
    public static func decodeClipboardPayload(_ data: Data) -> ComposerClipboardQuotesPayload? {
        guard !data.isEmpty,
              let parsed = try? JSONDecoder().decode(ComposerClipboardQuotesPayload.self, from: data)
        else { return nil }
        var seenIds = Set<String>()
        var validQuotes: [ComposerDraftQuote] = []
        for q in parsed.quotes {
            guard validQuotes.count < maxStoredQuotes else { break }
            let idNS = q.id as NSString
            guard idNS.length > 0,
                  validQuoteIdRegex.firstMatch(in: q.id, range: NSRange(location: 0, length: idNS.length)) != nil,
                  seenIds.insert(q.id).inserted
            else { continue }
            let normalized = normalizeQuoteText(q.text)
            guard !normalized.isEmpty else { continue }
            let validTurn = q.turnNumber.flatMap { $0 >= 1 ? $0 : nil }
            validQuotes.append(ComposerDraftQuote(
                id: q.id,
                text: normalized,
                entryId: q.entryId,
                turnNumber: validTurn
            ))
        }
        guard !validQuotes.isEmpty else { return nil }
        return ComposerClipboardQuotesPayload(
            raw: parsed.raw,
            quotes: validQuotes,
            sourceSessionId: parsed.sourceSessionId
        )
    }

    /// Remaps incoming clipboard quotes against `existing` quotes and `currentText` to avoid ID collisions.
    public static func mergeImportedQuotes(
        existing: [ComposerDraftQuote],
        currentText: String,
        raw: String,
        incoming: [ComposerDraftQuote]
    ) -> (quotes: [ComposerDraftQuote], remappedRaw: String) {
        let byId = Dictionary(existing.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var used = Set(byId.keys).union(tokenIDs(in: currentText))
        var idMap: [String: String] = [:]
        var added: [ComposerDraftQuote] = []

        for item in incoming {
            if let existingItem = byId[item.id],
               existingItem.text == item.text,
               existingItem.entryId == item.entryId,
               existingItem.turnNumber == item.turnNumber {
                idMap[item.id] = item.id
                continue
            }
            let targetId = used.contains(item.id) ? nextQuoteId(used: used) : item.id
            used.insert(targetId)
            idMap[item.id] = targetId
            added.append(ComposerDraftQuote(
                id: targetId,
                text: item.text,
                entryId: item.entryId,
                turnNumber: item.turnNumber
            ))
        }

        let ns = raw as NSString
        let matches = quoteTokenRegex.matches(in: raw, range: NSRange(location: 0, length: ns.length))
        let rebuilt: String
        if matches.isEmpty {
            rebuilt = raw
        } else {
            var buf = ""
            buf.reserveCapacity(raw.count)
            var cursor = 0
            for match in matches {
                if match.range.location > cursor {
                    buf.append(ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor)))
                }
                let id = ns.substring(with: match.range(at: 1))
                if let mapped = idMap[id] {
                    buf.append(quoteToken(id: mapped))
                } else {
                    buf.append(ns.substring(with: match.range))
                }
                cursor = NSMaxRange(match.range)
            }
            if cursor < ns.length {
                buf.append(ns.substring(from: cursor))
            }
            rebuilt = buf
        }

        let merged = added.isEmpty
            ? existing
            : pruneOverflow(items: existing + added, referencingText: "\(currentText) \(rebuilt)")
        return (merged, rebuilt)
    }

    /// Computes the 1-based conversation turn number of `entryId` in a session's thread, or nil when
    /// unloaded older pages prevent determining the exact turn index.
    public static func turnNumber(
        forEntryID entryId: String,
        in replica: ThreadReplica,
        outline: [OutlineEntryInfo]
    ) -> Int? {
        guard let targetIndex = replica.order.firstIndex(of: entryId) else { return nil }
        func isTurnStart(_ id: String) -> Bool {
            guard case .user(_, _, _, _, let approval, let steered) = replica.byId[id] else { return false }
            return !approval && !steered
        }
        var turnsInLoaded = 0
        var lastTurnStartId: String? = nil
        for i in 0...targetIndex {
            let id = replica.order[i]
            if isTurnStart(id) {
                turnsInLoaded += 1
                lastTurnStartId = id
            }
        }
        if replica.older == nil {
            if turnsInLoaded > 0 { return turnsInLoaded }
            if case .agent = replica.byId[entryId] { return 1 }
            return nil
        }
        guard !outline.isEmpty else { return nil }
        if let lastTurnStartId {
            if let idx = outline.firstIndex(where: { $0.entryId == lastTurnStartId }) {
                return idx + 1
            }
            let olderTurns = outline.filter { $0.pos < (replica.older ?? 0) }.count
            return olderTurns + turnsInLoaded
        }
        let olderTurns = outline.filter { $0.pos < (replica.older ?? 0) }.count
        return olderTurns > 0 ? olderTurns : nil
    }
}

public enum ComposerChip: Sendable, Equatable {
    case command(fromUTF16: Int, toUTF16: Int, name: String)
    case quote(
        fromUTF16: Int,
        toUTF16: Int,
        rawToken: String,
        quote: ComposerDraftQuote,
        label: String
    )
    case session(
        fromUTF16: Int,
        toUTF16: Int,
        rawToken: String,
        sessionId: String,
        title: String,
        agentName: String,
        missing: Bool
    )
    case mention(
        fromUTF16: Int,
        toUTF16: Int,
        kind: ComposerMentionKind,
        rawToken: String,
        label: String,
        lines: String?,
        path: String?,
        attachmentKey: String?,
        missing: Bool
    )
    case link(
        fromUTF16: Int,
        toUTF16: Int,
        url: String,
        host: String,
        path: String,
        isLocal: Bool,
        githubRef: ComposerGitHubRef?
    )

    public var fromUTF16: Int {
        switch self {
        case .command(let f, _, _): return f
        case .quote(let f, _, _, _, _): return f
        case .session(let f, _, _, _, _, _, _): return f
        case .mention(let f, _, _, _, _, _, _, _, _): return f
        case .link(let f, _, _, _, _, _, _): return f
        }
    }

    public var toUTF16: Int {
        switch self {
        case .command(_, let t, _): return t
        case .quote(_, let t, _, _, _): return t
        case .session(_, let t, _, _, _, _, _): return t
        case .mention(_, let t, _, _, _, _, _, _, _): return t
        case .link(_, let t, _, _, _, _, _): return t
        }
    }

    public var rawText: String {
        switch self {
        case .command(_, _, let name): return "/\(name)"
        case .quote(_, _, let rawToken, _, _): return rawToken
        case .session(_, _, let rawToken, _, _, _, _): return rawToken
        case .mention(_, _, _, let rawToken, _, _, _, _, _): return rawToken
        case .link(_, _, let url, _, _, _, _): return url
        }
    }

    public var attachmentKey: String? {
        if case .mention(_, _, _, _, _, _, _, let key, _) = self { return key }
        return nil
    }

    public var sessionID: String? {
        if case .session(_, _, _, let sid, _, _, _) = self { return sid }
        return nil
    }

    public var quoteID: String? {
        if case .quote(_, _, _, let quote, _) = self { return quote.id }
        return nil
    }

    public func hasSameVisualContent(as other: ComposerChip) -> Bool {
        switch (self, other) {
        case let (.command(_, _, a), .command(_, _, b)):
            return a == b
        case let (.quote(_, _, rt1, q1, lb1), .quote(_, _, rt2, q2, lb2)):
            return rt1 == rt2 && q1 == q2 && lb1 == lb2
        case let (.session(_, _, rt1, id1, t1, ag1, m1), .session(_, _, rt2, id2, t2, ag2, m2)):
            return rt1 == rt2 && id1 == id2 && t1 == t2 && ag1 == ag2 && m1 == m2
        case let (.mention(_, _, k1, rt1, lb1, ln1, p1, ak1, m1), .mention(_, _, k2, rt2, lb2, ln2, p2, ak2, m2)):
            return k1 == k2 && rt1 == rt2 && lb1 == lb2 && ln1 == ln2 && p1 == p2 && ak1 == ak2 && m1 == m2
        case let (.link(_, _, u1, h1, p1, l1, g1), .link(_, _, u2, h2, p2, l2, g2)):
            return u1 == u2 && h1 == h2 && p1 == p2 && l1 == l2 && g1 == g2
        default:
            return false
        }
    }
}

public enum ComposerChipsParser {
    private static let linkCharsLimit = 44
    private static let mentionRegex = try! NSRegularExpression(
        pattern: #"(?:^|(?<=[\s\u0080-\uFFFF]))[@＠]([^\s@＠\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]+)"#,
        options: []
    )
    private static let mentionAtEndRegex = try! NSRegularExpression(
        pattern: #"(?:^|(?<=[\s\u0080-\uFFFF]))[@＠][^\s@＠\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]*$"#,
        options: []
    )
    private static let urlRegex = try! NSRegularExpression(
        pattern: #"https?://[^\s<>"'`\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]+"#,
        options: []
    )
    private static let lineRangeRegex = try! NSRegularExpression(
        pattern: #"(?::(\d+)(?:[-–](\d+))?|#L(\d+)(?:-L?(\d+))?)$"#,
        options: []
    )
    private static let trailingPunctuation = CharacterSet(charactersIn: ".,;:!?)]}>'\"。，；：！？）、")
    private static let sentenceEnd = CharacterSet(charactersIn: ".,;:!?>'\"")
    private static let githubRefRegex = try! NSRegularExpression(
        pattern: #"^/([^/]+)/([^/]+)/(issues|pull)/(\d+)(?:[/?#].*)?$"#,
        options: []
    )
    private static let localHostRegex = try! NSRegularExpression(
        pattern: #"^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$|\.localhost$"#,
        options: [.caseInsensitive]
    )

    public static func splitLines(_ token: String) -> (name: String, lines: String?) {
        let ns = token as NSString
        let full = NSRange(location: 0, length: ns.length)
        guard let match = lineRangeRegex.firstMatch(in: token, range: full),
              match.range.location > 0
        else {
            return (token, nil)
        }
        let startRange = match.range(at: 1).location != NSNotFound ? match.range(at: 1) : match.range(at: 3)
        let endRange = match.range(at: 2).location != NSNotFound ? match.range(at: 2) : match.range(at: 4)
        let start = ns.substring(with: startRange)
        let end = endRange.location != NSNotFound ? ns.substring(with: endRange) : nil
        let lines = (end != nil && end != start) ? "\(start)–\(end!)" : start
        return (ns.substring(to: match.range.location), lines)
    }

    public static func trimLink(_ url: String) -> String {
        var chars = Array(url)
        let openers: [Character: Character] = [")": "(", "]": "[", "}": "{"]
        while let last = chars.last {
            if last.unicodeScalars.count == 1, let sc = last.unicodeScalars.first, sentenceEnd.contains(sc) {
                chars.removeLast()
            } else if let opener = openers[last] {
                let openCount = chars.filter { $0 == opener }.count
                let closeCount = chars.filter { $0 == last }.count
                if openCount < closeCount {
                    chars.removeLast()
                } else {
                    break
                }
            } else {
                break
            }
        }
        return String(chars)
    }

    public static func shortLinkPath(host: String, path: String) -> String {
        if host.count + path.count <= linkCharsLimit { return path }
        let queryOrHash = path.firstIndex(where: { $0 == "?" || $0 == "#" })
        let basePath = queryOrHash.map { String(path[..<$0]) } ?? path
        let suffix = queryOrHash.map { String(path[$0...]) } ?? ""
        var segments = basePath.split(separator: "/", omittingEmptySubsequences: false).dropFirst().map(String.init)
        guard !segments.isEmpty else { return path }
        var tail = segments.removeLast() + suffix
        while let prev = segments.last {
            let next = "\(prev)/\(tail)"
            if host.count + 3 + next.count > linkCharsLimit { break }
            tail = next
            segments.removeLast()
        }
        return segments.isEmpty ? path : "/…/\(tail)"
    }

    public static func githubReference(from urlString: String) -> ComposerGitHubRef? {
        guard let url = URL(string: urlString),
              let host = url.host?.lowercased(),
              host == "github.com" || host == "www.github.com"
        else { return nil }
        let path = url.path
        let ns = path as NSString
        guard let m = githubRefRegex.firstMatch(in: path, range: NSRange(location: 0, length: ns.length)),
              let num = Int(ns.substring(with: m.range(at: 4)))
        else { return nil }
        let owner = ns.substring(with: m.range(at: 1))
        let repo = ns.substring(with: m.range(at: 2))
        let kindStr = ns.substring(with: m.range(at: 3))
        return ComposerGitHubRef(owner: owner, repo: repo, kind: kindStr == "pull" ? .pull : .issue, number: num)
    }

    public static func findLinks(in text: String) -> [ComposerChip] {
        let ns = text as NSString
        let matches = urlRegex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        var result: [ComposerChip] = []
        for match in matches {
            let raw = ns.substring(with: match.range)
            let urlStr = trimLink(raw)
            guard let url = URL(string: urlStr),
                  let hostName = url.host,
                  !hostName.isEmpty
            else { continue }
            let hostWithPort = url.port.map { "\(hostName):\($0)" } ?? hostName
            var pathPart = url.path
            if let q = url.query { pathPart += "?\(q)" }
            if let f = url.fragment { pathPart += "#\(f)" }
            if pathPart == "/" { pathPart = "" }
            let hostNS = hostName as NSString
            let isLocal = localHostRegex.firstMatch(in: hostName, range: NSRange(location: 0, length: hostNS.length)) != nil
            let from = match.range.location
            let to = from + (urlStr as NSString).length
            result.append(.link(
                fromUTF16: from,
                toUTF16: to,
                url: urlStr,
                host: hostWithPort,
                path: pathPart,
                isLocal: isLocal,
                githubRef: githubReference(from: urlStr)
            ))
        }
        return result
    }

    public static func findChips(
        in text: String,
        commands: [String],
        sessionReferences: [DraftSessionReference] = [],
        missingSessionIDs: Set<String> = [],
        quotes: [ComposerDraftQuote] = [],
        resolveMention: (String) -> ComposerResolvedMention?
    ) -> [ComposerChip] {
        let ns = text as NSString
        let units = Array(text.utf16)
        var chips: [ComposerChip] = []

        let cmdLen = ComposerTrigger.leadingCommandLengthUTF16(in: text, names: commands)
        if cmdLen > 1 {
            let name = ns.substring(with: NSRange(location: 1, length: cmdLen - 1))
            chips.append(.command(fromUTF16: 0, toUTF16: cmdLen, name: name))
        }

        if !quotes.isEmpty {
            let quotesById = Dictionary(quotes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            for match in ComposerQuoteLogic.findQuoteTokens(in: text, resolve: { quotesById[$0] }) {
                let overlaps = chips.contains { match.fromUTF16 < $0.toUTF16 && match.toUTF16 > $0.fromUTF16 }
                if !overlaps {
                    chips.append(.quote(
                        fromUTF16: match.fromUTF16,
                        toUTF16: match.toUTF16,
                        rawToken: match.rawToken,
                        quote: match.quote,
                        label: match.label
                    ))
                }
            }
        }

        // Match referenced session tokens first (longest first so titles with shared prefixes never collide).
        if !sessionReferences.isEmpty && ns.length > 0 {
            let orderedRefs = sessionReferences
                .filter { !$0.token.isEmpty }
                .sorted { ($0.token as NSString).length > ($1.token as NSString).length }
            for ref in orderedRefs {
                var searchFrom = 0
                while searchFrom < ns.length {
                    let found = ns.range(
                        of: ref.token,
                        options: [],
                        range: NSRange(location: searchFrom, length: ns.length - searchFrom)
                    )
                    guard found.location != NSNotFound, found.length > 0 else { break }
                    let from = found.location
                    let to = NSMaxRange(found)
                    searchFrom = to
                    guard ComposerTrigger.startsWord(in: units, at: from) else { continue }
                    let overlaps = chips.contains { from < $0.toUTF16 && to > $0.fromUTF16 }
                    if !overlaps {
                        chips.append(.session(
                            fromUTF16: from,
                            toUTF16: to,
                            rawToken: ref.token,
                            sessionId: ref.id,
                            title: ref.title,
                            agentName: ref.agentName,
                            missing: missingSessionIDs.contains(ref.id)
                        ))
                    }
                }
            }
        }

        let fullRange = NSRange(location: 0, length: ns.length)
        for match in mentionRegex.matches(in: text, range: fullRange) {
            let from = match.range.location
            let token = ns.substring(with: match.range(at: 1))
            guard let resolved = resolveMentionToken(token, resolve: resolveMention) else { continue }
            let to = from + 1 + (resolved.token as NSString).length
            let overlaps = chips.contains { from < $0.toUTF16 && to > $0.fromUTF16 }
            if overlaps { continue }
            let raw = ns.substring(with: NSRange(location: from, length: to - from))
            let base = resolved.name.split(separator: "/").last.map(String.init) ?? resolved.name
            let label: String
            if resolved.target.kind == .folder {
                label = resolved.name.hasSuffix("/") ? resolved.name : "\(resolved.name)/"
            } else if resolved.name.contains("/") {
                label = resolved.name
            } else {
                label = base
            }
            chips.append(.mention(
                fromUTF16: from,
                toUTF16: to,
                kind: resolved.target.kind,
                rawToken: raw,
                label: label,
                lines: resolved.lines,
                path: resolved.target.path,
                attachmentKey: resolved.target.attachmentKey,
                missing: resolved.target.missing
            ))
        }

        for link in findLinks(in: text) {
            let overlaps = chips.contains { link.fromUTF16 < $0.toUTF16 && link.toUTF16 > $0.fromUTF16 }
            if !overlaps {
                chips.append(link)
            }
        }

        return chips.sorted { $0.fromUTF16 < $1.fromUTF16 }
    }

    private static func resolveMentionToken(
        _ token: String,
        resolve: (String) -> ComposerResolvedMention?
    ) -> (token: String, name: String, lines: String?, target: ComposerResolvedMention)? {
        let trimmed = trimTrailingPunctuation(token)
        var candidates = trimmed == token ? [token] : [token, trimmed]

        // Allow unspaced CJK text immediately after an ASCII path/extension or trailing `/`
        // (e.g. `@README.md<CJK>`, `@App.swift:10-20<CJK>`, `@<non-ASCII>.md<CJK>`).
        let scalars = Array(trimmed.unicodeScalars)
        if let firstNonASCII = scalars.firstIndex(where: { $0.value > 0x7F }), firstNonASCII > 0 {
            let asciiPrefix = trimTrailingPunctuation(String(String.UnicodeScalarView(scalars[0..<firstNonASCII])))
            if !asciiPrefix.isEmpty && !candidates.contains(asciiPrefix) {
                candidates.append(asciiPrefix)
            }
        }
        if scalars.contains(where: { $0.value > 0x7F }) {
            // Also try cutting right after the last ASCII extension/line-spec run for non-ASCII filenames.
            var idx = scalars.count - 1
            while idx >= 0 && scalars[idx].value > 0x7F {
                idx -= 1
            }
            if idx >= 0 && idx < scalars.count - 1 {
                let prefix = trimTrailingPunctuation(String(String.UnicodeScalarView(scalars[0...idx])))
                if !prefix.isEmpty && !candidates.contains(prefix) {
                    candidates.append(prefix)
                }
            }
        }

        for cand in candidates where !cand.isEmpty {
            let split = splitLines(cand)
            if let target = resolve(split.name) {
                return (cand, split.name, split.lines, target)
            }
        }
        return nil
    }

    private static func trimTrailingPunctuation(_ token: String) -> String {
        var scalars = Array(token.unicodeScalars)
        while let last = scalars.last, trailingPunctuation.contains(last) {
            scalars.removeLast()
        }
        return String(String.UnicodeScalarView(scalars))
    }

    /// Range of a mention or URL currently being typed around `caretUTF16`, so it remains editable
    /// plain text until the caret moves past it.
    public static func typingRange(in text: String, caretUTF16: Int) -> Range<Int>? {
        let ns = text as NSString
        guard caretUTF16 >= 0 && caretUTF16 <= ns.length else { return nil }
        for link in findLinks(in: text) {
            if caretUTF16 >= link.fromUTF16 && caretUTF16 <= link.toUTF16 {
                return link.fromUTF16..<link.toUTF16
            }
        }
        let before = ns.substring(to: caretUTF16)
        let beforeNS = before as NSString
        if let m = mentionAtEndRegex.firstMatch(in: before, range: NSRange(location: 0, length: beforeNS.length)) {
            let start = m.range.location
            return start..<caretUTF16
        }
        // Partial URL still being typed (`https:/`). Scan back only over characters `urlRegex`
        // accepts, so unspaced CJK text and full-width punctuation end the URL as they do there.
        let beforeChars = Array(before.utf16)
        var wordStart = beforeChars.count
        while wordStart > 0 && isURLUnit(beforeChars[wordStart - 1]) {
            wordStart -= 1
        }
        if wordStart < caretUTF16 {
            let word = beforeNS.substring(from: wordStart)
            if word.hasPrefix("http:") || word.hasPrefix("https:") {
                return wordStart..<caretUTF16
            }
        }
        return nil
    }

    /// Whether `urlRegex` accepts this UTF-16 unit inside a URL; surrogate halves count, as the regex
    /// excludes only BMP ranges.
    private static func isURLUnit(_ unit: UInt16) -> Bool {
        guard let scalar = UnicodeScalar(unit) else { return true }
        if CharacterSet.whitespacesAndNewlines.contains(scalar) { return false }
        switch unit {
        case 0x3C, 0x3E, 0x22, 0x27, 0x60,
             0x3000...0x303F, 0x4E00...0x9FFF, 0xFF00...0xFFEF:
            return false
        default:
            return true
        }
    }
}

// MARK: - 4. Cross-Session Mentions & Context Formatting

public struct DraftSessionReference: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let token: String
    public let title: String
    public let agentId: String
    public let agentName: String
    public let projectPath: String
    public let branch: String?
    public let updatedAt: Double

    public init(
        id: String,
        token: String,
        title: String,
        agentId: String,
        agentName: String,
        projectPath: String,
        branch: String? = nil,
        updatedAt: Double = 0
    ) {
        self.id = id
        self.token = token
        self.title = title
        self.agentId = agentId
        self.agentName = agentName
        self.projectPath = projectPath
        self.branch = branch
        self.updatedAt = updatedAt
    }
}

public struct ComposerSessionCandidate: Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let agentId: String
    public let agentName: String
    public let projectPath: String
    public let branch: String?
    public let status: SessionStatus
    public let updatedAt: Double

    public init(
        id: String,
        title: String,
        agentId: String,
        agentName: String,
        projectPath: String,
        branch: String? = nil,
        status: SessionStatus = .ready,
        updatedAt: Double = 0
    ) {
        self.id = id
        self.title = title
        self.agentId = agentId
        self.agentName = agentName
        self.projectPath = projectPath
        self.branch = branch
        self.status = status
        self.updatedAt = updatedAt
    }
}

public struct ComposerSessionMentionRow: Sendable, Equatable, Identifiable {
    public var id: String { candidate.id }
    public let candidate: ComposerSessionCandidate
    /// Character offsets into `candidate.title` matched by the fuzzy query.
    public let titlePositions: [Int]

    public init(candidate: ComposerSessionCandidate, titlePositions: [Int] = []) {
        self.candidate = candidate
        self.titlePositions = titlePositions
    }
}

public enum ComposerSessionMatcher {
    public static let mentionLimit = 50
    private static let maxTokenTitleChars = 48

    /// Produces a clean, space-safe mention token (`@[Title]`) guaranteed unique against `existingTokens`.
    public static func makeToken(
        title: String,
        sessionId: String,
        existingTokens: Set<String>
    ) -> String {
        let collapsed = title
            .replacingOccurrences(of: "[", with: "(")
            .replacingOccurrences(of: "]", with: ")")
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        let baseTitle: String
        if collapsed.isEmpty {
            baseTitle = String(sessionId.prefix(8))
        } else if collapsed.count > maxTokenTitleChars {
            baseTitle = String(collapsed.prefix(maxTokenTitleChars - 1)) + "…"
        } else {
            baseTitle = collapsed
        }

        let direct = "@[\(baseTitle)]"
        if !existingTokens.contains(direct) {
            return direct
        }
        let suffix = String(sessionId.prefix(4))
        let disambiguated = "@[\(baseTitle) #\(suffix)]"
        if !existingTokens.contains(disambiguated) {
            return disambiguated
        }
        return "@[\(baseTitle) #\(String(sessionId.prefix(8)))]"
    }

    /// Fuzzy-matches unarchived same-project sessions by title, agent name, or branch, sorted by score then recency.
    public static func matchSessions(
        query: String,
        candidates: [ComposerSessionCandidate],
        limit: Int = mentionLimit
    ) -> [ComposerSessionMentionRow] {
        guard limit > 0 else { return [] }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return candidates
                .sorted { $0.updatedAt > $1.updatedAt }
                .prefix(limit)
                .map { ComposerSessionMentionRow(candidate: $0, titlePositions: []) }
        }

        var scored: [(candidate: ComposerSessionCandidate, score: Double, positions: [Int])] = []
        for item in candidates {
            if let titleHit = ComposerPathMatcher.scorePath(query: trimmed, path: item.title) {
                scored.append((item, titleHit.score + 10.0, titleHit.positions))
                continue
            }
            if let agentHit = ComposerPathMatcher.scorePath(query: trimmed, path: item.agentName) {
                scored.append((item, agentHit.score, []))
                continue
            }
            if let branch = item.branch, !branch.isEmpty,
               let branchHit = ComposerPathMatcher.scorePath(query: trimmed, path: branch) {
                scored.append((item, branchHit.score + 2.0, []))
                continue
            }
        }

        scored.sort { lhs, rhs in
            if lhs.score != rhs.score { return lhs.score > rhs.score }
            return lhs.candidate.updatedAt > rhs.candidate.updatedAt
        }
        return scored.prefix(limit).map {
            ComposerSessionMentionRow(candidate: $0.candidate, titlePositions: $0.positions)
        }
    }
}

public struct ComposerSessionPreviewExcerpt: Sendable, Equatable, Identifiable {
    public let id: Int
    public let role: String // "user" | "assistant"
    public let text: String

    public init(id: Int, role: String, text: String) {
        self.id = id
        self.role = role
        self.text = text
    }
}

public struct ComposerSessionPreview: Sendable, Equatable {
    public let turnCount: Int
    public let excerpts: [ComposerSessionPreviewExcerpt]

    public init(turnCount: Int, excerpts: [ComposerSessionPreviewExcerpt]) {
        self.turnCount = turnCount
        self.excerpts = excerpts
    }
}

public enum ComposerSessionContextFormatter {
    public static let defaultMaxChars = 16_000
    private static let maxSingleMessageChars = 3_500
    private static let maxToolResultChars = 240

    private struct RenderedTurn {
        let number: Int
        let user: String
        var assistant: String
    }

    /// Lightweight hover preview: total turns and the last 3 non-empty user/assistant excerpts.
    public static func preview(from entries: [ThreadEntry]) -> ComposerSessionPreview {
        let turns = extractTurns(from: entries)
        var excerpts: [ComposerSessionPreviewExcerpt] = []
        var nextID = 0
        for turn in turns.suffix(2) {
            if !turn.user.isEmpty {
                excerpts.append(ComposerSessionPreviewExcerpt(
                    id: nextID,
                    role: "user",
                    text: compactExcerpt(turn.user, limit: 160)
                ))
                nextID += 1
            }
            if !turn.assistant.isEmpty {
                excerpts.append(ComposerSessionPreviewExcerpt(
                    id: nextID,
                    role: "assistant",
                    text: compactExcerpt(turn.assistant, limit: 200)
                ))
                nextID += 1
            }
        }
        return ComposerSessionPreview(turnCount: turns.count, excerpts: Array(excerpts.suffix(3)))
    }

    /// Formats a referenced session's thread entries into a concise, structured context block
    /// compatible with every coding agent (Claude Code, Codex, ACP, etc.).
    public static func formatContextBlock(
        reference: DraftSessionReference,
        entries: [ThreadEntry],
        maxChars: Int = defaultMaxChars
    ) -> String {
        let turns = extractTurns(from: entries)
        let titleAttr = escapeAttribute(reference.title)
        let agentAttr = escapeAttribute(reference.agentName)
        let idAttr = escapeAttribute(reference.id)
        let openTag = "<referenced_session id=\"\(idAttr)\" title=\"\(titleAttr)\" agent=\"\(agentAttr)\" turns=\"\(turns.count)\">"
        let closeTag = "</referenced_session>"

        guard !turns.isEmpty else {
            return "\(openTag)\n(This session has no conversation messages yet.)\n\(closeTag)"
        }

        func renderTurn(_ turn: RenderedTurn) -> String {
            var lines: [String] = []
            lines.append("[Turn \(turn.number)]")
            if !turn.user.isEmpty {
                lines.append("User:\n\(truncate(turn.user, max: maxSingleMessageChars))")
            }
            if !turn.assistant.isEmpty {
                lines.append("Assistant:\n\(truncate(turn.assistant, max: maxSingleMessageChars))")
            }
            return lines.joined(separator: "\n")
        }

        let renderedAll = turns.map(renderTurn)
        let budget = max(1_000, maxChars - openTag.count - closeTag.count - 32)
        let joinedAll = renderedAll.joined(separator: "\n\n")
        if joinedAll.count <= budget {
            return "\(openTag)\n\(joinedAll)\n\(closeTag)"
        }

        // Over budget: keep Turn 1 (initial goal) + as many latest turns as fit, marking omitted turns.
        var tailBlocks: [String] = []
        var used = 0
        let firstBlock = renderedAll[0]
        let reserveFirst = min(firstBlock.count + 48, budget / 3)
        let tailBudget = max(400, budget - reserveFirst)

        for idx in stride(from: renderedAll.count - 1, through: 1, by: -1) {
            let block = renderedAll[idx]
            let extra = tailBlocks.isEmpty ? block.count : block.count + 2
            if used + extra > tailBudget {
                if tailBlocks.isEmpty {
                    tailBlocks.append(truncate(block, max: tailBudget))
                    used = tailBlocks[0].count
                }
                break
            }
            tailBlocks.insert(block, at: 0)
            used += extra
        }

        let omittedCount = max(0, turns.count - 1 - tailBlocks.count)
        var sections: [String] = []
        sections.append(truncate(firstBlock, max: max(300, budget - used - 64)))
        if omittedCount > 0 {
            sections.append("[... \(omittedCount) earlier turn(s) omitted for length ...]")
        }
        sections.append(contentsOf: tailBlocks)
        return "\(openTag)\n\(sections.joined(separator: "\n\n"))\n\(closeTag)"
    }

    /// Combines the user's message first (so thread outlines and bubbles lead with the user's request)
    /// followed by structured referenced-session context blocks.
    public static func composePromptWithSessionContexts(text: String, contexts: [String]) -> String {
        guard !contexts.isEmpty else { return text }
        let body = contexts.joined(separator: "\n\n")
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let block = "<referenced_sessions>\nThe user referenced the following session(s) from this project as background context. Use them to inform your answer without resuming or re-executing tasks from them unless asked.\n\n\(body)\n</referenced_sessions>"
        if trimmed.isEmpty {
            return block
        }
        return "\(trimmed)\n\n\(block)"
    }

    private static func extractTurns(from entries: [ThreadEntry]) -> [RenderedTurn] {
        var turns: [RenderedTurn] = []
        var assistantParts: [String] = []

        func closeCurrent() {
            guard !turns.isEmpty else {
                assistantParts.removeAll()
                return
            }
            turns[turns.count - 1].assistant = assistantParts.joined(separator: "\n\n")
            assistantParts.removeAll()
        }

        for entry in entries {
            switch entry {
            case .user(_, let text, let content, _, _, let steered):
                let body = userText(fallback: text, content: content)
                guard !body.isEmpty else { continue }
                if steered && !turns.isEmpty {
                    assistantParts.append("[User follow-up during turn]\n\(body)")
                } else {
                    closeCurrent()
                    turns.append(RenderedTurn(number: turns.count + 1, user: body, assistant: ""))
                }

            case .agent(_, let markdown, _, _, _):
                let trimmed = markdown.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    assistantParts.append(trimmed)
                }

            case .tool(let tool):
                let summary = summarizeTool(tool)
                if !summary.isEmpty {
                    assistantParts.append(summary)
                }

            case .compaction(_, _, let summary):
                let trimmed = summary.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    assistantParts.append("[Compacted earlier context: \(truncate(trimmed, max: 400))]")
                }

            case .git(let git):
                if !git.event.isEmpty {
                    assistantParts.append("[git: \(git.event)]")
                }

            case .artifact(let art):
                assistantParts.append("[artifact \"\(art.title)\": \(art.action)]")

            default:
                continue
            }
        }
        closeCurrent()
        return turns
    }

    private static func userText(fallback: String, content: [UserContent]) -> String {
        if !content.isEmpty {
            let joined = content.map { part -> String in
                switch part {
                case .text(let s):
                    return s
                case .ref(let ref):
                    switch ref {
                    case .attachment(let info):
                        return "[attached \(info.name)]"
                    case .link(let uri, let name):
                        return "[\(name)](\(uri))"
                    case .imageData, .imageBlob:
                        return "[image]"
                    case .audio(_, _, let name):
                        return name.map { "[audio \($0)]" } ?? "[audio]"
                    case .video(_, _, let name):
                        return name.map { "[video \($0)]" } ?? "[video]"
                    case .terminal(_, let name):
                        return "[terminal \(name)]"
                    case .page(_, let name):
                        return "[page \(name)]"
                    case .device(_, let name):
                        return "[device \(name)]"
                    case .unsupported(let label):
                        return "[\(label)]"
                    case .other(let kind):
                        return "[\(kind)]"
                    }
                }
            }.joined(separator: " ")
            let trimmed = joined.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return fallback.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func summarizeTool(_ tool: ToolEntryData) -> String {
        var details: [String] = []
        for item in tool.content {
            switch item {
            case .diff(let path, _, _):
                details.append("edited \(path)")
            case .digest(_, let path?, _, _, let added, let removed):
                if let added, let removed {
                    details.append("\(path) (+\(added)/-\(removed))")
                } else {
                    details.append(path)
                }
            case .markdown(let md):
                let trimmed = md.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty && details.isEmpty {
                    details.append(truncate(trimmed, max: maxToolResultChars))
                }
            default:
                break
            }
        }
        let header = "[tool: \(tool.title) (\(tool.status))]"
        if details.isEmpty {
            return header
        }
        return "\(header) \(details.prefix(3).joined(separator: "; "))"
    }

    private static func compactExcerpt(_ text: String, limit: Int) -> String {
        let singleLine = text
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        return truncate(singleLine, max: limit)
    }

    private static func truncate(_ text: String, max: Int) -> String {
        guard text.count > max, max > 4 else { return text }
        let idx = text.index(text.startIndex, offsetBy: max - 1)
        return String(text[..<idx]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    private static func escapeAttribute(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}

// MARK: - 5. Passage Comments & Long-Paste Rules

public struct DraftReplyComment: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let entryId: String?
    public let passage: String
    public var comment: String

    public init(id: String = UUID().uuidString, entryId: String? = nil, passage: String, comment: String) {
        self.id = id
        self.entryId = entryId
        self.passage = passage
        self.comment = comment
    }
}

public enum ComposerComments {
    public static let quoteLimit = 2000

    public static func quoteBlock(_ passage: String) -> String {
        var normalized = passage
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        while normalized.contains("\n\n\n") {
            normalized = normalized.replacingOccurrences(of: "\n\n\n", with: "\n\n")
        }
        normalized = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        if normalized.count > quoteLimit {
            let endIdx = normalized.index(normalized.startIndex, offsetBy: quoteLimit)
            normalized = String(normalized[..<endIdx]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
        }
        return normalized
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { line -> String in
                let s = String(line)
                if s.isEmpty { return ">" }
                let trimmedLeading = s.drop(while: { $0 == " " })
                let leadingSpaces = s.count - trimmedLeading.count
                if leadingSpaces <= 3 && trimmedLeading.hasPrefix(">") {
                    let prefix = String(repeating: " ", count: leadingSpaces)
                    return "> \(prefix)\\\(trimmedLeading)"
                }
                return "> \(s)"
            }
            .joined(separator: "\n")
    }

    public static func commentsMessage(comments: [DraftReplyComment], text: String) -> String {
        guard !comments.isEmpty else { return text }
        var parts = comments.map { item -> String in
            let quote = quoteBlock(item.passage)
            let body = item.comment.trimmingCharacters(in: .whitespacesAndNewlines)
            return body.isEmpty ? quote : "\(quote)\n\n\(body)"
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            parts.append(trimmed)
        }
        return parts.joined(separator: "\n\n")
    }
}

public enum ComposerAttachmentRules {
    public static let pastedTextThreshold = 10_000
    private static let previewLinesCount = 3
    private static let previewLineChars = 120

    public static func lineCount(_ text: String) -> Int {
        guard !text.isEmpty else { return 0 }
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let breaks = normalized.filter { $0 == "\n" }.count
        return normalized.hasSuffix("\n") ? breaks : breaks + 1
    }

    public static func textThumb(_ text: String) -> String {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized
            .split(separator: "\n", maxSplits: previewLinesCount, omittingEmptySubsequences: false)
            .prefix(previewLinesCount)
            .map { String($0.prefix(previewLineChars)) }
            .joined(separator: "\n")
        let encoded = lines.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? lines
        return "data:text/plain;charset=utf-8;lines=\(lineCount(text)),\(encoded)"
    }

    public static func readTextThumb(_ thumb: String?) -> (lines: [String], count: Int)? {
        guard let thumb, thumb.hasPrefix("data:text/plain;charset=utf-8;lines=") else { return nil }
        let rest = thumb.dropFirst("data:text/plain;charset=utf-8;lines=".count)
        guard let comma = rest.firstIndex(of: ","),
              let count = Int(rest[..<comma])
        else { return nil }
        let bodyRaw = String(rest[rest.index(after: comma)...])
        let decoded = bodyRaw.removingPercentEncoding ?? bodyRaw
        return (decoded.split(separator: "\n", omittingEmptySubsequences: false).map(String.init), count)
    }

    /// Spreadsheets copy both cell text (containing `\t` or `\n`) and an image snapshot; prefer text.
    public static func shouldPreferPlainTextOverImage(_ plainText: String?) -> Bool {
        guard let plainText else { return false }
        return plainText.contains("\t") || plainText.contains("\n")
    }
}

// MARK: - 5. Waiting Card Keyboard Resolution (mirrors waiting-card.ts)

public enum ComposerCardKey: Sendable, Equatable {
    case escape
    case enter
    case confirm
}

public enum ComposerWaitingCardAction: Sendable, Equatable {
    case respondPermission(requestId: String, optionId: String?)
    case answerMemory(entryId: String, decision: String)
    case answerSettingsChange(entryId: String, decision: String)
    case answerBrowserOrigin(entryId: String, decision: String)
    case answerControlAsk(entryId: String, outcome: String)
    case answerDeviceAccess(entryId: String, decision: String)
    case answerSurfaceAccess(entryId: String, decision: String)
    case answerComputerApp(entryId: String, decision: String)
    case declineComputerSetup(entryId: String)
    case answerProjectMcp(entryId: String, decision: String)
    case answerProjectHooks(entryId: String, decision: String)
}

public enum ComposerWaitingCard {
    /// Finds the first waiting card in `entries` and resolves what `key` does on it.
    public static func action(for key: ComposerCardKey, in entries: [ThreadEntry]) -> ComposerWaitingCardAction? {
        for entry in entries {
            switch entry {
            case .tool(let tool):
                guard let perm = tool.permission else { continue }
                if let questions = perm.questions, !questions.isEmpty {
                    // Unanswered question cards only cancel on Esc; Enter must not submit blank answers.
                    if key == .escape {
                        let reject = perm.options.first(where: { $0.kind.contains("reject") })?.id
                        return .respondPermission(requestId: perm.requestId, optionId: reject)
                    }
                    return nil
                }
                if key == .escape {
                    if let reject = perm.options.first(where: { $0.kind.contains("reject") }) {
                        return .respondPermission(requestId: perm.requestId, optionId: reject.id)
                    }
                    return nil
                }
                if let primary = perm.options.first(where: { $0.preferred == true })
                    ?? perm.options.first(where: { $0.kind == "allow_once" })
                    ?? perm.options.first(where: { !$0.kind.contains("reject") }) {
                    return .respondPermission(requestId: perm.requestId, optionId: primary.id)
                }
                return nil

            case .browserOrigin(let p) where p.decision == nil:
                return .answerBrowserOrigin(entryId: p.id, decision: key == .escape ? "deny" : "allow")

            case .deviceAccess(let p) where p.decision == nil:
                return .answerDeviceAccess(entryId: p.id, decision: key == .escape ? "deny" : "allow")

            case .surfaceAccess(let p) where p.decision == nil:
                return .answerSurfaceAccess(entryId: p.id, decision: key == .escape ? "deny" : "allow")

            case .computerApp(let p) where p.decision == nil:
                return .answerComputerApp(entryId: p.id, decision: key == .escape ? "deny" : "allow")

            case .computerSetup(let p) where p.outcome == nil:
                return key == .escape ? .declineComputerSetup(entryId: p.id) : nil

            case .controlAsk(let p) where p.outcome == nil:
                return .answerControlAsk(entryId: p.id, outcome: key == .escape ? "skip" : "done")

            case .settingsChange(let p) where p.asked && p.outcome == nil:
                return .answerSettingsChange(entryId: p.id, decision: key == .escape ? "keep" : "change")

            case .memory(let p) where p.awaitsAnswer:
                return .answerMemory(entryId: p.id, decision: key == .escape ? "skip" : "remember")

            case .projectMcp(let p) where p.awaitsAnswer:
                return .answerProjectMcp(entryId: p.id, decision: key == .escape ? "skip" : "use")

            case .projectHooks(let p) where p.decision == nil:
                return .answerProjectHooks(entryId: p.id, decision: key == .escape ? "skip" : "use")

            default:
                continue
            }
        }
        return nil
    }

    public static func hasWaitingCard(in entries: [ThreadEntry]) -> Bool {
        action(for: .escape, in: entries) != nil || action(for: .enter, in: entries) != nil
    }

    public static func awaitsQuestionAnswer(in entries: [ThreadEntry]) -> Bool {
        entries.contains { entry in
            if case .tool(let tool) = entry, let questions = tool.permission?.questions, !questions.isEmpty {
                return true
            }
            return false
        }
    }

    public static func endedOnRejection(in entries: [ThreadEntry]) -> Bool {
        guard let last = entries.last(where: { entry in
            switch entry {
            case .turnEnd, .tool: return true
            default: return false
            }
        }) else { return false }
        if case .turnEnd(_, let reason, _, _) = last {
            return reason == "rejected" || reason == "denied"
        }
        return false
    }
}
