import Foundation
import Network

struct CloudBrokerSpec {
    let id: String
    let host: String
    let port: UInt16
}

struct DecodedCloudFrame {
    let kind: UInt8
    let reqIdBuf: Data
    let reqIdHex: String
    let chunkIdx: Int
    let totalChunks: Int
    let fromDeviceId: String
    let payload: Data
}

/// 100% binary wire-compatible Swift port of backend/lib/mesh-cloud-relay.js & MeshCloudRelay.kt.
/// Uses Apple Network.framework TLS 1.3 outbound connections to redundant public brokers
/// so iPhone on 5G connects seamlessly to Mac/Windows/Android behind Campus Wi-Fi or firewalls.
final class MeshCloudRelay {
    static let magic: [UInt8] = [0x53, 0x56, 0x43, 0x31] // "SVC1"
    static let kindReq: UInt8 = 0x01
    static let kindRes: UInt8 = 0x02
    static let maxSliceBytes = 96 * 1024
    static let maxTotalChunks = 48
    static let maxEnvelopeBody = 4 * 1024 * 1024

    static let defaultBrokers: [CloudBrokerSpec] = [
        CloudBrokerSpec(id: "hivemq", host: "broker.hivemq.com", port: 8883),
        CloudBrokerSpec(id: "emqx", host: "broker.emqx.io", port: 8883)
    ]

    static func deriveTopicHash(namespace: String, secret: String) -> String {
        String(MeshProtocol.sha256Hex("sv-cloud-\(namespace):v1:\(secret)").prefix(24))
    }

    static func encodeCloudFrames(kind: UInt8, reqIdBuf: Data, fromDeviceId: String, cipherBuf: Data) -> [Data] {
        let fromData = Data(String(fromDeviceId.prefix(64)).utf8)
        let totalChunks = max(1, Int(ceil(Double(cipherBuf.count) / Double(maxSliceBytes))))
        var frames = [Data]()
        frames.reserveCapacity(totalChunks)
        for i in 0..<totalChunks {
            let start = i * maxSliceBytes
            let end = min(cipherBuf.count, start + maxSliceBytes)
            var frame = Data(capacity: 18 + fromData.count + (end - start))
            frame.append(contentsOf: magic)
            frame.append(kind)
            frame.append(reqIdBuf.prefix(8))
            frame.append(UInt8((i >> 8) & 0xFF))
            frame.append(UInt8(i & 0xFF))
            frame.append(UInt8((totalChunks >> 8) & 0xFF))
            frame.append(UInt8(totalChunks & 0xFF))
            frame.append(UInt8(fromData.count))
            frame.append(fromData)
            frame.append(cipherBuf.subdata(in: start..<end))
            frames.append(frame)
        }
        return frames
    }

    static func decodeCloudFrame(_ data: Data) -> DecodedCloudFrame? {
        guard data.count >= 18 else { return nil }
        guard data[0] == magic[0], data[1] == magic[1], data[2] == magic[2], data[3] == magic[3] else { return nil }
        let kind = data[4]
        let reqIdBuf = data.subdata(in: 5..<13)
        let reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
        let chunkIdx = (Int(data[13]) << 8) | Int(data[14])
        let totalChunks = (Int(data[15]) << 8) | Int(data[16])
        let fromLen = Int(data[17])
        guard totalChunks > 0, totalChunks <= maxTotalChunks, chunkIdx < totalChunks, 18 + fromLen <= data.count else {
            return nil
        }
        let fromId = String(data: data.subdata(in: 18..<(18 + fromLen)), encoding: .utf8) ?? ""
        let payload = data.subdata(in: (18 + fromLen)..<data.count)
        return DecodedCloudFrame(kind: kind, reqIdBuf: reqIdBuf, reqIdHex: reqIdHex, chunkIdx: chunkIdx, totalChunks: totalChunks, fromDeviceId: fromId, payload: payload)
    }

    // MQTT 3.1.1 packet builders
    private static func encodeVarInt(_ value: Int) -> Data {
        var out = Data()
        var v = value
        repeat {
            var b = UInt8(v % 128)
            v /= 128
            if v > 0 { b |= 128 }
            out.append(b)
        } while v > 0
        return out
    }

    private static func encodeMqttStr(_ s: String) -> Data {
        let bytes = Data(s.utf8)
        var out = Data(capacity: 2 + bytes.count)
        out.append(UInt8((bytes.count >> 8) & 0xFF))
        out.append(UInt8(bytes.count & 0xFF))
        out.append(bytes)
        return out
    }

    private static func buildMqttPacket(_ header: UInt8, body: Data) -> Data {
        var out = Data()
        out.append(header)
        out.append(encodeVarInt(body.count))
        out.append(body)
        return out
    }

    private static func buildConnectPacket(clientId: String, keepAlive: UInt16 = 30) -> Data {
        var body = Data([0x00, 0x04, 0x4D, 0x51, 0x54, 0x54, 0x04, 0x02, UInt8(keepAlive >> 8), UInt8(keepAlive & 0xFF)])
        body.append(encodeMqttStr(clientId))
        return buildMqttPacket(0x10, body: body)
    }

    private static func buildSubscribePacket(pid: UInt16, topic: String) -> Data {
        var body = Data([UInt8(pid >> 8), UInt8(pid & 0xFF)])
        body.append(encodeMqttStr(topic))
        body.append(0x00)
        return buildMqttPacket(0x82, body: body)
    }

    private static func buildUnsubscribePacket(pid: UInt16, topic: String) -> Data {
        var body = Data([UInt8(pid >> 8), UInt8(pid & 0xFF)])
        body.append(encodeMqttStr(topic))
        return buildMqttPacket(0xA2, body: body)
    }

    private static func buildPublishPacket(topic: String, payload: Data) -> Data {
        var body = encodeMqttStr(topic)
        body.append(payload)
        return buildMqttPacket(0x30, body: body)
    }

    private static let pingReq = Data([0xC0, 0x00])

    private final class BrokerConn {
        let spec: CloudBrokerSpec
        let useTLS: Bool
        let queue: DispatchQueue
        weak var owner: MeshCloudRelay?

        private var conn: NWConnection?
        private var rxBuffer = Data()
        private var subscriptions = Set<String>()
        private var packetId: UInt16 = 1
        private var backoffSec: Double = 1.5
        private var stopped = false
        private(set) var isConnected = false
        private var lastRxAt: Int64 = 0
        private var awaitingPongSince: Int64 = 0
        private let stateLock = NSLock()

        init(spec: CloudBrokerSpec, useTLS: Bool, owner: MeshCloudRelay) {
            self.spec = spec
            self.useTLS = useTLS
            self.owner = owner
            self.queue = DispatchQueue(label: "com.svorrent.cloud.\(spec.id)", qos: .userInitiated)
        }

        func start() {
            queue.async { [weak self] in
                self?.stopped = false
                self?.connect()
            }
        }

        func stop() {
            queue.async { [weak self] in
                guard let self = self else { return }
                self.stopped = true
                self.setConnected(false)
                self.setAwaitingPong(0)
                self.conn?.cancel()
                self.conn = nil
            }
        }

        func forceReconnect() {
            queue.async { [weak self] in
                guard let self = self, !self.stopped else { return }
                let old = self.conn
                self.conn = nil
                self.setConnected(false)
                self.setAwaitingPong(0)
                self.backoffSec = 0.3
                old?.cancel()
                self.queue.asyncAfter(deadline: .now() + 0.15) { [weak self] in
                    self?.connect()
                }
            }
        }

        private func setConnected(_ val: Bool) {
            stateLock.lock()
            isConnected = val
            stateLock.unlock()
            owner?.onConnectionStateChanged?()
        }

        private func markRxNow() {
            let now = MeshProtocol.nowMs()
            stateLock.lock()
            lastRxAt = now
            awaitingPongSince = 0
            stateLock.unlock()
        }

        private func setAwaitingPong(_ val: Int64) {
            stateLock.lock()
            awaitingPongSince = val
            stateLock.unlock()
        }

        func connectedSnapshot() -> Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            return isConnected
        }

        func lastRxSnapshot() -> Int64 {
            stateLock.lock()
            defer { stateLock.unlock() }
            return lastRxAt
        }

        func isStale(now: Int64, maxIdleMs: Int64) -> Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            return !isConnected || awaitingPongSince > 0 || (now - lastRxAt) >= maxIdleMs
        }

        private func nextPid() -> UInt16 {
            packetId = packetId >= 65534 ? 1 : packetId + 1
            return packetId
        }

        func subscribe(_ topic: String) {
            queue.async { [weak self] in
                guard let self = self else { return }
                self.subscriptions.insert(topic)
                if self.isConnected, let c = self.conn {
                    self.send(MeshCloudRelay.buildSubscribePacket(pid: self.nextPid(), topic: topic), on: c)
                }
            }
        }

        func ensureSubscribed(_ topic: String) {
            queue.async { [weak self] in
                guard let self = self else { return }
                let (inserted, _) = self.subscriptions.insert(topic)
                if inserted, self.isConnected, let c = self.conn {
                    self.send(MeshCloudRelay.buildSubscribePacket(pid: self.nextPid(), topic: topic), on: c)
                }
            }
        }

        func unsubscribe(_ topic: String) {
            queue.async { [weak self] in
                guard let self = self else { return }
                self.subscriptions.remove(topic)
                if self.isConnected, let c = self.conn {
                    self.send(MeshCloudRelay.buildUnsubscribePacket(pid: self.nextPid(), topic: topic), on: c)
                }
            }
        }

        func publish(topic: String, payload: Data) {
            queue.async { [weak self] in
                guard let self = self, self.isConnected, let c = self.conn else { return }
                self.send(MeshCloudRelay.buildPublishPacket(topic: topic, payload: payload), on: c)
            }
        }

        func sendPing() {
            queue.async { [weak self] in
                guard let self = self, self.isConnected, let c = self.conn else { return }
                self.stateLock.lock()
                if self.awaitingPongSince == 0 {
                    self.awaitingPongSince = MeshProtocol.nowMs()
                }
                self.stateLock.unlock()
                self.send(MeshCloudRelay.pingReq, on: c)
            }
        }

        func checkWatchdog(now: Int64, pongTimeoutMs: Int64, maxIdleMs: Int64) {
            queue.async { [weak self] in
                guard let self = self, self.isConnected else { return }
                self.stateLock.lock()
                let pongStart = self.awaitingPongSince
                let rxAt = self.lastRxAt
                self.stateLock.unlock()
                let pongTimedOut = pongStart > 0 && (now - pongStart) >= pongTimeoutMs
                let idleTimedOut = rxAt > 0 && (now - rxAt) >= maxIdleMs
                if pongTimedOut || idleTimedOut {
                    self.forceReconnect()
                }
            }
        }

        private func send(_ data: Data, on connection: NWConnection) {
            connection.send(content: data, completion: .contentProcessed { [weak self] err in
                if err != nil {
                    self?.queue.async { [weak self] in
                        guard let self = self, self.conn === connection else { return }
                        connection.cancel()
                        self.handleDisconnect(connection, fast: true)
                    }
                }
            })
        }

        private func connect() {
            guard !stopped else { return }
            conn?.cancel()
            rxBuffer.removeAll(keepingCapacity: true)

            let params: NWParameters
            if useTLS {
                let tlsOpts = NWProtocolTLS.Options()
                sec_protocol_options_set_tls_server_name(tlsOpts.securityProtocolOptions, spec.host)
                params = NWParameters(tls: tlsOpts)
            } else {
                params = NWParameters.tcp
            }

            let endpoint = NWEndpoint.hostPort(host: NWEndpoint.Host(spec.host), port: NWEndpoint.Port(rawValue: spec.port)!)
            let c = NWConnection(to: endpoint, using: params)
            conn = c

            c.stateUpdateHandler = { [weak self] state in
                guard let self = self, self.conn === c else { return }
                switch state {
                case .ready:
                    let cid = "sv-\(MeshProtocol.randomHex(8))"
                    self.send(MeshCloudRelay.buildConnectPacket(clientId: cid, keepAlive: 30), on: c)
                    self.receiveLoop(on: c)
                case .failed, .cancelled:
                    self.handleDisconnect(c, fast: false)
                default:
                    break
                }
            }
            c.start(queue: queue)
        }

        private func handleDisconnect(_ c: NWConnection, fast: Bool) {
            guard conn === c else { return }
            setConnected(false)
            setAwaitingPong(0)
            conn = nil
            guard !stopped else { return }
            let delay = fast ? 0.3 : backoffSec
            backoffSec = fast ? 1.5 : min(20.0, backoffSec * 1.7)
            queue.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.connect()
            }
        }

        private func receiveLoop(on c: NWConnection) {
            c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
                guard let self = self, self.conn === c else { return }
                if let d = data, !d.isEmpty {
                    self.markRxNow()
                    self.rxBuffer.append(d)
                    self.drainPackets(on: c)
                }
                if isComplete || error != nil {
                    c.cancel()
                    self.handleDisconnect(c, fast: false)
                    return
                }
                self.receiveLoop(on: c)
            }
        }

        private func drainPackets(on c: NWConnection) {
            while rxBuffer.count >= 2 {
                var mult = 1
                var remLen = 0
                var idx = 1
                var complete = false
                while idx < rxBuffer.count && idx <= 5 {
                    let b = Int(rxBuffer[idx])
                    idx += 1
                    remLen += (b & 127) * mult
                    if (b & 128) == 0 {
                        complete = true
                        break
                    }
                    mult *= 128
                }
                if !complete { break }
                if remLen > 512 * 1024 {
                    c.cancel()
                    return
                }
                if rxBuffer.count < idx + remLen { break }

                let hdrByte = rxBuffer[0]
                let pktType = hdrByte >> 4
                let body = rxBuffer.subdata(in: idx..<(idx + remLen))
                rxBuffer.removeSubrange(0..<(idx + remLen))

                if pktType == 2 {
                    // CONNACK
                    if body.count >= 2 && body[1] == 0 {
                        markRxNow()
                        backoffSec = 1.5
                        setConnected(true)
                        for t in subscriptions {
                            send(MeshCloudRelay.buildSubscribePacket(pid: nextPid(), topic: t), on: c)
                        }
                    } else {
                        c.cancel()
                        return
                    }
                } else if pktType == 13 {
                    // PINGRESP (already updated lastRxAt & cleared awaitingPongSince)
                } else if pktType == 3 {
                    // PUBLISH
                    guard body.count >= 2 else { continue }
                    let tLen = (Int(body[0]) << 8) | Int(body[1])
                    let qos = (hdrByte >> 1) & 0x03
                    let payloadOff = 2 + tLen + (qos > 0 ? 2 : 0)
                    guard payloadOff <= body.count else { continue }
                    let topic = String(data: body.subdata(in: 2..<(2 + tLen)), encoding: .utf8) ?? ""
                    let payload = body.subdata(in: payloadOff..<body.count)
                    owner?.onBrokerMessage(conn: self, topic: topic, payload: payload)
                }
            }
        }
    }

    private struct PairingListener {
        let topic: String
        let pHash: String
        let secret: String
        let expiresAt: Int64
    }

    private final class PendingCall {
        let secret: String
        let sem = DispatchSemaphore(value: 0)
        var totalChunks = 0
        var chunks: [Data?] = []
        var received = 0
        var result: MeshVirtualResponse?
        var error: Error?

        init(secret: String) { self.secret = secret }
    }

    private final class IncomingAssembly {
        let totalChunks: Int
        var chunks: [Data?]
        var received = 0
        let createdAt: Int64

        init(totalChunks: Int) {
            self.totalChunks = totalChunks
            self.chunks = Array(repeating: nil, count: totalChunks)
            self.createdAt = MeshProtocol.nowMs()
        }
    }

    private let getLocalDeviceId: () -> String
    private let getLocalMeshSecret: () -> String
    private let getPeerSecrets: () -> [String]
    private let resolvePeerSecret: (String) -> String?
    private let onVirtualRequest: ((_ method: String, _ path: String, _ headers: [String: String], _ body: Data, _ remoteIp: String) -> MeshVirtualResponse)?
    private let brokers: [CloudBrokerSpec]
    private let useTLS: Bool
    private let disabled: Bool

    var onConnectionStateChanged: (() -> Void)?

    private let lock = NSLock()
    private let workQueue = DispatchQueue(label: "com.svorrent.cloud.work", attributes: .concurrent)
    private var started = false
    private var connections: [BrokerConn] = []
    private var activeMeshTopics = Set<String>()
    private var lastSubscribeAt: Int64 = 0
    private var lastPingSentAt: Int64 = 0
    private var pairingListeners: [String: PairingListener] = [:]
    private var pendingCalls: [String: PendingCall] = [:]
    private var incomingReqs: [String: IncomingAssembly] = [:]
    private var pingTimer: DispatchSourceTimer?
    private var pathMonitor: NWPathMonitor?
    private var lastPathSignature: String?

    init(
        getLocalDeviceId: @escaping () -> String,
        getLocalMeshSecret: @escaping () -> String,
        getPeerSecrets: @escaping () -> [String],
        resolvePeerSecret: @escaping (String) -> String?,
        onVirtualRequest: ((_ method: String, _ path: String, _ headers: [String: String], _ body: Data, _ remoteIp: String) -> MeshVirtualResponse)? = nil,
        brokers: [CloudBrokerSpec] = MeshCloudRelay.defaultBrokers,
        useTLS: Bool = true,
        disabled: Bool = false
    ) {
        self.getLocalDeviceId = getLocalDeviceId
        self.getLocalMeshSecret = getLocalMeshSecret
        self.getPeerSecrets = getPeerSecrets
        self.resolvePeerSecret = resolvePeerSecret
        self.onVirtualRequest = onVirtualRequest
        self.brokers = brokers
        self.useTLS = useTLS
        self.disabled = disabled
    }

    func start() {
        guard !disabled else { return }
        lock.lock()
        if started { lock.unlock(); return }
        started = true
        connections = brokers.map { BrokerConn(spec: $0, useTLS: useTLS, owner: self) }
        let conns = connections
        lock.unlock()

        refreshSubscriptions()
        for c in conns { c.start() }

        let now = MeshProtocol.nowMs()
        let timer = DispatchSource.makeTimerSource(queue: workQueue)
        timer.schedule(deadline: .now() + 5, repeating: 5)
        timer.setEventHandler { [weak self] in
            self?.periodicMaintenance()
        }
        timer.resume()

        var monitor: NWPathMonitor? = nil
        if useTLS {
            let m = NWPathMonitor()
            m.pathUpdateHandler = { [weak self] path in
                guard let self = self else { return }
                let sig = "\(path.status):\(path.availableInterfaces.map { $0.name }.sorted().joined(separator: ","))"
                self.lock.lock()
                let prev = self.lastPathSignature
                self.lastPathSignature = sig
                self.lock.unlock()
                if let p = prev, p != sig, path.status == .satisfied {
                    self.forceReconnectAll()
                }
            }
            m.start(queue: workQueue)
            monitor = m
        }

        lock.lock()
        lastPingSentAt = now
        pingTimer = timer
        pathMonitor = monitor
        lock.unlock()
    }

    func stop() {
        lock.lock()
        guard started else { lock.unlock(); return }
        started = false
        let conns = connections
        connections = []
        pingTimer?.cancel()
        pingTimer = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPathSignature = nil
        let calls = Array(pendingCalls.values)
        pendingCalls.removeAll()
        pairingListeners.removeAll()
        incomingReqs.removeAll()
        activeMeshTopics.removeAll()
        lock.unlock()

        for c in conns { c.stop() }
        for call in calls {
            call.error = MeshProtocolError.message("Cloud relay stopped")
            call.sem.signal()
        }
    }

    func isConnected() -> Bool {
        lock.lock()
        let conns = connections
        lock.unlock()
        return conns.contains { $0.connectedSnapshot() }
    }

    func forceReconnectAll() {
        lock.lock()
        let conns = connections
        lock.unlock()
        for c in conns { c.forceReconnect() }
    }

    func reconnectStaleOrAll(maxIdleMs: Int64 = 10_000) {
        let now = MeshProtocol.nowMs()
        lock.lock()
        let conns = connections
        lock.unlock()
        let stale = conns.filter { $0.isStale(now: now, maxIdleMs: maxIdleMs) }
        let targets = stale.isEmpty ? conns : stale
        for c in targets { c.forceReconnect() }
    }

    func waitForFreshConnection(timeoutMs: Int = 3500) -> Bool {
        !waitForConnectedBrokers(timeoutMs: timeoutMs).isEmpty
    }

    private func periodicMaintenance() {
        let now = MeshProtocol.nowMs()
        lock.lock()
        let conns = connections
        let shouldPing = (now - lastPingSentAt) >= 18_000
        if shouldPing { lastPingSentAt = now }
        incomingReqs = incomingReqs.filter { now - $0.value.createdAt <= 15_000 }
        var expiredTopics = [String]()
        for (tok, st) in pairingListeners where st.expiresAt <= now {
            expiredTopics.append(st.topic)
            pairingListeners.removeValue(forKey: tok)
        }
        lock.unlock()

        for c in conns {
            c.checkWatchdog(now: now, pongTimeoutMs: 9_000, maxIdleMs: 40_000)
            if shouldPing { c.sendPing() }
            for t in expiredTopics { c.unsubscribe(t) }
        }
    }

    func refreshSubscriptions() {
        guard !disabled else { return }
        let localId = getLocalDeviceId()
        guard !localId.isEmpty else { return }

        var secrets = Set<String>()
        let localSec = getLocalMeshSecret()
        if localSec.count >= 32 { secrets.insert(localSec) }
        for s in getPeerSecrets() where s.count >= 32 { secrets.insert(s) }

        var desired = Set<String>()
        for s in secrets {
            let mHash = Self.deriveTopicHash(namespace: "mesh", secret: s)
            desired.insert("sv1/m/\(mHash)/\(localId)/req")
            desired.insert("sv1/m/\(mHash)/\(localId)/res")
        }

        lock.lock()
        let conns = connections
        let removed = activeMeshTopics.subtracting(desired)
        let added = desired.subtracting(activeMeshTopics)
        activeMeshTopics = desired
        if !added.isEmpty { lastSubscribeAt = MeshProtocol.nowMs() }
        lock.unlock()

        for t in removed { for c in conns { c.unsubscribe(t) } }
        for t in desired { for c in conns { c.ensureSubscribed(t) } }
    }

    func startPairingListener(pairToken: String, secret: String, ttlMs: Int64 = 5 * 60 * 1000) {
        guard !disabled else { return }
        start()
        let pHash = Self.deriveTopicHash(namespace: "pair", secret: pairToken)
        let topic = "sv1/p/\(pHash)/req"
        lock.lock()
        pairingListeners[pairToken] = PairingListener(topic: topic, pHash: pHash, secret: secret, expiresAt: MeshProtocol.nowMs() + ttlMs)
        let conns = connections
        lock.unlock()
        for c in conns { c.subscribe(topic) }
    }

    private func waitForConnectedBrokers(timeoutMs: Int) -> [BrokerConn] {
        start()
        let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
        while Date() < deadline {
            lock.lock()
            let ready = connections.filter { $0.connectedSnapshot() }
            lock.unlock()
            if !ready.isEmpty { return ready }
            Thread.sleep(forTimeInterval: 0.08)
        }
        lock.lock()
        defer { lock.unlock() }
        return connections.filter { $0.connectedSnapshot() }
    }

    func pairOverCloudBlocking(pairToken: String, secret: String, body: Data, timeoutMs: Int = 8500) throws -> MeshVirtualResponse {
        guard !disabled else { throw MeshProtocolError.message("Cloud relay disabled") }
        let ready = waitForConnectedBrokers(timeoutMs: min(timeoutMs, 4500))
        guard !ready.isEmpty else { throw MeshProtocolError.message("Cloud relay brokers unreachable") }

        let pHash = Self.deriveTopicHash(namespace: "pair", secret: pairToken)
        let reqIdBuf = MeshProtocol.randomBytes(8)
        let reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
        let reqTopic = "sv1/p/\(pHash)/req"
        let resTopic = "sv1/p/\(pHash)/res/\(reqIdHex)"

        lock.lock()
        let allConns = connections
        lock.unlock()
        for c in allConns { c.subscribe(resTopic) }
        Thread.sleep(forTimeInterval: 0.25)

        defer {
            for c in allConns { c.unsubscribe(resTopic) }
        }

        return try sendAndAwaitBlocking(
            reqIdBuf: reqIdBuf,
            reqIdHex: reqIdHex,
            secret: secret,
            reqTopic: reqTopic,
            method: "POST",
            path: "/mesh/pair/accept",
            headers: ["content-type": "application/json"],
            body: body,
            timeoutMs: timeoutMs
        )
    }

    func requestPeerBlocking(
        targetDeviceId: String,
        secret: String,
        method: String = "GET",
        path: String = "/mesh/ping",
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutMs: Int = 15_000
    ) throws -> MeshVirtualResponse {
        guard !disabled else { throw MeshProtocolError.message("Cloud relay disabled") }
        let ready = waitForConnectedBrokers(timeoutMs: min(timeoutMs, 4500))
        guard !ready.isEmpty else { throw MeshProtocolError.message("Cloud relay brokers unreachable") }

        refreshSubscriptions()
        lock.lock()
        let sinceSub = MeshProtocol.nowMs() - lastSubscribeAt
        lock.unlock()
        if sinceSub >= 0 && sinceSub < 320 {
            Thread.sleep(forTimeInterval: Double(320 - sinceSub) / 1000.0)
        }

        let mHash = Self.deriveTopicHash(namespace: "mesh", secret: secret)
        let reqTopic = "sv1/m/\(mHash)/\(targetDeviceId)/req"
        let reqIdBuf = MeshProtocol.randomBytes(8)
        let reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)

        return try sendAndAwaitBlocking(
            reqIdBuf: reqIdBuf,
            reqIdHex: reqIdHex,
            secret: secret,
            reqTopic: reqTopic,
            method: method,
            path: path,
            headers: headers,
            body: body,
            timeoutMs: timeoutMs
        )
    }

    private func sendAndAwaitBlocking(
        reqIdBuf: Data,
        reqIdHex: String,
        secret: String,
        reqTopic: String,
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        timeoutMs: Int
    ) throws -> MeshVirtualResponse {
        lock.lock()
        let ready = connections
            .filter { $0.connectedSnapshot() }
            .sorted { $0.lastRxSnapshot() > $1.lastRxSnapshot() }
        lock.unlock()
        guard !ready.isEmpty else { throw MeshProtocolError.message("No cloud relay broker connected") }

        let clear = try MeshProtocol.packClearEnvelope(meta: [
            "method": method,
            "path": path,
            "headers": headers
        ], body: body)
        let cipher = try MeshProtocol.encryptEnvelope(meshSecret: secret, plaintext: clear, aad: "svc-req:\(reqIdHex)")
        let frames = Self.encodeCloudFrames(kind: Self.kindReq, reqIdBuf: reqIdBuf, fromDeviceId: getLocalDeviceId(), cipherBuf: cipher)

        let call = PendingCall(secret: secret)
        lock.lock()
        pendingCalls[reqIdHex] = call
        lock.unlock()

        for f in frames { ready[0].publish(topic: reqTopic, payload: f) }

        if ready.count > 1 {
            let backup = ready[1]
            let failoverDelay = Double(min(frames.count == 1 ? 1400 : 2400, timeoutMs / 2)) / 1000.0
            workQueue.asyncAfter(deadline: .now() + failoverDelay) { [weak self] in
                guard let self = self else { return }
                self.lock.lock()
                let pending = self.pendingCalls[reqIdHex]
                let needsFallback = pending != nil && pending?.received == 0
                self.lock.unlock()
                if needsFallback {
                    for f in frames { backup.publish(topic: reqTopic, payload: f) }
                }
            }
        }

        let waitResult = call.sem.wait(timeout: .now() + .milliseconds(timeoutMs))
        lock.lock()
        pendingCalls.removeValue(forKey: reqIdHex)
        lock.unlock()

        if waitResult == .timedOut {
            throw MeshProtocolError.message("Cloud relay request timed out (\(timeoutMs)ms)")
        }
        if let err = call.error { throw err }
        guard let res = call.result else { throw MeshProtocolError.message("Empty cloud relay response") }
        return res
    }

    private func onBrokerMessage(conn: BrokerConn, topic: String, payload: Data) {
        guard let frame = Self.decodeCloudFrame(payload) else { return }
        if frame.kind == Self.kindRes {
            handleResFrame(frame)
        } else if frame.kind == Self.kindReq, onVirtualRequest != nil {
            handleReqFrame(conn: conn, topic: topic, frame: frame)
        }
    }

    private func handleResFrame(_ frame: DecodedCloudFrame) {
        lock.lock()
        guard let call = pendingCalls[frame.reqIdHex] else {
            lock.unlock()
            return
        }
        if call.totalChunks == 0 {
            call.totalChunks = frame.totalChunks
            call.chunks = Array(repeating: nil, count: frame.totalChunks)
        }
        guard frame.totalChunks == call.totalChunks else {
            lock.unlock()
            return
        }
        if call.chunks[frame.chunkIdx] == nil {
            call.chunks[frame.chunkIdx] = frame.payload
            call.received += 1
        }
        var assembled: Data?
        if call.received == call.totalChunks {
            var out = Data()
            for c in call.chunks { if let d = c { out.append(d) } }
            assembled = out
        }
        lock.unlock()

        if let cipher = assembled {
            do {
                let clear = try MeshProtocol.decryptEnvelope(meshSecret: call.secret, frame: cipher, aad: "svc-res:\(frame.reqIdHex)")
                let (meta, body) = try MeshProtocol.unpackClearEnvelope(clear)
                var hdrs = [String: String]()
                if let hObj = meta["headers"] as? [String: Any] {
                    for (k, v) in hObj { hdrs[k.lowercased()] = "\(v)" }
                }
                let status = (meta["status"] as? Int) ?? 200
                call.result = MeshVirtualResponse(status: status, headers: hdrs, body: body)
            } catch {
                call.error = error
            }
            call.sem.signal()
        }
    }

    private func resolveTopicAuth(topic: String, fromDeviceId: String) -> (String, (String) -> String)? {
        if topic.hasPrefix("sv1/p/") {
            let now = MeshProtocol.nowMs()
            lock.lock()
            let listeners = Array(pairingListeners.values)
            lock.unlock()
            for st in listeners where st.topic == topic && st.expiresAt > now {
                return (st.secret, { reqHex in "sv1/p/\(st.pHash)/res/\(reqHex)" })
            }
            return nil
        }
        if topic.hasPrefix("sv1/m/") {
            let parts = topic.split(separator: "/")
            guard parts.count >= 3 else { return nil }
            let mHash = String(parts[2])
            if let peerSec = resolvePeerSecret(fromDeviceId),
               Self.deriveTopicHash(namespace: "mesh", secret: peerSec) == mHash {
                return (peerSec, { _ in "sv1/m/\(mHash)/\(fromDeviceId)/res" })
            }
            let localSec = getLocalMeshSecret()
            if localSec.count >= 32 && Self.deriveTopicHash(namespace: "mesh", secret: localSec) == mHash {
                return (localSec, { _ in "sv1/m/\(mHash)/\(fromDeviceId)/res" })
            }
        }
        return nil
    }

    private func handleReqFrame(conn: BrokerConn, topic: String, frame: DecodedCloudFrame) {
        guard let handler = onVirtualRequest,
              let (secret, replyTopicFn) = resolveTopicAuth(topic: topic, fromDeviceId: frame.fromDeviceId) else { return }

        let key = "\(conn.spec.id):\(frame.reqIdHex)"
        lock.lock()
        let entry = incomingReqs[key] ?? {
            let e = IncomingAssembly(totalChunks: frame.totalChunks)
            incomingReqs[key] = e
            return e
        }()
        guard frame.totalChunks == entry.totalChunks else {
            lock.unlock()
            return
        }
        if entry.chunks[frame.chunkIdx] == nil {
            entry.chunks[frame.chunkIdx] = frame.payload
            entry.received += 1
        }
        var assembled: Data?
        if entry.received == entry.totalChunks {
            var out = Data()
            for c in entry.chunks { if let d = c { out.append(d) } }
            assembled = out
            incomingReqs.removeValue(forKey: key)
        }
        lock.unlock()

        guard let cipher = assembled else { return }

        workQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                let clear = try MeshProtocol.decryptEnvelope(meshSecret: secret, frame: cipher, aad: "svc-req:\(frame.reqIdHex)")
                let (meta, body) = try MeshProtocol.unpackClearEnvelope(clear)
                var hdrs = [String: String]()
                if let hObj = meta["headers"] as? [String: Any] {
                    for (k, v) in hObj { hdrs[k.lowercased()] = "\(v)" }
                }
                let method = (meta["method"] as? String) ?? "GET"
                let reqPath = (meta["path"] as? String) ?? "/"
                let resp = handler(method, reqPath, hdrs, body, "cloud")
                let bodyToSend = resp.body.count > Self.maxEnvelopeBody ? resp.body.prefix(Self.maxEnvelopeBody) : resp.body
                let respClear = try MeshProtocol.packClearEnvelope(meta: [
                    "status": resp.status,
                    "headers": resp.headers
                ], body: bodyToSend)
                let respCipher = try MeshProtocol.encryptEnvelope(meshSecret: secret, plaintext: respClear, aad: "svc-res:\(frame.reqIdHex)")
                let outFrames = Self.encodeCloudFrames(kind: Self.kindRes, reqIdBuf: frame.reqIdBuf, fromDeviceId: self.getLocalDeviceId(), cipherBuf: respCipher)
                let replyTopic = replyTopicFn(frame.reqIdHex)
                for f in outFrames { conn.publish(topic: replyTopic, payload: f) }
                if reqPath == "/mesh/pair/accept" && resp.status >= 200 && resp.status < 300 {
                    self.refreshSubscriptions()
                }
            } catch {
                // Ignore malformed/unauthenticated frames
            }
        }
    }
}
