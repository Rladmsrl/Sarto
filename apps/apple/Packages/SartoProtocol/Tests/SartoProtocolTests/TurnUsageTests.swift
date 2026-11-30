import Foundation
import Testing
@testable import SartoProtocol

private let usageJSON = """
{"models":[{"model":"claude-sonnet-4-5","input":1000,"output":500,"cacheRead":8000,"cacheWrite":1000,"costUsd":0.0123},\
{"model":"custom-model","input":200,"output":100,"reasoning":40,"cacheRead":0,"cacheWrite":0,"costUsd":null}],\
"costUsd":0.0123,"partialCost":true,"subscription":true,"pricesAsOf":"2026-11-25"}
"""

private func entry(_ json: String) throws -> ThreadEntry {
    try JSONDecoder().decode(ThreadEntry.self, from: Data(json.utf8))
}

private func turnUsage(_ entry: ThreadEntry) -> TurnUsage? {
    if case .turnEnd(_, _, _, let usage) = entry { return usage }
    return nil
}

@Suite("turn_end usage")
struct TurnUsageTests {
    @Test("decodes a turn's usage by model, with null and absent optional fields")
    func decodesUsage() throws {
        let decoded = try entry("{\"kind\":\"turn_end\",\"id\":\"e1\",\"stopReason\":\"end_turn\",\"durationMs\":10,\"usage\":\(usageJSON)}")
        let usage = try #require(turnUsage(decoded))
        #expect(usage.models.count == 2)
        #expect(usage.models[0] == TurnModelUsage(model: "claude-sonnet-4-5", input: 1000, output: 500, cacheRead: 8000, cacheWrite: 1000, costUsd: 0.0123))
        #expect(usage.models[1].reasoning == 40)
        #expect(usage.models[1].costUsd == nil)
        #expect(usage.costUsd == 0.0123)
        #expect(usage.partialCost)
        #expect(usage.subscription == true)
        #expect(usage.pricesAsOf == "2026-11-25")
        #expect(usage.totalTokens == 10_840)
        #expect(usage.models[0].cacheHitRate == 0.8)
    }

    @Test("a turn_end from an older daemon, or with malformed usage, decodes without usage")
    func toleratesMissingOrMalformedUsage() throws {
        let old = try entry("{\"kind\":\"turn_end\",\"id\":\"e1\",\"stopReason\":\"end_turn\",\"durationMs\":10}")
        #expect(old == .turnEnd(id: "e1", stopReason: "end_turn", durationMs: 10))
        for bad in [
            "{\"models\":[],\"costUsd\":null}",
            "{\"models\":[{\"model\":\"m\",\"input\":-1,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0,\"costUsd\":null}],\"costUsd\":null}",
            "{\"models\":[{\"model\":\"m\",\"input\":1e20,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0,\"costUsd\":null}],\"costUsd\":null}",
            "{\"models\":[{\"model\":\"m\",\"input\":1,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0,\"costUsd\":null}],\"costUsd\":-1}",
            "\"usage\"",
        ] {
            let decoded = try entry("{\"kind\":\"turn_end\",\"id\":\"e1\",\"stopReason\":\"end_turn\",\"durationMs\":10,\"usage\":\(bad)}")
            #expect(decoded == .turnEnd(id: "e1", stopReason: "end_turn", durationMs: 10))
        }
    }

    @Test("usage survives encoding, with a null cost kept as null")
    func roundTrips() throws {
        let decoded = try entry("{\"kind\":\"turn_end\",\"id\":\"e1\",\"stopReason\":\"end_turn\",\"durationMs\":10,\"usage\":\(usageJSON)}")
        let data = try JSONEncoder().encode(decoded)
        #expect(try JSONDecoder().decode(ThreadEntry.self, from: data) == decoded)
        let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        let models = try #require((object["usage"] as? [String: Any])?["models"] as? [[String: Any]])
        #expect(models[1]["costUsd"] is NSNull)
    }

    @Test("entry.update puts a priced turn's usage on its turn_end")
    func updateAddsUsage() throws {
        var replica = ThreadReplica(snapshot: SessionSnapshot(
            session: SessionView(id: "s1", agentId: "claude", projectPath: "/p", status: .ready),
            entries: [.turnEnd(id: "e1", stopReason: "end_turn", durationMs: 10)],
            seq: 1
        ))
        let batch = try JSONDecoder().decode(PatchBatch.self, from: Data(
            "{\"sessionId\":\"s1\",\"seq\":2,\"patches\":[{\"op\":\"entry.update\",\"id\":\"e1\",\"changes\":{\"usage\":\(usageJSON)}}]}".utf8
        ))
        let applied = replica.apply(batch)
        #expect(applied)
        let usage = try #require(replica.byId["e1"].flatMap(turnUsage))
        #expect(usage.costUsd == 0.0123)
        #expect(usage.models.count == 2)
    }
}
