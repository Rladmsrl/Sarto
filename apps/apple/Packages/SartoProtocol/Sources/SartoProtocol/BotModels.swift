import Foundation

// MARK: - Commander Bot (Digital Twin / Fleet Proxy) Protocol Models

public enum BotProxyPolicy: String, Codable, Sendable, Equatable, CaseIterable {
    case questionsOnly = "questions_only"
    case safeAuto = "safe_auto"
    case fullProxy = "full_proxy"
}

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
}

public struct BotView: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let handle: String
    public let description: String
    public let agentId: String
    public let model: String?
    public let effort: String?
    public let proxyPolicy: BotProxyPolicy
    public let paused: Bool
    public let mainSessionId: String?
    public let soulMarkdown: String
    public let memoryMarkdown: String
    public let workspacePath: String
    public let status: BotStatus
    public let watches: [BotWatchTarget]
    public let escalations: [BotEscalation]
    public let pendingEscalationCount: Int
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
        proxyPolicy: BotProxyPolicy = .safeAuto,
        paused: Bool = false,
        mainSessionId: String? = nil,
        soulMarkdown: String = "",
        memoryMarkdown: String = "",
        workspacePath: String = "",
        status: BotStatus = .idle,
        watches: [BotWatchTarget] = [],
        escalations: [BotEscalation] = [],
        pendingEscalationCount: Int = 0,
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
        self.proxyPolicy = proxyPolicy
        self.paused = paused
        self.mainSessionId = mainSessionId
        self.soulMarkdown = soulMarkdown
        self.memoryMarkdown = memoryMarkdown
        self.workspacePath = workspacePath
        self.status = status
        self.watches = watches
        self.escalations = escalations
        self.pendingEscalationCount = pendingEscalationCount
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct BotDraft: Sendable, Equatable {
    public let name: String
    public let handle: String?
    public let description: String?
    public let agentId: String
    public let model: String?
    public let effort: String?
    public let proxyPolicy: BotProxyPolicy
    public let soulMarkdown: String?

    public init(
        name: String,
        handle: String? = nil,
        description: String? = nil,
        agentId: String,
        model: String? = nil,
        effort: String? = nil,
        proxyPolicy: BotProxyPolicy = .safeAuto,
        soulMarkdown: String? = nil
    ) {
        self.name = name
        self.handle = handle
        self.description = description
        self.agentId = agentId
        self.model = model
        self.effort = effort
        self.proxyPolicy = proxyPolicy
        self.soulMarkdown = soulMarkdown
    }
}

public struct BotPatch: Sendable, Equatable {
    public var name: String?
    public var description: String?
    public var agentId: String?
    public var model: String??
    public var effort: String??
    public var proxyPolicy: BotProxyPolicy?
    public var paused: Bool?

    public init(
        name: String? = nil,
        description: String? = nil,
        agentId: String? = nil,
        model: String?? = nil,
        effort: String?? = nil,
        proxyPolicy: BotProxyPolicy? = nil,
        paused: Bool? = nil
    ) {
        self.name = name
        self.description = description
        self.agentId = agentId
        self.model = model
        self.effort = effort
        self.proxyPolicy = proxyPolicy
        self.paused = paused
    }
}

public struct BotFilesPayload: Codable, Sendable, Equatable {
    public let soul: String
    public let memory: String
}
