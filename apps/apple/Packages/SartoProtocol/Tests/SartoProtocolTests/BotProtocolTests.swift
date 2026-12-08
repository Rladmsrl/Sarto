import Foundation
import Testing
@testable import SartoProtocol

@Suite("BotProtocolTests")
struct BotProtocolTests {
    @Test("Decodes bots.changed HostEvent envelope for singleton multi-session Bot")
    func decodesBotsChangedEvent() throws {
        let json = """
        {
          "type": "event",
          "event": {
            "type": "bots.changed",
            "bots": [
              {
                "id": "bot-abc123",
                "name": "Commander",
                "handle": "commander",
                "description": "Fleet proxy",
                "agentId": "codex",
                "model": "gpt-5.4",
                "effort": "high",
                "mode": "default",
                "paused": false,
                "activeSessionId": "sess-bot-2",
                "soulMarkdown": "# Commander",
                "workspacePath": "/tmp/bots/bot-abc123/workspace",
                "status": "watching",
                "watches": [
                  {
                    "id": "watch-1",
                    "botId": "bot-abc123",
                    "botSessionId": "sess-bot-2",
                    "hostId": null,
                    "hostName": "Mac-A",
                    "sessionId": "sess-a",
                    "sessionTitle": "Feature A",
                    "projectPath": "/Users/dev/sarto",
                    "agentId": "claude-code",
                    "status": "running",
                    "on": "turn_end",
                    "proxy": true,
                    "keepWarm": true,
                    "oneShot": true,
                    "note": "Wait then review",
                    "createdAt": 1000,
                    "updatedAt": 1001
                  }
                ],
                "escalations": [],
                "pendingEscalationCount": 0,
                "memoryCount": 3,
                "createdAt": 1000,
                "updatedAt": 1001
              }
            ]
          }
        }
        """
        let data = Data(json.utf8)
        let event = HostEvent.decode(fromEnvelopeData: data)
        guard case .botsChanged(let bots)? = event else {
            Issue.record("Expected .botsChanged event, got \(String(describing: event))")
            return
        }
        #expect(bots.count == 1)
        #expect(bots[0].id == "bot-abc123")
        #expect(bots[0].agentId == "codex")
        #expect(bots[0].model == "gpt-5.4")
        #expect(bots[0].effort == "high")
        #expect(bots[0].mode == "default")
        #expect(bots[0].activeSessionId == "sess-bot-2")
        #expect(bots[0].memoryCount == 3)
        #expect(bots[0].status == .watching)
        #expect(bots[0].watches.count == 1)
        #expect(bots[0].watches[0].botSessionId == "sess-bot-2")
        #expect(bots[0].watches[0].keepWarm == true)
    }

    @Test("Decodes SessionSummary with optional bot ownership ref")
    func decodesSessionSummaryBotRef() throws {
        let json = """
        {
          "id": "sess-1",
          "agentId": "claude-code",
          "projectPath": "/tmp/bots/bot-abc123/workspace",
          "status": "ready",
          "permissionCount": 0,
          "createdAt": 1,
          "updatedAt": 2,
          "bot": { "botId": "bot-abc123", "role": "main" }
        }
        """
        let summary = try JSONDecoder().decode(SessionSummary.self, from: Data(json.utf8))
        #expect(summary.bot == BotSessionRef(botId: "bot-abc123", role: .main))
    }
}
