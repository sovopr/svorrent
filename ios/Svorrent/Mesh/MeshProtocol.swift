import CryptoKit
import Foundation

struct MeshEndpoint: Equatable {
    let scheme: String
    let hostname: String
    let port: Int
    let isPrivateLan: Bool
    let address: String
    let origin: String
}

struct HttpByteRange: Equatable {
    let start: Int64
    let end: Int64
    var chunkSize: Int64 { end - start + 1 }
}

struct MeshSubtitleItem: Codable, Hashable, Identifiable {
    var id: Int { index }
    let index: Int
    let name: String
    let ext: String
}

struct MeshMediaItem: Codable, Hashable, Identifiable {
    var id: String { itemId }
    let itemId: String
    var infoHash: String? = nil
    let title: String
    let fileName: String
    let ext: String
    let mimeType: String
    let size: Int64
    var progress: Double = 1.0
    var done: Bool = true
    var isActiveDownload: Bool = false
    var duration: Int = 5400
    var bitrateBps: Int64 = 8_000_000
    var resolution: String = ""
    var tags: [String] = []
    var subtitles: [MeshSubtitleItem] = []
    var mtime: Int64 = 0
    var resumePositionSec: Int = 0
    var resumeProgress: Double = 0.0
}

struct PairedDeviceInfo: Codable, Identifiable, Equatable {
    var id: String { deviceId }
    let deviceId: String
    var deviceName: String
    var platform: String
    var meshId: String
    var meshSecret: String
    var lanAddresses: [String] = []
    var publicUdpAddress: String = ""
    var remoteEndpoint: String = ""
    var relayUrl: String = ""
    var addedAt: Int64 = 0
    var lastSeenAt: Int64 = 0
    var online: Bool = false
    var transport: String = "offline"
    var rttMs: Int? = nil
    var items: [MeshMediaItem] = []
}

struct MeshResumeEntry: Codable, Equatable {
    let itemKey: String
    let titleKey: String
    let title: String
    let positionSec: Int
    let durationSec: Int
    let progressRatio: Double
    let completed: Bool
    let sourceDeviceId: String
    let updatedByDeviceId: String
    let updatedByDeviceName: String
    let updatedAt: Int64
}

struct PairingPayload: Equatable {
    let deviceId: String
    let deviceName: String
    let platform: String
    let meshId: String
    let meshSecret: String
    let pairToken: String
    let lanAddresses: [String]
    let publicUdpAddress: String
    let remoteEndpoint: String
    let relayUrl: String
}

struct PairingSessionUI {
    let pairToken: String
    let uri: String
    let code: String
    let lanAddresses: [String]
    let publicUdpAddress: String
    let expiresAt: Int64
}

struct MeshBandwidthProbe {
    let transport: String
    let rttMs: Int
    let bitsPerSec: Int64
    let jitterRatio: Double
    let hostSupportsTranscode: Bool
}

struct MeshStreamPlan {
    let mode: String // direct-lan | direct-buffered | hls-transcode
    let preset: String
    let targetBitrateKbps: Int
    let isLocal: Bool
    let transport: String
    let concurrency: Int
    let chunkSize: Int
    let prebufferBytes: Int64
    let prebufferSeconds: Int
    let recommendation: String
}

struct MeshActiveStreamState: Identifiable {
    var id: String { sessionId }
    let sessionId: String
    let deviceId: String
    let deviceName: String
    let itemId: String
    let title: String
    let fileName: String
    let mode: String
    let preset: String
    let transport: String
    let status: String
    let localUrl: String
    let subtitlePath: String?
    let bufferAheadBytes: Int64
    let speedBytesPerSec: Int64
}

struct MeshTransferState: Identifiable {
    var id: String { transferId }
    let transferId: String
    let deviceId: String
    let deviceName: String
    let itemId: String
    let title: String
    let fileName: String
    let totalBytes: Int64
    var downloadedBytes: Int64
    var progress: Double
    var speedBytesPerSec: Int64
    var transport: String
    var status: String // downloading | completed | cancelled | error
    var error: String? = nil
}

struct MeshLocalDeviceState {
    var deviceId: String = ""
    var deviceName: String = "iPhone"
    var platform: String = "ios"
    var meshId: String = ""
    var meshPort: Int = 0
    var lanAddresses: [String] = []
    var publicUdpAddress: String = ""
    var relayUrl: String = ""
    var remoteEndpoint: String = ""
    var relayConnected: Bool = false
    var cloudRelayConnected: Bool = false
    var awdlReady: Bool = false
    var localItems: [MeshMediaItem] = []
}

struct MeshVirtualResponse {
    let status: Int
    let headers: [String: String]
    let body: Data
}

enum MeshProtocolError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let s): return s }
    }
}

/// 100% wire-compatible with backend/lib/mesh-crypto.js & android/.../MeshProtocol.kt
enum MeshProtocol {
    static let clockSkewMs: Int64 = 5 * 60 * 1000

    static func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000.0)
    }

    static func randomBytes(_ count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        if status != errSecSuccess {
            for i in 0..<count { bytes[i] = UInt8.random(in: 0...255) }
        }
        return Data(bytes)
    }

    static func randomHex(_ byteCount: Int = 16) -> String {
        bytesToHex(randomBytes(byteCount))
    }

    static func bytesToHex(_ data: Data) -> String {
        let hexChars = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        out.reserveCapacity(data.count * 2)
        for b in data {
            out.append(hexChars[Int(b >> 4)])
            out.append(hexChars[Int(b & 0x0F)])
        }
        return String(bytes: out, encoding: .ascii) ?? ""
    }

    static func sha256Data(_ value: String) -> Data {
        Data(SHA256.hash(data: Data(value.utf8)))
    }

    static func sha256Hex(_ value: String) -> String {
        bytesToHex(sha256Data(value))
    }

    static func meshHash(_ meshId: String) -> String {
        String(sha256Hex("svorrent-mesh:\(meshId)").prefix(16))
    }

    static func isSafeMeshId(_ value: String?) -> Bool {
        guard let v = value, !v.isEmpty, v.count <= 128 else { return false }
        for scalar in v.unicodeScalars {
            let c = scalar.value
            let ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 || c == 45
            if !ok { return false }
        }
        return true
    }

    static func timingSafeEquals(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count { diff |= ab[i] ^ bb[i] }
        return diff == 0
    }

    static func computeRequestSignature(
        secret: String,
        method: String,
        path: String,
        timestamp: String,
        nonce: String,
        deviceId: String
    ) -> String {
        let canonical = [method.uppercased(), path, timestamp, nonce, deviceId].joined(separator: "\n")
        let key = SymmetricKey(data: Data(secret.utf8))
        let mac = HMAC<SHA256>.authenticationCode(for: Data(canonical.utf8), using: key)
        return bytesToHex(Data(mac))
    }

    static func createAuthHeaders(
        secret: String,
        method: String,
        path: String,
        deviceId: String,
        nowMs: Int64 = nowMs()
    ) -> [String: String] {
        let ts = String(nowMs)
        let nonce = randomHex(12)
        let sig = computeRequestSignature(secret: secret, method: method, path: path, timestamp: ts, nonce: nonce, deviceId: deviceId)
        return [
            "x-svorrent-device-id": deviceId,
            "x-svorrent-timestamp": ts,
            "x-svorrent-nonce": nonce,
            "x-svorrent-sig": sig
        ]
    }

    static func verifyAuthHeaders(
        headers: [String: String],
        method: String,
        path: String,
        resolveSecret: (String) -> String?,
        nowMs: Int64 = nowMs()
    ) -> (Bool, String) {
        var lower = [String: String]()
        for (k, v) in headers {
            lower[k.lowercased()] = v.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let devId = lower["x-svorrent-device-id"] ?? ""
        let tsRaw = lower["x-svorrent-timestamp"] ?? ""
        let nonce = lower["x-svorrent-nonce"] ?? ""
        let sig = lower["x-svorrent-sig"] ?? ""

        if !isSafeMeshId(devId) || tsRaw.isEmpty || nonce.count < 8 || sig.isEmpty {
            return (false, "Missing mesh authentication headers")
        }
        guard let ts = Int64(tsRaw) else { return (false, "Invalid timestamp") }
        if abs(nowMs - ts) > clockSkewMs {
            return (false, "Mesh request timestamp expired")
        }
        guard let secret = resolveSecret(devId) else {
            return (false, "Unknown paired device")
        }
        let expected = computeRequestSignature(secret: secret, method: method, path: path, timestamp: tsRaw, nonce: nonce, deviceId: devId)
        if !timingSafeEquals(sig, expected) {
            return (false, "Invalid mesh signature")
        }
        return (true, devId)
    }

    /// Exact wire-compatible AES-256-GCM envelope:
    /// Key = SHA-256("svorrent-relay-e2ee:v1:\(secret)")
    /// Wire layout: [IV 12 bytes][GCM AuthTag 16 bytes][Ciphertext N bytes]
    private static func deriveRelayKey(_ secret: String) -> SymmetricKey {
        SymmetricKey(data: sha256Data("svorrent-relay-e2ee:v1:\(secret)"))
    }

    static func encryptEnvelope(meshSecret: String, plaintext: Data, aad: String = "") throws -> Data {
        let key = deriveRelayKey(meshSecret)
        let nonceData = randomBytes(12)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let sealed: AES.GCM.SealedBox
        if aad.isEmpty {
            sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce)
        } else {
            sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: Data(aad.utf8))
        }
        var out = Data(capacity: 12 + 16 + sealed.ciphertext.count)
        out.append(nonceData)
        out.append(sealed.tag)
        out.append(sealed.ciphertext)
        return out
    }

    static func decryptEnvelope(meshSecret: String, frame: Data, aad: String = "") throws -> Data {
        guard frame.count >= 28 else {
            throw MeshProtocolError.message("Encrypted relay frame truncated")
        }
        let key = deriveRelayKey(meshSecret)
        let nonceData = frame.prefix(12)
        let tagData = frame.subdata(in: 12..<28)
        let cipherData = frame.subdata(in: 28..<frame.count)
        let nonce = try AES.GCM.Nonce(data: nonceData)
        let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: cipherData, tag: tagData)
        if aad.isEmpty {
            return try AES.GCM.open(box, using: key)
        } else {
            return try AES.GCM.open(box, using: key, authenticating: Data(aad.utf8))
        }
    }

    static func packClearEnvelope(meta: [String: Any], body: Data?) throws -> Data {
        let metaData = try JSONSerialization.data(withJSONObject: meta, options: [])
        let bodyData = body ?? Data()
        var out = Data(capacity: 4 + metaData.count + bodyData.count)
        var lenBE = UInt32(metaData.count).bigEndian
        withUnsafeBytes(of: &lenBE) { out.append(contentsOf: $0) }
        out.append(metaData)
        if !bodyData.isEmpty { out.append(bodyData) }
        return out
    }

    static func unpackClearEnvelope(_ clear: Data) throws -> ([String: Any], Data) {
        guard clear.count >= 4 else { throw MeshProtocolError.message("Malformed envelope") }
        let metaLen = Int(UInt32(clear[0]) << 24 | UInt32(clear[1]) << 16 | UInt32(clear[2]) << 8 | UInt32(clear[3]))
        guard metaLen >= 0 && 4 + metaLen <= clear.count else {
            throw MeshProtocolError.message("Truncated envelope")
        }
        let metaData = clear.subdata(in: 4..<(4 + metaLen))
        let obj = try JSONSerialization.jsonObject(with: metaData, options: []) as? [String: Any] ?? [:]
        let body = clear.subdata(in: (4 + metaLen)..<clear.count)
        return (obj, body)
    }

    static func isPrivateIPv4(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4, parts.allSatisfy({ $0 >= 0 && $0 <= 255 }) else { return false }
        return parts[0] == 10
            || (parts[0] == 172 && parts[1] >= 16 && parts[1] <= 31)
            || (parts[0] == 192 && parts[1] == 168)
            || (parts[0] == 169 && parts[1] == 254)
            || (parts[0] == 100 && parts[1] >= 64 && parts[1] <= 127)
    }

    static func parseSafeEndpoint(_ raw: String?) -> MeshEndpoint? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty, trimmed.count <= 256 else { return nil }

        let lower = trimmed.lowercased()
        if let schemeRange = lower.range(of: "://") {
            let scheme = String(lower[..<schemeRange.lowerBound])
            if scheme != "http" && scheme != "https" { return nil }
        }

        let withScheme = (lower.hasPrefix("http://") || lower.hasPrefix("https://")) ? trimmed : "http://\(trimmed)"
        guard let comps = URLComponents(string: withScheme),
              let scheme = comps.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              comps.user == nil, comps.password == nil,
              (comps.path.isEmpty || comps.path == "/"),
              comps.query == nil, comps.fragment == nil,
              let rawHost = comps.host, !rawHost.isEmpty, rawHost.count <= 128 else {
            return nil
        }

        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let port = comps.port ?? (scheme == "https" ? 443 : 80)
        guard port >= 1 && port <= 65535 else { return nil }
        let hostFmt = host.contains(":") ? "[\(host)]" : host
        let address = "\(hostFmt):\(port)"
        let isLan = isPrivateIPv4(host) || host == "127.0.0.1" || host == "::1"
        return MeshEndpoint(scheme: scheme, hostname: host, port: port, isPrivateLan: isLan, address: address, origin: "\(scheme)://\(address)")
    }

    static func parseHttpRange(_ header: String?, fileSize: Int64) -> HttpByteRange? {
        guard let raw = header?.trimmingCharacters(in: .whitespacesAndNewlines),
              fileSize > 0,
              raw.lowercased().hasPrefix("bytes=") else { return nil }
        let spec = String(raw.dropFirst(6))
        let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let startStr = String(parts[0])
        let endStr = String(parts[1])
        if startStr.isEmpty && endStr.isEmpty { return nil }

        let start: Int64
        let end: Int64
        if startStr.isEmpty {
            guard let suffix = Int64(endStr), suffix > 0 else { return nil }
            start = max(0, fileSize - suffix)
            end = fileSize - 1
        } else {
            guard let s = Int64(startStr) else { return nil }
            start = s
            if endStr.isEmpty {
                end = fileSize - 1
            } else {
                guard let e = Int64(endStr) else { return nil }
                end = min(fileSize - 1, e)
            }
        }
        guard start >= 0 && start < fileSize && end >= start else { return nil }
        return HttpByteRange(start: start, end: end)
    }

    static func base64UrlDecode(_ str: String) -> Data? {
        var b64 = str.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let rem = b64.count % 4
        if rem > 0 { b64 += String(repeating: "=", count: 4 - rem) }
        return Data(base64Encoded: b64)
    }

    static func base64UrlEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func parsePairingInput(_ rawInput: String) throws -> PairingPayload {
        var str = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if str.isEmpty { throw MeshProtocolError.message("Pairing code or QR link is required") }
        if str.hasPrefix("SV1-") {
            guard let decoded = base64UrlDecode(String(str.dropFirst(4))),
                  let utf8 = String(data: decoded, encoding: .utf8) else {
                throw MeshProtocolError.message("Malformed SV1 pairing code")
            }
            str = utf8
        }
        guard str.hasPrefix("svorrent://pair?") else {
            throw MeshProtocolError.message("Unsupported pairing format — expected QR link or SV1- code")
        }

        let query = String(str.dropFirst("svorrent://pair?".count))
        var params = [String: String]()
        for pair in query.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            if kv.count == 2 {
                let k = String(kv[0]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(kv[0])
                let v = String(kv[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(kv[1])
                params[k] = v
            }
        }

        let deviceId = params["d"] ?? ""
        let meshId = params["m"] ?? ""
        let meshSecret = params["k"] ?? ""
        let pairToken = params["t"] ?? ""
        guard isSafeMeshId(deviceId), isSafeMeshId(meshId), meshSecret.count >= 32, !pairToken.isEmpty else {
            throw MeshProtocolError.message("Pairing payload is incomplete or corrupted")
        }

        let lanAddrs = (params["a"] ?? "")
            .split(separator: ",")
            .compactMap { parseSafeEndpoint(String($0))?.address }

        return PairingPayload(
            deviceId: deviceId,
            deviceName: String((params["n"] ?? "Svorrent Device").prefix(48)),
            platform: String((params["p"] ?? "unknown").prefix(20)),
            meshId: meshId,
            meshSecret: meshSecret,
            pairToken: pairToken,
            lanAddresses: lanAddrs,
            publicUdpAddress: parseSafeEndpoint(params["u"])?.address ?? "",
            remoteEndpoint: parseSafeEndpoint(params["e"])?.origin ?? "",
            relayUrl: parseSafeEndpoint(params["r"])?.origin ?? ""
        )
    }

    static func isSvorrentPairingText(_ raw: String?) -> Bool {
        guard let t = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return false }
        return t.hasPrefix("svorrent://pair?") || t.hasPrefix("SV1-")
    }

    static func normalizeTitleKey(_ title: String) -> String {
        var s = title.lowercased()
        if let dot = s.lastIndex(of: "."), s.distance(from: dot, to: s.endIndex) <= 5 {
            s = String(s[..<dot])
        }
        let cleaned = s.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) ? Character($0) : " " }
        return String(cleaned).split(separator: " ").joined(separator: " ")
    }

    static func computeStreamPlan(
        fileSize: Int64,
        mediaBitrateBps: Int64,
        durationSec: Int,
        probe: MeshBandwidthProbe,
        requestedQuality: String = "auto"
    ) -> MeshStreamPlan {
        let isLocal = ["awdl", "lan", "hotspot", "usb"].contains(probe.transport)
        let measured = max(64_000, probe.bitsPerSec)
        let movieBps = max(250_000, mediaBitrateBps)
        let dur = max(10, durationSec)

        let presetKbps: Int
        switch requestedQuality {
        case "1080p": presetKbps = 8000
        case "720p": presetKbps = 4500
        case "480p": presetKbps = 2200
        default: presetKbps = 0
        }

        if presetKbps > 0 {
            let cloudLimit: Int = requestedQuality == "1080p" ? 4200 : (requestedQuality == "720p" ? 2400 : 1400)
            let cappedKbps = probe.transport == "cloud" ? min(presetKbps, cloudLimit) : presetKbps
            let chunkSize: Int = probe.transport == "cloud" ? 192 * 1024 : (probe.transport == "p2p" || fileSize < 2 * 1024 * 1024 ? 256 * 1024 : 1024 * 1024)
            return MeshStreamPlan(
                mode: probe.hostSupportsTranscode ? "hls-transcode" : "direct-buffered",
                preset: requestedQuality,
                targetBitrateKbps: cappedKbps,
                isLocal: isLocal,
                transport: probe.transport,
                concurrency: probe.transport == "cloud" ? 3 : (isLocal ? 2 : 4),
                chunkSize: chunkSize,
                prebufferBytes: min(fileSize, isLocal ? 1024 * 1024 : 4 * 1024 * 1024),
                prebufferSeconds: isLocal ? 2 : 16,
                recommendation: probe.hostSupportsTranscode ? "Transcoding to \(requestedQuality) HLS" : "Buffered original stream"
            )
        }

        if isLocal {
            let chunkSize = fileSize < 4 * 1024 * 1024 ? 256 * 1024 : 2 * 1024 * 1024
            let prebuf = min(fileSize, max(256 * 1024, min(4 * 1024 * 1024, (movieBps / 8) * 2)))
            return MeshStreamPlan(
                mode: "direct-lan",
                preset: "original",
                targetBitrateKbps: 0,
                isLocal: true,
                transport: probe.transport,
                concurrency: 2,
                chunkSize: chunkSize,
                prebufferBytes: prebuf,
                prebufferSeconds: 1,
                recommendation: "Direct local \(probe.transport.uppercased()) stream"
            )
        }

        let headroom = Double(measured) / Double(movieBps)
        if requestedQuality == "auto" && headroom < 1.15 && probe.hostSupportsTranscode {
            // Keep target encoding bitrate strictly <= 65% of measured sustained throughput so the
            // player buffer monotonically grows and deterministically cannot underrun over WAN/Cloud
            let safeKbps = max(900, Int((Double(measured) * 0.65) / 1000.0))
            let chosen: String = safeKbps >= 3200 ? "1080p" : (safeKbps >= 1600 ? "720p" : "480p")
            let rawCap: Int = chosen == "1080p" ? 8000 : (chosen == "720p" ? 4500 : 2200)
            let cloudCap: Int = chosen == "1080p" ? 4200 : (chosen == "720p" ? 2400 : 1400)
            let cap: Int = probe.transport == "cloud" ? min(rawCap, cloudCap) : rawCap
            return MeshStreamPlan(
                mode: "hls-transcode",
                preset: chosen,
                targetBitrateKbps: min(cap, safeKbps),
                isLocal: false,
                transport: probe.transport,
                concurrency: probe.transport == "cloud" ? 3 : 4,
                chunkSize: probe.transport == "cloud" ? 192 * 1024 : (probe.transport == "p2p" ? 256 * 1024 : 1024 * 1024),
                prebufferBytes: min(fileSize, 6 * 1024 * 1024),
                prebufferSeconds: 16,
                recommendation: "Auto-fitted to \(chosen) lag-free HLS (\(min(cap, safeKbps)) kbps)"
            )
        }

        let bufferSec: Int
        if headroom >= 1.05 {
            bufferSec = min(28, max(10, Int((10.0 + Double(probe.rttMs) / 25.0 + probe.jitterRatio * 16.0).rounded())))
        } else {
            let deficit = max(0.05, 1.0 - (Double(measured) / Double(movieBps)) * 0.9)
            bufferSec = min(max(20, Int((Double(dur) * 0.45).rounded())), max(20, Int((Double(dur) * deficit).rounded())))
        }

        let chunkSize: Int = probe.transport == "cloud" ? 512 * 1024 : (probe.transport == "p2p" ? 512 * 1024 : (fileSize < 2 * 1024 * 1024 ? 256 * 1024 : 1024 * 1024))
        let rawPrebuf = Int64(((Double(movieBps) / 8.0) * Double(bufferSec)).rounded())
        let maxCushion = min(fileSize, headroom >= 1.05 ? 48 * 1024 * 1024 : 256 * 1024 * 1024)
        let prebuf = min(fileSize, max(min(fileSize, Int64(chunkSize)), min(maxCushion, rawPrebuf)))
        let waitSec = max(1, Int(ceil((Double(prebuf) * 8.0) / Double(measured))))

        return MeshStreamPlan(
            mode: "direct-buffered",
            preset: "original",
            targetBitrateKbps: 0,
            isLocal: false,
            transport: probe.transport,
            concurrency: probe.transport == "cloud" ? 4 : (probe.rttMs > 40 ? 6 : 4),
            chunkSize: chunkSize,
            prebufferBytes: prebuf,
            prebufferSeconds: waitSec,
            recommendation: "Native original quality · parallel buffering over \(probe.transport.uppercased())"
        )
    }

    static func mimeForFile(_ fileName: String) -> String {
        let ext = (fileName as NSString).pathExtension.lowercased()
        switch ext {
        case "mkv": return "video/x-matroska"
        case "mp4": return "video/mp4"
        case "m4v": return "video/x-m4v"
        case "mov": return "video/quicktime"
        case "webm": return "video/webm"
        case "avi": return "video/x-msvideo"
        case "ts", "m2ts": return "video/mp2t"
        case "srt": return "application/x-subrip; charset=utf-8"
        case "vtt": return "text/vtt; charset=utf-8"
        default: return "application/octet-stream"
        }
    }
}
