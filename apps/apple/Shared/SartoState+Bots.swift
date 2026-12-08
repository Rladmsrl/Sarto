import Foundation
import SartoProtocol

// MARK: - Singleton Commander Bot (Multi-Session, Dual-Layer Memory, Autonomous Proxy) State Actions

extension SartoState {
    /// The single Commander Bot configured on this computer, if any.
    public var bot: BotView? {
        bots.first
    }

    /// Active (unarchived) conversations belonging to the Commander Bot, newest updated first.
    public var botSessions: [SessionSummary] {
        guard let bot else { return [] }
        let localSessions = sidebarHostSnapshot(Self.localHostID)?.sessions
            ?? (activeHostID == Self.localHostID ? sessions : [])
        return localSessions
            .filter { $0.bot?.botId == bot.id && $0.bot?.role == .main && $0.archivedAt == nil }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    /// The Commander Bot when the currently selected workbench session is one of its conversations.
    public var selectedBot: BotView? {
        guard activeHostID == Self.localHostID,
              let bot,
              let summary = selectedSessionSummary,
              summary.bot?.role == .main,
              summary.bot?.botId == bot.id else {
            return nil
        }
        return bot
    }

    /// Total number of pending human escalations for the Commander Bot.
    public var totalBotEscalationCount: Int {
        bot?.pendingEscalationCount ?? 0
    }

    private var localBotsHostSession: SartoHostSession? {
        resolveHostSession(for: Self.localHostID)
    }

    public func refreshBots() async {
        guard let session = localBotsHostSession else { return }
        if let list = try? await session.listBots() {
            bots = list
            if !list.isEmpty {
                await refreshBotMemories()
            } else {
                botMemories = []
                botMemoryProjects = []
            }
        }
    }

    public func refreshBotMemories() async {
        guard let session = localBotsHostSession else { return }
        if let overview = try? await session.memoryOverview() {
            botMemories = overview.bot
            botMemoryProjects = overview.projects
        } else if let entries = try? await session.memoryList(layer: "bot") {
            botMemories = entries
        }
    }

    public func loadProjectMemoriesForBot(projectPath: String) async -> [MemoryEntryInfo] {
        guard let session = localBotsHostSession else { return [] }
        return (try? await session.memoryList(layer: "project", project: projectPath)) ?? []
    }

    public func saveBotMemory(
        id: String?,
        title: String,
        description: String,
        body: String
    ) async -> String? {
        guard let session = localBotsHostSession else { return "Local host unavailable" }
        do {
            _ = try await session.memorySave(
                layer: "bot",
                project: nil,
                id: id,
                title: title,
                description: description,
                body: body
            )
            await refreshBotMemories()
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    public func removeBotMemory(id: String) async -> String? {
        guard let session = localBotsHostSession else { return "Local host unavailable" }
        do {
            try await session.memoryRemove(layer: "bot", project: nil, id: id)
            await refreshBotMemories()
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    @discardableResult
    public func createBot(_ draft: BotDraft) async -> BotView? {
        guard let session = localBotsHostSession else { return nil }
        do {
            let created = try await session.createBot(draft)
            bots = [created]
            await refreshBotMemories()
            return created
        } catch {
            statusMessage = error.localizedDescription
            return nil
        }
    }

    public func updateBot(id: String, patch: BotPatch) async {
        guard let session = localBotsHostSession else { return }
        do {
            let updated = try await session.updateBot(id: id, patch: patch)
            bots = [updated]
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    public func deleteBot(id: String) async {
        guard let session = localBotsHostSession else { return }
        do {
            try await session.deleteBot(id: id)
            bots = []
            botMemories = []
            botMemoryProjects = []
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    /// Creates a brand-new context-isolated conversation under the Commander Bot using its fixed model/effort/mode.
    @discardableResult
    public func newBotSession(title: String? = nil) async -> SessionSummary? {
        guard let bot else { return nil }
        if activeHostID != Self.localHostID {
            let switched = await switchActiveHost(to: Self.localHostID)
            guard switched else { return nil }
        }
        guard let session = localBotsHostSession else { return nil }
        do {
            let created = try await session.newBotSession(id: bot.id, title: title)
            if !sessions.contains(where: { $0.id == created.id }) {
                sessions.insert(created, at: 0)
            }
            await selectSession(created.id)
            await refreshBots()
            return created
        } catch {
            statusMessage = error.localizedDescription
            return nil
        }
    }

    /// Opens an existing Bot conversation and marks it as the active default for watch routing.
    public func openBotSession(_ sessionId: String) async {
        if activeHostID != Self.localHostID {
            let switched = await switchActiveHost(to: Self.localHostID)
            guard switched else { return }
        }
        await selectSession(sessionId)
        if let bot, let host = localBotsHostSession, bot.activeSessionId != sessionId {
            if let updated = try? await host.setActiveBotSession(id: bot.id, sessionId: sessionId) {
                bots = [updated]
            }
        }
    }

    public func openBot(_ bot: BotView) async {
        if activeHostID != Self.localHostID {
            let switched = await switchActiveHost(to: Self.localHostID)
            guard switched else { return }
        }
        guard let session = localBotsHostSession else { return }
        do {
            let mainSummary = try await session.openBotMain(id: bot.id)
            if !sessions.contains(where: { $0.id == mainSummary.id }) {
                sessions.insert(mainSummary, at: 0)
            }
            await selectSession(mainSummary.id)
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    public func saveBotSoul(id: String, content: String) async -> Bool {
        guard let session = localBotsHostSession else { return false }
        do {
            let updated = try await session.writeBotFile(id: id, file: "soul", content: content)
            bots = [updated]
            return true
        } catch {
            statusMessage = error.localizedDescription
            return false
        }
    }

    public func watchSessionWithBot(
        botId: String,
        hostId: String?,
        sessionId: String,
        proxy: Bool = true,
        keepWarm: Bool = true
    ) async {
        guard let session = localBotsHostSession else { return }
        let wireHostId = (hostId == Self.localHostID) ? nil : hostId
        let preferredBotSessionId = selectedBot != nil
            ? selectedSessionSummary?.id
            : bot?.activeSessionId
        do {
            _ = try await session.watchSessionWithBot(
                botId: botId,
                hostId: wireHostId,
                sessionId: sessionId,
                botSessionId: preferredBotSessionId,
                on: .turnEnd,
                proxy: proxy,
                keepWarm: keepWarm,
                oneShot: false
            )
            await refreshBots()
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    public func unwatchSessionWithBot(botId: String, watchId: String) async {
        guard let session = localBotsHostSession else { return }
        do {
            try await session.unwatchSessionWithBot(botId: botId, watchId: watchId)
            await refreshBots()
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    public func respondBotEscalation(
        botId: String,
        escalationId: String,
        optionId: String,
        note: String? = nil
    ) async {
        guard let session = localBotsHostSession else { return }
        do {
            try await session.respondBotEscalation(
                botId: botId,
                escalationId: escalationId,
                optionId: optionId,
                note: note
            )
            await refreshBots()
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    public func jumpToWatchedSession(_ watch: BotWatchTarget) async {
        let targetHost = watch.hostId ?? Self.localHostID
        if activeHostID != targetHost {
            let switched = await switchActiveHost(to: targetHost)
            guard switched else { return }
        }
        await selectSession(watch.sessionId)
    }

    /// Returns any active watch matching `(hostId, sessionId)` on the Commander Bot.
    public func activeWatch(hostId: String, sessionId: String) -> BotWatchTarget? {
        guard let bot else { return nil }
        let normalizedHost: String? = (hostId == Self.localHostID) ? nil : hostId
        return bot.watches.first(where: { $0.hostId == normalizedHost && $0.sessionId == sessionId })
    }
}
