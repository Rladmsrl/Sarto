import Foundation

// MARK: - Commander Bot (Singleton Digital Twin / Fleet Proxy) Protocol Models

public enum BotStatus: String, Codable, Sendable, Equatable {
    case needsYou = "needs_you"
    case running
    case watching
    case paused
    case idle
}

public enum BotSessionRole: String, Codable, Sendable, Equatable {
    case main
    case work
}

public struct BotSessionRef: Codable, Sendable, Equatable {
    public let botId: String
    public let role: BotSessionRole

    public init(botId: String, role: BotSessionRole) {
        self.botId = botId
        self.role = role
    }
}

public struct FromBot: Codable, Sendable, Equatable {
    public let botId: String
    public let botName: String
    public let reason: String?

    public init(botId: String, botName: String, reason: String? = nil) {
        self.botId = botId
        self.botName = botName
        self.reason = reason
    }
}

public enum BotWatchTrigger: String, Codable, Sendable, Equatable {
    case turnEnd = "turn_end"
    case settled
}

public struct BotWatchTarget: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let botId: String
    public let botSessionId: String?
    public let hostId: String?
    public let hostName: String
    public let sessionId: String
    public let sessionTitle: String?
    public let projectPath: String
    public let agentId: String
    public let status: SessionStatus
    public let on: BotWatchTrigger
    public let proxy: Bool
    public let keepWarm: Bool
    public let oneShot: Bool
    public let note: String?
    public let createdAt: Double
    public let updatedAt: Double

    public init(
        id: String,
        botId: String,
        botSessionId: String? = nil,
        hostId: String? = nil,
        hostName: String,
        sessionId: String,
        sessionTitle: String? = nil,
        projectPath: String,
        agentId: String,
        status: SessionStatus,
        on: BotWatchTrigger = .turnEnd,
        proxy: Bool = true,
        keepWarm: Bool = true,
        oneShot: Bool = false,
        note: String? = nil,
        createdAt: Double = 0,
        updatedAt: Double = 0
    ) {
        self.id = id
        self.botId = botId
        self.botSessionId = botSessionId
        self.hostId = hostId
        self.hostName = hostName
        self.sessionId = sessionId
        self.sessionTitle = sessionTitle
        self.projectPath = projectPath
        self.agentId = agentId
        self.status = status
        self.on = on
        self.proxy = proxy
        self.keepWarm = keepWarm
        self.oneShot = oneShot
        self.note = note
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, botId, botSessionId, hostId, hostName, sessionId, sessionTitle
        case projectPath, agentId, status, on, proxy, keepWarm, oneShot, note
        case createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        botSessionId = try c.decodeIfPresent(String.self, forKey: .botSessionId)
        hostId = try c.decodeIfPresent(String.self, forKey: .hostId)
        hostName = try c.decode(String.self, forKey: .hostName)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        sessionTitle = try c.decodeIfPresent(String.self, forKey: .sessionTitle)
        projectPath = try c.decode(String.self, forKey: .projectPath)
        agentId = try c.decode(String.self, forKey: .agentId)
        status = try c.decode(SessionStatus.self, forKey: .status)
        on = try c.decodeIfPresent(BotWatchTrigger.self, forKey: .on) ?? .turnEnd
        proxy = try c.decodeIfPresent(Bool.self, forKey: .proxy) ?? true
        keepWarm = try c.decodeIfPresent(Bool.self, forKey: .keepWarm) ?? true
        oneShot = try c.decodeIfPresent(Bool.self, forKey: .oneShot) ?? false
        note = try c.decodeIfPresent(String.self, forKey: .note)
        createdAt = try c.decodeIfPresent(Double.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Double.self, forKey: .updatedAt) ?? 0
    }
}

public enum BotPendingRequestKind: String, Codable, Sendable, Equatable {
    case permission
    case question
    case plan
    case form
}

public struct BotPendingRequestSnapshot: Codable, Sendable, Equatable {
    public let requestId: String
    public let hostId: String?
    public let hostName: String
    public let sessionId: String
    public let sessionTitle: String?
    public let toolEntryId: String
    public let toolKind: String
    public let toolTitle: String
    public let rawInput: String?
    public let risky: Bool
    public let kind: BotPendingRequestKind
    public let options: [PermissionOption]
    public let questions: [PendingQuestion]?
    public let plan: String?
    public let askedAt: Double

    public init(
        requestId: String,
        hostId: String? = nil,
        hostName: String,
        sessionId: String,
        sessionTitle: String? = nil,
        toolEntryId: String,
        toolKind: String,
        toolTitle: String,
        rawInput: String? = nil,
        risky: Bool = false,
        kind: BotPendingRequestKind = .permission,
        options: [PermissionOption] = [],
        questions: [PendingQuestion]? = nil,
        plan: String? = nil,
        askedAt: Double = 0
    ) {
        self.requestId = requestId
        self.hostId = hostId
        self.hostName = hostName
        self.sessionId = sessionId
        self.sessionTitle = sessionTitle
        self.toolEntryId = toolEntryId
        self.toolKind = toolKind
        self.toolTitle = toolTitle
        self.rawInput = rawInput
        self.risky = risky
        self.kind = kind
        self.options = options
        self.questions = questions
        self.plan = plan
        self.askedAt = askedAt
    }
}

public enum BotEscalationStatus: String, Codable, Sendable, Equatable {
    case pending
    case resolved
    case expired
}

public struct BotEscalation: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let botId: String
    public let botSessionId: String?
    public let hostId: String?
    public let hostName: String
    public let sessionId: String
    public let sessionTitle: String?
    public let requestId: String
    public let summary: String
    public let recommendation: String?
    public let request: BotPendingRequestSnapshot
    public let status: BotEscalationStatus
    public let createdAt: Double
    public let resolvedAt: Double?

    public init(
        id: String,
        botId: String,
        botSessionId: String? = nil,
        hostId: String? = nil,
        hostName: String,
        sessionId: String,
        sessionTitle: String? = nil,
        requestId: String,
        summary: String,
        recommendation: String? = nil,
        request: BotPendingRequestSnapshot,
        status: BotEscalationStatus = .pending,
        createdAt: Double = 0,
        resolvedAt: Double? = nil
    ) {
        self.id = id
        self.botId = botId
        self.botSessionId = botSessionId
        self.hostId = hostId
        self.hostName = hostName
        self.sessionId = sessionId
        self.sessionTitle = sessionTitle
        self.requestId = requestId
        self.summary = summary
        self.recommendation = recommendation
        self.request = request
        self.status = status
        self.createdAt = createdAt
        self.resolvedAt = resolvedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, botId, botSessionId, hostId, hostName, sessionId, sessionTitle
        case requestId, summary, recommendation, request, status, createdAt, resolvedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decode(String.self, forKey: .botId)
        botSessionId = try c.decodeIfPresent(String.self, forKey: .botSessionId)
        hostId = try c.decodeIfPresent(String.self, forKey: .hostId)
        hostName = try c.decode(String.self, forKey: .hostName)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        sessionTitle = try c.decodeIfPresent(String.self, forKey: .sessionTitle)
        requestId = try c.decode(String.self, forKey: .requestId)
        summary = try c.decode(String.self, forKey: .summary)
        recommendation = try c.decodeIfPresent(String.self, forKey: .recommendation)
        request = try c.decode(BotPendingRequestSnapshot.self, forKey: .request)
        status = try c.decodeIfPresent(BotEscalationStatus.self, forKey: .status) ?? .pending
        createdAt = try c.decodeIfPresent(Double.self, forKey: .createdAt) ?? 0
        resolvedAt = try c.decodeIfPresent(Double.self, forKey: .resolvedAt)
    }
}

public struct BotView: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let handle: String
    public let description: String
    public let agentId: String
    public let model: String?
    public let effort: String?
    public let mode: String?
    public let paused: Bool
    public let activeSessionId: String?
    public let soulMarkdown: String
    public let workspacePath: String
    public let status: BotStatus
    public let watches: [BotWatchTarget]
    public let escalations: [BotEscalation]
    public let pendingEscalationCount: Int
    public let memoryCount: Int
    public let createdAt: Double
    public let updatedAt: Double

    public init(
        id: String,
        name: String,
        handle: String,
        description: String = "",
        agentId: String,
        model: String? = nil,
        effort: String? = nil,
        mode: String? = nil,
        paused: Bool = false,
        activeSessionId: String? = nil,
        soulMarkdown: String = "",
        workspacePath: String = "",
        status: BotStatus = .idle,
        watches: [BotWatchTarget] = [],
        escalations: [BotEscalation] = [],
        pendingEscalationCount: Int = 0,
        memoryCount: Int = 0,
        createdAt: Double = 0,
        updatedAt: Double = 0
    ) {
        self.id = id
        self.name = name
        self.handle = handle
        self.description = description
        self.agentId = agentId
        self.model = model
        self.effort = effort
        self.mode = mode
        self.paused = paused
        self.activeSessionId = activeSessionId
        self.soulMarkdown = soulMarkdown
        self.workspacePath = workspacePath
        self.status = status
        self.watches = watches
        self.escalations = escalations
        self.pendingEscalationCount = pendingEscalationCount
        self.memoryCount = memoryCount
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case id, name, handle, description, agentId, model, effort, mode, paused
        case activeSessionId, mainSessionId
        case soulMarkdown, workspacePath, status, watches, escalations
        case pendingEscalationCount, memoryCount, createdAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        handle = try c.decode(String.self, forKey: .handle)
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        agentId = try c.decode(String.self, forKey: .agentId)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        effort = try c.decodeIfPresent(String.self, forKey: .effort)
        mode = try c.decodeIfPresent(String.self, forKey: .mode)
        paused = try c.decodeIfPresent(Bool.self, forKey: .paused) ?? false
        activeSessionId = try c.decodeIfPresent(String.self, forKey: .activeSessionId)
            ?? (try c.decodeIfPresent(String.self, forKey: .mainSessionId))
        soulMarkdown = try c.decodeIfPresent(String.self, forKey: .soulMarkdown) ?? ""
        workspacePath = try c.decodeIfPresent(String.self, forKey: .workspacePath) ?? ""
        status = try c.decodeIfPresent(BotStatus.self, forKey: .status) ?? .idle
        watches = try c.decodeIfPresent([BotWatchTarget].self, forKey: .watches) ?? []
        escalations = try c.decodeIfPresent([BotEscalation].self, forKey: .escalations) ?? []
        pendingEscalationCount = try c.decodeIfPresent(Int.self, forKey: .pendingEscalationCount) ?? 0
        memoryCount = try c.decodeIfPresent(Int.self, forKey: .memoryCount) ?? 0
        createdAt = try c.decodeIfPresent(Double.self, forKey: .createdAt) ?? 0
        updatedAt = try c.decodeIfPresent(Double.self, forKey: .updatedAt) ?? 0
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(handle, forKey: .handle)
        try c.encode(description, forKey: .description)
        try c.encode(agentId, forKey: .agentId)
        try c.encodeIfPresent(model, forKey: .model)
        try c.encodeIfPresent(effort, forKey: .effort)
        try c.encodeIfPresent(mode, forKey: .mode)
        try c.encode(paused, forKey: .paused)
        try c.encodeIfPresent(activeSessionId, forKey: .activeSessionId)
        try c.encode(soulMarkdown, forKey: .soulMarkdown)
        try c.encode(workspacePath, forKey: .workspacePath)
        try c.encode(status, forKey: .status)
        try c.encode(watches, forKey: .watches)
        try c.encode(escalations, forKey: .escalations)
        try c.encode(pendingEscalationCount, forKey: .pendingEscalationCount)
        try c.encode(memoryCount, forKey: .memoryCount)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
    }
}

public struct BotDraft: Sendable, Equatable {
    public let name: String
    public let handle: String?
    public let description: String?
    public let agentId: String
    public let model: String?
    public let effort: String?
    public let mode: String?
    public let soulMarkdown: String?

    public init(
        name: String,
        handle: String? = nil,
        description: String? = nil,
        agentId: String,
        model: String? = nil,
        effort: String? = nil,
        mode: String? = nil,
        soulMarkdown: String? = nil
    ) {
        self.name = name
        self.handle = handle
        self.description = description
        self.agentId = agentId
        self.model = model
        self.effort = effort
        self.mode = mode
        self.soulMarkdown = soulMarkdown
    }
}

public struct BotPatch: Sendable, Equatable {
    public var name: String?
    public var description: String?
    public var agentId: String?
    public var model: String??
    public var effort: String??
    public var mode: String??
    public var paused: Bool?

    public init(
        name: String? = nil,
        description: String? = nil,
        agentId: String? = nil,
        model: String?? = nil,
        effort: String?? = nil,
        mode: String?? = nil,
        paused: Bool? = nil
    ) {
        self.name = name
        self.description = description
        self.agentId = agentId
        self.model = model
        self.effort = effort
        self.mode = mode
        self.paused = paused
    }
}

public struct BotFilesPayload: Codable, Sendable, Equatable {
    public let soul: String
}
