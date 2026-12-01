import Foundation
import Testing
@testable import SartoProtocol

@Suite("ThreadReplica.apply in place and with rollback")
struct ThreadReplicaApplyTests {
    private func makeReplica() -> ThreadReplica {
        ThreadReplica(snapshot: SessionSnapshot(
            session: SessionView(id: "s", agentId: "claude-code", projectPath: "/p", status: .running),
            entries: [
                .user(id: "u1", text: "Hi", content: [.text("Hi")], at: nil, approval: false),
                .agent(id: "a1", markdown: "Hello", streaming: true, at: nil),
            ],
            seq: 10
        ))
    }

    @Test("A batch without a truncate gives the same thread as its patches one batch at a time")
    func inPlaceMatchesSequential() {
        let patches: [ThreadPatch] = [
            .entryAppendText(id: "a1", text: " there"),
            .entryUpdate(id: "a1", changes: ["streaming": .bool(false)]),
            .entryAdd(.turnEnd(id: "e1", stopReason: "end_turn", durationMs: 100)),
            .sessionUpdate(changes: ["status": .string("ready")]),
        ]

        var batched = makeReplica()
        let batchedApplied = batched.apply(PatchBatch(sessionId: "s", seq: 11, patches: patches))
        #expect(batchedApplied)

        var sequential = makeReplica()
        for (offset, patch) in patches.enumerated() {
            let applied = sequential.apply(PatchBatch(sessionId: "s", seq: 11 + offset, patches: [patch]))
            #expect(applied)
        }

        #expect(batched.order == sequential.order)
        #expect(batched.byId == sequential.byId)
        #expect(batched.session.status == .ready)
        #expect(batched.seq == 11)
        if case .agent(_, let markdown, let streaming, _, _)? = batched.byId["a1"] {
            #expect(markdown == "Hello there")
            #expect(!streaming)
        } else {
            Issue.record("Expected a1 to stay an agent entry")
        }
    }

    @Test("A batch whose truncate misses fails and leaves the thread exactly as it was")
    func failingTruncateRollsBack() {
        var replica = makeReplica()
        let before = replica
        let batch = PatchBatch(sessionId: "s", seq: 11, patches: [
            .entryAppendText(id: "a1", text: " lost"),
            .threadTruncate(id: "not-loaded"),
        ])
        let applied = replica.apply(batch)
        #expect(!applied)
        #expect(replica == before)
    }

    @Test("A truncate to an entry the same batch added still applies")
    func truncateOfEntryAddedInBatch() {
        var replica = makeReplica()
        let batch = PatchBatch(sessionId: "s", seq: 11, patches: [
            .entryAdd(.user(id: "u2", text: "Edit", content: [.text("Edit")], at: nil, approval: false)),
            .threadTruncate(id: "u2"),
        ])
        let applied = replica.apply(batch)
        #expect(applied)
        #expect(replica.order == ["u1", "a1"])
        #expect(replica.seq == 11)
    }
}
