import Foundation
import SartoProtocol

// MARK: - Commander Bots (Digital Twin / Fleet Proxy) State Actions

extension SartoState {
    /// The Commander Bot currently opened in the main workbench, when the active session is a Bot's main chat.
    public var selectedBot: BotView? {
        guard activeHostID == Self.localHostID,
              let summary = selectedSessionSummary,
              summary.bot?.role == .main,
              let botId = summary.bot?.botId else {
            return nil
        }
        return bots.first(where: { $0.id == botId })
    }

    /// Total number of pending human escalations across all Commander Bots.
    public var totalBotEscalationCount: Int {
        bots.reduce(0) { $0 + $1.pendingEscalationCount }
    }

    private var localBotsHostSession: SartoHostSession? {
        resolveHostSession(for: Self.localHostID)
    }

    public func refreshBots() async {
        guard let session = localBotsHostSession else { return }
        if let list = try? await session.listBots() {
            bots = list
        }
    }

    @discardableResult
    public func createBot(_ draft: BotDraft) async -> BotView? {
        guard let session = localBotsHostSession else { return nil }
        do {
            let created = try await session.createBot(draft)
            if !bots.contains(where: { $0.id == created.id }) {
                bots.append(created)
            }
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
            if let idx = bots.firstIndex(where: { $0.id == updated.id }) {
                bots[idx] = updated
            }
        } catch {
            statusMessage = error.localizedDescription
        }
    }

    public func deleteBot(id: String) async {
        guard let session = localBotsHostSession else { return }
        do {
            try await session.deleteBot(id: id)
            bots.removeAll(where: { $0.id == id })
        } catch {
            statusMessage = error.localizedDescription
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

    public func saveBotFile(id: String, file: String, content: String) async -> Bool {
        guard let session = localBotsHostSession else { return false }
        do {
            let updated = try await session.writeBotFile(id: id, file: file, content: content)
            if let idx = bots.firstIndex(where: { $0.id == updated.id }) {
                bots[idx] = updated
            }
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
        do {
            _ = try await session.watchSessionWithBot(
                botId: botId,
                hostId: wireHostId,
                sessionId: sessionId,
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

    /// Returns any active watch matching `(hostId, sessionId)` across all Commander Bots.
    public func activeWatch(hostId: String, sessionId: String) -> BotWatchTarget? {
        let normalizedHost: String? = (hostId == Self.localHostID) ? nil : hostId
        for bot in bots {
            if let match = bot.watches.first(where: { $0.hostId == normalizedHost && $0.sessionId == sessionId }) {
                return match
            }
        }
        return nil
    }
}
