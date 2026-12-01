import Foundation
import Testing
@testable import SartoProtocol

@Suite("Sarto E2EE Sync Keybag v2 & Mesh Crypto")
struct SyncKeybagCryptoTests {
    @Test("Recovery key generates valid Crockford Base32 with 12-bit checksum and unwraps SMK")
    func recoveryKeyRoundTrip() throws {
        let smk = SyncKeybagCrypto.randomBytes(count: 32)
        let recoveryKey = SyncKeybagCrypto.generateRecoveryKey()
        #expect(recoveryKey.split(separator: "-").count == 7)
        #expect(SyncKeybagCrypto.parseRecoveryKey(recoveryKey)?.count == 16)
        #expect(SyncKeybagCrypto.parseRecoveryKey("SARTO-\(recoveryKey.lowercased())")?.count == 16)

        // Flip one character to break checksum.
        var broken = Array(recoveryKey)
        broken[0] = broken[0] == "0" ? "1" : "0"
        #expect(SyncKeybagCrypto.parseRecoveryKey(String(broken)) == nil)

        let wrap = try SyncKeybagCrypto.wrapMasterKeyWithRecoveryKey(
            masterKey: smk,
            recoveryKey: recoveryKey,
            keyEpoch: 2,
            accountId: "usr_42"
        )
        let opened = try SyncKeybagCrypto.unwrapMasterKeyWithRecoveryKey(
            wrap: wrap,
            recoveryKey: recoveryKey,
            accountId: "usr_42"
        )
        #expect(opened == smk)

        #expect(throws: SyncKeybagError.self) {
            _ = try SyncKeybagCrypto.unwrapMasterKeyWithRecoveryKey(
                wrap: wrap,
                recoveryKey: recoveryKey,
                accountId: "usr_wrong"
            )
        }
    }

    @Test("Device key wrap + HMAC approval verifies only for trusted approvers")
    func deviceWrapAndApprovalRoundTrip() throws {
        let smk = SyncKeybagCrypto.randomBytes(count: 32)
        let approver = NoiseKeyPair()
        let iphone = NoiseKeyPair()
        let rogue = NoiseKeyPair()

        let approverPub = BaseEncoding.base64URLEncode(approver.publicKeyData)
        let iphonePub = BaseEncoding.base64URLEncode(iphone.publicKeyData)
        let roguePub = BaseEncoding.base64URLEncode(rogue.publicKeyData)

        let sealed = try SyncKeybagCrypto.sealMasterKeyForDevice(
            masterKey: smk,
            recipientPublicKeyBase64URL: iphonePub,
            keyEpoch: 1,
            deviceName: "iPhone Duo",
            accountId: "usr_1"
        )
        let approved = try SyncKeybagCrypto.approveWrap(sealed, approverKey: approver, accountId: "usr_1")

        #expect(SyncKeybagCrypto.verifyWrapApproval(
            approved,
            ownKey: iphone,
            trustedApproverPublicKeys: [approverPub],
            accountId: "usr_1"
        ))
        #expect(!SyncKeybagCrypto.verifyWrapApproval(
            approved,
            ownKey: iphone,
            trustedApproverPublicKeys: [roguePub],
            accountId: "usr_1"
        ))
        #expect(!SyncKeybagCrypto.verifyWrapApproval(
            approved,
            ownKey: iphone,
            trustedApproverPublicKeys: [approverPub],
            accountId: "usr_other"
        ))

        let opened = try SyncKeybagCrypto.openMasterKeyForDevice(
            wrap: approved,
            recipientKey: iphone,
            accountId: "usr_1"
        )
        #expect(opened == smk)
    }

    @Test("Approval commitment and 8-char Crockford code are deterministic")
    func approvalCodeAndCommitment() throws {
        let nonceA = BaseEncoding.base64URLEncode(Data(repeating: 0x11, count: 32))
        let nonceN = BaseEncoding.base64URLEncode(Data(repeating: 0x22, count: 32))
        let pubA = BaseEncoding.base64URLEncode(Data(repeating: 0x33, count: 32))
        let pubN = BaseEncoding.base64URLEncode(Data(repeating: 0x44, count: 32))

        let commit = SyncKeybagCrypto.approvalCommitment(devicePublicKey: pubN, deviceNonce: nonceN)
        #expect(commit.count == 43)

        let code1 = SyncKeybagCrypto.approvalCode(
            accountId: "usr_1",
            devicePublicKey: pubN,
            approverPublicKey: pubA,
            deviceNonce: nonceN,
            approverNonce: nonceA
        )
        let code2 = SyncKeybagCrypto.approvalCode(
            accountId: "usr_1",
            devicePublicKey: pubN,
            approverPublicKey: pubA,
            deviceNonce: nonceN,
            approverNonce: nonceA
        )
        #expect(code1 == code2)
        #expect(code1.count == 9)
        #expect(code1[code1.index(code1.startIndex, offsetBy: 4)] == "-")
    }

    @Test("Scope encryption binds scope/rev/epoch AAD and mergeTrustedDevice preserves existing mesh")
    func scopeEncryptionAndMeshMerge() throws {
        let smk = SyncKeybagCrypto.randomBytes(count: 32)
        let existingDoc: [String: JSONValue] = [
            "memories": .object([
                "items": .object(["m1": .object(["value": .string("keep"), "updatedAt": .number(10), "by": .string("mac")])]),
                "tombstones": .object([:]),
            ]),
            "trustedDevices": .object([
                "items": .object([
                    "other_dev": .object([
                        "value": .object(["id": .string("other_dev"), "syncDeviceId": .string("mac_sync")]),
                        "updatedAt": .number(10),
                        "by": .string("mac"),
                    ]),
                    "old_ios_key": .object([
                        "value": .object(["id": .string("old_ios_key"), "syncDeviceId": .string("ios_sync_1")]),
                        "updatedAt": .number(10),
                        "by": .string("ios"),
                    ]),
                ]),
                "tombstones": .object([:]),
            ]),
        ]

        let device = SyncTrustedWorkspaceDevice(
            id: "new_ios_key",
            publicKey: Data(repeating: 0xAB, count: 32).base64EncodedString(),
            name: "Zhengru 的iPhone",
            kind: "ios",
            platform: "iOS 27.3",
            model: "iPhone",
            syncDeviceId: "ios_sync_1"
        )
        let (merged, changed) = SyncMeshClient.mergeTrustedDevice(
            into: existingDoc,
            device: device,
            nowMs: 1000,
            by: "ios-node"
        )
        #expect(changed == true)
        #expect(merged["memories"] == existingDoc["memories"])
        let tdItems = merged["trustedDevices"]?.objectValue?["items"]?.objectValue ?? [:]
        #expect(tdItems["other_dev"] != nil)
        #expect(tdItems["new_ios_key"] != nil)
        #expect(tdItems["old_ios_key"] == nil)

        // Identical re-merge is a no-op unless forceRepublish is true, in which case updatedAt strictly advances.
        let (_, unchanged) = SyncMeshClient.mergeTrustedDevice(
            into: merged,
            device: device,
            nowMs: 1000,
            by: "ios-node"
        )
        #expect(unchanged == false)

        let (forced, forceChanged) = SyncMeshClient.mergeTrustedDevice(
            into: merged,
            device: device,
            nowMs: 1000,
            by: "ios-node",
            forceRepublish: true
        )
        #expect(forceChanged == true)
        let forcedUpdatedAt = forced["trustedDevices"]?.objectValue?["items"]?.objectValue?["new_ios_key"]?.objectValue?["updatedAt"]?.doubleValue
        #expect(forcedUpdatedAt == 1001)

        let payload = try JSONEncoder().encode(JSONValue.object(merged))
        let env = try SyncKeybagCrypto.sealScopeJSON(
            masterKey: smk,
            scope: "memory-and-mesh",
            rev: 5,
            payloadData: payload,
            keyEpoch: 1
        )
        let opened = try SyncKeybagCrypto.openScopeJSON(
            masterKey: smk,
            scope: "memory-and-mesh",
            rev: 5,
            envelope: env
        )
        #expect(opened == payload)

        #expect(throws: SyncKeybagError.self) {
            _ = try SyncKeybagCrypto.openScopeJSON(
                masterKey: smk,
                scope: "memory-and-mesh",
                rev: 6,
                envelope: env
            )
        }
    }

    @Test("Extracts active trustedHosts from decrypted memory-and-mesh scope and ignores tombstoned entries")
    func extractTrustedHostsRespectsTombstones() {
        let doc: [String: JSONValue] = [
            "trustedHosts": .object([
                "items": .object([
                    "h1": .object([
                        "value": .object([
                            "id": .string("h1"),
                            "name": .string("MacBook-Pro.local"),
                            "publicKey": .string("WrtXLXkpCg3IiDeKZEJTGFOmj4t4FQZizxQE0zVaM3s="),
                            "relayId": .string("xn4e2j74t3cjcvdpkvemknn4m4"),
                            "relayUrl": .string("https://sarto.1o.ink"),
                            "platform": .string("darwin"),
                            "syncDeviceId": .string("6ec5212df2275eabdc31478ed4665e8c"),
                        ]),
                        "updatedAt": .number(100),
                        "by": .string("n1"),
                    ]),
                    "h2": .object([
                        "value": .object([
                            "id": .string("h2"),
                            "name": .string("Removed-Mac.local"),
                            "publicKey": .string("rdfctRnAfVNVcLt/ZUQ+I1YT4NUMbAhIF5Mai6Bl0Gc="),
                            "relayId": .string("hyw2r7ojdmvsg4ozzzb26ugpuq"),
                            "platform": .string("darwin"),
                        ]),
                        "updatedAt": .number(100),
                        "by": .string("n1"),
                    ]),
                ]),
                "tombstones": .object([
                    "h2": .object(["deletedAt": .number(200), "by": .string("n1")]),
                ]),
            ]),
        ]

        let hosts = SyncMeshClient.extractTrustedHosts(from: doc)
        #expect(hosts.count == 1)
        #expect(hosts[0].id == "h1")
        #expect(hosts[0].relayId == "xn4e2j74t3cjcvdpkvemknn4m4")
        #expect(hosts[0].relayUrl == "https://sarto.1o.ink")
    }

    @Test("SyncVaultStore never silently overwrites corrupted or unreadable vault files")
    func syncVaultStorePreservesCorruptedAndUnreadableFiles() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sarto-sync-vault-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: dir.appendingPathComponent("sync-vault.json").path)
            try? FileManager.default.removeItem(at: dir)
        }

        let fileURL = dir.appendingPathComponent("sync-vault.json")
        let corrupted = Data("{truncated-json".utf8)
        try corrupted.write(to: fileURL)

        let store = SyncVaultStore(fileURL: fileURL)
        let loaded = store.loadOrCreateWithStatus()
        #expect(loaded.isPersisted == false)
        // Primary corrupted file must stay intact on disk.
        #expect(try Data(contentsOf: fileURL) == corrupted)
        // Attempting to save the ephemeral state must also be refused.
        #expect(store.save(loaded.state) == false)
        #expect(try Data(contentsOf: fileURL) == corrupted)

        // Unreadable existing file (chmod 000) must also never be clobbered.
        let unreadableURL = dir.appendingPathComponent("unreadable-vault.json")
        let secretBytes = Data("{\"syncPrivateKeyBase64URL\":\"keep\"}".utf8)
        try secretBytes.write(to: unreadableURL)
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: unreadableURL.path)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: unreadableURL.path)
        }

        let unreadableStore = SyncVaultStore(fileURL: unreadableURL)
        let unreadableLoaded = unreadableStore.loadOrCreateWithStatus()
        #expect(unreadableLoaded.isPersisted == false)
        #expect(unreadableStore.save(unreadableLoaded.state) == false)

        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: unreadableURL.path)
        #expect(try Data(contentsOf: unreadableURL) == secretBytes)
    }

    @Test("SyncVaultStore writes .bak before atomic replace and recovers from .bak when primary is corrupted or missing")
    func syncVaultStoreBackupAndRecovery() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sarto-sync-vault-bak-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let fileURL = dir.appendingPathComponent("sync-vault.json")
        let store = SyncVaultStore(fileURL: fileURL)

        let initial = store.loadOrCreateWithStatus()
        #expect(initial.isPersisted == true)

        // Updating with SMK should keep previous known-good state in `.bak`.
        var updated = initial.state
        updated.accountId = "acct_1"
        updated.masterKeyBase64URL = BaseEncoding.base64URLEncode(SyncKeybagCrypto.randomBytes(count: 32))
        updated.keyEpoch = 2
        #expect(store.save(updated) == true)
        #expect(FileManager.default.fileExists(atPath: store.backupFileURL.path))

        // Foreign sync key must never overwrite the stored device's vault.
        let foreignKey = NoiseKeyPair()
        let foreign = SyncVaultLocalState(
            syncPrivateKeyBase64URL: BaseEncoding.base64URLEncode(foreignKey.privateKeyData),
            nodeId: "ios-foreign"
        )
        #expect(store.save(foreign) == false)

        // Corrupt primary and verify recovery falls back to `.bak` without clobbering primary.
        let corruptPrimary = Data("not-valid-json".utf8)
        try corruptPrimary.write(to: fileURL)
        let recovered = store.loadOrCreateWithStatus()
        #expect(recovered.isPersisted == true)
        #expect(recovered.state.syncPrivateKeyBase64URL == initial.state.syncPrivateKeyBase64URL)
        #expect(try Data(contentsOf: fileURL) == corruptPrimary)

        // Remove primary and verify `.bak` restores primary cleanly.
        try FileManager.default.removeItem(at: fileURL)
        let restored = store.loadOrCreateWithStatus()
        #expect(restored.isPersisted == true)
        #expect(restored.state.syncPrivateKeyBase64URL == initial.state.syncPrivateKeyBase64URL)
        #expect(FileManager.default.fileExists(atPath: fileURL.path))
    }

    @Test("SyncVaultPersistence serializes concurrent writes and updates")
    func syncVaultPersistenceSerializesWrites() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sarto-sync-vault-actor-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = SyncVaultStore(fileURL: dir.appendingPathComponent("sync-vault.json"))
        let persistence = SyncVaultPersistence(store: store)

        let base = await persistence.loadOrCreate()
        let smk = BaseEncoding.base64URLEncode(SyncKeybagCrypto.randomBytes(count: 32))

        var v1 = base
        v1.accountId = "acct_serial"
        v1.masterKeyBase64URL = smk
        v1.keyEpoch = 3
        let saved1 = await persistence.save(v1)
        #expect(saved1 == true)

        let cleared = await persistence.update { state in
            state.masterKeyBase64URL = nil
            state.keyEpoch = nil
            state.confirmedApprover = nil
        }
        #expect(cleared.saved == true)
        #expect(cleared.state.syncPrivateKeyBase64URL == base.syncPrivateKeyBase64URL)
        #expect(cleared.state.masterKeyBase64URL == nil)
        #expect(cleared.state.keyEpoch == nil)

        let reloaded = store.loadOrCreate()
        #expect(reloaded.syncPrivateKeyBase64URL == base.syncPrivateKeyBase64URL)
        #expect(reloaded.accountId == "acct_serial")
        #expect(reloaded.masterKeyBase64URL == nil)
        #expect(reloaded.keyEpoch == nil)
    }
}
