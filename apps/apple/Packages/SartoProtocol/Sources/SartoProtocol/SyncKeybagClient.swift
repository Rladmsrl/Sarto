import CryptoKit
import Foundation

// MARK: - Wire Models (packages/sarto-wire/src/sync.ts & src/shared/sync/protocol.ts)

public struct SyncEncryptedEnvelope: Codable, Sendable, Equatable {
    public let v: Int
    public let alg: String
    public let iv: String
    public let ciphertext: String
    public let keyEpoch: Int?
    public let encoding: String?

    public init(
        v: Int = 1,
        alg: String = "AES-256-GCM",
        iv: String,
        ciphertext: String,
        keyEpoch: Int? = nil,
        encoding: String? = nil
    ) {
        self.v = v
        self.alg = alg
        self.iv = iv
        self.ciphertext = ciphertext
        self.keyEpoch = keyEpoch
        self.encoding = encoding
    }
}

public struct SyncWrapApprovalPayload: Codable, Sendable, Equatable {
    public let approverDeviceId: String
    public let approverPublicKey: String
    public let mac: String

    public init(approverDeviceId: String, approverPublicKey: String, mac: String) {
        self.approverDeviceId = approverDeviceId
        self.approverPublicKey = approverPublicKey
        self.mac = mac
    }
}

public struct SyncDeviceKeyWrapPayload: Codable, Sendable, Equatable {
    public let deviceId: String
    public let devicePublicKey: String
    public let ephemeralPublicKey: String
    public let iv: String
    public let wrappedKey: String
    public let keyEpoch: Int
    public let deviceName: String?
    public let oauthDeviceId: String?
    public let addedAt: Double
    public var approval: SyncWrapApprovalPayload?

    public init(
        deviceId: String,
        devicePublicKey: String,
        ephemeralPublicKey: String,
        iv: String,
        wrappedKey: String,
        keyEpoch: Int,
        deviceName: String? = nil,
        oauthDeviceId: String? = nil,
        addedAt: Double,
        approval: SyncWrapApprovalPayload? = nil
    ) {
        self.deviceId = deviceId
        self.devicePublicKey = devicePublicKey
        self.ephemeralPublicKey = ephemeralPublicKey
        self.iv = iv
        self.wrappedKey = wrappedKey
        self.keyEpoch = keyEpoch
        self.deviceName = deviceName
        self.oauthDeviceId = oauthDeviceId
        self.addedAt = addedAt
        self.approval = approval
    }
}

public struct SyncRecoveryKeyWrapPayload: Codable, Sendable, Equatable {
    public let kdf: String
    public let salt: String
    public let iv: String
    public let wrappedKey: String
    public let keyEpoch: Int
    public let createdAt: Double

    public init(
        kdf: String = "HKDF-SHA256",
        salt: String,
        iv: String,
        wrappedKey: String,
        keyEpoch: Int,
        createdAt: Double
    ) {
        self.kdf = kdf
        self.salt = salt
        self.iv = iv
        self.wrappedKey = wrappedKey
        self.keyEpoch = keyEpoch
        self.createdAt = createdAt
    }
}

public struct SyncKeybagV2Payload: Codable, Sendable, Equatable {
    public let v: Int
    public let keyEpoch: Int
    public let authVerifier: String?
    public let recovery: SyncRecoveryKeyWrapPayload
    public let devices: [SyncDeviceKeyWrapPayload]

    public init(
        v: Int = 2,
        keyEpoch: Int,
        authVerifier: String? = nil,
        recovery: SyncRecoveryKeyWrapPayload,
        devices: [SyncDeviceKeyWrapPayload]
    ) {
        self.v = v
        self.keyEpoch = keyEpoch
        self.authVerifier = authVerifier
        self.recovery = recovery
        self.devices = devices
    }
}

public struct SyncApprovalAnswerPayload: Codable, Sendable, Equatable {
    public let approverDeviceId: String
    public let approverPublicKey: String
    public let approverName: String?
    public let nonce: String
    public let answeredAt: Double

    public init(
        approverDeviceId: String,
        approverPublicKey: String,
        approverName: String? = nil,
        nonce: String,
        answeredAt: Double
    ) {
        self.approverDeviceId = approverDeviceId
        self.approverPublicKey = approverPublicKey
        self.approverName = approverName
        self.nonce = nonce
        self.answeredAt = answeredAt
    }
}

public struct SyncApprovalRequestPayload: Codable, Sendable, Equatable {
    public let deviceId: String
    public let devicePublicKey: String
    public let deviceName: String
    public let platform: String
    public let oauthDeviceId: String?
    public let createdAt: Double
    public let expiresAt: Double
    public let commitment: String?
    public let answer: SyncApprovalAnswerPayload?
    public let reveal: String?
    public let targetApproverDeviceId: String?

    public init(
        deviceId: String,
        devicePublicKey: String,
        deviceName: String,
        platform: String,
        oauthDeviceId: String? = nil,
        createdAt: Double,
        expiresAt: Double,
        commitment: String? = nil,
        answer: SyncApprovalAnswerPayload? = nil,
        reveal: String? = nil,
        targetApproverDeviceId: String? = nil
    ) {
        self.deviceId = deviceId
        self.devicePublicKey = devicePublicKey
        self.deviceName = deviceName
        self.platform = platform
        self.oauthDeviceId = oauthDeviceId
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.commitment = commitment
        self.answer = answer
        self.reveal = reveal
        self.targetApproverDeviceId = targetApproverDeviceId
    }
}

public struct SyncScopeMetaPayload: Codable, Sendable, Equatable {
    public let rev: Int
    public let updatedAt: Double
    public let updatedBy: String
    public let sha256: String
}

public struct SyncManifestPayload: Codable, Sendable, Equatable {
    public let workspaceId: String
    public let keybag: SyncKeybagV2Payload?
    public let scopes: [String: SyncScopeMetaPayload]
    public let pendingApprovals: [SyncApprovalRequestPayload]?

    private enum CodingKeys: String, CodingKey {
        case workspaceId, keybag, scopes, pendingApprovals
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.workspaceId = (try? c.decode(String.self, forKey: .workspaceId)) ?? ""
        // Keybag can be v1 or v2 or null; only decode v2 cleanly.
        if let kb = try? c.decodeIfPresent(SyncKeybagV2Payload.self, forKey: .keybag), kb.v == 2 {
            self.keybag = kb
        } else {
            self.keybag = nil
        }
        self.scopes = (try? c.decode([String: SyncScopeMetaPayload].self, forKey: .scopes)) ?? [:]
        self.pendingApprovals = try? c.decodeIfPresent([SyncApprovalRequestPayload].self, forKey: .pendingApprovals)
    }

    public init(
        workspaceId: String,
        keybag: SyncKeybagV2Payload?,
        scopes: [String: SyncScopeMetaPayload] = [:],
        pendingApprovals: [SyncApprovalRequestPayload]? = nil
    ) {
        self.workspaceId = workspaceId
        self.keybag = keybag
        self.scopes = scopes
        self.pendingApprovals = pendingApprovals
    }
}

public struct SyncScopeRecordPayload: Codable, Sendable, Equatable {
    public let scope: String
    public let rev: Int
    public let updatedAt: Double
    public let updatedBy: String
    public let envelope: SyncEncryptedEnvelope
}

public struct SyncTrustedWorkspaceDevice: Codable, Sendable, Equatable {
    public let id: String
    public let publicKey: String
    public let name: String
    public let kind: String
    public let platform: String
    public let model: String?
    public let syncDeviceId: String?

    public init(
        id: String,
        publicKey: String,
        name: String,
        kind: String,
        platform: String,
        model: String? = nil,
        syncDeviceId: String? = nil
    ) {
        self.id = id
        self.publicKey = publicKey
        self.name = name
        self.kind = kind
        self.platform = platform
        self.model = model
        self.syncDeviceId = syncDeviceId
    }
}

public struct SyncTrustedWorkspaceHost: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let publicKey: String
    public let relayId: String
    public let relayUrl: String?
    public let platform: String
    public let syncDeviceId: String?

    public init(
        id: String,
        name: String,
        publicKey: String,
        relayId: String,
        relayUrl: String? = nil,
        platform: String = "darwin",
        syncDeviceId: String? = nil
    ) {
        self.id = id
        self.name = name
        self.publicKey = publicKey
        self.relayId = relayId
        self.relayUrl = relayUrl
        self.platform = platform
        self.syncDeviceId = syncDeviceId
    }
}

// MARK: - Zero-Knowledge E2EE Crypto Primitives (src/shared/sync/crypto.ts)

public enum SyncKeybagError: Error, LocalizedError, Sendable, Equatable {
    case invalidKeyLength
    case invalidRecoveryKey
    case invalidWrapEncoding
    case wrapDeviceMismatch
    case wrapApprovalInvalid
    case decryptFailed
    case invalidEnvelope
    case serverError(status: Int, message: String)
    case conflictExhausted

    public var errorDescription: String? {
        switch self {
        case .invalidKeyLength: return "Invalid cryptographic key length"
        case .invalidRecoveryKey: return "Invalid Sarto recovery key"
        case .invalidWrapEncoding: return "Malformed sync key wrap"
        case .wrapDeviceMismatch: return "Sync key wrap does not match this device"
        case .wrapApprovalInvalid: return "Sync key wrap approval signature could not be verified"
        case .decryptFailed: return "Could not decrypt encrypted sync payload"
        case .invalidEnvelope: return "Invalid encrypted sync envelope"
        case .serverError(let status, let message): return "Sync server error (\(status)): \(message)"
        case .conflictExhausted: return "Sync write conflict persisted after retries"
        }
    }
}

public enum SyncKeybagCrypto {
    private static let keyBytes = 32
    private static let ivBytes = 12
    private static let saltBytes = 16
    private static let recoveryKeyBytes = 16
    private static let tagBytes = 16
    private static let crockford = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    private static let crockfordIndex: [Character: Int] = {
        var map: [Character: Int] = [:]
        for (idx, ch) in crockford.enumerated() {
            map[ch] = idx
        }
        return map
    }()

    /// Derives the 32-hex device ID (`SHA-256(publicKey)[0..16]`) matching `syncDeviceIdFromPublicKey` and `deviceId`.
    public static func deviceId(fromPublicKey publicKey: Data) throws -> String {
        guard publicKey.count == keyBytes else { throw SyncKeybagError.invalidKeyLength }
        let digest = Data(SHA256.hash(data: publicKey))
        return BaseEncoding.hexEncode(digest.prefix(16))
    }

    public static func randomBytes(count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        if status != errSecSuccess {
            for idx in bytes.indices {
                bytes[idx] = UInt8.random(in: 0...255)
            }
        }
        return Data(bytes)
    }

    /// Commitment posted with `POST /v1/sync/approvals` (PROTOCOL.md section 4.1).
    public static func approvalCommitment(devicePublicKey: String, deviceNonce: String) -> String {
        let input = Data("sarto-approval-v2/commit\n\(devicePublicKey)\n\(deviceNonce)".utf8)
        return BaseEncoding.base64URLEncode(Data(SHA256.hash(data: input)))
    }

    /// 8-character Crockford Base32 verification code (`XXXX-XXXX`) shown on both devices.
    public static func approvalCode(
        accountId: String,
        devicePublicKey: String,
        approverPublicKey: String,
        deviceNonce: String,
        approverNonce: String
    ) -> String {
        let text = [
            "sarto-approval-v2/code",
            accountId,
            devicePublicKey,
            approverPublicKey,
            deviceNonce,
            approverNonce,
        ].joined(separator: "\n")
        let digest = Data(SHA256.hash(data: Data(text.utf8)))
        return shortCode(digest)
    }

    private static func shortCode(_ digest: Data) -> String {
        var bits = 0
        var bitCount = 0
        var chars: [Character] = []
        chars.reserveCapacity(8)
        for idx in 0..<5 {
            bits = (bits << 8) | Int(digest[digest.startIndex + idx])
            bitCount += 8
            while bitCount >= 5 {
                bitCount -= 5
                chars.append(crockford[(bits >> bitCount) & 31])
            }
        }
        return "\(String(chars.prefix(4)))-\(String(chars.dropFirst(4).prefix(4)))"
    }

    private static func hkdfSHA256(ikm: Data, salt: Data, info: String, length: Int = 32) -> Data {
        let key = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: ikm),
            salt: salt,
            info: Data(info.utf8),
            outputByteCount: length
        )
        return key.withUnsafeBytes { Data($0) }
    }

    private static func aesGCMEncrypt(key: Data, iv: Data, plaintext: Data, aad: Data) throws -> Data {
        let symKey = SymmetricKey(data: key)
        let nonce = try AES.GCM.Nonce(data: iv)
        let sealed = try AES.GCM.seal(plaintext, using: symKey, nonce: nonce, authenticating: aad)
        var combined = Data(capacity: sealed.ciphertext.count + sealed.tag.count)
        combined.append(sealed.ciphertext)
        combined.append(sealed.tag)
        return combined
    }

    private static func aesGCMDecrypt(key: Data, iv: Data, ciphertextAndTag: Data, aad: Data) throws -> Data {
        guard ciphertextAndTag.count >= tagBytes else { throw SyncKeybagError.decryptFailed }
        let symKey = SymmetricKey(data: key)
        let nonce = try AES.GCM.Nonce(data: iv)
        let ct = ciphertextAndTag.prefix(ciphertextAndTag.count - tagBytes)
        let tag = ciphertextAndTag.suffix(tagBytes)
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: ct, tag: tag)
        do {
            return try AES.GCM.open(box, using: symKey, authenticating: aad)
        } catch {
            throw SyncKeybagError.decryptFailed
        }
    }

    private static func recoveryChecksum12(_ raw: Data) -> Int {
        var input = Data("sarto-recovery-check-v1:".utf8)
        input.append(raw)
        let digest = Data(SHA256.hash(data: input))
        return ((Int(digest[0]) << 4) | (Int(digest[1]) >> 4)) & 0xfff
    }

    /// Generates a 128-bit recovery key formatted as 7 groups of 4 Crockford Base32 characters.
    public static func generateRecoveryKey() -> String {
        let raw = randomBytes(count: recoveryKeyBytes)
        let check = recoveryChecksum12(raw)
        var bitBuffer = 0
        var bitCount = 0
        var chars: [Character] = []
        chars.reserveCapacity(28)
        for byte in raw {
            bitBuffer = (bitBuffer << 8) | Int(byte)
            bitCount += 8
            while bitCount >= 5 {
                bitCount -= 5
                chars.append(crockford[(bitBuffer >> bitCount) & 31])
            }
        }
        bitBuffer = (bitBuffer << 12) | check
        bitCount += 12
        while bitCount >= 5 {
            bitCount -= 5
            chars.append(crockford[(bitBuffer >> bitCount) & 31])
        }
        return stride(from: 0, to: 28, by: 4)
            .map { String(chars[$0..<($0 + 4)]) }
            .joined(separator: "-")
    }

    /// Parses and checksum-verifies a recovery key string; returns the 16 raw bytes or `nil`.
    public static func parseRecoveryKey(_ input: String) -> Data? {
        var stripped = input.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if stripped.hasPrefix("SARTO-") {
            stripped.removeFirst(6)
        }
        stripped = stripped
            .replacingOccurrences(of: "-", with: "")
            .components(separatedBy: .whitespacesAndNewlines)
            .joined()
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "I", with: "1")
            .replacingOccurrences(of: "L", with: "1")
        guard stripped.count == 28 else { return nil }
        var raw = Data(capacity: recoveryKeyBytes)
        var bitBuffer = 0
        var bitCount = 0
        for ch in stripped {
            guard let val = crockfordIndex[ch] else { return nil }
            bitBuffer = (bitBuffer << 5) | val
            bitCount += 5
            while bitCount >= 8 && raw.count < recoveryKeyBytes {
                bitCount -= 8
                raw.append(UInt8((bitBuffer >> bitCount) & 0xff))
            }
        }
        guard raw.count == recoveryKeyBytes, bitCount == 12 else { return nil }
        let providedCheck = bitBuffer & 0xfff
        let expectedCheck = recoveryChecksum12(raw)
        return providedCheck == expectedCheck ? raw : nil
    }

    /// Derives the irreversible SMK possession proof token (`deriveKeybagAuthToken`).
    public static func deriveKeybagAuthToken(masterKey: Data, accountId: String) throws -> String {
        guard masterKey.count == keyBytes else { throw SyncKeybagError.invalidKeyLength }
        let raw = hkdfSHA256(
            ikm: masterKey,
            salt: Data("sarto-keybag-v2-auth-salt".utf8),
            info: "sarto-keybag-v2/auth/\(accountId)"
        )
        return BaseEncoding.base64URLEncode(raw)
    }

    public static func wrapMasterKeyWithRecoveryKey(
        masterKey: Data,
        recoveryKey: String,
        keyEpoch: Int = 1,
        createdAt: Double = Date().timeIntervalSince1970 * 1000.0,
        accountId: String? = nil
    ) throws -> SyncRecoveryKeyWrapPayload {
        guard masterKey.count == keyBytes else { throw SyncKeybagError.invalidKeyLength }
        guard let rawRecovery = parseRecoveryKey(recoveryKey) else {
            throw SyncKeybagError.invalidRecoveryKey
        }
        let salt = randomBytes(count: saltBytes)
        let iv = randomBytes(count: ivBytes)
        let kek = hkdfSHA256(ikm: rawRecovery, salt: salt, info: "sarto-keybag-v2/recovery")
        let aadStr = accountId.map { "sarto-keybag-v2:recovery:\(keyEpoch):\($0)" }
            ?? "sarto-keybag-v2:recovery:\(keyEpoch)"
        let wrapped = try aesGCMEncrypt(key: kek, iv: iv, plaintext: masterKey, aad: Data(aadStr.utf8))
        return SyncRecoveryKeyWrapPayload(
            kdf: "HKDF-SHA256",
            salt: BaseEncoding.base64URLEncode(salt),
            iv: BaseEncoding.base64URLEncode(iv),
            wrappedKey: BaseEncoding.base64URLEncode(wrapped),
            keyEpoch: keyEpoch,
            createdAt: createdAt
        )
    }

    public static func unwrapMasterKeyWithRecoveryKey(
        wrap: SyncRecoveryKeyWrapPayload,
        recoveryKey: String,
        accountId: String? = nil
    ) throws -> Data {
        guard let rawRecovery = parseRecoveryKey(recoveryKey) else {
            throw SyncKeybagError.invalidRecoveryKey
        }
        guard let salt = BaseEncoding.base64URLDecode(wrap.salt),
              let iv = BaseEncoding.base64URLDecode(wrap.iv),
              iv.count == ivBytes,
              let wrapped = BaseEncoding.base64URLDecode(wrap.wrappedKey)
        else {
            throw SyncKeybagError.invalidWrapEncoding
        }
        let kek = hkdfSHA256(ikm: rawRecovery, salt: salt, info: "sarto-keybag-v2/recovery")
        let aadStr = accountId.map { "sarto-keybag-v2:recovery:\(wrap.keyEpoch):\($0)" }
            ?? "sarto-keybag-v2:recovery:\(wrap.keyEpoch)"
        let raw = try aesGCMDecrypt(key: kek, iv: iv, ciphertextAndTag: wrapped, aad: Data(aadStr.utf8))
        guard raw.count == keyBytes else { throw SyncKeybagError.decryptFailed }
        return raw
    }

    /// Seals the 32-byte SMK to a device's X25519 sync public key.
    public static func sealMasterKeyForDevice(
        masterKey: Data,
        recipientPublicKeyBase64URL: String,
        keyEpoch: Int = 1,
        deviceName: String? = nil,
        oauthDeviceId: String? = nil,
        accountId: String? = nil,
        addedAt: Double = Date().timeIntervalSince1970 * 1000.0
    ) throws -> SyncDeviceKeyWrapPayload {
        guard masterKey.count == keyBytes else { throw SyncKeybagError.invalidKeyLength }
        guard let recipientPub = BaseEncoding.base64URLDecode(recipientPublicKeyBase64URL),
              recipientPub.count == keyBytes
        else {
            throw SyncKeybagError.invalidKeyLength
        }
        let devId = try deviceId(fromPublicKey: recipientPub)
        let eph = NoiseKeyPair()
        let shared = try eph.dh(remotePublicKey: recipientPub)
        var salt = Data(capacity: keyBytes * 2)
        salt.append(eph.publicKeyData)
        salt.append(recipientPub)
        let kek = hkdfSHA256(ikm: shared, salt: salt, info: "sarto-keybag-v2/device-wrap")
        let iv = randomBytes(count: ivBytes)
        let aadStr = accountId.map { "sarto-keybag-v2:device:\(devId):\(keyEpoch):\($0)" }
            ?? "sarto-keybag-v2:device:\(devId):\(keyEpoch)"
        let wrapped = try aesGCMEncrypt(key: kek, iv: iv, plaintext: masterKey, aad: Data(aadStr.utf8))
        return SyncDeviceKeyWrapPayload(
            deviceId: devId,
            devicePublicKey: BaseEncoding.base64URLEncode(recipientPub),
            ephemeralPublicKey: BaseEncoding.base64URLEncode(eph.publicKeyData),
            iv: BaseEncoding.base64URLEncode(iv),
            wrappedKey: BaseEncoding.base64URLEncode(wrapped),
            keyEpoch: keyEpoch,
            deviceName: deviceName.map { String($0.prefix(128)) },
            oauthDeviceId: oauthDeviceId,
            addedAt: addedAt
        )
    }

    /// Opens a device's X25519 sealed-box wrap of the SMK.
    public static func openMasterKeyForDevice(
        wrap: SyncDeviceKeyWrapPayload,
        recipientKey: NoiseKeyPair,
        accountId: String? = nil
    ) throws -> Data {
        let ownId = try deviceId(fromPublicKey: recipientKey.publicKeyData)
        let ownPub = BaseEncoding.base64URLEncode(recipientKey.publicKeyData)
        guard wrap.deviceId == ownId, wrap.devicePublicKey == ownPub else {
            throw SyncKeybagError.wrapDeviceMismatch
        }
        guard let ephPub = BaseEncoding.base64URLDecode(wrap.ephemeralPublicKey),
              ephPub.count == keyBytes,
              let iv = BaseEncoding.base64URLDecode(wrap.iv),
              iv.count == ivBytes,
              let wrapped = BaseEncoding.base64URLDecode(wrap.wrappedKey)
        else {
            throw SyncKeybagError.invalidWrapEncoding
        }
        let shared = try recipientKey.dh(remotePublicKey: ephPub)
        var salt = Data(capacity: keyBytes * 2)
        salt.append(ephPub)
        salt.append(recipientKey.publicKeyData)
        let kek = hkdfSHA256(ikm: shared, salt: salt, info: "sarto-keybag-v2/device-wrap")
        let aadStr = accountId.map { "sarto-keybag-v2:device:\(wrap.deviceId):\(wrap.keyEpoch):\($0)" }
            ?? "sarto-keybag-v2:device:\(wrap.deviceId):\(wrap.keyEpoch)"
        let raw = try aesGCMDecrypt(key: kek, iv: iv, ciphertextAndTag: wrapped, aad: Data(aadStr.utf8))
        guard raw.count == keyBytes else { throw SyncKeybagError.decryptFailed }
        return raw
    }

    private static func wrapApprovalKey(
        ownKey: NoiseKeyPair,
        otherPublicKeyBase64URL: String,
        approverPublicKey: String,
        devicePublicKey: String
    ) throws -> SymmetricKey {
        guard let other = BaseEncoding.base64URLDecode(otherPublicKeyBase64URL),
              other.count == keyBytes
        else {
            throw SyncKeybagError.invalidKeyLength
        }
        let shared = try ownKey.dh(remotePublicKey: other)
        let raw = hkdfSHA256(
            ikm: shared,
            salt: Data("sarto-keybag-v2/approval-salt".utf8),
            info: "sarto-keybag-v2/approval\n\(approverPublicKey)\n\(devicePublicKey)"
        )
        return SymmetricKey(data: raw)
    }

    private static func wrapApprovalText(wrap: SyncDeviceKeyWrapPayload, accountId: String) -> Data {
        let text = [
            "sarto-keybag-v2/approval",
            accountId,
            wrap.deviceId,
            String(wrap.keyEpoch),
            wrap.ephemeralPublicKey,
            wrap.iv,
            wrap.wrappedKey,
        ].joined(separator: "\n")
        return Data(text.utf8)
    }

    /// Attaches the approver's HMAC approval to `wrap` (PROTOCOL.md section 4.2).
    public static func approveWrap(
        _ wrap: SyncDeviceKeyWrapPayload,
        approverKey: NoiseKeyPair,
        accountId: String
    ) throws -> SyncDeviceKeyWrapPayload {
        let approverId = try deviceId(fromPublicKey: approverKey.publicKeyData)
        let approverPub = BaseEncoding.base64URLEncode(approverKey.publicKeyData)
        let macKey = try wrapApprovalKey(
            ownKey: approverKey,
            otherPublicKeyBase64URL: wrap.devicePublicKey,
            approverPublicKey: approverPub,
            devicePublicKey: wrap.devicePublicKey
        )
        let mac = Data(HMAC<SHA256>.authenticationCode(
            for: wrapApprovalText(wrap: wrap, accountId: accountId),
            using: macKey
        ))
        var next = wrap
        next.approval = SyncWrapApprovalPayload(
            approverDeviceId: approverId,
            approverPublicKey: approverPub,
            mac: BaseEncoding.base64URLEncode(mac)
        )
        return next
    }

    /// Verifies that `wrap` carries a valid HMAC approval from one of `trustedApproverPublicKeys`.
    public static func verifyWrapApproval(
        _ wrap: SyncDeviceKeyWrapPayload,
        ownKey: NoiseKeyPair,
        trustedApproverPublicKeys: [String],
        accountId: String
    ) -> Bool {
        guard let approval = wrap.approval,
              trustedApproverPublicKeys.contains(approval.approverPublicKey),
              let mac = BaseEncoding.base64URLDecode(approval.mac),
              mac.count == 32
        else {
            return false
        }
        guard let macKey = try? wrapApprovalKey(
            ownKey: ownKey,
            otherPublicKeyBase64URL: approval.approverPublicKey,
            approverPublicKey: approval.approverPublicKey,
            devicePublicKey: wrap.devicePublicKey
        ) else {
            return false
        }
        return HMAC<SHA256>.isValidAuthenticationCode(
            mac,
            authenticating: wrapApprovalText(wrap: wrap, accountId: accountId),
            using: macKey
        )
    }

    /// Encrypts a JSON payload for a sync scope at `rev` (`sealScopeJson`).
    public static func sealScopeJSON(
        masterKey: Data,
        scope: String,
        rev: Int,
        payloadData: Data,
        keyEpoch: Int = 1
    ) throws -> SyncEncryptedEnvelope {
        guard masterKey.count == keyBytes else { throw SyncKeybagError.invalidKeyLength }
        let subkey = hkdfSHA256(
            ikm: masterKey,
            salt: Data("sarto-sync-subkey-salt-v1".utf8),
            info: "sarto-sync-v1/scope/\(scope)"
        )
        let iv = randomBytes(count: ivBytes)
        let aad = Data("sarto-sync-v1:\(scope):\(rev):e\(keyEpoch):json".utf8)
        let ciphertext = try aesGCMEncrypt(key: subkey, iv: iv, plaintext: payloadData, aad: aad)
        return SyncEncryptedEnvelope(
            v: 1,
            alg: "AES-256-GCM",
            iv: BaseEncoding.base64URLEncode(iv),
            ciphertext: BaseEncoding.base64URLEncode(ciphertext),
            keyEpoch: keyEpoch
        )
    }

    /// Decrypts a sync scope envelope at `rev` (`openScopeJson`), returning raw UTF-8 JSON bytes.
    public static func openScopeJSON(
        masterKey: Data,
        scope: String,
        rev: Int,
        envelope: SyncEncryptedEnvelope
    ) throws -> Data {
        guard masterKey.count == keyBytes else { throw SyncKeybagError.invalidKeyLength }
        guard envelope.v == 1,
              envelope.alg == "AES-256-GCM",
              let iv = BaseEncoding.base64URLDecode(envelope.iv),
              iv.count == ivBytes,
              let ciphertext = BaseEncoding.base64URLDecode(envelope.ciphertext)
        else {
            throw SyncKeybagError.invalidEnvelope
        }
        let subkey = hkdfSHA256(
            ikm: masterKey,
            salt: Data("sarto-sync-subkey-salt-v1".utf8),
            info: "sarto-sync-v1/scope/\(scope)"
        )
        let epoch = envelope.keyEpoch ?? 1
        let encoding = envelope.encoding ?? "json"
        let aad = Data("sarto-sync-v1:\(scope):\(rev):e\(epoch):\(encoding)".utf8)
        return try aesGCMDecrypt(key: subkey, iv: iv, ciphertextAndTag: ciphertext, aad: aad)
    }
}

// MARK: - Local Persistence for Sync Device Key & Cached SMK

public struct SyncVaultLocalState: Codable, Sendable, Equatable {
    public var syncPrivateKeyBase64URL: String
    public var nodeId: String
    public var accountId: String?
    public var masterKeyBase64URL: String?
    public var keyEpoch: Int?
    public var confirmedApprover: String?

    public init(
        syncPrivateKeyBase64URL: String,
        nodeId: String,
        accountId: String? = nil,
        masterKeyBase64URL: String? = nil,
        keyEpoch: Int? = nil,
        confirmedApprover: String? = nil
    ) {
        self.syncPrivateKeyBase64URL = syncPrivateKeyBase64URL
        self.nodeId = nodeId
        self.accountId = accountId
        self.masterKeyBase64URL = masterKeyBase64URL
        self.keyEpoch = keyEpoch
        self.confirmedApprover = confirmedApprover
    }

    public var syncKeyPair: NoiseKeyPair? {
        guard let raw = BaseEncoding.base64URLDecode(syncPrivateKeyBase64URL) else { return nil }
        return try? NoiseKeyPair(privateKeyData: raw)
    }

    public var masterKeyData: Data? {
        guard let raw = masterKeyBase64URL.flatMap({ BaseEncoding.base64URLDecode($0) }),
              raw.count == 32
        else { return nil }
        return raw
    }
}

public struct SyncVaultStore: Sendable {
    public let fileURL: URL

    public var backupFileURL: URL {
        fileURL.appendingPathExtension("bak")
    }

    public init(fileURL: URL? = nil) {
        if let fileURL {
            self.fileURL = fileURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSTemporaryDirectory())
            self.fileURL = appSupport
                .appendingPathComponent("Sarto", isDirectory: true)
                .appendingPathComponent("sync-vault.json")
        }
    }

    /// Loads the persisted sync vault, or creates a fresh one ONLY if `fileURL` does not exist.
    /// Never overwrites an existing unreadable or corrupted vault file.
    public func loadOrCreate() -> SyncVaultLocalState {
        loadOrCreateWithStatus().state
    }

    /// As `loadOrCreate()`, also reporting whether the returned state is backed by disk.
    /// When `isPersisted` is false, the primary file exists on disk yet could not be read or decoded
    /// (for example pre-first-unlock or corruption), so an ephemeral in-memory key is returned and
    /// `save(_:)` will refuse to clobber the existing file.
    public func loadOrCreateWithStatus() -> (state: SyncVaultLocalState, isPersisted: Bool) {
        let fm = FileManager.default
        if !fm.fileExists(atPath: fileURL.path) {
            if fm.fileExists(atPath: backupFileURL.path) {
                if let recovered = Self.readValidState(from: backupFileURL) {
                    let saved = save(recovered)
                    return (recovered, saved)
                }
                // A backup that cannot be read or contains non-empty bytes may hold the device key.
                let backupData = try? Data(contentsOf: backupFileURL)
                if backupData == nil || !(backupData?.isEmpty ?? true) {
                    return (Self.makeEphemeralState(), false)
                }
            }
            let fresh = Self.makeEphemeralState()
            let saved = save(fresh)
            return (fresh, saved)
        }

        if let decoded = Self.readValidState(from: fileURL) {
            Self.hardenExistingFile(at: fileURL)
            return (decoded, true)
        }

        // Primary exists yet failed to read or decode: try the `.bak` snapshot without clobbering `fileURL`.
        if let backup = Self.readValidState(from: backupFileURL) {
            return (backup, true)
        }
        return (Self.makeEphemeralState(), false)
    }

    /// Whether saving `state` would overwrite another device's sync key, an unreadable file,
    /// or a non-empty corrupted file whose backup does not match `state`.
    private func wouldReplaceStoredState(with state: SyncVaultLocalState) -> Bool {
        let fm = FileManager.default
        guard fm.fileExists(atPath: fileURL.path) else { return false }
        guard let raw = try? Data(contentsOf: fileURL) else { return true }
        if let stored = Self.readValidState(from: fileURL) {
            return stored.syncPrivateKeyBase64URL != state.syncPrivateKeyBase64URL
        }
        if let backup = Self.readValidState(from: backupFileURL) {
            return backup.syncPrivateKeyBase64URL != state.syncPrivateKeyBase64URL
        }
        // Refuse to silently overwrite a non-empty corrupted primary file.
        return !raw.isEmpty
    }

    /// Saves `state` atomically (`0600`), preserving the previous known-good file in `.bak`.
    /// Returns false without modifying disk if writing would clobber an unreadable, corrupted, or foreign vault.
    @discardableResult
    public func save(_ state: SyncVaultLocalState) -> Bool {
        guard state.syncKeyPair != nil else { return false }
        guard !wouldReplaceStoredState(with: state) else { return false }
        let fm = FileManager.default
        let dir = fileURL.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.resolvingSymlinksInPath().path)

        let resolved = fileURL.resolvingSymlinksInPath()
        // Preserve the last known-good file in `.bak` before replacing `fileURL`.
        if fm.fileExists(atPath: resolved.path),
           Self.readValidState(from: resolved) != nil,
           let existingBytes = try? Data(contentsOf: resolved) {
            let resolvedBak = backupFileURL.resolvingSymlinksInPath()
            if Self.writeOwnerOnlyAtomically(data: existingBytes, to: resolvedBak) {
                Self.hardenExistingFile(at: resolvedBak)
            }
        }

        guard let data = try? JSONEncoder().encode(state) else { return false }
        let wrote = Self.writeOwnerOnlyAtomically(data: data, to: resolved)
        if wrote {
            Self.hardenExistingFile(at: resolved)
        }
        return wrote
    }

    private static func makeEphemeralState() -> SyncVaultLocalState {
        let freshKey = NoiseKeyPair()
        return SyncVaultLocalState(
            syncPrivateKeyBase64URL: BaseEncoding.base64URLEncode(freshKey.privateKeyData),
            nodeId: "ios-\(UUID().uuidString.lowercased())"
        )
    }

    private static func readValidState(from url: URL) -> SyncVaultLocalState? {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(SyncVaultLocalState.self, from: data),
              decoded.syncKeyPair != nil
        else { return nil }
        return decoded
    }

    private static func hardenExistingFile(at url: URL) {
        let resolved = url.resolvingSymlinksInPath()
        let fm = FileManager.default
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: resolved.path)
        #if !os(macOS)
        try? fm.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: resolved.path
        )
        #endif
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var mutableURL = resolved
        try? mutableURL.setResourceValues(values)
    }

    /// Writes through a sibling temporary file created `0600` and atomically renamed over `url`,
    /// avoiding any window where the E2EE master key (`SMK`) or sync private key is readable.
    private static func writeOwnerOnlyAtomically(data: Data, to url: URL) -> Bool {
        let tempPath = url.deletingLastPathComponent()
            .appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
            .path
        let fd = open(tempPath, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return false }
        var ok = data.withUnsafeBytes { raw -> Bool in
            guard var base = raw.baseAddress else { return true }
            var remaining = raw.count
            while remaining > 0 {
                let written = write(fd, base, remaining)
                if written < 0 {
                    if errno == EINTR { continue }
                    return false
                }
                remaining -= written
                base = base.advanced(by: written)
            }
            return true
        }
        if ok && fsync(fd) != 0 { ok = false }
        if close(fd) != 0 { ok = false }
        if ok && rename(tempPath, url.path) != 0 { ok = false }
        if !ok { unlink(tempPath) }
        return ok
    }
}

/// Serializes off-main-thread reads and atomic writes of `SyncVaultStore` so concurrent
/// sync vault mutations (account switch, approval confirmation, reset, sign-out) execute in order.
public actor SyncVaultPersistence {
    private let store: SyncVaultStore

    public init(store: SyncVaultStore = SyncVaultStore()) {
        self.store = store
    }

    public func loadOrCreate() -> SyncVaultLocalState {
        store.loadOrCreate()
    }

    public func loadOrCreateWithStatus() -> (state: SyncVaultLocalState, isPersisted: Bool) {
        store.loadOrCreateWithStatus()
    }

    @discardableResult
    public func save(_ state: SyncVaultLocalState) -> Bool {
        store.save(state)
    }

    @discardableResult
    public func update(_ transform: @Sendable (inout SyncVaultLocalState) -> Void) -> (state: SyncVaultLocalState, saved: Bool) {
        let loaded = store.loadOrCreateWithStatus()
        var next = loaded.state
        transform(&next)
        guard loaded.isPersisted else {
            return (next, false)
        }
        let saved = store.save(next)
        return (next, saved)
    }
}

// MARK: - HTTP Client for Sarto E2EE Sync Keybag & Mesh

public struct SyncMeshClient: Sendable {
    private let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    private func makeURL(origin: String, path: String) throws -> URL {
        let trimmed = origin.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(trimmed)\(path)") else {
            throw SyncKeybagError.serverError(status: 0, message: "Invalid sync origin URL")
        }
        return url
    }

    public func fetchManifest(origin: String, accessToken: String) async throws -> SyncManifestPayload {
        var req = URLRequest(url: try makeURL(origin: origin, path: "/v1/sync/manifest"))
        req.httpMethod = "GET"
        req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw SyncKeybagError.serverError(status: status, message: extractError(data))
        }
        return try JSONDecoder().decode(SyncManifestPayload.self, from: data)
    }

    public func publishApprovalRequest(
        origin: String,
        accessToken: String,
        deviceId: String,
        devicePublicKey: String,
        deviceName: String,
        platform: String,
        commitment: String,
        targetApproverDeviceId: String? = nil
    ) async throws {
        var req = URLRequest(url: try makeURL(origin: origin, path: "/v1/sync/approvals"))
        req.httpMethod = "POST"
        req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: String] = [
            "deviceId": deviceId,
            "devicePublicKey": devicePublicKey,
            "deviceName": deviceName,
            "platform": platform,
            "commitment": commitment,
        ]
        if let targetApproverDeviceId, !targetApproverDeviceId.isEmpty {
            body["targetApproverDeviceId"] = targetApproverDeviceId
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw SyncKeybagError.serverError(status: status, message: extractError(data))
        }
    }

    public func deleteApprovalRequest(
        origin: String,
        accessToken: String,
        deviceId: String
    ) async {
        guard let url = try? makeURL(origin: origin, path: "/v1/sync/approvals/\(deviceId)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        _ = try? await session.data(for: req)
    }

    public func revealApprovalNonce(
        origin: String,
        accessToken: String,
        deviceId: String,
        nonce: String
    ) async throws {
        var req = URLRequest(url: try makeURL(origin: origin, path: "/v1/sync/approvals/\(deviceId)/reveal"))
        req.httpMethod = "POST"
        req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["nonce": nonce])
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw SyncKeybagError.serverError(status: status, message: extractError(data))
        }
    }

    public func registerSelfDeviceWrap(
        origin: String,
        accessToken: String,
        wrap: SyncDeviceKeyWrapPayload,
        authToken: String
    ) async throws -> SyncKeybagV2Payload? {
        struct RequestBody: Encodable {
            let wrap: SyncDeviceKeyWrapPayload
            let `self`: Bool
            let authToken: String
        }
        struct ResponseBody: Decodable {
            let keybag: SyncKeybagV2Payload?
        }
        var req = URLRequest(url: try makeURL(origin: origin, path: "/v1/sync/keybag/devices"))
        req.httpMethod = "POST"
        req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(RequestBody(wrap: wrap, self: true, authToken: authToken))
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw SyncKeybagError.serverError(status: status, message: extractError(data))
        }
        return (try? JSONDecoder().decode(ResponseBody.self, from: data))?.keybag
    }

    public func fetchScopeRecord(
        origin: String,
        accessToken: String,
        scope: String
    ) async throws -> SyncScopeRecordPayload? {
        var req = URLRequest(url: try makeURL(origin: origin, path: "/v1/sync/scopes/\(scope)"))
        req.httpMethod = "GET"
        req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 404 { return nil }
        guard (200..<300).contains(status) else {
            throw SyncKeybagError.serverError(status: status, message: extractError(data))
        }
        return try JSONDecoder().decode(SyncScopeRecordPayload.self, from: data)
    }

    /// Merges this device into `memory-and-mesh.trustedDevices` without clobbering memories or other devices,
    /// and returns all decrypted trusted hosts from `memory-and-mesh.trustedHosts`.
    /// Retries on HTTP 409 by pulling and re-merging the server's latest revision.
    @discardableResult
    public func publishTrustedDevice(
        origin: String,
        accessToken: String,
        masterKey: Data,
        keyEpoch: Int,
        nodeId: String,
        device: SyncTrustedWorkspaceDevice,
        forceRepublish: Bool = false
    ) async throws -> [SyncTrustedWorkspaceHost] {
        var currentRecord = try await fetchScopeRecord(
            origin: origin,
            accessToken: accessToken,
            scope: "memory-and-mesh"
        )

        for _ in 0..<4 {
            let baseRev = currentRecord?.rev ?? 0
            var doc: [String: JSONValue]
            if let rec = currentRecord {
                let plain = try SyncKeybagCrypto.openScopeJSON(
                    masterKey: masterKey,
                    scope: "memory-and-mesh",
                    rev: rec.rev,
                    envelope: rec.envelope
                )
                doc = (try? JSONDecoder().decode(JSONValue.self, from: plain).objectValue) ?? [:]
            } else {
                doc = [:]
            }

            let hosts = Self.extractTrustedHosts(from: doc)

            let nowMs = Double(Int64(Date().timeIntervalSince1970 * 1000.0))
            let (mergedDoc, changed) = Self.mergeTrustedDevice(
                into: doc,
                device: device,
                nowMs: nowMs,
                by: nodeId,
                forceRepublish: forceRepublish
            )
            if !changed && currentRecord != nil {
                return hosts
            }

            let payloadBytes = try JSONEncoder().encode(JSONValue.object(mergedDoc))
            let nextRev = baseRev + 1
            let envelope = try SyncKeybagCrypto.sealScopeJSON(
                masterKey: masterKey,
                scope: "memory-and-mesh",
                rev: nextRev,
                payloadData: payloadBytes,
                keyEpoch: keyEpoch
            )

            struct PutBody: Encodable {
                let baseRev: Int
                let updatedBy: String
                let envelope: SyncEncryptedEnvelope
            }
            struct PutResponse: Decodable {
                let rev: Int?
                let current: SyncScopeRecordPayload?
            }

            var req = URLRequest(url: try makeURL(origin: origin, path: "/v1/sync/scopes/memory-and-mesh"))
            req.httpMethod = "PUT"
            req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(PutBody(baseRev: baseRev, updatedBy: nodeId, envelope: envelope))

            let (data, response) = try await session.data(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(status) {
                return hosts
            }
            if status == 409,
               let decoded = try? JSONDecoder().decode(PutResponse.self, from: data),
               let serverCurrent = decoded.current {
                currentRecord = serverCurrent
                continue
            }
            throw SyncKeybagError.serverError(status: status, message: extractError(data))
        }
        throw SyncKeybagError.conflictExhausted
    }

    /// Reads and decrypts `memory-and-mesh.trustedHosts` for this account without modifying the scope.
    public func fetchTrustedHosts(
        origin: String,
        accessToken: String,
        masterKey: Data
    ) async throws -> [SyncTrustedWorkspaceHost] {
        guard let rec = try await fetchScopeRecord(
            origin: origin,
            accessToken: accessToken,
            scope: "memory-and-mesh"
        ) else {
            return []
        }
        let plain = try SyncKeybagCrypto.openScopeJSON(
            masterKey: masterKey,
            scope: "memory-and-mesh",
            rev: rec.rev,
            envelope: rec.envelope
        )
        let doc = (try? JSONDecoder().decode(JSONValue.self, from: plain).objectValue) ?? [:]
        return Self.extractTrustedHosts(from: doc)
    }

    /// Extracts all active hosts from a decrypted `memory-and-mesh` scope document.
    public static func extractTrustedHosts(from doc: [String: JSONValue]) -> [SyncTrustedWorkspaceHost] {
        guard let thObj = doc["trustedHosts"]?.objectValue,
              let items = thObj["items"]?.objectValue
        else {
            return []
        }
        let tombstones = thObj["tombstones"]?.objectValue ?? [:]
        var out: [SyncTrustedWorkspaceHost] = []
        for (key, entry) in items {
            guard let entryObj = entry.objectValue,
                  let val = entryObj["value"]?.objectValue
            else { continue }
            // Skip if tombstoned more recently than updatedAt.
            if let tomb = tombstones[key]?.objectValue,
               let delAt = tomb["deletedAt"]?.doubleValue,
               let updAt = entryObj["updatedAt"]?.doubleValue,
               delAt >= updAt {
                continue
            }
            guard let id = val["id"]?.stringValue, !id.isEmpty,
                  let name = val["name"]?.stringValue, !name.isEmpty,
                  let publicKey = val["publicKey"]?.stringValue, !publicKey.isEmpty,
                  let relayId = val["relayId"]?.stringValue, !relayId.isEmpty
            else { continue }
            let relayUrl = val["relayUrl"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
            let platform = val["platform"]?.stringValue ?? "darwin"
            let syncDeviceId = val["syncDeviceId"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
            out.append(SyncTrustedWorkspaceHost(
                id: id,
                name: name,
                publicKey: publicKey,
                relayId: relayId,
                relayUrl: relayUrl,
                platform: platform,
                syncDeviceId: syncDeviceId
            ))
        }
        return out.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    /// Pure helper for LWW-inserting `device` into `memory-and-mesh` JSON while preserving all other fields.
    public static func mergeTrustedDevice(
        into doc: [String: JSONValue],
        device: SyncTrustedWorkspaceDevice,
        nowMs: Double,
        by: String,
        forceRepublish: Bool = false
    ) -> ([String: JSONValue], Bool) {
        var next = doc
        let emptyMap: JSONValue = .object(["items": .object([:]), "tombstones": .object([:])])
        if next["memoryEnabled"] == nil { next["memoryEnabled"] = emptyMap }
        if next["memories"] == nil { next["memories"] = emptyMap }
        if next["trustedHosts"] == nil { next["trustedHosts"] = emptyMap }

        var tdObj = next["trustedDevices"]?.objectValue ?? ["items": .object([:]), "tombstones": .object([:])]
        var items = tdObj["items"]?.objectValue ?? [:]
        var tombstones = tdObj["tombstones"]?.objectValue ?? [:]

        var devVal: [String: JSONValue] = [
            "id": .string(device.id),
            "publicKey": .string(device.publicKey),
            "name": .string(device.name),
            "kind": .string(device.kind),
            "platform": .string(device.platform),
        ]
        if let model = device.model, !model.isEmpty {
            devVal["model"] = .string(model)
        }
        if let syncDeviceId = device.syncDeviceId, !syncDeviceId.isEmpty {
            devVal["syncDeviceId"] = .string(syncDeviceId)
        }
        let targetValue = JSONValue.object(devVal)

        var changed = false
        let existingVal = items[device.id]?.objectValue?["value"]
        if forceRepublish || existingVal != targetValue || tombstones[device.id] != nil {
            let existingUpdatedAt = items[device.id]?.objectValue?["updatedAt"]?.doubleValue ?? 0
            let effectiveNowMs = max(nowMs, existingUpdatedAt + 1)
            items[device.id] = .object([
                "value": targetValue,
                "updatedAt": .number(effectiveNowMs),
                "by": .string(by),
            ])
            tombstones.removeValue(forKey: device.id)
            changed = true
        }

        // Remove any stale Noise key previously published by this same iOS sync device.
        if let ownSyncId = device.syncDeviceId {
            for (entryId, entry) in items where entryId != device.id {
                let owner = entry.objectValue?["value"]?.objectValue?["syncDeviceId"]?.stringValue
                if owner == ownSyncId {
                    items.removeValue(forKey: entryId)
                    tombstones[entryId] = .object([
                        "deletedAt": .number(nowMs),
                        "by": .string(by),
                    ])
                    changed = true
                }
            }
        }

        tdObj["items"] = .object(items)
        tdObj["tombstones"] = .object(tombstones)
        next["trustedDevices"] = .object(tdObj)
        return (next, changed)
    }

    private func extractError(_ data: Data) -> String {
        if let obj = try? JSONDecoder().decode(JSONValue.self, from: data).objectValue {
            if let msg = obj["message"]?.stringValue, !msg.isEmpty { return msg }
            if let err = obj["error"]?.stringValue, !err.isEmpty { return err }
        }
        return String(data: data, encoding: .utf8) ?? "unknown"
    }
}
