import CryptoKit
import XCTest
@testable import Svorrent

final class MeshSystemTests: XCTestCase {

    func testHmacAuthSignsVerifiesAndRejectsTampering() {
        let secret = String(repeating: "0123456789abcdef", count: 4)
        let now: Int64 = 1_765_000_000_000
        let headers = MeshProtocol.createAuthHeaders(
            secret: secret,
            method: "GET",
            path: "/mesh/catalog",
            deviceId: "dev_ios_01",
            nowMs: now
        )
        let (ok, id) = MeshProtocol.verifyAuthHeaders(
            headers: headers,
            method: "GET",
            path: "/mesh/catalog",
            resolveSecret: { $0 == "dev_ios_01" ? secret : nil },
            nowMs: now + 2000
        )
        XCTAssertTrue(ok)
        XCTAssertEqual(id, "dev_ios_01")

        let (badPath, _) = MeshProtocol.verifyAuthHeaders(
            headers: headers,
            method: "GET",
            path: "/mesh/media/other",
            resolveSecret: { _ in secret },
            nowMs: now + 2000
        )
        XCTAssertFalse(badPath)

        let (expired, _) = MeshProtocol.verifyAuthHeaders(
            headers: headers,
            method: "GET",
            path: "/mesh/catalog",
            resolveSecret: { _ in secret },
            nowMs: now + 10 * 60 * 1000
        )
        XCTAssertFalse(expired)
    }

    func testAes256GcmEnvelopeMatchesNodeAndAndroidWireLayout() throws {
        let secret = String(repeating: "f", count: 64)
        let plain = Data("Interstellar.2014.4K.Remux.mkv|secret-media-chunk".utf8)
        let aad = "svc-req:0123456789abcdef"
        let frame = try MeshProtocol.encryptEnvelope(meshSecret: secret, plaintext: plain, aad: aad)

        // Exact layout: 12B nonce + 16B GCM tag + ciphertext
        XCTAssertEqual(frame.count, 28 + plain.count)
        let decrypted = try MeshProtocol.decryptEnvelope(meshSecret: secret, frame: frame, aad: aad)
        XCTAssertEqual(decrypted, plain)

        var tampered = frame
        tampered[tampered.count - 1] ^= 0x01
        XCTAssertThrowsError(try MeshProtocol.decryptEnvelope(meshSecret: secret, frame: tampered, aad: aad))
    }

    func testPairingPayloadParsesUriAndSv1CodeWithPublicUdp() throws {
        let uri = "svorrent://pair?v=1&d=dev_mac_01&n=MacBook+Pro&p=macos&m=mesh_1234567890ab" +
            "&k=" + String(repeating: "c", count: 64) +
            "&t=tok_999&a=192.168.1.10:51590,10.29.35.104:51590&u=103.169.236.163:51594&r=https%3A%2F%2Frelay.example.com%3A51595"
        let sv1 = "SV1-\(MeshProtocol.base64UrlEncode(Data(uri.utf8)))"

        let p1 = try MeshProtocol.parsePairingInput(uri)
        let p2 = try MeshProtocol.parsePairingInput(sv1)

        XCTAssertEqual(p1, p2)
        XCTAssertEqual(p1.deviceId, "dev_mac_01")
        XCTAssertEqual(p1.deviceName, "MacBook Pro")
        XCTAssertEqual(p1.lanAddresses.count, 2)
        XCTAssertEqual(p1.publicUdpAddress, "103.169.236.163:51594")
        XCTAssertEqual(p1.relayUrl, "https://relay.example.com:51595")
    }

    private func makePatternData(count: Int, mul: Int, add: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        for i in 0..<count {
            bytes[i] = UInt8((i * mul + add) & 0xFF)
        }
        return Data(bytes)
    }

    func testCloudRelayMultiChunkFramingAndTopicHash() {
        let hash = MeshCloudRelay.deriveTopicHash(namespace: "pair", secret: "tok_abc")
        XCTAssertEqual(hash.count, 24)

        let reqId = Data([1, 2, 3, 4, 5, 6, 7, 8])
        let cipher = makePatternData(count: 220 * 1024, mul: 13, add: 7)
        let frames = MeshCloudRelay.encodeCloudFrames(kind: MeshCloudRelay.kindRes, reqIdBuf: reqId, fromDeviceId: "dev_mac", cipherBuf: cipher)
        XCTAssertEqual(frames.count, 3)

        var reassembled = Data()
        for (idx, frame) in frames.enumerated() {
            let dec = MeshCloudRelay.decodeCloudFrame(frame)
            XCTAssertNotNil(dec)
            XCTAssertEqual(dec?.chunkIdx, idx)
            XCTAssertEqual(dec?.totalChunks, 3)
            XCTAssertEqual(dec?.fromDeviceId, "dev_mac")
            reassembled.append(dec!.payload)
        }
        XCTAssertEqual(reassembled, cipher)
    }

    func testP2pUdpHolePunchAndTransferSurvivePacketLossAndStunDecode() throws {
        let secret = String(repeating: "d", count: 64)
        let payload = makePatternData(count: 128 * 1024, mul: 31, add: 17)
        let expectedSha = MeshProtocol.bytesToHex(Data(SHA256.hash(data: payload)))

        let host = MeshP2pUdp(
            getLocalDeviceId: { "dev_mac_host" },
            getLocalMeshSecret: { secret },
            getPeerSecrets: { [secret] },
            onVirtualRequest: { method, path, _, _, _ in
                if method == "GET" && path == "/mesh/media/sample" {
                    return MeshVirtualResponse(status: 206, headers: ["content-type": "application/octet-stream"], body: payload)
                }
                return MeshVirtualResponse(status: 404, headers: [:], body: Data())
            },
            preferredPort: 0,
            disablePublicRendezvous: true,
            simulateDropRate: 0.10
        )
        let client = MeshP2pUdp(
            getLocalDeviceId: { "dev_ios_client" },
            getLocalMeshSecret: { secret },
            getPeerSecrets: { [secret] },
            preferredPort: 0,
            disablePublicRendezvous: true
        )

        defer { client.stop(); host.stop() }
        let hostPort = host.start()
        _ = client.start()
        XCTAssertGreaterThan(hostPort, 0)

        let punched = try client.punchToPeerBlocking(
            targetDeviceId: "dev_mac_host",
            secret: secret,
            directEndpoints: ["127.0.0.1:\(hostPort)"],
            timeoutMs: 3000
        )
        XCTAssertEqual(punched.deviceId, "dev_mac_host")
        XCTAssertEqual(punched.port, hostPort)

        let resp = try client.requestPeerBlocking(
            targetDeviceId: "dev_mac_host",
            secret: secret,
            endpoint: punched,
            method: "GET",
            path: "/mesh/media/sample",
            timeoutMs: 10_000
        )
        XCTAssertEqual(resp.status, 206)
        XCTAssertEqual(MeshProtocol.bytesToHex(Data(SHA256.hash(data: resp.body))), expectedSha)

        // Verify RFC 5389 STUN XOR-MAPPED-ADDRESS decoding (103.169.236.163:51594)
        let txId = Data([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
        let cookie: UInt32 = 0x2112A442
        var stun = Data()
        stun.append(contentsOf: [0x01, 0x01, 0x00, 0x0C])
        var cBE = cookie.bigEndian
        withUnsafeBytes(of: &cBE) { stun.append(contentsOf: $0) }
        stun.append(txId)
        stun.append(contentsOf: [0x00, 0x20, 0x00, 0x08, 0x00, 0x01])
        let xPort = UInt16(51594) ^ UInt16(cookie >> 16)
        stun.append(UInt8(xPort >> 8))
        stun.append(UInt8(xPort & 0xFF))
        stun.append(103 ^ UInt8((cookie >> 24) & 0xFF))
        stun.append(169 ^ UInt8((cookie >> 16) & 0xFF))
        stun.append(236 ^ UInt8((cookie >> 8) & 0xFF))
        stun.append(163 ^ UInt8(cookie & 0xFF))

        let mapped = MeshP2pUdp.parseStunBindingResponse(stun, expectedTxId: txId)
        XCTAssertEqual(mapped?.0, "103.169.236.163")
        XCTAssertEqual(mapped?.1, 51594)
    }

    func testBencodeRoundTripAndStreamPlanner() {
        let dict: BencodeValue = .dict([
            "msg_type": .int(1),
            "name": .bytes(Data("Dune.mkv".utf8)),
            "files": .list([.int(1024), .bytes(Data("sub.srt".utf8))])
        ])
        let encoded = Bencode.encode(dict)
        let decoded = Bencode.decode(encoded)
        XCTAssertEqual(decoded?.value, dict)
        XCTAssertEqual(decoded?.consumed, encoded.count)

        let cloudPlan = MeshProtocol.computeStreamPlan(
            fileSize: 40 * 1024 * 1024 * 1024,
            mediaBitrateBps: 45_000_000,
            durationSec: 7200,
            probe: MeshBandwidthProbe(transport: "cloud", rttMs: 160, bitsPerSec: 5_200_000, jitterRatio: 0.1, hostSupportsTranscode: true),
            requestedQuality: "auto"
        )
        XCTAssertEqual(cloudPlan.mode, "hls-transcode")
        XCTAssertEqual(cloudPlan.preset, "1080p")
        XCTAssertTrue(cloudPlan.targetBitrateKbps >= 3200 && cloudPlan.targetBitrateKbps <= 4200)
        XCTAssertEqual(cloudPlan.chunkSize, 192 * 1024)

        let cloudMidPlan = MeshProtocol.computeStreamPlan(
            fileSize: 40 * 1024 * 1024 * 1024,
            mediaBitrateBps: 45_000_000,
            durationSec: 7200,
            probe: MeshBandwidthProbe(transport: "cloud", rttMs: 160, bitsPerSec: 3_000_000, jitterRatio: 0.1, hostSupportsTranscode: true),
            requestedQuality: "auto"
        )
        XCTAssertEqual(cloudMidPlan.mode, "hls-transcode")
        XCTAssertEqual(cloudMidPlan.preset, "720p")
        XCTAssertTrue(cloudMidPlan.targetBitrateKbps >= 1600 && cloudMidPlan.targetBitrateKbps <= 2400)

        let nativeRemuxPlan = MeshProtocol.computeStreamPlan(
            fileSize: 60 * 1024 * 1024 * 1024,
            mediaBitrateBps: 55_000_000,
            durationSec: 10200,
            probe: MeshBandwidthProbe(transport: "cloud", rttMs: 160, bitsPerSec: 8_000_000, jitterRatio: 0.1, hostSupportsTranscode: true),
            requestedQuality: "original"
        )
        XCTAssertEqual(nativeRemuxPlan.mode, "direct-buffered")
        XCTAssertEqual(nativeRemuxPlan.preset, "original")
        XCTAssertEqual(nativeRemuxPlan.chunkSize, 512 * 1024)
        XCTAssertEqual(nativeRemuxPlan.concurrency, 4)

        let awdlPlan = MeshProtocol.computeStreamPlan(
            fileSize: 60 * 1024 * 1024 * 1024,
            mediaBitrateBps: 55_000_000,
            durationSec: 10200,
            probe: MeshBandwidthProbe(transport: "awdl", rttMs: 3, bitsPerSec: 300_000_000, jitterRatio: 0.02, hostSupportsTranscode: true),
            requestedQuality: "auto"
        )
        XCTAssertTrue(awdlPlan.isLocal)
        XCTAssertEqual(awdlPlan.mode, "direct-lan")
        XCTAssertEqual(awdlPlan.preset, "original")

        let appleRaw = "https://is1-ssl.mzstatic.com/image/thumb/Video211/v4/8e/6a/6c/2000x3000_IPlayRocky.jpg/115x170bb.png"
        XCTAssertTrue(SearchRepository.upscaleAppleArtworkUrl(appleRaw).hasSuffix("/480x720bb.jpg"))
        let imdbRaw = "https://m.media-amazon.com/images/M/MV5BMTg1._V1_QL75_UX190_CR0,0,190,281_.jpg"
        XCTAssertTrue(SearchRepository.upscaleImdbArtworkUrl(imdbRaw).hasSuffix("._V1_UX480_.jpg"))

        // Auto-updater version & rolling build comparisons
        XCTAssertTrue(IosAutoUpdater.isNewerSemver(current: "1.0.12", candidate: "1.0.13"))
        XCTAssertFalse(IosAutoUpdater.isNewerSemver(current: "1.0.12", candidate: "1.0.12"))
        XCTAssertTrue(IosAutoUpdater.isMainBuildNewer(
            currentVersion: "1.0.12", currentBuild: 100, currentSha: "aaaaaaa",
            remoteVersion: "1.0.12", remoteBuild: 200, remoteShortSha: "bbbbbbb"
        ))
        XCTAssertFalse(IosAutoUpdater.isMainBuildNewer(
            currentVersion: "1.0.12", currentBuild: 200, currentSha: "bbbbbbb",
            remoteVersion: "1.0.12", remoteBuild: 200, remoteShortSha: "bbbbbbb"
        ))
    }
}
