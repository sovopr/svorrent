import Darwin
import Foundation
import Network

/// Pure Apple Network.framework Peer-to-Peer Wi-Fi (AWDL) transport for iOS/iPadOS.
/// Discovers nearby Macs/iPads/iPhones advertising `_svorrent._tcp` with `includePeerToPeer = true`
/// and streams native 4K Remux files radio-to-radio at 200-600 Mbps — bypassing campus/hotel
/// Wi-Fi AP client isolation, NAT routers, and Cloud Relay completely.
final class MeshAwdlTransport: @unchecked Sendable {
    private let getLocalDeviceId: () -> String
    private let getLocalMeshPort: () -> Int
    var onPeerDiscovered: ((String) -> Void)?

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "com.svorrent.ios.awdl", attributes: .concurrent)
    private var browser: NWBrowser?
    private var listener: NWListener?
    private var pathMonitor: NWPathMonitor?
    private var nonP2pInterfaces: [NWInterface] = []
    private var blockedInterfaceNames = Set<String>()
    private var discovered: [String: NWEndpoint] = [:]
    private var started = false

    init(
        getLocalDeviceId: @escaping () -> String,
        getLocalMeshPort: @escaping () -> Int
    ) {
        self.getLocalDeviceId = getLocalDeviceId
        self.getLocalMeshPort = getLocalMeshPort
    }

    func start() {
        lock.lock()
        if started { lock.unlock(); return }
        started = true
        lock.unlock()

        startPathMonitorAndWaitInitial()
        startBrowser()
        startListener()
    }

    func stop() {
        lock.lock()
        started = false
        let b = browser; browser = nil
        let l = listener; listener = nil
        let pm = pathMonitor; pathMonitor = nil
        nonP2pInterfaces.removeAll()
        blockedInterfaceNames.removeAll()
        discovered.removeAll()
        lock.unlock()
        pm?.cancel()
        b?.cancel()
        l?.cancel()
    }

    private func startPathMonitorAndWaitInitial() {
        let mon = NWPathMonitor()
        let initialSem = DispatchSemaphore(value: 0)
        let initLock = NSLock()
        var signaled = false

        mon.pathUpdateHandler = { [weak self] path in
            guard let self = self else { return }
            let blocked = path.availableInterfaces.filter {
                !$0.name.hasPrefix("awdl") && !$0.name.hasPrefix("llw")
            }
            let names = Set(blocked.map(\.name))

            self.lock.lock()
            let prevNames = self.blockedInterfaceNames
            self.nonP2pInterfaces = blocked
            self.blockedInterfaceNames = names
            let isRunning = self.started
            let hadBrowser = self.browser != nil
            self.lock.unlock()

            initLock.lock()
            let shouldSignal = !signaled
            signaled = true
            initLock.unlock()
            if shouldSignal {
                initialSem.signal()
            } else if isRunning && hadBrowser && names != prevNames {
                self.startBrowser()
            }
        }

        lock.lock()
        pathMonitor?.cancel()
        pathMonitor = mon
        lock.unlock()
        mon.start(queue: queue)
        _ = initialSem.wait(timeout: .now() + .milliseconds(500))
    }

    func hasPeer(_ deviceId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return discovered[deviceId] != nil
    }

    func discoveredDeviceIds() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return Array(discovered.keys)
    }

    func isActive() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return started && browser != nil
    }

    private func makeP2pTcpParams(prohibitInfrastructure: Bool = true) -> NWParameters {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcp)
        params.includePeerToPeer = true
        if prohibitInfrastructure {
            lock.lock()
            let blocked = nonP2pInterfaces
            lock.unlock()
            if !blocked.isEmpty {
                params.prohibitedInterfaces = blocked
            }
        }
        return params
    }

    private func startBrowser() {
        let params = NWParameters()
        params.includePeerToPeer = true
        lock.lock()
        let blocked = nonP2pInterfaces
        lock.unlock()
        if !blocked.isEmpty {
            params.prohibitedInterfaces = blocked
        }
        let b = NWBrowser(for: .bonjour(type: "_svorrent._tcp", domain: nil), using: params)
        b.browseResultsChangedHandler = { [weak self] results, _ in
            guard let self = self else { return }
            let localId = self.getLocalDeviceId()
            var nextMap = [String: NWEndpoint]()
            var newlyFound = [String]()

            self.lock.lock()
            let prevKeys = Set(self.discovered.keys)
            for res in results {
                let hasP2p = res.interfaces.isEmpty || res.interfaces.contains(where: {
                    $0.name.hasPrefix("awdl") || $0.name.hasPrefix("llw")
                })
                guard hasP2p else { continue }
                if case let .service(name, _, _, _) = res.endpoint,
                   !name.isEmpty, name != localId {
                    nextMap[name] = res.endpoint
                    if !prevKeys.contains(name) { newlyFound.append(name) }
                }
            }
            self.discovered = nextMap
            self.lock.unlock()

            for id in newlyFound {
                self.onPeerDiscovered?(id)
            }
        }
        b.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                self?.queue.asyncAfter(deadline: .now() + 3.0) { [weak self] in
                    guard let self = self else { return }
                    self.lock.lock()
                    let active = self.started
                    self.lock.unlock()
                    if active { self.startBrowser() }
                }
            }
        }
        lock.lock()
        browser?.cancel()
        browser = b
        lock.unlock()
        b.start(queue: queue)
    }

    private func startListener() {
        let localId = getLocalDeviceId()
        let localPort = getLocalMeshPort()
        guard !localId.isEmpty, localPort > 0 else { return }

        let params = makeP2pTcpParams(prohibitInfrastructure: false)
        params.allowLocalEndpointReuse = true
        guard let l = try? NWListener(using: params) else { return }
        l.service = NWListener.Service(name: localId, type: "_svorrent._tcp")
        l.newConnectionHandler = { [weak self] incoming in
            guard let self = self else { incoming.cancel(); return }
            let port = UInt16(self.getLocalMeshPort())
            guard port > 0 else { incoming.cancel(); return }
            self.bridgeIncomingToLocalMesh(incoming: incoming, targetPort: port)
        }
        lock.lock()
        listener?.cancel()
        listener = l
        lock.unlock()
        l.start(queue: queue)
    }

    private func bridgeIncomingToLocalMesh(incoming: NWConnection, targetPort: UInt16) {
        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let backend = NWConnection(
            host: NWEndpoint.Host("127.0.0.1"),
            port: NWEndpoint.Port(rawValue: targetPort)!,
            using: NWParameters(tls: nil, tcp: tcp)
        )
        let closeLock = NSLock()
        var closed = false
        var incomingDone = false
        var backendDone = false
        let closeBoth: () -> Void = {
            closeLock.lock()
            if closed { closeLock.unlock(); return }
            closed = true
            closeLock.unlock()
            incoming.cancel()
            backend.cancel()
        }

        func handleEof(_ dst: NWConnection, isBackendToClient: Bool) {
            closeLock.lock()
            if closed { closeLock.unlock(); return }
            if isBackendToClient { backendDone = true } else { incomingDone = true }
            let doneAll = isBackendToClient || (incomingDone && backendDone)
            closeLock.unlock()
            dst.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                if doneAll { closeBoth() }
            })
        }

        func pump(_ src: NWConnection, _ dst: NWConnection, isBackendToClient: Bool) {
            src.receive(minimumIncompleteLength: 1, maximumLength: 131_072) { data, _, isComplete, error in
                if let d = data, !d.isEmpty {
                    dst.send(content: d, completion: .contentProcessed { sendErr in
                        if sendErr != nil { closeBoth(); return }
                        if isComplete {
                            handleEof(dst, isBackendToClient: isBackendToClient)
                        } else if error == nil {
                            pump(src, dst, isBackendToClient: isBackendToClient)
                        } else {
                            closeBoth()
                        }
                    })
                } else if isComplete {
                    handleEof(dst, isBackendToClient: isBackendToClient)
                } else if error != nil {
                    closeBoth()
                } else {
                    pump(src, dst, isBackendToClient: isBackendToClient)
                }
            }
        }

        incoming.stateUpdateHandler = { st in
            if case .failed = st { closeBoth() }
            if case .cancelled = st { closeBoth() }
        }
        backend.stateUpdateHandler = { st in
            switch st {
            case .ready:
                pump(incoming, backend, isBackendToClient: false)
                pump(backend, incoming, isBackendToClient: true)
            case .failed, .cancelled:
                closeBoth()
            default:
                break
            }
        }
        incoming.start(queue: queue)
        backend.start(queue: queue)
    }

    // MARK: - Blocking HTTP/1.1 Request over Apple AWDL
    func httpRequestBlocking(
        deviceId: String,
        method: String,
        path: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutMs: Int = 8000,
        allowDirectResolve: Bool = true
    ) throws -> MeshVirtualResponse {
        lock.lock()
        let cachedEndpoint = discovered[deviceId]
        lock.unlock()
        let ep: NWEndpoint
        if let found = cachedEndpoint {
            ep = found
        } else if allowDirectResolve && !deviceId.isEmpty {
            // On-demand Bonjour resolution over awdl0 even before passive NWBrowser discovery finishes
            ep = NWEndpoint.service(name: deviceId, type: "_svorrent._tcp", domain: "local.", interface: nil)
        } else {
            throw MeshProtocolError.message("Peer not discovered over Apple P2P (AWDL)")
        }

        let conn = NWConnection(to: ep, using: makeP2pTcpParams())
        let sem = DispatchSemaphore(value: 0)
        let stateLock = NSLock()
        var finished = false
        var responseData = Data()
        var reqError: Error?

        func finish(_ err: Error? = nil) {
            stateLock.lock()
            if finished { stateLock.unlock(); return }
            finished = true
            if let e = err, reqError == nil { reqError = e }
            stateLock.unlock()
            conn.cancel()
            sem.signal()
        }

        var head = "\(method.uppercased()) \(path) HTTP/1.1\r\nHost: svorrent.local\r\nConnection: close\r\n"
        var hasContentLen = false
        for (k, v) in headers {
            if k.lowercased() == "content-length" { hasContentLen = true }
            head += "\(k): \(v)\r\n"
        }
        if let b = body, !b.isEmpty, !hasContentLen {
            head += "Content-Length: \(b.count)\r\n"
        }
        head += "\r\n"
        var wire = Data(head.utf8)
        if let b = body, !b.isEmpty { wire.append(b) }

        func readLoop() {
            conn.receive(minimumIncompleteLength: 1, maximumLength: 262_144) { data, _, isComplete, error in
                if let d = data, !d.isEmpty {
                    stateLock.lock()
                    responseData.append(d)
                    stateLock.unlock()
                }
                if isComplete {
                    finish(nil)
                    return
                }
                if let err = error {
                    finish(responseData.isEmpty ? err : nil)
                    return
                }
                readLoop()
            }
        }

        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                conn.send(content: wire, completion: .contentProcessed { sendErr in
                    if let e = sendErr { finish(e); return }
                    readLoop()
                })
            case .failed(let err):
                finish(err)
            case .cancelled:
                finish(MeshProtocolError.message("AWDL connection cancelled"))
            default:
                break
            }
        }
        conn.start(queue: queue)

        if sem.wait(timeout: .now() + .milliseconds(timeoutMs)) == .timedOut {
            finish(MeshProtocolError.message("AWDL request timed out"))
        }

        stateLock.lock()
        let raw = responseData
        let err = reqError
        stateLock.unlock()

        if let e = err, raw.isEmpty { throw e }
        return try parseRawHttpResponse(raw)
    }

    // MARK: - Zero-Copy Direct Stream Pass-Through for VLC / Infuse over Apple AWDL
    /// Streams a native HTTP Range response straight from Mac's `MeshPeerServer` over 5 GHz AWDL
    /// directly into VLC's localhost socket (`clientFd`) with zero disk caching and zero buffering.
    func pipeDirectHttpToSocket(
        clientFd: Int32,
        deviceId: String,
        method: String,
        targetPath: String,
        rangeHeader: String?,
        onBytesSent: ((Int64, Int64) -> Void)? = nil
    ) -> Bool {
        lock.lock()
        let cachedEndpoint = discovered[deviceId]
        lock.unlock()
        guard !deviceId.isEmpty else { return false }
        let ep = cachedEndpoint ?? NWEndpoint.service(name: deviceId, type: "_svorrent._tcp", domain: "local.", interface: nil)

        let conn = NWConnection(to: ep, using: makeP2pTcpParams())
        let doneSem = DispatchSemaphore(value: 0)
        let stateLock = NSLock()
        var finished = false
        var connected = false
        var wroteAny = false
        var totalSent: Int64 = 0
        let t0 = DispatchTime.now().uptimeNanoseconds

        func finish() {
            stateLock.lock()
            if finished { stateLock.unlock(); return }
            finished = true
            stateLock.unlock()
            conn.cancel()
            doneSem.signal()
        }

        // Guard against stalled AWDL setup if peer walks out of range
        queue.asyncAfter(deadline: .now() + 8.0) {
            stateLock.lock()
            let shouldAbort = !connected && !finished
            stateLock.unlock()
            if shouldAbort { finish() }
        }

        var head = "\(method.uppercased()) \(targetPath) HTTP/1.1\r\nHost: svorrent.local\r\nConnection: close\r\n"
        if let r = rangeHeader, !r.isEmpty {
            head += "Range: \(r)\r\n"
        }
        head += "\r\n"
        let wire = Data(head.utf8)

        func pumpToVlc() {
            conn.receive(minimumIncompleteLength: 1, maximumLength: 262_144) { data, _, isComplete, error in
                if let d = data, !d.isEmpty {
                    let ok = Self.writeAll(fd: clientFd, data: d)
                    if !ok {
                        finish()
                        return
                    }
                    stateLock.lock()
                    wroteAny = true
                    totalSent += Int64(d.count)
                    let sentNow = totalSent
                    stateLock.unlock()
                    let elapsedMs = max(1, Int64((DispatchTime.now().uptimeNanoseconds - t0) / 1_000_000))
                    onBytesSent?(sentNow, (sentNow * 1000) / elapsedMs)
                }
                if isComplete || error != nil {
                    finish()
                    return
                }
                pumpToVlc()
            }
        }

        conn.stateUpdateHandler = { state in
            switch state {
            case .ready:
                stateLock.lock(); connected = true; stateLock.unlock()
                conn.send(content: wire, completion: .contentProcessed { sendErr in
                    if sendErr != nil { finish(); return }
                    pumpToVlc()
                })
            case .failed, .cancelled:
                finish()
            default:
                break
            }
        }
        conn.start(queue: queue)
        doneSem.wait()

        stateLock.lock()
        let ok = wroteAny
        stateLock.unlock()
        return ok
    }

    private func parseRawHttpResponse(_ raw: Data) throws -> MeshVirtualResponse {
        let sep = Data([13, 10, 13, 10])
        guard let range = raw.range(of: sep) else {
            throw MeshProtocolError.message("Malformed AWDL HTTP response")
        }
        let headerText = String(data: raw.subdata(in: 0..<range.lowerBound), encoding: .utf8) ?? ""
        let lines = headerText.components(separatedBy: "\r\n")
        guard let statusLine = lines.first else {
            throw MeshProtocolError.message("Missing HTTP status line")
        }
        let parts = statusLine.split(separator: " ")
        let status = parts.count >= 2 ? (Int(parts[1]) ?? 0) : 0
        var hdrs = [String: String]()
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let k = String(line[..<colon]).trimmingCharacters(in: .whitespaces).lowercased()
                let v = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
                hdrs[k] = v
            }
        }
        var body = raw.subdata(in: range.upperBound..<raw.count)
        if hdrs["transfer-encoding"]?.lowercased().contains("chunked") == true {
            body = decodeChunkedBody(body)
        }
        return MeshVirtualResponse(status: status, headers: hdrs, body: body)
    }

    private func decodeChunkedBody(_ raw: Data) -> Data {
        var out = Data()
        var offset = 0
        let crlf = Data([13, 10])
        while offset < raw.count {
            guard let lineEnd = raw.range(of: crlf, in: offset..<raw.count) else { break }
            let sizeStr = (String(data: raw.subdata(in: offset..<lineEnd.lowerBound), encoding: .ascii) ?? "")
                .split(separator: ";").first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? "0"
            guard let chunkLen = Int(sizeStr, radix: 16), chunkLen > 0 else { break }
            let dataStart = lineEnd.upperBound
            let dataEnd = min(raw.count, dataStart + chunkLen)
            out.append(raw.subdata(in: dataStart..<dataEnd))
            offset = dataEnd + 2
        }
        return out
    }

    private static func writeAll(fd: Int32, data: Data) -> Bool {
        var sent = 0
        let total = data.count
        return data.withUnsafeBytes { rawBuf -> Bool in
            guard let base = rawBuf.baseAddress else { return true }
            while sent < total {
                let n = Darwin.send(fd, base.advanced(by: sent), total - sent, 0)
                if n <= 0 {
                    if errno == EINTR { continue }
                    return false
                }
                sent += n
            }
            return true
        }
    }
}
