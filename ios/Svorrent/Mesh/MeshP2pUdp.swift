import CryptoKit
import Darwin
import Foundation

struct UdpPeerEndpoint: Equatable {
    let deviceId: String
    let ip: String
    let port: Int
    let rttMs: Int
    let lastSeenAt: Int64
    var address: String { "\(ip):\(port)" }
}

/// 100% binary wire-compatible Swift port of backend/lib/mesh-p2p-udp.js & MeshP2pUdp.kt.
/// Provides RFC 5389 STUN discovery, BEP-15 UDP tracker rendezvous, NAT hole-punching,
/// and reliable AES-256-GCM fragmented UDP transport (`SVU1` / Svorrent-RUDP).
final class MeshP2pUdp {
    static let magic: [UInt8] = [0x53, 0x56, 0x55, 0x31] // "SVU1"
    static let pktPunch: UInt8 = 0x01
    static let pktPunchAck: UInt8 = 0x02
    static let pktReqFrag: UInt8 = 0x10
    static let pktResFrag: UInt8 = 0x12
    static let pktResNack: UInt8 = 0x13
    static let pktResAck: UInt8 = 0x14

    static let fragPayloadSize = 1100
    static let maxUdpEnvelopeBytes = 1024 * 1024
    static let stunMagicCookie: UInt32 = 0x2112A442
    static let bep15ProtocolId: UInt64 = 0x41727101980

    static let stunServers: [(String, Int)] = [
        ("stun.l.google.com", 19302),
        ("stun.cloudflare.com", 3478)
    ]

    static let rendezvousTrackers: [(String, Int)] = [
        ("tracker.opentrackr.org", 1337),
        ("open.stealth.si", 80),
        ("tracker.torrent.eu.org", 451),
        ("exodus.desync.com", 6969)
    ]

    static func deriveTag8(_ secret: String) -> Data {
        MeshProtocol.sha256Data("svu-tag:v1:\(secret)").prefix(8)
    }

    static func deriveRendezvousHash(namespace: String, secret: String) -> Data {
        MeshProtocol.sha256Data("svorrent-\(namespace):v1:\(secret)").prefix(20)
    }

    static func parseStunBindingResponse(_ data: Data, expectedTxId: Data) -> (String, Int)? {
        guard data.count >= 20, expectedTxId.count == 12 else { return nil }
        let msgType = (UInt16(data[0]) << 8) | UInt16(data[1])
        let msgLen = Int((UInt16(data[2]) << 8) | UInt16(data[3]))
        let cookie = (UInt32(data[4]) << 24) | (UInt32(data[5]) << 16) | (UInt32(data[6]) << 8) | UInt32(data[7])
        guard msgType == 0x0101, cookie == stunMagicCookie else { return nil }
        for i in 0..<12 { if data[8 + i] != expectedTxId[i] { return nil } }

        var off = 20
        let end = min(data.count, 20 + msgLen)
        var fallback: (String, Int)?
        while off + 4 <= end {
            let attrType = (UInt16(data[off]) << 8) | UInt16(data[off + 1])
            let attrLen = Int((UInt16(data[off + 2]) << 8) | UInt16(data[off + 3]))
            off += 4
            if off + attrLen > end { break }
            if (attrType == 0x0020 || attrType == 0x0001) && attrLen >= 8 && data[off + 1] == 0x01 {
                var port = Int((UInt16(data[off + 2]) << 8) | UInt16(data[off + 3]))
                var ipBytes = [data[off + 4], data[off + 5], data[off + 6], data[off + 7]]
                if attrType == 0x0020 {
                    port ^= Int(stunMagicCookie >> 16)
                    ipBytes[0] ^= UInt8((stunMagicCookie >> 24) & 0xFF)
                    ipBytes[1] ^= UInt8((stunMagicCookie >> 16) & 0xFF)
                    ipBytes[2] ^= UInt8((stunMagicCookie >> 8) & 0xFF)
                    ipBytes[3] ^= UInt8(stunMagicCookie & 0xFF)
                    return (ipBytes.map(String.init).joined(separator: "."), port)
                }
                fallback = (ipBytes.map(String.init).joined(separator: "."), port)
            }
            off += (attrLen + 3) & ~3
        }
        return fallback
    }

    private final class PendingStun {
        let txId: Data
        let sem = DispatchSemaphore(value: 0)
        var result: (String, Int)?
        init(txId: Data) { self.txId = txId }
    }

    private final class PendingBep15 {
        let sem = DispatchSemaphore(value: 0)
        var data: Data?
    }

    private final class PendingPunch {
        let sentAt: Int64
        let sem = DispatchSemaphore(value: 0)
        var endpoint: UdpPeerEndpoint?
        init(sentAt: Int64) { self.sentAt = sentAt }
    }

    private final class IncomingReq {
        let totalFrags: Int
        let secret: String
        var frags: [Data?]
        var received = 0
        let createdAt = MeshProtocol.nowMs()
        init(totalFrags: Int, secret: String) {
            self.totalFrags = totalFrags
            self.secret = secret
            self.frags = Array(repeating: nil, count: totalFrags)
        }
    }

    private final class SentResponse {
        let packets: [Data]
        let createdAt = MeshProtocol.nowMs()
        init(packets: [Data]) { self.packets = packets }
    }

    private final class PendingCall {
        let reqIdBuf: Data
        let secret: String
        let targetIp: String
        let targetPort: Int
        let reqPackets: [Data]
        let sem = DispatchSemaphore(value: 0)
        var totalFrags = 0
        var frags: [Data?] = []
        var receivedCount = 0
        var lastPacketAt: Int64 = MeshProtocol.nowMs()
        var reqRetries = 0
        var result: MeshVirtualResponse?
        var error: Error?

        init(reqIdBuf: Data, secret: String, targetIp: String, targetPort: Int, reqPackets: [Data]) {
            self.reqIdBuf = reqIdBuf
            self.secret = secret
            self.targetIp = targetIp
            self.targetPort = targetPort
            self.reqPackets = reqPackets
        }
    }

    private let getLocalDeviceId: () -> String
    private let getLocalMeshSecret: () -> String
    private let getPeerSecrets: () -> [String]
    private let onVirtualRequest: ((_ method: String, _ path: String, _ headers: [String: String], _ body: Data, _ remoteIp: String) -> MeshVirtualResponse)?
    private let preferredPort: Int
    let disablePublicRendezvous: Bool
    private let simulateDropRate: Double

    private let lock = NSLock()
    private let workQueue = DispatchQueue(label: "com.svorrent.p2pudp.work", attributes: .concurrent)
    private let rxQueue = DispatchQueue(label: "com.svorrent.p2pudp.rx", qos: .userInitiated)
    private var sockFd: Int32 = -1
    private var started = false
    private(set) var localPort = 0
    private(set) var publicIp = ""
    private(set) var publicPort = 0

    private var punchedPeers: [String: UdpPeerEndpoint] = [:]
    private var activePairingSecrets: [String: (String, Int64)] = [:]
    private var pendingStun: [String: PendingStun] = [:]
    private var pendingBep15: [UInt32: PendingBep15] = [:]
    private var pendingPunches: [String: PendingPunch] = [:]
    private var incomingReqs: [String: IncomingReq] = [:]
    private var sentResponses: [String: SentResponse] = [:]
    private var pendingCalls: [String: PendingCall] = [:]
    private var dnsCache: [String: (String, Int64)] = [:]
    private let peerIdBytes = Data("-SV1012-\(MeshProtocol.randomHex(6))".prefix(20).utf8)
    private var nackTimer: DispatchSourceTimer?
    private var keepaliveTimer: DispatchSourceTimer?

    init(
        getLocalDeviceId: @escaping () -> String,
        getLocalMeshSecret: @escaping () -> String,
        getPeerSecrets: @escaping () -> [String],
        onVirtualRequest: ((_ method: String, _ path: String, _ headers: [String: String], _ body: Data, _ remoteIp: String) -> MeshVirtualResponse)? = nil,
        preferredPort: Int = 51594,
        disablePublicRendezvous: Bool = false,
        simulateDropRate: Double = 0.0
    ) {
        self.getLocalDeviceId = getLocalDeviceId
        self.getLocalMeshSecret = getLocalMeshSecret
        self.getPeerSecrets = getPeerSecrets
        self.onVirtualRequest = onVirtualRequest
        self.preferredPort = preferredPort
        self.disablePublicRendezvous = disablePublicRendezvous
        self.simulateDropRate = simulateDropRate
    }

    @discardableResult
    func start() -> Int {
        lock.lock()
        if started {
            let p = localPort
            lock.unlock()
            return p
        }

        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else {
            lock.unlock()
            return 0
        }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 1, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        func tryBind(_ p: Int) -> Bool {
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = UInt16(p).bigEndian
            addr.sin_addr = in_addr(s_addr: INADDR_ANY)
            return withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
                }
            }
        }

        var bound = false
        if preferredPort > 0 {
            for p in preferredPort..<(preferredPort + 8) {
                if tryBind(p) { bound = true; break }
            }
        }
        if !bound { bound = tryBind(0) }
        guard bound else {
            Darwin.close(fd)
            lock.unlock()
            return 0
        }

        var boundAddr = sockaddr_in()
        var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &addrLen)
            }
        }
        let port = Int(UInt16(bigEndian: boundAddr.sin_port))
        sockFd = fd
        localPort = port
        started = true
        lock.unlock()

        rxQueue.async { [weak self] in self?.receiveLoop(fd: fd) }

        let nt = DispatchSource.makeTimerSource(queue: workQueue)
        nt.schedule(deadline: .now() + 0.1, repeating: 0.1)
        nt.setEventHandler { [weak self] in self?.tickPendingCalls() }
        nt.resume()
        lock.lock()
        nackTimer = nt
        lock.unlock()

        if !disablePublicRendezvous {
            workQueue.async { [weak self] in
                _ = self?.refreshStun()
                _ = self?.announceMeshRendezvous()
            }
            let kt = DispatchSource.makeTimerSource(queue: workQueue)
            kt.schedule(deadline: .now() + 22, repeating: 22)
            kt.setEventHandler { [weak self] in
                _ = self?.refreshStun()
                self?.keepPunchedPeersAlive()
            }
            kt.resume()
            lock.lock()
            keepaliveTimer = kt
            lock.unlock()
        }

        return port
    }

    func stop() {
        lock.lock()
        guard started else { lock.unlock(); return }
        started = false
        let fd = sockFd
        sockFd = -1
        localPort = 0
        nackTimer?.cancel(); nackTimer = nil
        keepaliveTimer?.cancel(); keepaliveTimer = nil
        let calls = Array(pendingCalls.values)
        pendingCalls.removeAll()
        activePairingSecrets.removeAll()
        incomingReqs.removeAll()
        sentResponses.removeAll()
        lock.unlock()

        if fd >= 0 { Darwin.close(fd) }
        for c in calls {
            c.error = MeshProtocolError.message("P2P UDP stopped")
            c.sem.signal()
        }
    }

    func getPublicAddressString() -> String {
        lock.lock()
        defer { lock.unlock() }
        return (!publicIp.isEmpty && publicPort > 0) ? "\(publicIp):\(publicPort)" : ""
    }

    func getPunchedPeer(_ deviceId: String) -> UdpPeerEndpoint? {
        lock.lock()
        defer { lock.unlock() }
        guard let e = punchedPeers[deviceId], MeshProtocol.nowMs() - e.lastSeenAt <= 75_000 else { return nil }
        return e
    }

    private func sendRaw(_ data: Data, ip: String, port: Int) {
        guard port > 0 && port <= 65535 else { return }
        if simulateDropRate > 0 && data.count > 25 && data[4] == Self.pktResFrag && Double.random(in: 0..<1) < simulateDropRate {
            return
        }
        lock.lock()
        let fd = sockFd
        lock.unlock()
        guard fd >= 0 else { return }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(port).bigEndian
        guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else { return }

        data.withUnsafeBytes { rawBuf in
            guard let ptr = rawBuf.baseAddress else { return }
            withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    _ = Darwin.sendto(fd, ptr, data.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
    }

    private func resolveIPv4(_ host: String) -> String? {
        var testAddr = in_addr()
        if inet_pton(AF_INET, host, &testAddr) == 1 { return host }

        let now = MeshProtocol.nowMs()
        lock.lock()
        if let cached = dnsCache[host], now - cached.1 < 10 * 60 * 1000 {
            lock.unlock()
            return cached.0
        }
        lock.unlock()

        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_DGRAM
        var res: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, nil, &hints, &res) == 0, let first = res else { return nil }
        defer { freeaddrinfo(res) }

        var ipStr = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        let sin = first.pointee.ai_addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
        var inAddr = sin.sin_addr
        guard inet_ntop(AF_INET, &inAddr, &ipStr, socklen_t(INET_ADDRSTRLEN)) != nil else { return nil }
        let resolved = String(cString: ipStr)
        lock.lock()
        dnsCache[host] = (resolved, now)
        lock.unlock()
        return resolved
    }

    @discardableResult
    func refreshStun() -> (String, Int)? {
        guard !disablePublicRendezvous else { return nil }
        for (host, port) in Self.stunServers {
            guard let ip = resolveIPv4(host) else { continue }
            let txId = MeshProtocol.randomBytes(12)
            var pkt = Data(capacity: 20)
            pkt.append(contentsOf: [0x00, 0x01, 0x00, 0x00])
            var cookieBE = Self.stunMagicCookie.bigEndian
            withUnsafeBytes(of: &cookieBE) { pkt.append(contentsOf: $0) }
            pkt.append(txId)

            let txKey = MeshProtocol.bytesToHex(txId)
            let pending = PendingStun(txId: txId)
            lock.lock(); pendingStun[txKey] = pending; lock.unlock()
            sendRaw(pkt, ip: ip, port: port)
            _ = pending.sem.wait(timeout: .now() + .milliseconds(1800))
            lock.lock(); pendingStun.removeValue(forKey: txKey); lock.unlock()

            if let res = pending.result {
                lock.lock()
                publicIp = res.0
                publicPort = res.1
                lock.unlock()
                return res
            }
        }
        return nil
    }

    func announceRendezvousHash(_ infoHash: Data, timeoutMs: Int = 2000) -> [(String, Int)] {
        guard !disablePublicRendezvous, infoHash.count == 20 else { return [] }
        lock.lock()
        let annPort = publicPort > 0 ? publicPort : localPort
        let myIp = publicIp
        let myPort = publicPort
        lock.unlock()
        guard annPort > 0 else { return [] }

        let group = DispatchGroup()
        let resLock = NSLock()
        var found: [String: (String, Int)] = [:]

        for (host, port) in Self.rendezvousTrackers {
            group.enter()
            workQueue.async { [weak self] in
                defer { group.leave() }
                guard let self = self, let ip = self.resolveIPv4(host) else { return }

                // 1. BEP-15 connect
                let tx1 = UInt32.random(in: 1...UInt32.max)
                var req = Data(capacity: 16)
                var protoBE = Self.bep15ProtocolId.bigEndian
                var act0 = UInt32(0).bigEndian
                var tx1BE = tx1.bigEndian
                withUnsafeBytes(of: &protoBE) { req.append(contentsOf: $0) }
                withUnsafeBytes(of: &act0) { req.append(contentsOf: $0) }
                withUnsafeBytes(of: &tx1BE) { req.append(contentsOf: $0) }

                let p1 = PendingBep15()
                self.lock.lock(); self.pendingBep15[tx1] = p1; self.lock.unlock()
                self.sendRaw(req, ip: ip, port: port)
                _ = p1.sem.wait(timeout: .now() + .milliseconds(timeoutMs))
                self.lock.lock(); self.pendingBep15.removeValue(forKey: tx1); self.lock.unlock()

                guard let cResp = p1.data, cResp.count >= 16 else { return }
                let act = (UInt32(cResp[0]) << 24) | (UInt32(cResp[1]) << 16) | (UInt32(cResp[2]) << 8) | UInt32(cResp[3])
                guard act == 0 else { return }
                let connIdBytes = cResp.subdata(in: 8..<16)

                // 2. BEP-15 announce (98 bytes)
                let tx2 = UInt32.random(in: 1...UInt32.max)
                var ann = Data(capacity: 98)
                ann.append(connIdBytes)
                var act1 = UInt32(1).bigEndian
                var tx2BE = tx2.bigEndian
                withUnsafeBytes(of: &act1) { ann.append(contentsOf: $0) }
                withUnsafeBytes(of: &tx2BE) { ann.append(contentsOf: $0) }
                ann.append(infoHash)
                ann.append(self.peerIdBytes)
                ann.append(Data(repeating: 0, count: 24)) // downloaded, left, uploaded
                var ev = UInt32(2).bigEndian
                var ip0 = UInt32(0).bigEndian
                var key = UInt32.random(in: 1...UInt32.max).bigEndian
                var numWant = Int32(20).bigEndian
                var pBE = UInt16(annPort).bigEndian
                withUnsafeBytes(of: &ev) { ann.append(contentsOf: $0) }
                withUnsafeBytes(of: &ip0) { ann.append(contentsOf: $0) }
                withUnsafeBytes(of: &key) { ann.append(contentsOf: $0) }
                withUnsafeBytes(of: &numWant) { ann.append(contentsOf: $0) }
                withUnsafeBytes(of: &pBE) { ann.append(contentsOf: $0) }

                let p2 = PendingBep15()
                self.lock.lock(); self.pendingBep15[tx2] = p2; self.lock.unlock()
                self.sendRaw(ann, ip: ip, port: port)
                _ = p2.sem.wait(timeout: .now() + .milliseconds(timeoutMs))
                self.lock.lock(); self.pendingBep15.removeValue(forKey: tx2); self.lock.unlock()

                guard let aResp = p2.data, aResp.count >= 20 else { return }
                let aAct = (UInt32(aResp[0]) << 24) | (UInt32(aResp[1]) << 16) | (UInt32(aResp[2]) << 8) | UInt32(aResp[3])
                guard aAct == 1 else { return }

                var off = 20
                while off + 6 <= aResp.count {
                    let pIp = "\(aResp[off]).\(aResp[off + 1]).\(aResp[off + 2]).\(aResp[off + 3])"
                    let pPort = (Int(aResp[off + 4]) << 8) | Int(aResp[off + 5])
                    if pPort > 0 && !(pIp == myIp && pPort == myPort) {
                        resLock.lock()
                        found["\(pIp):\(pPort)"] = (pIp, pPort)
                        resLock.unlock()
                    }
                    off += 6
                }
            }
        }
        _ = group.wait(timeout: .now() + .milliseconds(timeoutMs + 400))
        resLock.lock()
        defer { resLock.unlock() }
        return Array(found.values)
    }

    func startPairingRendezvous(pairToken: String, secret: String, ttlMs: Int64 = 5 * 60 * 1000) {
        guard !disablePublicRendezvous else { return }
        let expiresAt = MeshProtocol.nowMs() + ttlMs
        lock.lock()
        activePairingSecrets[pairToken] = (secret, expiresAt)
        lock.unlock()
        let hash = Self.deriveRendezvousHash(namespace: "pair", secret: pairToken)
        let tag8 = Self.deriveTag8(secret)

        workQueue.async { [weak self] in
            guard let self = self else { return }
            if self.getPublicAddressString().isEmpty { _ = self.refreshStun() }
            while MeshProtocol.nowMs() < expiresAt {
                self.lock.lock()
                let alive = self.started && self.activePairingSecrets[pairToken] != nil
                self.lock.unlock()
                if !alive { break }
                let peers = self.announceRendezvousHash(hash, timeoutMs: 1800)
                for (ip, port) in peers { self.punchWithSpray(ip: ip, port: port, tag8: tag8) }
                Thread.sleep(forTimeInterval: 2.5)
            }
            self.lock.lock()
            self.activePairingSecrets.removeValue(forKey: pairToken)
            self.lock.unlock()
        }
    }

    @discardableResult
    func announceMeshRendezvous() -> [(String, Int)] {
        guard !disablePublicRendezvous else { return [] }
        let secret = getLocalMeshSecret()
        guard secret.count >= 32 else { return [] }
        let hash = Self.deriveRendezvousHash(namespace: "mesh-p2p", secret: secret)
        let tag8 = Self.deriveTag8(secret)
        let peers = announceRendezvousHash(hash)
        for (ip, port) in peers { punchWithSpray(ip: ip, port: port, tag8: tag8) }
        return peers
    }

    private func buildPunchPacket(type: UInt8, tag8: Data, nonce8: Data, deviceId: String) -> Data {
        let idData = Data(String(deviceId.prefix(64)).utf8)
        var pkt = Data(capacity: 22 + idData.count)
        pkt.append(contentsOf: Self.magic)
        pkt.append(type)
        pkt.append(tag8.prefix(8))
        pkt.append(nonce8.prefix(8))
        pkt.append(UInt8(idData.count))
        pkt.append(idData)
        return pkt
    }

    private func punchWithSpray(ip: String, port: Int, tag8: Data) {
        let pkt = buildPunchPacket(type: Self.pktPunch, tag8: tag8, nonce8: MeshProtocol.randomBytes(8), deviceId: getLocalDeviceId())
        sendRaw(pkt, ip: ip, port: port)
        for delta in [1, 2, 3, 4, -1] {
            let p = port + delta
            if p >= 1024 && p <= 65535 { sendRaw(pkt, ip: ip, port: p) }
        }
    }

    private func keepPunchedPeersAlive() {
        let secret = getLocalMeshSecret()
        guard secret.count >= 32 else { return }
        let tag8 = Self.deriveTag8(secret)
        let now = MeshProtocol.nowMs()
        lock.lock()
        let copy = punchedPeers
        for (id, ep) in copy where now - ep.lastSeenAt > 90_000 {
            punchedPeers.removeValue(forKey: id)
        }
        let live = Array(punchedPeers.values)
        lock.unlock()
        for ep in live {
            let pkt = buildPunchPacket(type: Self.pktPunch, tag8: tag8, nonce8: MeshProtocol.randomBytes(8), deviceId: getLocalDeviceId())
            sendRaw(pkt, ip: ep.ip, port: ep.port)
        }
    }

    func punchToPeerBlocking(
        targetDeviceId: String = "",
        secret: String,
        directEndpoints: [String] = [],
        rendezvousHash: Data? = nil,
        timeoutMs: Int = 7000
    ) throws -> UdpPeerEndpoint {
        _ = start()
        if !disablePublicRendezvous && getPublicAddressString().isEmpty { _ = refreshStun() }

        let tag8 = Self.deriveTag8(secret)
        let tLock = NSLock()
        var targets: [String: (String, Int)] = [:]
        for raw in directEndpoints {
            if let ep = MeshProtocol.parseSafeEndpoint(raw) {
                targets[ep.address] = (ep.hostname, ep.port)
            }
        }
        if !targetDeviceId.isEmpty, let existing = getPunchedPeer(targetDeviceId) {
            targets[existing.address] = (existing.ip, existing.port)
        }

        let startTime = MeshProtocol.nowMs()
        let deadline = startTime + Int64(timeoutMs)
        var lastTrackerAt: Int64 = 0
        var trackerInFlight = false

        while MeshProtocol.nowMs() < deadline {
            let now = MeshProtocol.nowMs()
            if let rHash = rendezvousHash, !disablePublicRendezvous {
                tLock.lock()
                let shouldQuery = !trackerInFlight && (now - lastTrackerAt > 1800 || targets.isEmpty)
                if shouldQuery { trackerInFlight = true; lastTrackerAt = now }
                tLock.unlock()
                if shouldQuery {
                    workQueue.async { [weak self] in
                        defer { tLock.lock(); trackerInFlight = false; tLock.unlock() }
                        guard let self = self else { return }
                        let found = self.announceRendezvousHash(rHash, timeoutMs: 1800)
                        tLock.lock()
                        for (ip, port) in found { targets["\(ip):\(port)"] = (ip, port) }
                        tLock.unlock()
                    }
                }
            }

            tLock.lock()
            let list = Array(targets.values)
            tLock.unlock()

            var roundPending = [(String, PendingPunch)]()
            for (ip, port) in list {
                let nonce = MeshProtocol.randomBytes(8)
                let nKey = MeshProtocol.bytesToHex(nonce)
                let p = PendingPunch(sentAt: MeshProtocol.nowMs())
                lock.lock(); pendingPunches[nKey] = p; lock.unlock()
                roundPending.append((nKey, p))
                if let resolvedIp = resolveIPv4(ip) {
                    let pkt = buildPunchPacket(type: Self.pktPunch, tag8: tag8, nonce8: nonce, deviceId: getLocalDeviceId())
                    sendRaw(pkt, ip: resolvedIp, port: port)
                }
            }

            let waitEnd = min(deadline, MeshProtocol.nowMs() + 380)
            while MeshProtocol.nowMs() < waitEnd {
                for (_, p) in roundPending {
                    if let ack = p.endpoint {
                        lock.lock(); for (k, _) in roundPending { pendingPunches.removeValue(forKey: k) }; lock.unlock()
                        return ack
                    }
                }
                if !targetDeviceId.isEmpty, let direct = getPunchedPeer(targetDeviceId), direct.lastSeenAt >= startTime {
                    lock.lock(); for (k, _) in roundPending { pendingPunches.removeValue(forKey: k) }; lock.unlock()
                    return direct
                }
                Thread.sleep(forTimeInterval: 0.03)
            }
            lock.lock(); for (k, _) in roundPending { pendingPunches.removeValue(forKey: k) }; lock.unlock()
        }
        throw MeshProtocolError.message("Direct P2P UDP hole-punching timed out")
    }

    func requestPeerBlocking(
        targetDeviceId: String = "",
        secret: String,
        endpoint: UdpPeerEndpoint? = nil,
        method: String = "GET",
        path: String = "/mesh/ping",
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutMs: Int = 15_000
    ) throws -> MeshVirtualResponse {
        _ = start()
        let resolved: UdpPeerEndpoint
        if let ep = endpoint {
            resolved = ep
        } else if !targetDeviceId.isEmpty, let existing = getPunchedPeer(targetDeviceId) {
            resolved = existing
        } else {
            resolved = try punchToPeerBlocking(
                targetDeviceId: targetDeviceId,
                secret: secret,
                rendezvousHash: Self.deriveRendezvousHash(namespace: "mesh-p2p", secret: secret),
                timeoutMs: min(timeoutMs, 6000)
            )
        }

        let targetIp = resolveIPv4(resolved.ip) ?? resolved.ip
        let reqIdBuf = MeshProtocol.randomBytes(8)
        let reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
        let tag8 = Self.deriveTag8(secret)

        let clear = try MeshProtocol.packClearEnvelope(meta: [
            "method": method,
            "path": path,
            "headers": headers
        ], body: body)
        let cipher = try MeshProtocol.encryptEnvelope(meshSecret: secret, plaintext: clear, aad: "svu-req:\(reqIdHex)")

        let totalFrags = max(1, Int(ceil(Double(cipher.count) / Double(Self.fragPayloadSize))))
        var reqPackets = [Data]()
        reqPackets.reserveCapacity(totalFrags)
        for i in 0..<totalFrags {
            let s = i * Self.fragPayloadSize
            let e = min(cipher.count, s + Self.fragPayloadSize)
            var pkt = Data(capacity: 25 + (e - s))
            pkt.append(contentsOf: Self.magic)
            pkt.append(Self.pktReqFrag)
            pkt.append(reqIdBuf)
            pkt.append(UInt8((i >> 8) & 0xFF))
            pkt.append(UInt8(i & 0xFF))
            pkt.append(UInt8((totalFrags >> 8) & 0xFF))
            pkt.append(UInt8(totalFrags & 0xFF))
            pkt.append(tag8)
            pkt.append(cipher.subdata(in: s..<e))
            reqPackets.append(pkt)
        }

        let call = PendingCall(reqIdBuf: reqIdBuf, secret: secret, targetIp: targetIp, targetPort: resolved.port, reqPackets: reqPackets)
        lock.lock(); pendingCalls[reqIdHex] = call; lock.unlock()
        for p in reqPackets { sendRaw(p, ip: targetIp, port: resolved.port) }

        let waitRes = call.sem.wait(timeout: .now() + .milliseconds(timeoutMs))
        lock.lock(); pendingCalls.removeValue(forKey: reqIdHex); lock.unlock()
        if waitRes == .timedOut { throw MeshProtocolError.message("P2P UDP request timed out (\(timeoutMs)ms)") }
        if let err = call.error { throw err }
        guard let res = call.result else { throw MeshProtocolError.message("Empty P2P UDP response") }
        return res
    }

    private func tickPendingCalls() {
        let now = MeshProtocol.nowMs()
        var toSend = [(Data, String, Int)]()

        lock.lock()
        for (_, call) in pendingCalls {
            let idle = now - call.lastPacketAt
            if call.totalFrags == 0 {
                if idle >= 550 && call.reqRetries < 6 {
                    call.reqRetries += 1
                    call.lastPacketAt = now
                    for p in call.reqPackets { toSend.append((p, call.targetIp, call.targetPort)) }
                }
                continue
            }
            if idle >= 90 && call.receivedCount < call.totalFrags {
                var missing = [UInt32]()
                for i in 0..<call.totalFrags {
                    if call.frags[i] == nil {
                        missing.append(UInt32(i))
                        if missing.count >= 240 { break }
                    }
                }
                if !missing.isEmpty {
                    var nack = Data(capacity: 15 + missing.count * 4)
                    nack.append(contentsOf: Self.magic)
                    nack.append(Self.pktResNack)
                    nack.append(call.reqIdBuf)
                    nack.append(UInt8((missing.count >> 8) & 0xFF))
                    nack.append(UInt8(missing.count & 0xFF))
                    for idx in missing {
                        var be = idx.bigEndian
                        withUnsafeBytes(of: &be) { nack.append(contentsOf: $0) }
                    }
                    toSend.append((nack, call.targetIp, call.targetPort))
                    call.lastPacketAt = now
                }
            }
        }
        incomingReqs = incomingReqs.filter { now - $0.value.createdAt <= 15_000 }
        sentResponses = sentResponses.filter { now - $0.value.createdAt <= 25_000 }
        lock.unlock()

        for (pkt, ip, port) in toSend { sendRaw(pkt, ip: ip, port: port) }
    }

    private func receiveLoop(fd: Int32) {
        var buf = [UInt8](repeating: 0, count: 2048)
        while true {
            lock.lock()
            let alive = started && sockFd == fd
            lock.unlock()
            if !alive { break }

            var srcAddr = sockaddr_in()
            var srcLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let n = withUnsafeMutablePointer(to: &srcAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.recvfrom(fd, &buf, buf.count, 0, sa, &srcLen)
                }
            }
            if n <= 0 { continue }
            var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            var inAddr = srcAddr.sin_addr
            guard inet_ntop(AF_INET, &inAddr, &ipBuf, socklen_t(INET_ADDRSTRLEN)) != nil else { continue }
            let ip = String(cString: ipBuf)
            let port = Int(UInt16(bigEndian: srcAddr.sin_port))
            onPacket(Data(buf.prefix(n)), ip: ip, port: port)
        }
    }

    private func onPacket(_ msg: Data, ip: String, port: Int) {
        guard msg.count >= 5 else { return }

        // 1. Svorrent-RUDP ("SVU1")
        if msg[0] == Self.magic[0] && msg[1] == Self.magic[1] && msg[2] == Self.magic[2] && msg[3] == Self.magic[3] {
            switch msg[4] {
            case Self.pktPunch: handlePunch(msg, ip: ip, port: port)
            case Self.pktPunchAck: handlePunchAck(msg, ip: ip, port: port)
            case Self.pktReqFrag: handleReqFrag(msg, ip: ip, port: port)
            case Self.pktResFrag: handleResFrag(msg)
            case Self.pktResNack: handleResNack(msg, ip: ip, port: port)
            case Self.pktResAck: handleResAck(msg)
            default: break
            }
            return
        }

        // 2. STUN Binding Success
        if msg.count >= 20 {
            let cookie = (UInt32(msg[4]) << 24) | (UInt32(msg[5]) << 16) | (UInt32(msg[6]) << 8) | UInt32(msg[7])
            if cookie == Self.stunMagicCookie {
                let txKey = MeshProtocol.bytesToHex(msg.subdata(in: 8..<20))
                lock.lock(); let pending = pendingStun[txKey]; lock.unlock()
                if let p = pending, let parsed = Self.parseStunBindingResponse(msg, expectedTxId: p.txId) {
                    p.result = parsed
                    p.sem.signal()
                }
                return
            }
        }

        // 3. BEP-15 UDP tracker response
        if msg.count >= 16 {
            let action = (UInt32(msg[0]) << 24) | (UInt32(msg[1]) << 16) | (UInt32(msg[2]) << 8) | UInt32(msg[3])
            if action == 0 || action == 1 {
                let txId = (UInt32(msg[4]) << 24) | (UInt32(msg[5]) << 16) | (UInt32(msg[6]) << 8) | UInt32(msg[7])
                lock.lock(); let pending = pendingBep15[txId]; lock.unlock()
                if let p = pending {
                    p.data = msg
                    p.sem.signal()
                }
            }
        }
    }

    private func secretMatchingTag(_ tag8: Data) -> String? {
        let local = getLocalMeshSecret()
        if local.count >= 32 && Self.deriveTag8(local) == tag8 { return local }
        for s in getPeerSecrets() where s.count >= 32 {
            if Self.deriveTag8(s) == tag8 { return s }
        }
        let now = MeshProtocol.nowMs()
        lock.lock()
        let active = Array(activePairingSecrets.values)
        lock.unlock()
        for (sec, exp) in active where exp > now {
            if Self.deriveTag8(sec) == tag8 { return sec }
        }
        return nil
    }

    private func handlePunch(_ msg: Data, ip: String, port: Int) {
        guard msg.count >= 22 else { return }
        let tag8 = msg.subdata(in: 5..<13)
        let nonce8 = msg.subdata(in: 13..<21)
        let idLen = Int(msg[21])
        guard 22 + idLen <= msg.count, secretMatchingTag(tag8) != nil else { return }
        let remoteId = String(data: msg.subdata(in: 22..<(22 + idLen)), encoding: .utf8) ?? ""
        if !remoteId.isEmpty && remoteId != getLocalDeviceId() {
            lock.lock()
            let prevRtt = punchedPeers[remoteId]?.rttMs ?? 25
            punchedPeers[remoteId] = UdpPeerEndpoint(deviceId: remoteId, ip: ip, port: port, rttMs: prevRtt, lastSeenAt: MeshProtocol.nowMs())
            lock.unlock()
        }
        let ack = buildPunchPacket(type: Self.pktPunchAck, tag8: tag8, nonce8: nonce8, deviceId: getLocalDeviceId())
        sendRaw(ack, ip: ip, port: port)
    }

    private func handlePunchAck(_ msg: Data, ip: String, port: Int) {
        guard msg.count >= 22 else { return }
        let nonce8 = msg.subdata(in: 13..<21)
        let idLen = Int(msg[21])
        guard 22 + idLen <= msg.count else { return }
        let remoteId = String(data: msg.subdata(in: 22..<(22 + idLen)), encoding: .utf8) ?? ""
        let nKey = MeshProtocol.bytesToHex(nonce8)
        lock.lock()
        let pending = pendingPunches[nKey]
        let rtt = pending != nil ? max(1, Int(MeshProtocol.nowMs() - pending!.sentAt)) : 25
        let ep = UdpPeerEndpoint(deviceId: remoteId, ip: ip, port: port, rttMs: rtt, lastSeenAt: MeshProtocol.nowMs())
        if !remoteId.isEmpty && remoteId != getLocalDeviceId() {
            punchedPeers[remoteId] = ep
        }
        lock.unlock()
        if let p = pending {
            p.endpoint = ep
            p.sem.signal()
        }
    }

    private func handleReqFrag(_ msg: Data, ip: String, port: Int) {
        guard let handler = onVirtualRequest, msg.count >= 25 else { return }
        let reqIdBuf = msg.subdata(in: 5..<13)
        let reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
        let fragIdx = (Int(msg[13]) << 8) | Int(msg[14])
        let totalFrags = (Int(msg[15]) << 8) | Int(msg[16])
        let tag8 = msg.subdata(in: 17..<25)
        let payload = msg.subdata(in: 25..<msg.count)
        guard totalFrags > 0, totalFrags <= 1000, fragIdx < totalFrags else { return }
        guard let secret = secretMatchingTag(tag8) else { return }

        lock.lock()
        if let cached = sentResponses[reqIdHex] {
            lock.unlock()
            sendPacedFragments(cached.packets, ip: ip, port: port)
            return
        }
        let entry = incomingReqs[reqIdHex] ?? {
            let e = IncomingReq(totalFrags: totalFrags, secret: secret)
            incomingReqs[reqIdHex] = e
            return e
        }()
        if entry.frags[fragIdx] == nil {
            entry.frags[fragIdx] = payload
            entry.received += 1
        }
        var assembled: Data?
        if entry.received == entry.totalFrags {
            var out = Data()
            for f in entry.frags { if let d = f { out.append(d) } }
            assembled = out
            incomingReqs.removeValue(forKey: reqIdHex)
        }
        lock.unlock()

        guard let cipher = assembled else { return }
        workQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                let clear = try MeshProtocol.decryptEnvelope(meshSecret: secret, frame: cipher, aad: "svu-req:\(reqIdHex)")
                let (meta, body) = try MeshProtocol.unpackClearEnvelope(clear)
                var hdrs = [String: String]()
                if let hObj = meta["headers"] as? [String: Any] {
                    for (k, v) in hObj { hdrs[k.lowercased()] = "\(v)" }
                }
                let resp = handler((meta["method"] as? String) ?? "GET", (meta["path"] as? String) ?? "/", hdrs, body, "p2p:\(ip):\(port)")
                let respBody = resp.body.count > Self.maxUdpEnvelopeBytes ? resp.body.prefix(Self.maxUdpEnvelopeBytes) : resp.body
                let respClear = try MeshProtocol.packClearEnvelope(meta: ["status": resp.status, "headers": resp.headers], body: respBody)
                let respCipher = try MeshProtocol.encryptEnvelope(meshSecret: secret, plaintext: respClear, aad: "svu-res:\(reqIdHex)")
                let respTotal = max(1, Int(ceil(Double(respCipher.count) / Double(Self.fragPayloadSize))))
                var packets = [Data]()
                packets.reserveCapacity(respTotal)
                for i in 0..<respTotal {
                    let s = i * Self.fragPayloadSize
                    let e = min(respCipher.count, s + Self.fragPayloadSize)
                    var pkt = Data(capacity: 21 + (e - s))
                    pkt.append(contentsOf: Self.magic)
                    pkt.append(Self.pktResFrag)
                    pkt.append(reqIdBuf)
                    var iBE = UInt32(i).bigEndian
                    var tBE = UInt32(respTotal).bigEndian
                    withUnsafeBytes(of: &iBE) { pkt.append(contentsOf: $0) }
                    withUnsafeBytes(of: &tBE) { pkt.append(contentsOf: $0) }
                    pkt.append(respCipher.subdata(in: s..<e))
                    packets.append(pkt)
                }
                self.lock.lock()
                self.sentResponses[reqIdHex] = SentResponse(packets: packets)
                self.lock.unlock()
                self.sendPacedFragments(packets, ip: ip, port: port)
            } catch {}
        }
    }

    private func sendPacedFragments(_ packets: [Data], ip: String, port: Int) {
        if packets.count <= 24 {
            for p in packets { sendRaw(p, ip: ip, port: port) }
            return
        }
        workQueue.async { [weak self] in
            var idx = 0
            while let self = self, idx < packets.count {
                let end = min(packets.count, idx + 16)
                while idx < end {
                    self.sendRaw(packets[idx], ip: ip, port: port)
                    idx += 1
                }
                if idx < packets.count { Thread.sleep(forTimeInterval: 0.002) }
            }
        }
    }

    private func handleResFrag(_ msg: Data) {
        guard msg.count >= 21 else { return }
        let reqIdHex = MeshProtocol.bytesToHex(msg.subdata(in: 5..<13))
        let fragIdx = Int((UInt32(msg[13]) << 24) | (UInt32(msg[14]) << 16) | (UInt32(msg[15]) << 8) | UInt32(msg[16]))
        let totalFrags = Int((UInt32(msg[17]) << 24) | (UInt32(msg[18]) << 16) | (UInt32(msg[19]) << 8) | UInt32(msg[20]))
        guard totalFrags > 0, totalFrags <= 2000, fragIdx >= 0, fragIdx < totalFrags else { return }

        lock.lock()
        guard let call = pendingCalls[reqIdHex] else { lock.unlock(); return }
        if call.totalFrags == 0 {
            call.totalFrags = totalFrags
            call.frags = Array(repeating: nil, count: totalFrags)
        }
        guard totalFrags == call.totalFrags else { lock.unlock(); return }
        call.lastPacketAt = MeshProtocol.nowMs()
        if call.frags[fragIdx] == nil {
            call.frags[fragIdx] = msg.subdata(in: 21..<msg.count)
            call.receivedCount += 1
        }
        var assembled: Data?
        if call.receivedCount == call.totalFrags {
            var out = Data()
            for f in call.frags { if let d = f { out.append(d) } }
            assembled = out
        }
        lock.unlock()

        if let cipher = assembled {
            var ack = Data(capacity: 13)
            ack.append(contentsOf: Self.magic)
            ack.append(Self.pktResAck)
            ack.append(call.reqIdBuf)
            sendRaw(ack, ip: call.targetIp, port: call.targetPort)

            do {
                let clear = try MeshProtocol.decryptEnvelope(meshSecret: call.secret, frame: cipher, aad: "svu-res:\(reqIdHex)")
                let (meta, body) = try MeshProtocol.unpackClearEnvelope(clear)
                var hdrs = [String: String]()
                if let hObj = meta["headers"] as? [String: Any] {
                    for (k, v) in hObj { hdrs[k.lowercased()] = "\(v)" }
                }
                call.result = MeshVirtualResponse(status: (meta["status"] as? Int) ?? 200, headers: hdrs, body: body)
            } catch {
                call.error = error
            }
            call.sem.signal()
        }
    }

    private func handleResNack(_ msg: Data, ip: String, port: Int) {
        guard msg.count >= 15 else { return }
        let reqIdHex = MeshProtocol.bytesToHex(msg.subdata(in: 5..<13))
        lock.lock(); let cached = sentResponses[reqIdHex]; lock.unlock()
        guard let resp = cached else { return }
        let count = (Int(msg[13]) << 8) | Int(msg[14])
        var resend = [Data]()
        var off = 15
        for _ in 0..<count {
            if off + 4 > msg.count { break }
            let idx = Int((UInt32(msg[off]) << 24) | (UInt32(msg[off + 1]) << 16) | (UInt32(msg[off + 2]) << 8) | UInt32(msg[off + 3]))
            off += 4
            if idx >= 0 && idx < resp.packets.count { resend.append(resp.packets[idx]) }
        }
        sendPacedFragments(resend, ip: ip, port: port)
    }

    private func handleResAck(_ msg: Data) {
        guard msg.count >= 13 else { return }
        let reqIdHex = MeshProtocol.bytesToHex(msg.subdata(in: 5..<13))
        lock.lock()
        sentResponses.removeValue(forKey: reqIdHex)
        lock.unlock()
    }
}
