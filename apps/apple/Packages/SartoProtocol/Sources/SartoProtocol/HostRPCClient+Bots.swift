import Foundation

// MARK: - Commander Bot RPCs (src/shared/agent-host.ts HostContract)

extension SartoHostSession {
    public func listBots() async throws -> [BotView] {
        try await request("bots.list", as: [BotView].self)
    }

    public func createBot(_ draft: BotDraft) async throws -> BotView {
        var obj: [String: JSONValue] = [
            "name": .string(draft.name),
            "agentId": .string(draft.agentId),
        ]
        if let handle = draft.handle, !handle.isEmpty { obj["handle"] = .string(handle) }
        if let desc = draft.description { obj["description"] = .string(desc) }
        if let model = draft.model, !model.isEmpty { obj["model"] = .string(model) }
        if let effort = draft.effort, !effort.isEmpty { obj["effort"] = .string(effort) }
        if let mode = draft.mode, !mode.isEmpty { obj["mode"] = .string(mode) }
        if let soul = draft.soulMarkdown, !soul.isEmpty { obj["soulMarkdown"] = .string(soul) }
        return try await request("bots.create", params: .object(obj), as: BotView.self)
    }

    public func updateBot(id: String, patch: BotPatch) async throws -> BotView {
        var patchObj: [String: JSONValue] = [:]
        if let name = patch.name { patchObj["name"] = .string(name) }
        if let desc = patch.description { patchObj["description"] = .string(desc) }
        if let agentId = patch.agentId { patchObj["agentId"] = .string(agentId) }
        if let model = patch.model {
            patchObj["model"] = model.map { .string($0) } ?? .null
        }
        if let effort = patch.effort {
            patchObj["effort"] = effort.map { .string($0) } ?? .null
        }
        if let mode = patch.mode {
            patchObj["mode"] = mode.map { .string($0) } ?? .null
        }
        if let paused = patch.paused { patchObj["paused"] = .bool(paused) }
        return try await request(
            "bots.update",
            params: .object(["id": .string(id), "patch": .object(patchObj)]),
            as: BotView.self
        )
    }

    public func deleteBot(id: String) async throws {
        _ = try await request("bots.delete", params: .object(["id": .string(id)]))
    }

    public func openBotMain(id: String) async throws -> SessionSummary {
        try await request("bots.openMain", params: .object(["id": .string(id)]), as: SessionSummary.self)
    }

    public func newBotSession(id: String, title: String? = nil) async throws -> SessionSummary {
        var obj: [String: JSONValue] = ["id": .string(id)]
        if let title, !title.isEmpty { obj["title"] = .string(title) }
        return try await request("bots.newSession", params: .object(obj), as: SessionSummary.self)
    }

    public func setActiveBotSession(id: String, sessionId: String) async throws -> BotView {
        try await request(
            "bots.setActiveSession",
            params: .object(["id": .string(id), "sessionId": .string(sessionId)]),
            as: BotView.self
        )
    }

    public func readBotFiles(id: String) async throws -> BotFilesPayload {
        try await request("bots.readFiles", params: .object(["id": .string(id)]), as: BotFilesPayload.self)
    }

    public func writeBotFile(id: String, file: String, content: String) async throws -> BotView {
        try await request(
            "bots.writeFile",
            params: .object([
                "id": .string(id),
                "file": .string(file),
                "content": .string(content),
            ]),
            as: BotView.self
        )
    }

    public func watchSessionWithBot(
        botId: String,
        hostId: String? = nil,
        sessionId: String,
        botSessionId: String? = nil,
        on: BotWatchTrigger = .turnEnd,
        proxy: Bool = true,
        keepWarm: Bool = true,
        oneShot: Bool = false,
        note: String? = nil
    ) async throws -> BotWatchTarget {
        var obj: [String: JSONValue] = [
            "botId": .string(botId),
            "sessionId": .string(sessionId),
            "on": .string(on.rawValue),
            "proxy": .bool(proxy),
            "keepWarm": .bool(keepWarm),
            "oneShot": .bool(oneShot),
        ]
        if let hostId { obj["hostId"] = .string(hostId) }
        if let botSessionId, !botSessionId.isEmpty { obj["botSessionId"] = .string(botSessionId) }
        if let note, !note.isEmpty { obj["note"] = .string(note) }
        return try await request("bots.watchSession", params: .object(obj), as: BotWatchTarget.self)
    }

    public func unwatchSessionWithBot(botId: String, watchId: String) async throws {
        _ = try await request(
            "bots.unwatchSession",
            params: .object(["botId": .string(botId), "watchId": .string(watchId)])
        )
    }

    public func respondBotEscalation(
        botId: String,
        escalationId: String,
        optionId: String,
        note: String? = nil
    ) async throws {
        var answerObj: [String: JSONValue] = ["optionId": .string(optionId)]
        if let note, !note.isEmpty { answerObj["note"] = .string(note) }
        _ = try await request(
            "bots.respondEscalation",
            params: .object([
                "botId": .string(botId),
                "escalationId": .string(escalationId),
                "answer": .object(answerObj),
            ])
        )
    }

    public func respondBotEscalationQuestions(
        botId: String,
        escalationId: String,
        answers: [QuestionAnswer]
    ) async throws {
        let encoded = try JSONEncoder().encode(answers)
        let answerValue = try JSONDecoder().decode(JSONValue.self, from: encoded)
        _ = try await request(
            "bots.respondEscalation",
            params: .object([
                "botId": .string(botId),
                "escalationId": .string(escalationId),
                "answer": .object(["answers": answerValue]),
            ])
        )
    }
}
