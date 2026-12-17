import Darwin
import Foundation
import UIKit

struct RemotePlayLaunchEvent: Identifiable {
    let id = UUID()
    let streamUrl: String
    let title: String
    let subtitlePath: String?
    let startTimeSec: Int
}

final class MeshManager: ObservableObject, @unchecked Sendable {
    static let shared = MeshManager()

    private static let multicastAddr = "239.255.77.83"
    private static let discoveryPort: UInt16 = 51591
    private static let preferredMeshPort = 51590
    private static let pairingTtlMs: Int64 = 5 * 60 * 1000
    private static let videoExts: Set<String> = [".mkv", ".mp4", ".avi", ".mov", ".m4v", ".webm", ".ts", ".flv", ".wmv", ".m2ts"]
    private static let subExts: Set<String> = [".srt", ".vtt", ".ass", ".ssa"]

    @Published var local = MeshLocalDeviceState()
    @Published var peers: [PairedDeviceInfo] = []
    @Published var activeStreams: [MeshActiveStreamState] = []
    @Published var transfers: [MeshTransferState] = []
    @Published var isSyncing = false
    @Published var pendingRemotePlay: RemotePlayLaunchEvent?

    private let lock = NSLock()
    private let workQueue = DispatchQueue(label: "com.svorrent.mesh.work", attributes: .concurrent)
    private let serverQueue = DispatchQueue(label: "com.svorrent.mesh.srv", attributes: .concurrent)

    private var started = false
    private var deviceId = ""
    private var deviceName = "iPhone"
    private var meshId = ""
    private var meshSecret = ""
    private var relayUrl = ""
    private var remoteEndpoint = ""
    private var meshPort = 0
    private var localProxyPort = 0

    private var peerMap: [String: PairedDeviceInfo] = [:]
    private var pairingTokens: [String: Int64] = [:]
    private var nearbyPeers: [String: NearbyBeacon] = [:]
    private var activeRoutes: [String: PeerRoute] = [:]
    private var lanBlockedUntil: [String: (address: String, until: Int64)] = [:]
    private var awdlBlockedUntil: [String: Int64] = [:]
    private var beaconSyncAt: [String: Int64] = [:]
    private var resumeEntries: [String: MeshResumeEntry] = [:]
    private var resolvedLocalItems: [String: ResolvedLocalMedia] = [:]
    private var proxySessions: [String: LocalProxySession] = [:]
    private var transferRuntimes: [String: TransferRuntime] = [:]

    private var peerServerFd: Int32 = -1
    private var localProxyFd: Int32 = -1
    private var p2pUdp: MeshP2pUdp?
    private var cloudRelay: MeshCloudRelay?
    private var awdlTransport: MeshAwdlTransport?
    private var syncTimer: DispatchSourceTimer?
    private var beaconTimer: DispatchSourceTimer?

    private struct NearbyBeacon {
        let deviceId: String
        let deviceName: String
        let platform: String
        let address: String
        let transport: String
        let lastSeenAt: Int64
    }

    private struct PeerRoute {
        let transport: String
        let address: String
        let rttMs: Int
        let hostSupportsTranscode: Bool
        let directToken: Bool
        let verifiedAt: Int64

        init(transport: String, address: String, rttMs: Int, hostSupportsTranscode: Bool, directToken: Bool = false, verifiedAt: Int64) {
            self.transport = transport
            self.address = address
            self.rttMs = rttMs
            self.hostSupportsTranscode = hostSupportsTranscode
            self.directToken = directToken
            self.verifiedAt = verifiedAt
        }
    }

    private struct ResolvedLocalMedia {
        let item: MeshMediaItem
        let url: URL
        let subtitles: [URL]
    }

    private final class TransferRuntime {
        var state: MeshTransferState
        var cancelled = false
        let lock = NSLock()
        init(state: MeshTransferState) { self.state = state }
    }

    private final class LocalProxySession {
        let sessionId: String
        let deviceId: String
        let deviceName: String
        let item: MeshMediaItem
        let plan: MeshStreamPlan
        let cacheUrl: URL
        let subtitlePath: String?
        let startTimeSec: Int
        let totalChunks: Int
        let directAwdlPath: String?
        let directExternalUrl: String?
        let usesKeepAlive: Bool

        let fileHandle: FileHandle?
        let ioLock = NSLock()
        let stateLock = NSLock()
        var chunkState: [Int] // 0=missing, 1=fetching, 2=ready
        var chunkWaiters: [Int: [DispatchSemaphore]] = [:]
        var hlsCache: [Int: Data] = [:]
        var hlsInFlight = Set<Int>()
        var lastHlsSegIdx: Int = 0
        var activeReadAheadWorkers: Int = 0
        var hlsPlaylistRaw: String?
        var activeTransport: String
        var status: String = "buffering"
        var readCursorChunk: Int = 0
        var speedBytesPerSec: Int64 = 0
        var closed: Bool = false

        init(
            sessionId: String,
            deviceId: String,
            deviceName: String,
            item: MeshMediaItem,
            plan: MeshStreamPlan,
            cacheUrl: URL,
            subtitlePath: String?,
            startTimeSec: Int,
            directAwdlPath: String? = nil,
            directExternalUrl: String? = nil,
            usesKeepAlive: Bool = true
        ) throws {
            self.sessionId = sessionId
            self.deviceId = deviceId
            self.deviceName = deviceName
            self.item = item
            self.plan = plan
            self.cacheUrl = cacheUrl
            self.subtitlePath = subtitlePath
            self.startTimeSec = startTimeSec
            self.directAwdlPath = directAwdlPath
            self.directExternalUrl = directExternalUrl
            self.usesKeepAlive = usesKeepAlive
            self.activeTransport = plan.transport

            if directAwdlPath != nil || directExternalUrl != nil {
                self.totalChunks = 1
                self.chunkState = [0]
                self.fileHandle = nil
            } else {
                self.totalChunks = max(1, Int(ceil(Double(item.size) / Double(plan.chunkSize))))
                self.chunkState = Array(repeating: 0, count: self.totalChunks)
                FileManager.default.createFile(atPath: cacheUrl.path, contents: nil, attributes: nil)
                self.fileHandle = try FileHandle(forUpdating: cacheUrl)
            }
        }

        func chunkBounds(_ idx: Int) -> (Int64, Int64) {
            let start = Int64(idx) * Int64(plan.chunkSize)
            let end = min(item.size - 1, start + Int64(plan.chunkSize) - 1)
            return (start, end)
        }

        func bufferAheadBytes() -> Int64 {
            stateLock.lock()
            defer { stateLock.unlock() }
            if plan.mode == "hls-transcode" {
                var ahead: Int64 = 0
                var idx = lastHlsSegIdx
                while let seg = hlsCache[idx] {
                    ahead += Int64(seg.count)
                    idx += 1
                }
                return ahead
            }
            var ahead: Int64 = 0
            for i in readCursorChunk..<totalChunks {
                if chunkState[i] == 2 {
                    let (s, e) = chunkBounds(i)
                    ahead += (e - s + 1)
                } else {
                    break
                }
            }
            return ahead
        }

        func close() {
            stateLock.lock()
            if closed { stateLock.unlock(); return }
            closed = true
            status = "closed"
            let waiters = chunkWaiters.values.flatMap { $0 }
            chunkWaiters.removeAll()
            hlsCache.removeAll()
            stateLock.unlock()

            for sem in waiters { sem.signal() }
            try? fileHandle?.close()
            if directAwdlPath == nil && directExternalUrl == nil {
                try? FileManager.default.removeItem(at: cacheUrl)
            }
            if let sub = subtitlePath { try? FileManager.default.removeItem(atPath: sub) }
            if usesKeepAlive { BackgroundKeepAlive.shared.release() }
        }
    }

    var downloadsDirectory: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        let dir = docs.appendingPathComponent("Svorrent", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private var appSupportDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = base.appendingPathComponent("Svorrent", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private var streamCacheDirectory: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
        let dir = base.appendingPathComponent("mesh-stream-cache", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private var stateFileUrl: URL { appSupportDirectory.appendingPathComponent("mesh.json") }
    private var resumeFileUrl: URL { appSupportDirectory.appendingPathComponent("mesh-resume.json") }

    private init() {}

    func start() {
        lock.lock()
        if started { lock.unlock(); return }
        started = true
        lock.unlock()

        // Clean leftover stream cache files
        if let files = try? FileManager.default.contentsOfDirectory(at: streamCacheDirectory, includingPropertiesForKeys: nil) {
            for f in files { try? FileManager.default.removeItem(at: f) }
        }

        loadIdentityAndPeers()
        loadResumeEntries()
        _ = buildLocalCatalog()

        let udp = MeshP2pUdp(
            getLocalDeviceId: { [weak self] in self?.readDeviceId() ?? "" },
            getLocalMeshSecret: { [weak self] in self?.readMeshSecret() ?? "" },
            getPeerSecrets: { [weak self] in self?.readPeerSecrets() ?? [] },
            onVirtualRequest: { [weak self] m, p, h, b, ip in
                self?.handleVirtualRequest(method: m, rawPath: p, headers: h, body: b, remoteIp: ip)
                    ?? MeshVirtualResponse(status: 500, headers: [:], body: Data())
            },
            preferredPort: Self.preferredMeshPort + 4
        )
        p2pUdp = udp

        let cloud = MeshCloudRelay(
            getLocalDeviceId: { [weak self] in self?.readDeviceId() ?? "" },
            getLocalMeshSecret: { [weak self] in self?.readMeshSecret() ?? "" },
            getPeerSecrets: { [weak self] in self?.readPeerSecrets() ?? [] },
            resolvePeerSecret: { [weak self] id in self?.resolvePeerSecret(id) },
            onVirtualRequest: { [weak self] m, p, h, b, ip in
                self?.handleVirtualRequest(method: m, rawPath: p, headers: h, body: b, remoteIp: ip)
                    ?? MeshVirtualResponse(status: 500, headers: [:], body: Data())
            }
        )
        cloud.onConnectionStateChanged = { [weak self] in
            self?.publishState()
        }
        cloudRelay = cloud

        startPeerHttpServer()
        startLocalProxyServer()
        startDiscoveryLoop()

        let awdl = MeshAwdlTransport(
            getLocalDeviceId: { [weak self] in self?.readDeviceId() ?? "" },
            getLocalMeshPort: { [weak self] in self?.readMeshPort() ?? 0 }
        )
        awdl.onPeerDiscovered = { [weak self] discoveredId in
            guard let self = self else { return }
            self.lock.lock()
            let isPaired = self.peerMap[discoveredId] != nil
            if isPaired {
                self.awdlBlockedUntil.removeValue(forKey: discoveredId)
                if let cur = self.activeRoutes[discoveredId], !["lan", "hotspot", "usb", "awdl"].contains(cur.transport) {
                    self.activeRoutes.removeValue(forKey: discoveredId)
                }
            }
            self.lock.unlock()
            if isPaired {
                Task { await self.syncPeer(discoveredId) }
            }
        }
        awdlTransport = awdl
        workQueue.async { awdl.start() }

        workQueue.async { _ = udp.start() }
        workQueue.async { cloud.start() }

        let st = DispatchSource.makeTimerSource(queue: workQueue)
        st.schedule(deadline: .now() + 30, repeating: 30)
        st.setEventHandler { [weak self] in
            Task { await self?.syncAllPeers(silent: true) }
        }
        st.resume()
        syncTimer = st

        publishState()
    }

    private func readDeviceId() -> String { lock.lock(); defer { lock.unlock() }; return deviceId }
    private func readMeshPort() -> Int { lock.lock(); defer { lock.unlock() }; return meshPort }
    private func readMeshSecret() -> String { lock.lock(); defer { lock.unlock() }; return meshSecret }
    private func readPeerSecrets() -> [String] { lock.lock(); defer { lock.unlock() }; return peerMap.values.map { $0.meshSecret } }

    private func resolvePeerSecret(_ callerId: String) -> String? {
        lock.lock(); defer { lock.unlock() }
        if callerId == deviceId { return meshSecret }
        return peerMap[callerId]?.meshSecret
    }

    // MARK: - Persistence
    private func loadIdentityAndPeers() {
        if let data = try? Data(contentsOf: stateFileUrl),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let dId = obj["deviceId"] as? String, MeshProtocol.isSafeMeshId(dId),
           let sec = obj["meshSecret"] as? String, sec.count >= 32 {
            lock.lock()
            deviceId = dId
            deviceName = String(((obj["deviceName"] as? String) ?? UIDevice.current.name).prefix(48))
            let mId = obj["meshId"] as? String
            meshId = MeshProtocol.isSafeMeshId(mId) ? mId! : MeshProtocol.randomHex(16)
            meshSecret = sec
            relayUrl = (obj["relayUrl"] as? String) ?? ""
            remoteEndpoint = (obj["remoteEndpoint"] as? String) ?? ""
            if let arr = obj["peers"] as? [[String: Any]] {
                for p in arr {
                    guard let pId = p["deviceId"] as? String, MeshProtocol.isSafeMeshId(pId), pId != dId else { continue }
                    let lans = (p["lanAddresses"] as? [String]) ?? []
                    let cachedItems = Self.parseCatalogArray(p["cachedCatalog"] as? [[String: Any]])
                    peerMap[pId] = PairedDeviceInfo(
                        deviceId: pId,
                        deviceName: (p["deviceName"] as? String) ?? "Paired Device",
                        platform: (p["platform"] as? String) ?? "unknown",
                        meshId: (p["meshId"] as? String) ?? meshId,
                        meshSecret: ((p["meshSecret"] as? String)?.isEmpty == false) ? (p["meshSecret"] as! String) : sec,
                        lanAddresses: lans,
                        publicUdpAddress: (p["publicUdpAddress"] as? String) ?? "",
                        remoteEndpoint: (p["remoteEndpoint"] as? String) ?? "",
                        relayUrl: (p["relayUrl"] as? String) ?? "",
                        addedAt: (p["addedAt"] as? NSNumber)?.int64Value ?? 0,
                        lastSeenAt: (p["lastSeenAt"] as? NSNumber)?.int64Value ?? 0,
                        items: cachedItems
                    )
                }
            }
            lock.unlock()
            return
        }

        lock.lock()
        deviceId = MeshProtocol.randomHex(16)
        deviceName = String(UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(48))
        if deviceName.isEmpty { deviceName = "iPhone" }
        meshId = MeshProtocol.randomHex(16)
        meshSecret = MeshProtocol.randomHex(32)
        lock.unlock()
        persistIdentityAndPeers()
    }

    private func persistIdentityAndPeers() {
        lock.lock()
        let root: [String: Any] = [
            "version": 1,
            "deviceId": deviceId,
            "deviceName": deviceName,
            "platform": "ios",
            "meshId": meshId,
            "meshSecret": meshSecret,
            "relayUrl": relayUrl,
            "remoteEndpoint": remoteEndpoint,
            "peers": peerMap.values.map { p -> [String: Any] in
                [
                    "deviceId": p.deviceId,
                    "deviceName": p.deviceName,
                    "platform": p.platform,
                    "meshId": p.meshId,
                    "meshSecret": p.meshSecret,
                    "lanAddresses": p.lanAddresses,
                    "publicUdpAddress": p.publicUdpAddress,
                    "remoteEndpoint": p.remoteEndpoint,
                    "relayUrl": p.relayUrl,
                    "addedAt": p.addedAt,
                    "lastSeenAt": p.lastSeenAt,
                    "cachedCatalog": Self.serializeCatalogArray(p.items)
                ]
            }
        ]
        lock.unlock()
        if let data = try? JSONSerialization.data(withJSONObject: root, options: []) {
            try? data.write(to: stateFileUrl, options: .atomic)
        }
    }

    private func loadResumeEntries() {
        guard let data = try? Data(contentsOf: resumeFileUrl),
              let arr = try? JSONDecoder().decode([MeshResumeEntry].self, from: data) else { return }
        lock.lock()
        for e in arr { resumeEntries[e.itemKey] = e }
        lock.unlock()
    }

    private func persistResumeEntries() {
        lock.lock()
        let list = Array(resumeEntries.values.sorted { $0.updatedAt > $1.updatedAt }.prefix(500))
        lock.unlock()
        if let data = try? JSONEncoder().encode(list) {
            try? data.write(to: resumeFileUrl, options: .atomic)
        }
    }

    // MARK: - Network Interfaces (Wi-Fi / Hotspot / USB, excluding cellular pdp_ip*)
    func collectLocalLanAddresses(port: Int? = nil) -> [String] {
        let p = port ?? { lock.lock(); defer { lock.unlock() }; return meshPort }()
        guard p > 0 else { return [] }
        var preferred = [String]()
        var secondary = [String]()
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return [] }
        defer { freeifaddrs(ifaddr) }

        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = ptr {
            let flags = Int32(cur.pointee.ifa_flags)
            let isUp = (flags & IFF_UP) != 0 && (flags & IFF_LOOPBACK) == 0
            if isUp, let sa = cur.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) {
                let name = String(cString: cur.pointee.ifa_name).lowercased()
                // Skip cellular CGNAT interfaces (pdp_ip*) and VPN utun
                if !name.hasPrefix("pdp_ip") && !name.hasPrefix("ipsec") {
                    var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                    if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &hostBuf, socklen_t(hostBuf.count), nil, 0, NI_NUMERICHOST) == 0 {
                        let ip = String(cString: hostBuf)
                        if !ip.hasPrefix("169.254.") && ip != "127.0.0.1" {
                            let entry = "\(ip):\(p)"
                            if name == "en0" || name.hasPrefix("bridge") || name.hasPrefix("ap") {
                                if !preferred.contains(entry) { preferred.append(entry) }
                            } else if !secondary.contains(entry) && !preferred.contains(entry) {
                                secondary.append(entry)
                            }
                        }
                    }
                }
            }
            ptr = cur.pointee.ifa_next
        }
        return preferred + secondary
    }

    // MARK: - Local Media Catalog (Documents/Svorrent)
    @discardableResult
    func buildLocalCatalog() -> [MeshMediaItem] {
        var result = [MeshMediaItem]()
        var resolved = [String: ResolvedLocalMedia]()
        let root = downloadsDirectory

        func scanDir(_ dir: URL, depth: Int) {
            guard depth <= 2,
                  let entries = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey], options: [.skipsHiddenFiles]) else { return }
            for u in entries {
                let vals = try? u.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey, .contentModificationDateKey])
                if vals?.isDirectory == true {
                    scanDir(u, depth: depth + 1)
                } else {
                    let ext = ".\(u.pathExtension.lowercased())"
                    let size = Int64(vals?.fileSize ?? 0)
                    guard Self.videoExts.contains(ext), size > 1024, !u.lastPathComponent.hasSuffix(".svorrent-part") else { continue }
                    let parentName = u.deletingLastPathComponent().lastPathComponent
                    let itemId = String(MeshProtocol.sha256Hex("folder:\(parentName):\(u.lastPathComponent)").prefix(24))
                    let subs = findSidecarSubtitles(for: u)
                    let dur = estimateDurationSec(size)
                    let mtime = Int64((vals?.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000)
                    let resume = findResume(itemId: itemId, title: u.lastPathComponent)
                    let item = MeshMediaItem(
                        itemId: itemId,
                        title: u.lastPathComponent,
                        fileName: u.lastPathComponent,
                        ext: ext,
                        mimeType: MeshProtocol.mimeForFile(u.lastPathComponent),
                        size: size,
                        progress: 1.0,
                        done: true,
                        isActiveDownload: false,
                        duration: dur,
                        bitrateBps: dur > 0 ? (size * 8) / Int64(dur) : 8_000_000,
                        tags: extractTags(u.lastPathComponent),
                        subtitles: subs.enumerated().map { MeshSubtitleItem(index: $0.offset, name: $0.element.lastPathComponent, ext: ".\($0.element.pathExtension.lowercased())") },
                        mtime: mtime,
                        resumePositionSec: resume?.positionSec ?? 0,
                        resumeProgress: resume?.progressRatio ?? 0
                    )
                    result.append(item)
                    resolved[itemId] = ResolvedLocalMedia(item: item, url: u, subtitles: subs)
                }
            }
        }

        scanDir(root, depth: 0)
        result.sort { $0.mtime > $1.mtime }
        lock.lock()
        resolvedLocalItems = resolved
        lock.unlock()
        return result
    }

    private func findSidecarSubtitles(for videoUrl: URL) -> [URL] {
        let dir = videoUrl.deletingLastPathComponent()
        let stem = videoUrl.deletingPathExtension().lastPathComponent.lowercased()
        guard let entries = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return [] }
        return entries.filter { u in
            let ext = ".\(u.pathExtension.lowercased())"
            return Self.subExts.contains(ext) && (u.deletingPathExtension().lastPathComponent.lowercased().hasPrefix(stem) || entries.count <= 8)
        }.prefix(8).map { $0 }
    }

    private func estimateDurationSec(_ size: Int64) -> Int {
        if size <= 0 { return 5400 }
        if size > 25 * 1024 * 1024 * 1024 { return min(14400, max(3600, Int(Double(size) / (5.6 * 1024 * 1024)))) }
        if size > 4 * 1024 * 1024 * 1024 { return min(10800, max(3600, Int(Double(size) / (1.25 * 1024 * 1024)))) }
        return min(7200, max(1800, Int(Double(size) / (0.44 * 1024 * 1024))))
    }

    private func extractTags(_ name: String) -> [String] {
        var tags = [String]()
        let lower = name.lowercased()
        if lower.contains("2160p") || lower.contains("4k") || lower.contains("uhd") { tags.append("4K") }
        else if lower.contains("1080p") { tags.append("1080p") }
        else if lower.contains("720p") { tags.append("720p") }
        if lower.contains("remux") { tags.append("Remux") }
        else if lower.contains("bluray") || lower.contains("blu-ray") { tags.append("BluRay") }
        else if lower.contains("web-dl") || lower.contains("webrip") { tags.append("WEB-DL") }
        if lower.contains("hevc") || lower.contains("x265") || lower.contains("h265") { tags.append("HEVC") }
        return Array(tags.prefix(4))
    }

    private func findResume(itemId: String, title: String) -> MeshResumeEntry? {
        lock.lock(); defer { lock.unlock() }
        if let e = resumeEntries[itemId] { return e }
        let key = MeshProtocol.normalizeTitleKey(title)
        guard !key.isEmpty else { return nil }
        return resumeEntries.values.filter { $0.titleKey == key }.max { $0.updatedAt < $1.updatedAt }
    }

    // MARK: - Embedded BSD TCP Servers (Peer Server 51590 + Localhost Proxy 127.0.0.1)
    private func createListeningSocket(bindIp: String, preferredPorts: [Int]) -> (Int32, Int)? {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else { return nil }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))

        func tryBind(_ port: Int) -> Bool {
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = UInt16(port).bigEndian
            inet_pton(AF_INET, bindIp, &addr.sin_addr)
            return withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
                }
            }
        }

        var bound = false
        for p in preferredPorts {
            if tryBind(p) { bound = true; break }
        }
        if !bound { bound = tryBind(0) }
        guard bound, Darwin.listen(fd, 64) == 0 else {
            Darwin.close(fd)
            return nil
        }
        var boundAddr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
        }
        return (fd, Int(UInt16(bigEndian: boundAddr.sin_port)))
    }

    private func startPeerHttpServer() {
        let ports = Array(Self.preferredMeshPort..<(Self.preferredMeshPort + 10))
        guard let (fd, port) = createListeningSocket(bindIp: "0.0.0.0", preferredPorts: ports) else { return }
        lock.lock()
        peerServerFd = fd
        meshPort = port
        lock.unlock()

        serverQueue.async { [weak self] in
            while let self = self {
                var clientAddr = sockaddr_in()
                var len = socklen_t(MemoryLayout<sockaddr_in>.size)
                let cfd = withUnsafeMutablePointer(to: &clientAddr) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.accept(fd, $0, &len) }
                }
                if cfd < 0 { break }
                var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var inAddr = clientAddr.sin_addr
                inet_ntop(AF_INET, &inAddr, &ipBuf, socklen_t(INET_ADDRSTRLEN))
                let remoteIp = String(cString: ipBuf)
                self.serverQueue.async { self.handlePeerHttpClient(fd: cfd, remoteIp: remoteIp) }
            }
        }
    }

    private func startLocalProxyServer() {
        guard let (fd, port) = createListeningSocket(bindIp: "127.0.0.1", preferredPorts: [0]) else { return }
        lock.lock()
        localProxyFd = fd
        localProxyPort = port
        lock.unlock()

        serverQueue.async { [weak self] in
            while let self = self {
                let cfd = Darwin.accept(fd, nil, nil)
                if cfd < 0 { break }
                self.serverQueue.async { self.handleLocalProxyClient(fd: cfd) }
            }
        }
    }

    private func readHttpRequest(fd: Int32) -> (method: String, rawPath: String, headers: [String: String], body: Data)? {
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 20, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let delim = Data([13, 10, 13, 10])
        var headerEnd: Range<Data.Index>?
        while buf.count < 64 * 1024 {
            let n = Darwin.recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { break }
            buf.append(contentsOf: chunk.prefix(n))
            if let r = buf.range(of: delim) { headerEnd = r; break }
        }
        guard let hRange = headerEnd else { return nil }
        guard let headStr = String(data: buf.subdata(in: 0..<hRange.lowerBound), encoding: .isoLatin1) else { return nil }
        let lines = headStr.components(separatedBy: "\r\n")
        guard let first = lines.first else { return nil }
        let parts = first.split(separator: " ")
        guard parts.count >= 2 else { return nil }
        let method = String(parts[0]).uppercased()
        let rawPath = String(parts[1])

        var headers = [String: String]()
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let k = String(line[..<colon]).trimmingCharacters(in: .whitespaces).lowercased()
                let v = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
                headers[k] = v
            }
        }

        let contentLen = min(256 * 1024, max(0, Int(headers["content-length"] ?? "0") ?? 0))
        var body = buf.subdata(in: hRange.upperBound..<buf.count)
        while body.count < contentLen {
            let n = Darwin.recv(fd, &chunk, min(chunk.count, contentLen - body.count), 0)
            if n <= 0 { break }
            body.append(contentsOf: chunk.prefix(n))
        }
        if body.count > contentLen { body = body.prefix(contentLen) }
        return (method, rawPath, headers, body)
    }

    private func sendAll(fd: Int32, data: Data) -> Bool {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return true }
            var sent = 0
            while sent < data.count {
                let n = Darwin.send(fd, base.advanced(by: sent), data.count - sent, 0)
                if n <= 0 { return false }
                sent += n
            }
            return true
        }
    }

    private func writeHttpHeaders(fd: Int32, status: Int, headers: [String: String]) -> Bool {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 206: reason = "Partial Content"
        case 400: reason = "Bad Request"
        case 401: reason = "Unauthorized"
        case 403: reason = "Forbidden"
        case 404: reason = "Not Found"
        case 416: reason = "Range Not Satisfiable"
        default: reason = "Error"
        }
        var sb = "HTTP/1.1 \(status) \(reason)\r\n"
        for (k, v) in headers { sb += "\(k): \(v)\r\n" }
        sb += "Connection: close\r\n\r\n"
        return sendAll(fd: fd, data: Data(sb.utf8))
    }

    private func writeHttpResponse(fd: Int32, status: Int, headers: [String: String], body: Data) {
        var hdrs = headers
        if !hdrs.keys.contains(where: { $0.lowercased() == "content-length" }) {
            hdrs["Content-Length"] = "\(body.count)"
        }
        guard writeHttpHeaders(fd: fd, status: status, headers: hdrs) else { return }
        if !body.isEmpty { _ = sendAll(fd: fd, data: body) }
    }

    private func handlePeerHttpClient(fd: Int32, remoteIp: String) {
        defer { Darwin.close(fd) }
        guard let req = readHttpRequest(fd: fd) else { return }

        let pathname = req.rawPath.split(separator: "?", maxSplits: 1).first.map(String.init) ?? req.rawPath
        if (req.method == "GET" || req.method == "HEAD"), pathname.hasPrefix("/mesh/media/") {
            let itemId = String(pathname.dropFirst("/mesh/media/".count))
            if !itemId.contains("/") && MeshProtocol.isSafeMeshId(itemId) {
                let (ok, msg) = MeshProtocol.verifyAuthHeaders(headers: req.headers, method: req.method, path: req.rawPath, resolveSecret: { self.resolvePeerSecret($0) })
                if !ok {
                    writeHttpResponse(fd: fd, status: 401, headers: ["Content-Type": "application/json"], body: Data("{\"error\":\"\(msg)\"}".utf8))
                    return
                }
                serveDirectMediaFile(fd: fd, method: req.method, itemId: itemId, rangeHeader: req.headers["range"])
                return
            }
        }

        let resp = handleVirtualRequest(method: req.method, rawPath: req.rawPath, headers: req.headers, body: req.body, remoteIp: remoteIp)
        writeHttpResponse(fd: fd, status: resp.status, headers: resp.headers, body: req.method == "HEAD" ? Data() : resp.body)
    }

    private func serveDirectMediaFile(fd: Int32, method: String, itemId: String, rangeHeader: String?) {
        lock.lock()
        var resolved = resolvedLocalItems[itemId]
        lock.unlock()
        if resolved == nil {
            _ = buildLocalCatalog()
            lock.lock(); resolved = resolvedLocalItems[itemId]; lock.unlock()
        }
        guard let media = resolved, FileManager.default.fileExists(atPath: media.url.path),
              let attrs = try? FileManager.default.attributesOfItem(atPath: media.url.path),
              let fileSize = (attrs[.size] as? NSNumber)?.int64Value else {
            writeHttpResponse(fd: fd, status: 404, headers: ["Content-Type": "application/json"], body: Data("{\"error\":\"Media item not found\"}".utf8))
            return
        }

        let start: Int64
        let end: Int64
        let status: Int
        if let rh = rangeHeader, !rh.isEmpty {
            guard let parsed = MeshProtocol.parseHttpRange(rh, fileSize: fileSize) else {
                writeHttpResponse(fd: fd, status: 416, headers: ["Content-Range": "bytes */\(fileSize)"], body: Data())
                return
            }
            start = parsed.start; end = parsed.end; status = 206
        } else {
            start = 0; end = fileSize - 1; status = 200
        }

        var hdrs: [String: String] = [
            "Content-Type": MeshProtocol.mimeForFile(media.url.lastPathComponent),
            "Accept-Ranges": "bytes",
            "Content-Length": "\(end - start + 1)",
            "Cache-Control": "no-store"
        ]
        if status == 206 { hdrs["Content-Range"] = "bytes \(start)-\(end)/\(fileSize)" }
        guard writeHttpHeaders(fd: fd, status: status, headers: hdrs), method != "HEAD" else { return }

        guard let fh = try? FileHandle(forReadingFrom: media.url) else { return }
        defer { try? fh.close() }
        try? fh.seek(toOffset: UInt64(start))
        var remaining = end - start + 1
        while remaining > 0 {
            let chunkLen = Int(min(Int64(64 * 1024), remaining))
            guard let chunk = try? fh.read(upToCount: chunkLen), !chunk.isEmpty else { break }
            if !sendAll(fd: fd, data: chunk) { break }
            remaining -= Int64(chunk.count)
        }
    }

    // MARK: - Unified Virtual Mesh Request Handler (LAN HTTP + P2P UDP + Cloud E2EE)
    func handleVirtualRequest(method: String, rawPath: String, headers: [String: String], body: Data, remoteIp: String) -> MeshVirtualResponse {
        let parts = rawPath.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let pathname = String(parts[0])
        let query = parts.count > 1 ? String(parts[1]) : ""

        func jsonResp(_ status: Int, _ obj: [String: Any]) -> MeshVirtualResponse {
            let data = (try? JSONSerialization.data(withJSONObject: obj, options: [])) ?? Data("{}".utf8)
            return MeshVirtualResponse(status: status, headers: ["Content-Type": "application/json", "Cache-Control": "no-store"], body: data)
        }

        if method == "POST" && pathname == "/mesh/pair/accept" {
            let req = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
            let token = (req["pairToken"] as? String) ?? ""
            lock.lock()
            let exp = pairingTokens.removeValue(forKey: token)
            lock.unlock()
            guard let expires = exp, expires > MeshProtocol.nowMs() else {
                return jsonResp(403, ["error": "Pairing code expired or already used"])
            }
            let callerId = (req["deviceId"] as? String) ?? ""
            guard MeshProtocol.isSafeMeshId(callerId) else {
                return jsonResp(400, ["error": "Invalid caller deviceId"])
            }

            let isP2p = remoteIp.hasPrefix("p2p:")
            let p2pUdpAddr = isP2p ? String(remoteIp.dropFirst(4)) : ""
            let cleanIp = isP2p ? "" : remoteIp
            var lanList = [String]()
            let callerPort = (req["meshPort"] as? Int) ?? 0
            if !cleanIp.isEmpty && cleanIp != "relay" && cleanIp != "cloud" && cleanIp != "127.0.0.1" && cleanIp != "::1" && callerPort > 0 && callerPort <= 65535 {
                lanList.append("\(cleanIp):\(callerPort)")
            }
            if let reqLans = req["lanAddresses"] as? [String] {
                for a in reqLans where !a.isEmpty && !lanList.contains(a) { lanList.append(a) }
            }

            let now = MeshProtocol.nowMs()
            let savedTransport: String = remoteIp == "relay" ? "relay" : (remoteIp == "cloud" ? "cloud" : (isP2p ? "p2p" : "lan"))
            lock.lock()
            let mId = meshId
            let mSec = meshSecret
            let rUrl = relayUrl
            let dId = deviceId
            let dName = deviceName
            let mPort = meshPort
            let remEp = remoteEndpoint
            peerMap[callerId] = PairedDeviceInfo(
                deviceId: callerId,
                deviceName: String(((req["deviceName"] as? String) ?? "Svorrent Device").prefix(48)),
                platform: String(((req["platform"] as? String) ?? "unknown").prefix(20)),
                meshId: mId,
                meshSecret: mSec,
                lanAddresses: Array(lanList.prefix(8)),
                publicUdpAddress: !p2pUdpAddr.isEmpty ? p2pUdpAddr : ((req["publicUdpAddress"] as? String) ?? ""),
                remoteEndpoint: (req["remoteEndpoint"] as? String) ?? "",
                relayUrl: (req["relayUrl"] as? String) ?? rUrl,
                addedAt: now,
                lastSeenAt: now,
                online: true,
                transport: savedTransport
            )
            let knownPeers = peerMap.values.filter { $0.deviceId != callerId }.map { p -> [String: Any] in
                [
                    "deviceId": p.deviceId,
                    "deviceName": p.deviceName,
                    "platform": p.platform,
                    "lanAddresses": p.lanAddresses,
                    "publicUdpAddress": p.publicUdpAddress,
                    "remoteEndpoint": p.remoteEndpoint,
                    "relayUrl": p.relayUrl
                ]
            }
            lock.unlock()
            persistIdentityAndPeers()
            cloudRelay?.refreshSubscriptions()
            publishState()

            let hostObj: [String: Any] = [
                "deviceId": dId,
                "deviceName": dName,
                "platform": "ios",
                "meshId": mId,
                "meshPort": mPort,
                "lanAddresses": collectLocalLanAddresses(),
                "publicUdpAddress": p2pUdp?.getPublicAddressString() ?? "",
                "remoteEndpoint": remEp,
                "relayUrl": rUrl
            ]
            return jsonResp(200, ["ok": true, "host": hostObj, "knownPeers": knownPeers])
        }

        let (authOk, authRes) = MeshProtocol.verifyAuthHeaders(headers: headers, method: method, path: rawPath, resolveSecret: { self.resolvePeerSecret($0) })
        if !authOk {
            return jsonResp(401, ["error": authRes])
        }

        if method == "GET" && pathname == "/mesh/ping" {
            lock.lock()
            let dId = deviceId; let dName = deviceName; let mId = meshId; let mPort = meshPort
            lock.unlock()
            return jsonResp(200, [
                "ok": true,
                "deviceId": dId,
                "deviceName": dName,
                "platform": "ios",
                "meshId": mId,
                "meshPort": mPort,
                "serverTime": MeshProtocol.nowMs(),
                "capabilities": [
                    "rangeStreaming": true,
                    "subtitles": true,
                    "probe": true,
                    "resumeSync": true,
                    "hlsTranscode": false,
                    "remotePlay": true,
                    "remoteDownload": true
                ]
            ])
        }

        if method == "POST" && pathname == "/mesh/p2p/signal" {
            let req = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
            let callerUdp = MeshProtocol.parseSafeEndpoint(req["publicUdpAddress"] as? String)?.address ?? ""
            if let udp = p2pUdp {
                if udp.getPublicAddressString().isEmpty { _ = udp.refreshStun() }
                if !callerUdp.isEmpty, let peerSec = resolvePeerSecret(authRes) {
                    lock.lock()
                    if var existing = peerMap[authRes] {
                        existing.publicUdpAddress = callerUdp
                        peerMap[authRes] = existing
                    }
                    lock.unlock()
                    workQueue.async {
                        _ = try? udp.punchToPeerBlocking(targetDeviceId: authRes, secret: peerSec, directEndpoints: [callerUdp], timeoutMs: 4500)
                    }
                }
            }
            return jsonResp(200, ["ok": true, "publicUdpAddress": p2pUdp?.getPublicAddressString() ?? ""])
        }

        if method == "GET" && pathname == "/mesh/catalog" {
            let items = buildLocalCatalog()
            lock.lock()
            let resList = Array(resumeEntries.values.prefix(150))
            lock.unlock()
            let resumeArr = resList.map { r -> [String: Any] in
                [
                    "itemKey": r.itemKey, "title": r.title, "positionSec": r.positionSec,
                    "durationSec": r.durationSec, "progressRatio": r.progressRatio,
                    "completed": r.completed, "updatedByDeviceId": r.updatedByDeviceId,
                    "updatedByDeviceName": r.updatedByDeviceName, "updatedAt": r.updatedAt
                ]
            }
            return jsonResp(200, [
                "items": Self.serializeCatalogArray(items),
                "resumeEntries": resumeArr,
                "generatedAt": MeshProtocol.nowMs()
            ])
        }

        if (method == "GET" || method == "POST") && pathname == "/mesh/probe" {
            var size = 512 * 1024
            for kv in query.split(separator: "&") {
                if kv.hasPrefix("bytes="), let n = Int(kv.dropFirst(6)) {
                    size = min(2 * 1024 * 1024, max(16 * 1024, n))
                }
            }
            return MeshVirtualResponse(
                status: 200,
                headers: ["Content-Type": "application/octet-stream", "Content-Length": "\(size)"],
                body: Data(repeating: 0x53, count: size)
            )
        }

        if pathname == "/mesh/sync/resume" {
            if method == "POST", let req = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
               let arr = req["entries"] as? [[String: Any]] {
                mergeRemoteResume(arr)
            }
            lock.lock()
            let entries = Array(resumeEntries.values.prefix(150)).map { r -> [String: Any] in
                [
                    "itemKey": r.itemKey, "title": r.title, "positionSec": r.positionSec,
                    "durationSec": r.durationSec, "progressRatio": r.progressRatio,
                    "completed": r.completed, "updatedAt": r.updatedAt
                ]
            }
            lock.unlock()
            return jsonResp(200, ["ok": true, "entries": entries])
        }

        if method == "POST" && pathname == "/mesh/remote/play" {
            let req = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
            let sourceId = (req["sourceDeviceId"] as? String) ?? authRes
            let itemId = (req["itemId"] as? String) ?? ""
            let quality = (req["quality"] as? String) ?? "auto"
            let startSec = (req["startTimeSec"] as? Int) ?? 0
            Task {
                if let stream = try? await self.prepareStream(targetDeviceId: sourceId, itemId: itemId, quality: quality, startTimeSec: startSec) {
                    await MainActor.run {
                        self.pendingRemotePlay = RemotePlayLaunchEvent(streamUrl: stream.localUrl, title: stream.title, subtitlePath: stream.subtitlePath, startTimeSec: startSec)
                    }
                }
            }
            return jsonResp(200, ["ok": true, "launched": true])
        }

        if method == "POST" && pathname == "/mesh/remote/download" {
            let req = (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) ?? [:]
            let magnet = ((req["magnet"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (req["title"] as? String) ?? ""
            guard magnet.lowercased().hasPrefix("magnet:?") else {
                return jsonResp(400, ["error": "Invalid magnet URI"])
            }
            Task { @MainActor in
                SwiftTorrentEngine.shared.addMagnet(magnet, preferredTitle: title)
            }
            return jsonResp(200, ["ok": true, "queued": true])
        }

        // Virtual byte-range read (for P2P UDP + Cloud E2EE Relay!)
        if (method == "GET" || method == "HEAD"), pathname.hasPrefix("/mesh/media/") {
            let tail = String(pathname.dropFirst("/mesh/media/".count))
            if let subRange = tail.range(of: "/subtitle/") {
                let itemId = String(tail[..<subRange.lowerBound])
                let idx = Int(tail[subRange.upperBound...]) ?? -1
                lock.lock(); let media = resolvedLocalItems[itemId]; lock.unlock()
                guard let m = media, idx >= 0 && idx < m.subtitles.count,
                      let data = try? Data(contentsOf: m.subtitles[idx]) else {
                    return jsonResp(404, ["error": "Subtitle not found"])
                }
                return MeshVirtualResponse(status: 200, headers: ["Content-Type": MeshProtocol.mimeForFile(m.subtitles[idx].lastPathComponent), "Content-Length": "\(data.count)"], body: data)
            }
            if MeshProtocol.isSafeMeshId(tail) {
                lock.lock(); var media = resolvedLocalItems[tail]; lock.unlock()
                if media == nil { _ = buildLocalCatalog(); lock.lock(); media = resolvedLocalItems[tail]; lock.unlock() }
                guard let m = media, let fh = try? FileHandle(forReadingFrom: m.url),
                      let attrs = try? FileManager.default.attributesOfItem(atPath: m.url.path),
                      let fileSize = (attrs[.size] as? NSNumber)?.int64Value else {
                    return jsonResp(404, ["error": "Media item not found"])
                }
                defer { try? fh.close() }
                let parsed = MeshProtocol.parseHttpRange(headers["range"], fileSize: fileSize)
                let start = parsed?.start ?? 0
                let end = parsed?.end ?? min(fileSize - 1, 2 * 1024 * 1024 - 1)
                let len = Int(max(0, end - start + 1))
                var out = Data()
                if method != "HEAD" && len > 0 {
                    try? fh.seek(toOffset: UInt64(start))
                    out = (try? fh.read(upToCount: len)) ?? Data()
                }
                return MeshVirtualResponse(
                    status: parsed != nil ? 206 : 200,
                    headers: [
                        "Content-Type": MeshProtocol.mimeForFile(m.url.lastPathComponent),
                        "Content-Range": "bytes \(start)-\(end)/\(fileSize)",
                        "Content-Length": "\(out.count)"
                    ],
                    body: out
                )
            }
        }

        return jsonResp(404, ["error": "Unknown mesh endpoint"])
    }

    // MARK: - Localhost Virtual Stream Proxy (127.0.0.1 -> VLC / Infuse / AVPlayer)
    private func handleLocalProxyClient(fd: Int32) {
        defer { Darwin.close(fd) }
        guard let req = readHttpRequest(fd: fd) else { return }
        let path = req.rawPath.split(separator: "?", maxSplits: 1).first.map(String.init) ?? req.rawPath
        guard path.hasPrefix("/proxy/") else {
            writeHttpResponse(fd: fd, status: 404, headers: [:], body: Data())
            return
        }
        let rest = String(path.dropFirst("/proxy/".count))
        guard let slash = rest.firstIndex(of: "/") else {
            writeHttpResponse(fd: fd, status: 404, headers: [:], body: Data())
            return
        }
        let sessionId = String(rest[..<slash])
        let subPath = String(rest[rest.index(after: slash)...])

        lock.lock(); let sess = proxySessions[sessionId]; lock.unlock()
        guard let s = sess else {
            writeHttpResponse(fd: fd, status: 404, headers: [:], body: Data())
            return
        }

        if subPath.hasPrefix("hls/") && subPath.hasSuffix(".m3u8") {
            let qs = buildHlsQuery(s.plan)
            let raw: String
            s.stateLock.lock(); let cached = s.hlsPlaylistRaw; s.stateLock.unlock()
            if let c = cached {
                raw = c
            } else if let r = try? requestPeerBlocking(targetDeviceId: s.deviceId, method: "GET", path: "/mesh/media/\(s.item.itemId)/hls/index.m3u8\(qs)"),
                      let str = String(data: r.body, encoding: .utf8) {
                s.stateLock.lock(); s.hlsPlaylistRaw = str; s.stateLock.unlock()
                raw = str
            } else {
                writeHttpResponse(fd: fd, status: 502, headers: [:], body: Data())
                return
            }
            let lines = raw.components(separatedBy: "\n").map { line -> String in
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.hasPrefix("seg/") && trimmed.hasSuffix(".ts") {
                    return "/proxy/\(s.sessionId)/hls/\(trimmed)"
                }
                return line
            }
            let rewritten = lines.joined(separator: "\n")
            writeHttpResponse(fd: fd, status: 200, headers: ["Content-Type": "application/vnd.apple.mpegurl; charset=utf-8"], body: Data(rewritten.utf8))
            return
        }

        if subPath.hasPrefix("hls/seg/") && subPath.hasSuffix(".ts") {
            let numStr = String(subPath.dropFirst("hls/seg/".count).dropLast(3))
            let segIdx = Int(numStr) ?? 0
            let qs = buildHlsQuery(s.plan)
            s.stateLock.lock()
            s.lastHlsSegIdx = segIdx
            s.status = "streaming"
            let cached = s.hlsCache[segIdx]
            s.stateLock.unlock()
            let bytes: Data
            if let c = cached {
                bytes = c
            } else if let r = try? requestPeerBlocking(targetDeviceId: s.deviceId, method: "GET", path: "/mesh/media/\(s.item.itemId)/hls/seg/\(segIdx).ts\(qs)", timeoutMs: 35_000),
                      r.status == 200, !r.body.isEmpty {
                s.stateLock.lock()
                s.hlsCache[segIdx] = r.body
                if s.hlsCache.count > 24 {
                    for k in s.hlsCache.keys where k < segIdx - 2 || k > segIdx + 16 {
                        s.hlsCache.removeValue(forKey: k)
                    }
                }
                s.stateLock.unlock()
                bytes = r.body
            } else {
                writeHttpResponse(fd: fd, status: 502, headers: [:], body: Data())
                return
            }
            prefetchHlsSegments(s, startIdx: segIdx + 1, count: 8)
            recordLocalResume(itemKey: s.item.itemId, title: s.item.title, posSec: segIdx * 4, durationSec: s.item.duration, sourceDeviceId: s.deviceId)
            writeHttpResponse(fd: fd, status: 200, headers: ["Content-Type": "video/mp2t", "Content-Length": "\(bytes.count)"], body: bytes)
            return
        }

        // Zero-copy Apple Peer-to-Peer Wi-Fi (AWDL) pass-through straight into VLC / Infuse
        if let awdlPath = s.directAwdlPath, let awdl = awdlTransport {
            s.stateLock.lock(); s.status = "streaming"; s.activeTransport = "awdl"; s.stateLock.unlock()
            if let rh = req.headers["range"],
               let parsed = MeshProtocol.parseHttpRange(rh, fileSize: s.item.size),
               s.item.duration > 30 {
                let ratio = Double(parsed.start) / Double(max(1, s.item.size))
                if ratio >= 0.02 && ratio <= 0.96 {
                    recordLocalResume(
                        itemKey: s.item.itemId,
                        title: s.item.title,
                        posSec: Int((ratio * Double(s.item.duration)).rounded()),
                        durationSec: s.item.duration,
                        sourceDeviceId: s.deviceId
                    )
                }
            }
            let ok = awdl.pipeDirectHttpToSocket(
                clientFd: fd,
                deviceId: s.deviceId,
                method: req.method,
                targetPath: awdlPath,
                rangeHeader: req.headers["range"],
                onBytesSent: { _, speed in
                    s.stateLock.lock()
                    s.speedBytesPerSec = speed
                    s.stateLock.unlock()
                }
            )
            if !ok {
                writeHttpResponse(fd: fd, status: 502, headers: [:], body: Data())
            }
            return
        }

        // Direct byte-range stream
        s.stateLock.lock(); s.status = "streaming"; s.stateLock.unlock()
        let fileSize = s.item.size
        let start: Int64
        let end: Int64
        let status: Int
        if let rh = req.headers["range"], !rh.isEmpty {
            guard let parsed = MeshProtocol.parseHttpRange(rh, fileSize: fileSize) else {
                writeHttpResponse(fd: fd, status: 416, headers: ["Content-Range": "bytes */\(fileSize)"], body: Data())
                return
            }
            start = parsed.start; end = parsed.end; status = 206
        } else {
            start = 0; end = fileSize - 1; status = 200
        }

        var hdrs: [String: String] = [
            "Content-Type": s.item.mimeType,
            "Accept-Ranges": "bytes",
            "Content-Length": "\(end - start + 1)",
            "Cache-Control": "no-store"
        ]
        if status == 206 { hdrs["Content-Range"] = "bytes \(start)-\(end)/\(fileSize)" }
        guard writeHttpHeaders(fd: fd, status: status, headers: hdrs), req.method != "HEAD" else { return }

        var cursor = start
        let step = min(Int64(s.plan.chunkSize), 512 * 1024)
        while cursor <= end {
            s.stateLock.lock(); let isClosed = s.closed; s.stateLock.unlock()
            if isClosed { break }
            let sliceEnd = min(end, cursor + step - 1)
            guard let data = try? readSessionRange(s, start: cursor, end: sliceEnd), !data.isEmpty else { break }
            if !sendAll(fd: fd, data: data) { break }
            cursor = sliceEnd + 1
        }
    }

    private func buildHlsQuery(_ plan: MeshStreamPlan) -> String {
        var qs = "?preset=\(plan.preset)"
        if plan.targetBitrateKbps > 0 { qs += "&bitrateKbps=\(plan.targetBitrateKbps)" }
        return qs
    }

    private func ensureChunkCached(_ sess: LocalProxySession, idx: Int) throws {
        guard idx >= 0 && idx < sess.totalChunks else { return }

        sess.stateLock.lock()
        if sess.closed || sess.chunkState[idx] == 2 {
            sess.stateLock.unlock()
            return
        }
        if sess.chunkState[idx] == 1 {
            let sem = DispatchSemaphore(value: 0)
            sess.chunkWaiters[idx, default: []].append(sem)
            sess.stateLock.unlock()
            _ = sem.wait(timeout: .now() + .seconds(25))
            return
        }
        sess.chunkState[idx] = 1
        sess.stateLock.unlock()

        let (start, end) = sess.chunkBounds(idx)
        var lastErr: Error?
        for attempt in 0..<3 {
            sess.stateLock.lock(); let closed = sess.closed; sess.stateLock.unlock()
            if closed { break }
            do {
                let t0 = DispatchTime.now().uptimeNanoseconds
                let r = try requestPeerBlocking(
                    targetDeviceId: sess.deviceId,
                    method: "GET",
                    path: "/mesh/media/\(sess.item.itemId)",
                    extraHeaders: ["Range": "bytes=\(start)-\(end)"],
                    timeoutMs: 20_000
                )
                guard r.status == 206 || r.status == 200 else {
                    throw MeshProtocolError.message("Range HTTP \(r.status)")
                }
                guard let fh = sess.fileHandle else {
                    throw MeshProtocolError.message("Direct stream session has no local cache handle")
                }
                sess.ioLock.lock()
                try fh.seek(toOffset: UInt64(start))
                try fh.write(contentsOf: r.body)
                sess.ioLock.unlock()

                let elapsedMs = max(1, Int64((DispatchTime.now().uptimeNanoseconds - t0) / 1_000_000))
                let speed = (Int64(r.body.count) * 1000) / elapsedMs
                lock.lock(); let activeTr = activeRoutes[sess.deviceId]?.transport; lock.unlock()

                sess.stateLock.lock()
                sess.speedBytesPerSec = speed
                sess.chunkState[idx] = 2
                if let tr = activeTr { sess.activeTransport = tr }
                let waiters = sess.chunkWaiters.removeValue(forKey: idx) ?? []
                sess.stateLock.unlock()
                for sem in waiters { sem.signal() }
                return
            } catch {
                lastErr = error
                Thread.sleep(forTimeInterval: 0.2 * Double(attempt + 1))
            }
        }

        sess.stateLock.lock()
        if sess.chunkState[idx] == 1 { sess.chunkState[idx] = 0 }
        let waiters = sess.chunkWaiters.removeValue(forKey: idx) ?? []
        sess.stateLock.unlock()
        for sem in waiters { sem.signal() }
        throw lastErr ?? MeshProtocolError.message("Failed to fetch stream chunk \(idx)")
    }

    private func readSessionRange(_ sess: LocalProxySession, start: Int64, end: Int64) throws -> Data {
        let firstChunk = Int(start / Int64(sess.plan.chunkSize))
        let lastChunk = Int(end / Int64(sess.plan.chunkSize))
        sess.stateLock.lock(); sess.readCursorChunk = firstChunk; sess.stateLock.unlock()

        for c in firstChunk...lastChunk { try ensureChunkCached(sess, idx: c) }

        guard let fh = sess.fileHandle else {
            throw MeshProtocolError.message("Direct stream session has no local cache handle")
        }
        let len = Int(end - start + 1)
        sess.ioLock.lock()
        try fh.seek(toOffset: UInt64(start))
        let data = (try fh.read(upToCount: len)) ?? Data()
        sess.ioLock.unlock()

        // Bounded parallel background read-ahead ahead of VLC's playhead (keeps up to 64 MB cached ahead)
        scheduleParallelReadAhead(sess)

        let ratio = Double(end) / Double(max(1, sess.item.size))
        if ratio >= 0.02 && ratio <= 0.96 && sess.item.duration > 30 {
            recordLocalResume(itemKey: sess.item.itemId, title: sess.item.title, posSec: Int((ratio * Double(sess.item.duration)).rounded()), durationSec: sess.item.duration, sourceDeviceId: sess.deviceId)
        }
        return data
    }

    private func scheduleParallelReadAhead(_ sess: LocalProxySession) {
        let maxWorkers = max(1, min(6, sess.plan.concurrency))
        let windowChunks = max(24, min(256, (128 * 1024 * 1024) / max(1, sess.plan.chunkSize)))

        sess.stateLock.lock()
        let needToSpawn = sess.closed ? 0 : max(0, maxWorkers - sess.activeReadAheadWorkers)
        sess.activeReadAheadWorkers += needToSpawn
        sess.stateLock.unlock()

        for _ in 0..<needToSpawn {
            workQueue.async { [weak self] in
                defer {
                    sess.stateLock.lock()
                    sess.activeReadAheadWorkers = max(0, sess.activeReadAheadWorkers - 1)
                    sess.stateLock.unlock()
                }
                guard let self = self else { return }
                while true {
                    var nextChunk: Int?
                    sess.stateLock.lock()
                    if !sess.closed {
                        let startIdx = max(0, sess.readCursorChunk + 1)
                        let endIdx = min(sess.totalChunks - 1, startIdx + windowChunks)
                        if startIdx <= endIdx {
                            for c in startIdx...endIdx {
                                if sess.chunkState[c] == 0 {
                                    nextChunk = c
                                    break
                                }
                            }
                        }
                    }
                    sess.stateLock.unlock()
                    guard let idx = nextChunk else { break }
                    do {
                        try self.ensureChunkCached(sess, idx: idx)
                    } catch {
                        break
                    }
                }
            }
        }
    }

    // MARK: - LAN UDP Discovery (239.255.77.83:51591)
    private func startDiscoveryLoop() {
        workQueue.async { [weak self] in
            guard let self = self else { return }
            let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
            guard fd >= 0 else { return }
            var one: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
            setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &one, socklen_t(MemoryLayout<Int32>.size))

            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = Self.discoveryPort.bigEndian
            addr.sin_addr = in_addr(s_addr: INADDR_ANY)
            let ok = withUnsafePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
                }
            }
            guard ok else { Darwin.close(fd); return }

            var mreq = ip_mreq()
            inet_pton(AF_INET, Self.multicastAddr, &mreq.imr_multiaddr)
            mreq.imr_interface = in_addr(s_addr: INADDR_ANY)
            setsockopt(fd, IPPROTO_IP, IP_ADD_MEMBERSHIP, &mreq, socklen_t(MemoryLayout<ip_mreq>.size))

            var buf = [UInt8](repeating: 0, count: 1024)
            while true {
                var src = sockaddr_in()
                var srcLen = socklen_t(MemoryLayout<sockaddr_in>.size)
                let n = withUnsafeMutablePointer(to: &src) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        Darwin.recvfrom(fd, &buf, buf.count, 0, $0, &srcLen)
                    }
                }
                if n <= 0 { continue }
                var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                var inAddr = src.sin_addr
                inet_ntop(AF_INET, &inAddr, &ipBuf, socklen_t(INET_ADDRSTRLEN))
                self.handleDiscoveryPacket(Data(buf.prefix(n)), senderIp: String(cString: ipBuf))
            }
        }

        let bt = DispatchSource.makeTimerSource(queue: workQueue)
        bt.schedule(deadline: .now() + 1, repeating: 4)
        bt.setEventHandler { [weak self] in self?.broadcastBeacon() }
        bt.resume()
        beaconTimer = bt
    }

    func broadcastBeacon() {
        lock.lock()
        let port = meshPort; let dId = deviceId; let dName = deviceName; let mId = meshId
        lock.unlock()
        guard port > 0 else { return }

        let obj: [String: Any] = [
            "t": "svorrent-mesh-v1", "d": dId, "n": dName, "p": "ios",
            "m": MeshProtocol.meshHash(mId), "port": port, "ts": MeshProtocol.nowMs()
        ]
        guard let payload = try? JSONSerialization.data(withJSONObject: obj) else { return }

        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return }
        defer { Darwin.close(fd) }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &one, socklen_t(MemoryLayout<Int32>.size))

        func sendTo(_ ip: String) {
            var dst = sockaddr_in()
            dst.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            dst.sin_family = sa_family_t(AF_INET)
            dst.sin_port = Self.discoveryPort.bigEndian
            guard inet_pton(AF_INET, ip, &dst.sin_addr) == 1 else { return }
            payload.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return }
                withUnsafePointer(to: &dst) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        _ = Darwin.sendto(fd, base, payload.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
            }
        }
        sendTo(Self.multicastAddr)
        sendTo("255.255.255.255")
    }

    private func handleDiscoveryPacket(_ data: Data, senderIp: String) {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (obj["t"] as? String) == "svorrent-mesh-v1",
              let remoteId = obj["d"] as? String, MeshProtocol.isSafeMeshId(remoteId),
              remoteId != readDeviceId(),
              let port = obj["port"] as? Int, port > 0 && port <= 65535, !senderIp.isEmpty else { return }

        let address = "\(senderIp):\(port)"
        let transport = (senderIp.hasPrefix("172.20.10.") || senderIp.hasPrefix("192.168.43.")) ? "hotspot" : "lan"
        let now = MeshProtocol.nowMs()
        let name = String(((obj["n"] as? String) ?? "Svorrent Device").prefix(48))

        lock.lock()
        nearbyPeers[remoteId] = NearbyBeacon(deviceId: remoteId, deviceName: name, platform: (obj["p"] as? String) ?? "unknown", address: address, transport: transport, lastSeenAt: now)
        var shouldTriggerSync = false
        var changed = false
        if var existing = peerMap[remoteId] {
            if !existing.lanAddresses.contains(address) {
                existing.lanAddresses = Array(([address] + existing.lanAddresses).prefix(8))
                changed = true
            }
            if existing.deviceName != name {
                existing.deviceName = name
                changed = true
            }
            peerMap[remoteId] = existing
            let alreadyVerifiedLan = existing.online && ["lan", "hotspot", "usb"].contains(existing.transport)
            let blocked = lanBlockedUntil[remoteId].map { $0.address == address && now < $0.until } ?? false
            let lastTry = beaconSyncAt[remoteId] ?? 0
            if !alreadyVerifiedLan && !blocked && (now - lastTry) > 15_000 {
                beaconSyncAt[remoteId] = now
                shouldTriggerSync = true
            }
        }
        lock.unlock()
        if changed { publishState() }
        if shouldTriggerSync {
            Task { await self.syncPeer(remoteId) }
        }
    }

    // MARK: - HTTP Client & 5-Tier Route Resolution
    private func directHttpCall(
        address: String,
        method: String,
        path: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        timeoutMs: Int = 8000
    ) throws -> MeshVirtualResponse {
        guard let ep = MeshProtocol.parseSafeEndpoint(address),
              let url = URL(string: "\(ep.origin)\(path)") else {
            throw MeshProtocolError.message("Invalid peer endpoint")
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Double(timeoutMs) / 1000.0)
        req.httpMethod = method
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        if let b = body, !b.isEmpty {
            req.httpBody = b
            if !headers.keys.contains(where: { $0.lowercased() == "content-type" }) {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
        }

        let sem = DispatchSemaphore(value: 0)
        var outResp: MeshVirtualResponse?
        var outErr: Error?

        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = Double(timeoutMs) / 1000.0
        cfg.timeoutIntervalForResource = Double(timeoutMs) / 1000.0
        let session = URLSession(configuration: cfg)
        let task = session.dataTask(with: req) { data, response, error in
            defer { sem.signal(); session.finishTasksAndInvalidate() }
            if let err = error { outErr = err; return }
            let http = response as? HTTPURLResponse
            var hdrs = [String: String]()
            if let all = http?.allHeaderFields {
                for (k, v) in all { hdrs["\(k)".lowercased()] = "\(v)" }
            }
            outResp = MeshVirtualResponse(status: http?.statusCode ?? 0, headers: hdrs, body: data ?? Data())
        }
        task.resume()
        _ = sem.wait(timeout: .now() + .milliseconds(timeoutMs + 500))
        if let err = outErr { throw err }
        guard let r = outResp else { throw MeshProtocolError.message("Peer HTTP request timed out") }
        return r
    }

    private func resolveBestRouteBlocking(targetDeviceId: String, forceRefresh: Bool = false, forceLocalOnly: Bool = false) throws -> PeerRoute {
        lock.lock()
        guard let peer = peerMap[targetDeviceId] else {
            lock.unlock()
            throw MeshProtocolError.message("Device is not paired")
        }
        let now = MeshProtocol.nowMs()
        let cached = !forceRefresh ? activeRoutes[targetDeviceId].flatMap { now - $0.verifiedAt < 45_000 ? $0 : nil } : nil
        let nearby = nearbyPeers[targetDeviceId].flatMap { now - $0.lastSeenAt < 15_000 ? $0 : nil }
        let lanIsBlocked = nearby.flatMap { nb in lanBlockedUntil[targetDeviceId].map { $0.address == nb.address && now < $0.until } } ?? false
        let awdlIsBlocked = awdlBlockedUntil[targetDeviceId].map { now < $0 } ?? false
        let localId = deviceId
        lock.unlock()

        let hasAwdl = awdlTransport?.hasPeer(targetDeviceId) == true
        if !forceLocalOnly, let c = cached, (["lan", "hotspot", "usb", "awdl"].contains(c.transport) || ((nearby == nil || lanIsBlocked) && (!hasAwdl || awdlIsBlocked))) {
            return c
        }

        let secret = peer.meshSecret
        func tryPing(_ addr: String, _ transport: String, _ timeoutMs: Int) -> PeerRoute? {
            let t0 = MeshProtocol.nowMs()
            let auth = MeshProtocol.createAuthHeaders(secret: secret, method: "GET", path: "/mesh/ping", deviceId: localId)
            guard let r = try? directHttpCall(address: addr, method: "GET", path: "/mesh/ping", headers: auth, timeoutMs: timeoutMs),
                  r.status == 200 else { return nil }
            let json = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
            let caps = json["capabilities"] as? [String: Any]
            return PeerRoute(
                transport: transport,
                address: addr,
                rttMs: max(1, Int(MeshProtocol.nowMs() - t0)),
                hostSupportsTranscode: (caps?["hlsTranscode"] as? Bool) == true,
                directToken: (caps?["directToken"] as? Bool) == true,
                verifiedAt: MeshProtocol.nowMs()
            )
        }

        func tryAwdlPing(allowDirectResolve: Bool, timeoutMs: Int) -> PeerRoute? {
            guard let awdl = awdlTransport, (allowDirectResolve || awdl.hasPeer(targetDeviceId)) else { return nil }
            let t0 = MeshProtocol.nowMs()
            let auth = MeshProtocol.createAuthHeaders(secret: secret, method: "GET", path: "/mesh/ping", deviceId: localId)
            guard let r = try? awdl.httpRequestBlocking(
                deviceId: targetDeviceId,
                method: "GET",
                path: "/mesh/ping",
                headers: auth,
                timeoutMs: timeoutMs,
                allowDirectResolve: allowDirectResolve
            ), r.status == 200 else { return nil }
            let json = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
            let caps = json["capabilities"] as? [String: Any]
            return PeerRoute(
                transport: "awdl",
                address: "awdl",
                rttMs: max(1, Int(MeshProtocol.nowMs() - t0)),
                hostSupportsTranscode: (caps?["hlsTranscode"] as? Bool) == true,
                directToken: (caps?["directToken"] as? Bool) == true,
                verifiedAt: MeshProtocol.nowMs()
            )
        }

        // Tier 0: Fast-path Apple Peer-to-Peer Wi-Fi (AWDL) when forcing local or when LAN multicast beacons are blocked
        // (e.g., Campus/Hotel Wi-Fi AP Client Isolation) — connects directly at 200-600 Mbps!
        var awdlTried = false
        if (forceLocalOnly && nearby == nil) || (hasAwdl && !awdlIsBlocked && nearby == nil) {
            awdlTried = true
            if let r = tryAwdlPing(allowDirectResolve: forceLocalOnly || hasAwdl, timeoutMs: forceLocalOnly ? 7000 : 4500) {
                lock.lock(); awdlBlockedUntil.removeValue(forKey: targetDeviceId); activeRoutes[targetDeviceId] = r; lock.unlock()
                return r
            } else if !forceLocalOnly {
                lock.lock(); awdlBlockedUntil[targetDeviceId] = MeshProtocol.nowMs() + 45_000; lock.unlock()
            }
        }

        // Tier 1: Local LAN / Hotspot
        var lanCandidates = [(String, String)]()
        if let nb = nearby { lanCandidates.append((nb.address, nb.transport)) }
        for a in peer.lanAddresses where !lanCandidates.contains(where: { $0.0 == a }) {
            lanCandidates.append((a, "lan"))
        }
        let lanTimeout = forceLocalOnly ? 1500 : (hasAwdl ? 700 : 950)
        for (addr, tr) in lanCandidates {
            if let r = tryPing(addr, tr, lanTimeout) {
                lock.lock(); lanBlockedUntil.removeValue(forKey: targetDeviceId); activeRoutes[targetDeviceId] = r; lock.unlock()
                return r
            }
        }
        if let nb = nearby {
            lock.lock(); lanBlockedUntil[targetDeviceId] = (nb.address, MeshProtocol.nowMs() + 45_000); lock.unlock()
        }

        // Tier 1b: Apple Peer-to-Peer Wi-Fi (AWDL) fallback if direct LAN failed (e.g. macOS firewall / AP isolation)
        if !awdlTried && (forceLocalOnly || (hasAwdl && !awdlIsBlocked)) {
            if let r = tryAwdlPing(allowDirectResolve: forceLocalOnly || hasAwdl, timeoutMs: forceLocalOnly ? 7000 : 4500) {
                lock.lock(); awdlBlockedUntil.removeValue(forKey: targetDeviceId); activeRoutes[targetDeviceId] = r; lock.unlock()
                return r
            } else if !forceLocalOnly {
                lock.lock(); awdlBlockedUntil[targetDeviceId] = MeshProtocol.nowMs() + 45_000; lock.unlock()
            }
        }

        if forceLocalOnly {
            throw MeshProtocolError.message("Force local failed: \"\(peer.deviceName)\" is not reachable over AirDrop P2P (AWDL) or local Wi-Fi. Keep both devices nearby with Wi-Fi & Bluetooth on (or use Hotspot).")
        }

        // Tier 2: Direct P2P UDP (use immediately if punched; otherwise punch in background when Cloud E2EE is online)
        let cloudReady = cloudRelay?.isConnected() == true
        if let udp = p2pUdp {
            var punched = udp.getPunchedPeer(targetDeviceId)
            if punched == nil && !cloudReady {
                punched = try? udp.punchToPeerBlocking(
                    targetDeviceId: targetDeviceId,
                    secret: secret,
                    directEndpoints: peer.publicUdpAddress.isEmpty ? [] : [peer.publicUdpAddress],
                    rendezvousHash: MeshP2pUdp.deriveRendezvousHash(namespace: "mesh-p2p", secret: secret),
                    timeoutMs: 3500
                )
            } else if punched == nil && cloudReady {
                workQueue.async {
                    _ = try? udp.punchToPeerBlocking(
                        targetDeviceId: targetDeviceId,
                        secret: secret,
                        directEndpoints: peer.publicUdpAddress.isEmpty ? [] : [peer.publicUdpAddress],
                        rendezvousHash: MeshP2pUdp.deriveRendezvousHash(namespace: "mesh-p2p", secret: secret),
                        timeoutMs: 4000
                    )
                }
            }
            if let ep = punched {
                let t0 = MeshProtocol.nowMs()
                let auth = MeshProtocol.createAuthHeaders(secret: secret, method: "GET", path: "/mesh/ping", deviceId: localId)
                if let r = try? udp.requestPeerBlocking(targetDeviceId: targetDeviceId, secret: secret, endpoint: ep, method: "GET", path: "/mesh/ping", headers: auth, timeoutMs: 3500),
                   r.status == 200 {
                    let json = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
                    let caps = json["capabilities"] as? [String: Any]
                    let p2pRoute = PeerRoute(transport: "p2p", address: ep.address, rttMs: max(1, Int(MeshProtocol.nowMs() - t0)), hostSupportsTranscode: (caps?["hlsTranscode"] as? Bool) == true, verifiedAt: MeshProtocol.nowMs())
                    lock.lock(); activeRoutes[targetDeviceId] = p2pRoute; lock.unlock()
                    return p2pRoute
                }
            }
        }

        // Tier 3: Direct WAN endpoint
        if !peer.remoteEndpoint.isEmpty, let r = tryPing(peer.remoteEndpoint, "wan", 2500) {
            lock.lock(); activeRoutes[targetDeviceId] = r; lock.unlock()
            return r
        }

        // Tier 5: Built-in Zero-Config E2EE Cloud TLS Relay (works across 5G CGNAT, Campus Wi-Fi, Firewalls!)
        if let cloud = cloudRelay {
            for attempt in 0..<2 {
                let t0 = MeshProtocol.nowMs()
                let auth = MeshProtocol.createAuthHeaders(secret: secret, method: "GET", path: "/mesh/ping", deviceId: localId)
                if let r = try? cloud.requestPeerBlocking(targetDeviceId: targetDeviceId, secret: secret, method: "GET", path: "/mesh/ping", headers: auth, timeoutMs: 5500),
                   r.status == 200 {
                    let json = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
                    let caps = json["capabilities"] as? [String: Any]
                    let cloudRoute = PeerRoute(transport: "cloud", address: "cloud", rttMs: max(1, Int(MeshProtocol.nowMs() - t0)), hostSupportsTranscode: (caps?["hlsTranscode"] as? Bool) == true, verifiedAt: MeshProtocol.nowMs())
                    lock.lock(); activeRoutes[targetDeviceId] = cloudRoute; lock.unlock()
                    workQueue.async { [weak self] in self?.attemptIceP2pUpgrade(targetDeviceId: targetDeviceId, secret: secret) }
                    return cloudRoute
                }
                if attempt == 0 {
                    cloud.reconnectStaleOrAll(maxIdleMs: 10_000)
                    if !cloud.waitForFreshConnection(timeoutMs: 3500) { break }
                }
            }
        }

        lock.lock(); activeRoutes.removeValue(forKey: targetDeviceId); lock.unlock()
        throw MeshProtocolError.message("Device \"\(peer.deviceName)\" is currently unreachable")
    }

    private func attemptIceP2pUpgrade(targetDeviceId: String, secret: String) {
        guard let udp = p2pUdp, let cloud = cloudRelay, cloud.isConnected(), udp.getPunchedPeer(targetDeviceId) == nil else { return }
        if udp.getPublicAddressString().isEmpty { _ = udp.refreshStun() }
        let myUdp = udp.getPublicAddressString()
        guard !myUdp.isEmpty else { return }

        var headers = MeshProtocol.createAuthHeaders(secret: secret, method: "POST", path: "/mesh/p2p/signal", deviceId: readDeviceId())
        headers["content-type"] = "application/json"
        guard let body = try? JSONSerialization.data(withJSONObject: ["publicUdpAddress": myUdp]),
              let res = try? cloud.requestPeerBlocking(targetDeviceId: targetDeviceId, secret: secret, method: "POST", path: "/mesh/p2p/signal", headers: headers, body: body, timeoutMs: 4000),
              res.status == 200,
              let json = try? JSONSerialization.jsonObject(with: res.body) as? [String: Any],
              let remoteUdp = MeshProtocol.parseSafeEndpoint(json["publicUdpAddress"] as? String)?.address else { return }

        lock.lock()
        if var p = peerMap[targetDeviceId] { p.publicUdpAddress = remoteUdp; peerMap[targetDeviceId] = p }
        lock.unlock()

        if let punched = try? udp.punchToPeerBlocking(targetDeviceId: targetDeviceId, secret: secret, directEndpoints: [remoteUdp], timeoutMs: 4500) {
            lock.lock()
            let prevCaps = activeRoutes[targetDeviceId]?.hostSupportsTranscode ?? false
            activeRoutes[targetDeviceId] = PeerRoute(transport: "p2p", address: punched.address, rttMs: punched.rttMs, hostSupportsTranscode: prevCaps, verifiedAt: MeshProtocol.nowMs())
            lock.unlock()
            publishState()
        }
    }

    private func requestPeerBlocking(
        targetDeviceId: String,
        method: String,
        path: String,
        extraHeaders: [String: String] = [:],
        body: Data? = nil,
        timeoutMs: Int = 15_000
    ) throws -> MeshVirtualResponse {
        lock.lock()
        guard let peer = peerMap[targetDeviceId] else {
            lock.unlock()
            throw MeshProtocolError.message("Device not paired")
        }
        let localId = deviceId
        lock.unlock()
        let secret = peer.meshSecret

        func execute(_ route: PeerRoute) throws -> MeshVirtualResponse {
            var merged = extraHeaders
            for (k, v) in MeshProtocol.createAuthHeaders(secret: secret, method: method, path: path, deviceId: localId) {
                merged[k] = v
            }
            switch route.transport {
            case "awdl":
                guard let awdl = awdlTransport else { throw MeshProtocolError.message("Apple P2P (AWDL) unavailable") }
                return try awdl.httpRequestBlocking(deviceId: targetDeviceId, method: method, path: path, headers: merged, body: body, timeoutMs: timeoutMs)
            case "cloud":
                guard let cloud = cloudRelay else { throw MeshProtocolError.message("Cloud E2EE relay unavailable") }
                return try cloud.requestPeerBlocking(targetDeviceId: targetDeviceId, secret: secret, method: method, path: path, headers: merged, body: body, timeoutMs: timeoutMs)
            case "p2p":
                guard let udp = p2pUdp else { throw MeshProtocolError.message("P2P UDP unavailable") }
                let ep = MeshProtocol.parseSafeEndpoint(route.address).map { UdpPeerEndpoint(deviceId: targetDeviceId, ip: $0.hostname, port: $0.port, rttMs: route.rttMs, lastSeenAt: MeshProtocol.nowMs()) }
                return try udp.requestPeerBlocking(targetDeviceId: targetDeviceId, secret: secret, endpoint: ep, method: method, path: path, headers: merged, body: body, timeoutMs: timeoutMs)
            default:
                return try directHttpCall(address: route.address, method: method, path: path, headers: merged, body: body, timeoutMs: timeoutMs)
            }
        }

        let route = try resolveBestRouteBlocking(targetDeviceId: targetDeviceId)
        do {
            return try execute(route)
        } catch {
            lock.lock(); activeRoutes.removeValue(forKey: targetDeviceId); lock.unlock()
            let fresh = try resolveBestRouteBlocking(targetDeviceId: targetDeviceId, forceRefresh: true)
            return try execute(fresh)
        }
    }

    // MARK: - Public Actions for SwiftUI
    func createPairingSession() -> PairingSessionUI {
        let now = MeshProtocol.nowMs()
        let token = MeshProtocol.randomHex(16)
        let expiresAt = now + Self.pairingTtlMs
        lock.lock()
        pairingTokens = pairingTokens.filter { $0.value > now }
        pairingTokens[token] = expiresAt
        let dId = deviceId; let dName = deviceName; let mId = meshId; let mSec = meshSecret
        let remEp = remoteEndpoint; let rUrl = relayUrl
        lock.unlock()

        let lans = Array(collectLocalLanAddresses().prefix(4))
        let pubUdp = p2pUdp?.getPublicAddressString() ?? ""
        var items = [
            URLQueryItem(name: "v", value: "1"),
            URLQueryItem(name: "d", value: dId),
            URLQueryItem(name: "n", value: dName),
            URLQueryItem(name: "p", value: "ios"),
            URLQueryItem(name: "m", value: mId),
            URLQueryItem(name: "k", value: mSec),
            URLQueryItem(name: "t", value: token)
        ]
        if !lans.isEmpty { items.append(URLQueryItem(name: "a", value: lans.joined(separator: ","))) }
        if !pubUdp.isEmpty { items.append(URLQueryItem(name: "u", value: pubUdp)) }
        if !remEp.isEmpty { items.append(URLQueryItem(name: "e", value: remEp)) }
        if !rUrl.isEmpty { items.append(URLQueryItem(name: "r", value: rUrl)) }

        var comps = URLComponents()
        comps.scheme = "svorrent"
        comps.host = "pair"
        comps.queryItems = items
        let uri = comps.string ?? "svorrent://pair?v=1"
        let code = "SV1-\(MeshProtocol.base64UrlEncode(Data(uri.utf8)))"

        p2pUdp?.startPairingRendezvous(pairToken: token, secret: mSec, ttlMs: Self.pairingTtlMs)
        cloudRelay?.startPairingListener(pairToken: token, secret: mSec, ttlMs: Self.pairingTtlMs)

        return PairingSessionUI(pairToken: token, uri: uri, code: code, lanAddresses: lans, publicUdpAddress: pubUdp, expiresAt: expiresAt)
    }

    func pairWithCode(_ rawCode: String) async throws -> PairedDeviceInfo {
        try await withCheckedThrowingContinuation { cont in
            workQueue.async { [weak self] in
                guard let self = self else {
                    cont.resume(throwing: MeshProtocolError.message("Mesh manager unavailable"))
                    return
                }
                do {
                    let paired = try self.pairWithCodeBlocking(rawCode)
                    cont.resume(returning: paired)
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    private func pairWithCodeBlocking(_ rawCode: String) throws -> PairedDeviceInfo {
        let parsed = try MeshProtocol.parsePairingInput(rawCode)
        let localLans = collectLocalLanAddresses()

        lock.lock()
        let dId = deviceId; let dName = deviceName; let mPort = meshPort; let remEp = remoteEndpoint; let rUrl = relayUrl
        lock.unlock()

        let bodyObj: [String: Any] = [
            "pairToken": parsed.pairToken,
            "deviceId": dId,
            "deviceName": dName,
            "platform": "ios",
            "meshPort": mPort,
            "lanAddresses": localLans,
            "publicUdpAddress": p2pUdp?.getPublicAddressString() ?? "",
            "remoteEndpoint": remEp,
            "relayUrl": rUrl.isEmpty ? parsed.relayUrl : rUrl
        ]
        let bodyBytes = try JSONSerialization.data(withJSONObject: bodyObj)

        var candidates = parsed.lanAddresses
        if !parsed.remoteEndpoint.isEmpty { candidates.append(parsed.remoteEndpoint) }

        var accepted: [String: Any]?
        var usedAddr = ""
        var punchedUdpAddr = ""
        var lastErr: Error?

        // Tier 1: Direct LAN / Hotspot HTTP (900ms on mobile data so Cloud E2EE engages fast!)
        let lanTimeout = localLans.isEmpty ? 900 : 2200
        for addr in candidates {
            do {
                let r = try directHttpCall(address: addr, method: "POST", path: "/mesh/pair/accept", body: bodyBytes, timeoutMs: lanTimeout)
                let j = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
                if r.status >= 200 && r.status < 300 && (j["ok"] as? Bool) == true {
                    accepted = j; usedAddr = addr; break
                }
                let err = MeshProtocolError.message((j["error"] as? String) ?? "Pairing rejected (\(r.status))")
                if [400, 401, 403].contains(r.status) { throw err }
                lastErr = err
            } catch let e as MeshProtocolError {
                if e.localizedDescription.lowercased().contains("expired") { throw e }
                lastErr = e
            } catch {
                lastErr = error
            }
        }

        // Tier 1b: Apple Peer-to-Peer Wi-Fi (AWDL) — works even on client-isolated campus Wi-Fi
        if accepted == nil, let awdl = awdlTransport, awdl.hasPeer(parsed.deviceId) {
            do {
                let r = try awdl.httpRequestBlocking(
                    deviceId: parsed.deviceId,
                    method: "POST",
                    path: "/mesh/pair/accept",
                    headers: ["content-type": "application/json"],
                    body: bodyBytes,
                    timeoutMs: 5000
                )
                let j = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
                if r.status >= 200 && r.status < 300 && (j["ok"] as? Bool) == true {
                    accepted = j; usedAddr = "awdl"
                } else {
                    let err = MeshProtocolError.message((j["error"] as? String) ?? "AWDL pairing rejected (\(r.status))")
                    if [400, 401, 403].contains(r.status) { throw err }
                    lastErr = err
                }
            } catch let e as MeshProtocolError {
                if e.localizedDescription.lowercased().contains("expired") { throw e }
                lastErr = e
            } catch {
                lastErr = error
            }
        }

        // Tier 2: Built-In Zero-Config E2EE Cloud TLS Relay (instant across 5G / Campus Wi-Fi / Firewalls!)
        if accepted == nil, let cloud = cloudRelay {
            do {
                let r = try cloud.pairOverCloudBlocking(pairToken: parsed.pairToken, secret: parsed.meshSecret, body: bodyBytes, timeoutMs: 8500)
                let j = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
                if r.status >= 200 && r.status < 300 && (j["ok"] as? Bool) == true {
                    accepted = j; usedAddr = "cloud"
                } else {
                    let err = MeshProtocolError.message((j["error"] as? String) ?? "Cloud pairing rejected (\(r.status))")
                    if [400, 401, 403].contains(r.status) { throw err }
                    lastErr = err
                }
            } catch let e as MeshProtocolError {
                if e.localizedDescription.lowercased().contains("expired") { throw e }
                lastErr = e
            } catch {
                lastErr = error
            }
        }

        // Tier 3: Direct P2P UDP Hole-Punching fallback
        if accepted == nil, let udp = p2pUdp {
            do {
                let punched = try udp.punchToPeerBlocking(
                    targetDeviceId: parsed.deviceId,
                    secret: parsed.meshSecret,
                    directEndpoints: parsed.publicUdpAddress.isEmpty ? [] : [parsed.publicUdpAddress],
                    rendezvousHash: MeshP2pUdp.deriveRendezvousHash(namespace: "pair", secret: parsed.pairToken),
                    timeoutMs: 7500
                )
                let r = try udp.requestPeerBlocking(
                    targetDeviceId: parsed.deviceId,
                    secret: parsed.meshSecret,
                    endpoint: punched,
                    method: "POST",
                    path: "/mesh/pair/accept",
                    headers: ["content-type": "application/json"],
                    body: bodyBytes,
                    timeoutMs: 8000
                )
                let j = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
                if r.status >= 200 && r.status < 300 && (j["ok"] as? Bool) == true {
                    accepted = j; usedAddr = "p2p"; punchedUdpAddr = punched.address
                } else {
                    let err = MeshProtocolError.message((j["error"] as? String) ?? "P2P pairing rejected (\(r.status))")
                    if [400, 401, 403].contains(r.status) { throw err }
                    lastErr = err
                }
            } catch {
                lastErr = error
            }
        }

        guard let respJson = accepted else {
            let targetAddr = parsed.lanAddresses.first ?? "host"
            let detail = lastErr?.localizedDescription ?? "Host unreachable"
            throw MeshProtocolError.message("Could not reach \(parsed.deviceName) (\(targetAddr)) over Wi-Fi, Cloud E2EE, or P2P UDP. Keep the QR open on \(parsed.deviceName). (\(detail))")
        }

        let host = (respJson["host"] as? [String: Any]) ?? [:]
        var lanSet = [String]()
        if !usedAddr.isEmpty && !["relay", "p2p", "cloud", "awdl"].contains(usedAddr) { lanSet.append(usedAddr) }
        if let hLans = host["lanAddresses"] as? [String] {
            for a in hLans where !a.isEmpty && !lanSet.contains(a) { lanSet.append(a) }
        }
        for a in parsed.lanAddresses where !lanSet.contains(a) { lanSet.append(a) }

        let peerId = (host["deviceId"] as? String) ?? parsed.deviceId
        let savedUdp = !punchedUdpAddr.isEmpty ? punchedUdpAddr : ((host["publicUdpAddress"] as? String) ?? parsed.publicUdpAddress)
        let now = MeshProtocol.nowMs()
        let savedTransport = usedAddr == "awdl" ? "awdl" : (usedAddr == "cloud" ? "cloud" : (usedAddr == "p2p" ? "p2p" : (usedAddr == "relay" ? "relay" : "lan")))

        let saved = PairedDeviceInfo(
            deviceId: peerId,
            deviceName: String(((host["deviceName"] as? String) ?? parsed.deviceName).prefix(48)),
            platform: String(((host["platform"] as? String) ?? parsed.platform).prefix(20)),
            meshId: parsed.meshId,
            meshSecret: parsed.meshSecret,
            lanAddresses: Array(lanSet.prefix(8)),
            publicUdpAddress: savedUdp,
            remoteEndpoint: (host["remoteEndpoint"] as? String) ?? parsed.remoteEndpoint,
            relayUrl: (host["relayUrl"] as? String) ?? parsed.relayUrl,
            addedAt: now,
            lastSeenAt: now,
            online: true,
            transport: savedTransport
        )

        lock.lock()
        meshId = parsed.meshId
        meshSecret = parsed.meshSecret
        if !parsed.relayUrl.isEmpty && relayUrl.isEmpty { relayUrl = parsed.relayUrl }
        peerMap[peerId] = saved
        if usedAddr == "awdl" {
            activeRoutes[peerId] = PeerRoute(transport: "awdl", address: "awdl", rttMs: 3, hostSupportsTranscode: false, verifiedAt: now)
        } else if usedAddr == "cloud" {
            activeRoutes[peerId] = PeerRoute(transport: "cloud", address: "cloud", rttMs: 160, hostSupportsTranscode: false, verifiedAt: now)
        } else if usedAddr == "p2p" && !savedUdp.isEmpty {
            activeRoutes[peerId] = PeerRoute(transport: "p2p", address: savedUdp, rttMs: 35, hostSupportsTranscode: false, verifiedAt: now)
        }
        lock.unlock()

        persistIdentityAndPeers()
        cloudRelay?.refreshSubscriptions()
        workQueue.async { [weak self] in _ = self?.p2pUdp?.announceMeshRendezvous() }
        syncPeerBlocking(peerId)
        publishState()
        return saved
    }

    func unpairDevice(_ targetDeviceId: String) {
        lock.lock()
        peerMap.removeValue(forKey: targetDeviceId)
        activeRoutes.removeValue(forKey: targetDeviceId)
        lock.unlock()
        persistIdentityAndPeers()
        publishState()
    }

    func updateSettings(name: String, relayUrl newRelay: String, remoteEndpoint newEp: String) throws {
        let cleanName = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(48))
        let rTrim = newRelay.trimmingCharacters(in: .whitespacesAndNewlines)
        let eTrim = newEp.trimmingCharacters(in: .whitespacesAndNewlines)
        let validRelay = rTrim.isEmpty ? "" : (MeshProtocol.parseSafeEndpoint(rTrim)?.origin ?? { "" }())
        if !rTrim.isEmpty && validRelay.isEmpty { throw MeshProtocolError.message("Invalid relay URL") }
        let validEp = eTrim.isEmpty ? "" : (MeshProtocol.parseSafeEndpoint(eTrim)?.origin ?? { "" }())
        if !eTrim.isEmpty && validEp.isEmpty { throw MeshProtocolError.message("Invalid remote endpoint") }

        lock.lock()
        if !cleanName.isEmpty { deviceName = cleanName }
        relayUrl = validRelay
        remoteEndpoint = validEp
        lock.unlock()
        persistIdentityAndPeers()
        publishState()
    }

    func exportRecoveryKey() -> String {
        lock.lock()
        let obj: [String: Any] = ["v": 1, "m": meshId, "k": meshSecret, "r": relayUrl]
        lock.unlock()
        let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data()
        return "SVKEY-\(MeshProtocol.base64UrlEncode(data))"
    }

    func importRecoveryKey(_ code: String) throws {
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("SVKEY-"),
              let raw = MeshProtocol.base64UrlDecode(String(trimmed.dropFirst(6))),
              let obj = try? JSONSerialization.jsonObject(with: raw) as? [String: Any],
              let m = obj["m"] as? String, MeshProtocol.isSafeMeshId(m),
              let k = obj["k"] as? String, k.count >= 32 else {
            throw MeshProtocolError.message("Invalid recovery key")
        }
        lock.lock()
        meshId = m
        meshSecret = k
        if let r = obj["r"] as? String, let safe = MeshProtocol.parseSafeEndpoint(r)?.origin { relayUrl = safe }
        lock.unlock()
        persistIdentityAndPeers()
        cloudRelay?.refreshSubscriptions()
        publishState()
    }

    func syncPeer(_ targetDeviceId: String) async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            workQueue.async { [weak self] in
                self?.syncPeerBlocking(targetDeviceId)
                cont.resume()
            }
        }
    }

    private func syncPeerBlocking(_ targetDeviceId: String) {
        lock.lock(); guard var existing = peerMap[targetDeviceId] else { lock.unlock(); return }; lock.unlock()
        do {
            let r = try requestPeerBlocking(targetDeviceId: targetDeviceId, method: "GET", path: "/mesh/catalog", timeoutMs: 9000)
            guard r.status == 200 else { throw MeshProtocolError.message("Catalog HTTP \(r.status)") }
            let json = (try? JSONSerialization.jsonObject(with: r.body) as? [String: Any]) ?? [:]
            let items = Self.parseCatalogArray(json["items"] as? [[String: Any]])
            if let resArr = json["resumeEntries"] as? [[String: Any]] { mergeRemoteResume(resArr) }
            lock.lock()
            let route = activeRoutes[targetDeviceId]
            existing.online = true
            existing.transport = route?.transport ?? "lan"
            existing.rttMs = route?.rttMs
            existing.lastSeenAt = MeshProtocol.nowMs()
            existing.items = items
            peerMap[targetDeviceId] = existing
            lock.unlock()
            persistIdentityAndPeers()
        } catch {
            let now = MeshProtocol.nowMs()
            lock.lock()
            let punched = p2pUdp?.getPunchedPeer(targetDeviceId)
            let awdlBlocked = awdlBlockedUntil[targetDeviceId].map { now < $0 } ?? false
            let hasAwdl = !awdlBlocked && awdlTransport?.hasPeer(targetDeviceId) == true
            existing.online = (hasAwdl || punched != nil)
            existing.transport = hasAwdl ? "awdl" : (punched != nil ? "p2p" : "offline")
            existing.rttMs = hasAwdl ? 3 : punched?.rttMs
            peerMap[targetDeviceId] = existing
            lock.unlock()
        }
        publishState()
    }

    private func snapshotPeerIds() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return Array(peerMap.keys)
    }

    func syncAllPeers(silent: Bool = false) async {
        if !silent {
            await MainActor.run { self.isSyncing = true }
        }
        broadcastBeacon()
        let ids = snapshotPeerIds()
        if !ids.isEmpty {
            workQueue.async { [weak self] in _ = self?.p2pUdp?.announceMeshRendezvous() }
        }
        await withTaskGroup(of: Void.self) { group in
            for id in ids {
                group.addTask { await self.syncPeer(id) }
            }
        }
        publishState(isSyncing: false)
    }

    // MARK: - Stream Preparation, Copy, Remote Cast, Remote Download
    func prepareStream(targetDeviceId: String, itemId: String, quality: String = "auto", startTimeSec: Int = 0, forceLocal: Bool = false) async throws -> MeshActiveStreamState {
        try await withCheckedThrowingContinuation { cont in
            workQueue.async { [weak self] in
                guard let self = self else {
                    cont.resume(throwing: MeshProtocolError.message("Mesh unavailable"))
                    return
                }
                do {
                    let s = try self.prepareStreamBlocking(targetDeviceId: targetDeviceId, itemId: itemId, quality: quality, startTimeSec: startTimeSec, forceLocal: forceLocal)
                    cont.resume(returning: s)
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    private func prepareStreamBlocking(targetDeviceId: String, itemId: String, quality: String, startTimeSec: Int, forceLocal: Bool = false) throws -> MeshActiveStreamState {
        lock.lock()
        guard let peer = peerMap[targetDeviceId],
              let item = peer.items.first(where: { $0.itemId == itemId }) else {
            lock.unlock()
            throw MeshProtocolError.message("Media item not found")
        }
        lock.unlock()

        let effectiveQuality = forceLocal ? "original" : quality
        let route = try resolveBestRouteBlocking(targetDeviceId: targetDeviceId, forceRefresh: true, forceLocalOnly: forceLocal)
        // Update peer's displayed transport immediately so Devices tab reflects live AWDL/LAN link
        lock.lock()
        if var updated = peerMap[targetDeviceId] {
            updated.online = true
            updated.transport = route.transport
            updated.rttMs = route.rttMs
            updated.lastSeenAt = MeshProtocol.nowMs()
            peerMap[targetDeviceId] = updated
        }
        lock.unlock()
        let sessionId = MeshProtocol.randomHex(12)

        func fetchFirstSubtitle() -> String? {
            guard let firstSub = item.subtitles.first,
                  let sr = try? requestPeerBlocking(targetDeviceId: targetDeviceId, method: "GET", path: "/mesh/media/\(itemId)/subtitle/\(firstSub.index)", timeoutMs: 6000),
                  sr.status == 200, !sr.body.isEmpty else { return nil }
            let safeExt = Self.subExts.contains(firstSub.ext) ? firstSub.ext : ".srt"
            let subUrl = streamCacheDirectory.appendingPathComponent("\(sessionId)\(safeExt)")
            try? sr.body.write(to: subUrl)
            return subUrl.path
        }

        // Zero-Copy Direct Stream fast-path for local LAN / Hotspot / USB and Apple Peer-to-Peer Wi-Fi (AWDL):
        // Mints a 256-bit local stream token so VLC/Infuse streams directly at native full bitrate
        // with 0-second startup wait, zero disk caching, and zero buffering!
        if ["lan", "hotspot", "usb", "awdl"].contains(route.transport) && (forceLocal || effectiveQuality == "original" || effectiveQuality == "auto") {
            let tokenBody = try? JSONSerialization.data(withJSONObject: ["itemId": itemId])
            if let tr = try? requestPeerBlocking(
                targetDeviceId: targetDeviceId,
                method: "POST",
                path: "/mesh/direct/token",
                extraHeaders: ["content-type": "application/json"],
                body: tokenBody,
                timeoutMs: 5000
            ),
            tr.status == 200,
            let tj = try? JSONSerialization.jsonObject(with: tr.body) as? [String: Any],
            let directPath = tj["path"] as? String,
            directPath.hasPrefix("/mesh/direct/") {
                let subPath = fetchFirstSubtitle()
                let directPlan = MeshStreamPlan(
                    mode: "direct-lan",
                    preset: "original",
                    targetBitrateKbps: 0,
                    isLocal: true,
                    transport: route.transport,
                    concurrency: 1,
                    chunkSize: 256 * 1024,
                    prebufferBytes: 0,
                    prebufferSeconds: 0,
                    recommendation: route.transport == "awdl"
                        ? "Direct AirDrop P2P (AWDL) zero-copy stream"
                        : "Direct local \(route.transport.uppercased()) zero-copy stream"
                )
                let cacheUrl = streamCacheDirectory.appendingPathComponent("\(sessionId).cache")
                if route.transport == "awdl" {
                    let sess = try LocalProxySession(
                        sessionId: sessionId,
                        deviceId: targetDeviceId,
                        deviceName: peer.deviceName,
                        item: item,
                        plan: directPlan,
                        cacheUrl: cacheUrl,
                        subtitlePath: subPath,
                        startTimeSec: startTimeSec,
                        directAwdlPath: directPath,
                        directExternalUrl: nil,
                        usesKeepAlive: true
                    )
                    BackgroundKeepAlive.shared.acquire()
                    sess.stateLock.lock(); sess.status = "ready"; sess.stateLock.unlock()
                    lock.lock(); proxySessions[sessionId] = sess; lock.unlock()
                    publishState()
                    return sessionToState(sess)
                } else if let ep = MeshProtocol.parseSafeEndpoint(route.address) {
                    let directUrl = "\(ep.origin)\(directPath)"
                    let sess = try LocalProxySession(
                        sessionId: sessionId,
                        deviceId: targetDeviceId,
                        deviceName: peer.deviceName,
                        item: item,
                        plan: directPlan,
                        cacheUrl: cacheUrl,
                        subtitlePath: subPath,
                        startTimeSec: startTimeSec,
                        directAwdlPath: nil,
                        directExternalUrl: directUrl,
                        usesKeepAlive: false
                    )
                    sess.stateLock.lock(); sess.status = "ready"; sess.stateLock.unlock()
                    lock.lock(); proxySessions[sessionId] = sess; lock.unlock()
                    publishState()
                    return sessionToState(sess)
                }
            }
        }

        let probe = probeBandwidthBlocking(targetDeviceId: targetDeviceId, route: route)
        let plan = MeshProtocol.computeStreamPlan(
            fileSize: item.size,
            mediaBitrateBps: item.bitrateBps,
            durationSec: item.duration,
            probe: probe,
            requestedQuality: effectiveQuality
        )

        let subPath = fetchFirstSubtitle()
        let cacheUrl = streamCacheDirectory.appendingPathComponent("\(sessionId).cache")
        let sess = try LocalProxySession(sessionId: sessionId, deviceId: targetDeviceId, deviceName: peer.deviceName, item: item, plan: plan, cacheUrl: cacheUrl, subtitlePath: subPath, startTimeSec: startTimeSec)
        BackgroundKeepAlive.shared.acquire()
        lock.lock(); proxySessions[sessionId] = sess; lock.unlock()

        do {
            if plan.mode == "hls-transcode" {
                let qs = buildHlsQuery(plan)
                let pl = try requestPeerBlocking(targetDeviceId: targetDeviceId, method: "GET", path: "/mesh/media/\(itemId)/hls/index.m3u8\(qs)", timeoutMs: 15_000)
                guard pl.status == 200, let plStr = String(data: pl.body, encoding: .utf8) else {
                    throw MeshProtocolError.message("Host HLS failed (\(pl.status))")
                }
                sess.stateLock.lock(); sess.hlsPlaylistRaw = plStr; sess.stateLock.unlock()

                // Deterministic remote HLS launch cushion: pre-fetch 4 segments (16s) in parallel before opening VLC
                let initialSegs = [0, 1, 2, 3]
                let grp = DispatchGroup()
                for segIdx in initialSegs {
                    grp.enter()
                    workQueue.async { [weak self] in
                        defer { grp.leave() }
                        guard let self = self else { return }
                        if let r = try? self.requestPeerBlocking(
                            targetDeviceId: targetDeviceId,
                            method: "GET",
                            path: "/mesh/media/\(itemId)/hls/seg/\(segIdx).ts\(qs)",
                            timeoutMs: 35_000
                        ), r.status == 200, !r.body.isEmpty {
                            sess.stateLock.lock()
                            if !sess.closed { sess.hlsCache[segIdx] = r.body }
                            sess.stateLock.unlock()
                        }
                    }
                }
                grp.wait()
                sess.stateLock.lock(); let hasSeg0 = sess.hlsCache[0] != nil; sess.stateLock.unlock()
                if !hasSeg0 {
                    throw MeshProtocolError.message("Host HLS initial segment timed out")
                }
                // Keep 8 segments (32s) rolling ahead of VLC's playhead
                prefetchHlsSegments(sess, startIdx: 4, count: 6)
            } else {
                // Deep deterministic cushion for remote Original/Remux streaming; background workers fill up to 128 MB ahead
                let launchCap: Int64 = plan.isLocal ? (4 * 1024 * 1024) : (plan.transport == "cloud" ? (20 * 1024 * 1024) : (32 * 1024 * 1024))
                let launchBytes = min(plan.prebufferBytes, launchCap)
                let headCount = max(1, min(sess.totalChunks, Int(ceil(Double(launchBytes) / Double(plan.chunkSize)))))
                var targets = Array(0..<headCount)
                if sess.totalChunks > headCount { targets.append(sess.totalChunks - 1) }

                let workerCount = max(1, min(plan.concurrency, targets.count))
                let cursorLock = NSLock()
                var nextPos = 0
                var firstErr: Error?
                let group = DispatchGroup()
                for _ in 0..<workerCount {
                    group.enter()
                    workQueue.async {
                        defer { group.leave() }
                        while true {
                            cursorLock.lock()
                            if firstErr != nil || nextPos >= targets.count {
                                cursorLock.unlock()
                                return
                            }
                            let idx = targets[nextPos]
                            nextPos += 1
                            cursorLock.unlock()
                            do {
                                try self.ensureChunkCached(sess, idx: idx)
                            } catch {
                                cursorLock.lock()
                                if firstErr == nil { firstErr = error }
                                cursorLock.unlock()
                                return
                            }
                        }
                    }
                }
                group.wait()
                if let err = firstErr { throw err }
                scheduleParallelReadAhead(sess)
            }
            sess.stateLock.lock(); sess.status = "ready"; sess.stateLock.unlock()
        } catch {
            sess.close()
            lock.lock(); proxySessions.removeValue(forKey: sessionId); lock.unlock()
            throw error
        }

        publishState()
        return sessionToState(sess)
    }

    private func prefetchHlsSegments(_ sess: LocalProxySession, startIdx: Int, count: Int) {
        let qs = buildHlsQuery(sess.plan)
        let maxConcurrent = 3
        let candidateIndices = Array(startIdx..<(startIdx + count))
        var toFetch = [Int]()
        sess.stateLock.lock()
        for idx in candidateIndices {
            if !sess.closed && sess.hlsCache[idx] == nil && !sess.hlsInFlight.contains(idx) {
                if sess.hlsInFlight.count >= maxConcurrent { break }
                sess.hlsInFlight.insert(idx)
                toFetch.append(idx)
            }
        }
        sess.stateLock.unlock()

        for idx in toFetch {
            workQueue.async { [weak self] in
                defer {
                    sess.stateLock.lock()
                    sess.hlsInFlight.remove(idx)
                    let keepGoing = !sess.closed
                    let nextBase = sess.lastHlsSegIdx + 1
                    sess.stateLock.unlock()
                    if keepGoing {
                        self?.prefetchHlsSegments(sess, startIdx: nextBase, count: 8)
                    }
                }
                guard let self = self else { return }
                if let r = try? self.requestPeerBlocking(
                    targetDeviceId: sess.deviceId,
                    method: "GET",
                    path: "/mesh/media/\(sess.item.itemId)/hls/seg/\(idx).ts\(qs)",
                    timeoutMs: 35_000
                ), r.status == 200, !r.body.isEmpty {
                    sess.stateLock.lock()
                    if !sess.closed {
                        sess.hlsCache[idx] = r.body
                        if sess.hlsCache.count > 24 {
                            let cur = sess.lastHlsSegIdx
                            for k in sess.hlsCache.keys where k < cur - 2 || k > cur + 16 {
                                sess.hlsCache.removeValue(forKey: k)
                            }
                        }
                    }
                    sess.stateLock.unlock()
                }
            }
        }
    }

    private func probeBandwidthBlocking(targetDeviceId: String, route: PeerRoute) -> MeshBandwidthProbe {
        if route.transport == "cloud" || route.transport == "p2p" {
            let parallelCount = route.transport == "cloud" ? 3 : 2
            let sliceSize = 256 * 1024
            let warmupSize = route.transport == "cloud" ? 64 * 1024 : 128 * 1024
            _ = try? requestPeerBlocking(targetDeviceId: targetDeviceId, method: "GET", path: "/mesh/probe?bytes=\(warmupSize)", timeoutMs: 6000)

            let t0 = DispatchTime.now().uptimeNanoseconds
            let group = DispatchGroup()
            let sumLock = NSLock()
            var totalBytes = 0
            for _ in 0..<parallelCount {
                group.enter()
                workQueue.async { [weak self] in
                    defer { group.leave() }
                    if let r = try? self?.requestPeerBlocking(targetDeviceId: targetDeviceId, method: "GET", path: "/mesh/probe?bytes=\(sliceSize)", timeoutMs: 12_000),
                       r.status == 200, !r.body.isEmpty {
                        sumLock.lock(); totalBytes += r.body.count; sumLock.unlock()
                    }
                }
            }
            group.wait()
            let ms = max(1.0, Double(DispatchTime.now().uptimeNanoseconds - t0) / 1_000_000.0)
            let bytesPerSec = totalBytes > 0 ? (Double(totalBytes) / ms) * 1000.0 : 350_000.0
            return MeshBandwidthProbe(transport: route.transport, rttMs: route.rttMs, bitsPerSec: Int64(bytesPerSec * 8.0), jitterRatio: 0.12, hostSupportsTranscode: route.hostSupportsTranscode)
        }

        var speeds = [Double]()
        for sz in [256 * 1024, 512 * 1024] {
            let t0 = DispatchTime.now().uptimeNanoseconds
            if let r = try? requestPeerBlocking(targetDeviceId: targetDeviceId, method: "GET", path: "/mesh/probe?bytes=\(sz)", timeoutMs: 8000),
               r.status == 200, !r.body.isEmpty {
                let ms = max(1.0, Double(DispatchTime.now().uptimeNanoseconds - t0) / 1_000_000.0)
                speeds.append((Double(r.body.count) / ms) * 1000.0)
            }
        }
        let best = speeds.max() ?? 4_000_000.0
        let avg = speeds.isEmpty ? best : speeds.reduce(0, +) / Double(speeds.count)
        let jitter = (speeds.count >= 2 && avg > 0) ? ((speeds.max()! - speeds.min()!) / avg) : 0.05
        return MeshBandwidthProbe(transport: route.transport, rttMs: route.rttMs, bitsPerSec: Int64(best * 8.0), jitterRatio: jitter, hostSupportsTranscode: route.hostSupportsTranscode)
    }

    func stopStream(_ sessionId: String) {
        lock.lock()
        let sess = proxySessions.removeValue(forKey: sessionId)
        lock.unlock()
        sess?.close()
        publishState()
    }

    @discardableResult
    func startCopy(targetDeviceId: String, itemId: String) throws -> MeshTransferState {
        lock.lock()
        guard let peer = peerMap[targetDeviceId],
              let item = peer.items.first(where: { $0.itemId == itemId }) else {
            lock.unlock()
            throw MeshProtocolError.message("Media item not found")
        }
        lock.unlock()

        let invalid = CharacterSet(charactersIn: "<>:\"/\\|?*")
        let safeName = item.fileName.components(separatedBy: invalid).joined(separator: "_").trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = safeName.isEmpty ? "media.mkv" : safeName
        let finalUrl = downloadsDirectory.appendingPathComponent(finalName)
        let partUrl = downloadsDirectory.appendingPathComponent("\(finalName).svorrent-part")
        let existingSize: Int64 = {
            guard let attrs = try? FileManager.default.attributesOfItem(atPath: partUrl.path),
                  let sz = (attrs[.size] as? NSNumber)?.int64Value, sz < item.size else { return 0 }
            return sz
        }()

        let txId = MeshProtocol.randomHex(10)
        let initial = MeshTransferState(
            transferId: txId, deviceId: targetDeviceId, deviceName: peer.deviceName,
            itemId: itemId, title: item.title, fileName: finalName,
            totalBytes: item.size, downloadedBytes: existingSize,
            progress: item.size > 0 ? Double(existingSize) / Double(item.size) : 0,
            speedBytesPerSec: 0, transport: peer.transport, status: "downloading"
        )
        let runtime = TransferRuntime(state: initial)
        lock.lock(); transferRuntimes[txId] = runtime; lock.unlock()
        BackgroundKeepAlive.shared.acquire()
        publishState()

        workQueue.async { [weak self] in
            guard let self = self else { return }
            defer { BackgroundKeepAlive.shared.release() }
            do {
                _ = try? self.resolveBestRouteBlocking(targetDeviceId: targetDeviceId)
                if !FileManager.default.fileExists(atPath: partUrl.path) {
                    FileManager.default.createFile(atPath: partUrl.path, contents: nil)
                }
                let fh = try FileHandle(forUpdating: partUrl)
                defer { try? fh.close() }

                var offset = existingSize
                let tStart = MeshProtocol.nowMs()
                var bytesSinceStart: Int64 = 0

                while offset < item.size {
                    runtime.lock.lock(); let isCancelled = runtime.cancelled; runtime.lock.unlock()
                    if isCancelled {
                        runtime.lock.lock(); runtime.state.status = "cancelled"; runtime.lock.unlock()
                        self.publishState()
                        return
                    }
                    self.lock.lock(); let activeTr = self.activeRoutes[targetDeviceId]?.transport ?? peer.transport; self.lock.unlock()
                    let step: Int64 = activeTr == "cloud" ? 192 * 1024 : (activeTr == "p2p" ? 256 * 1024 : 2 * 1024 * 1024)
                    let end = min(item.size - 1, offset + step - 1)
                    let r = try self.requestPeerBlocking(targetDeviceId: targetDeviceId, method: "GET", path: "/mesh/media/\(itemId)", extraHeaders: ["Range": "bytes=\(offset)-\(end)"], timeoutMs: 25_000)
                    guard r.status == 206 || r.status == 200 else { throw MeshProtocolError.message("HTTP \(r.status)") }
                    try fh.seek(toOffset: UInt64(offset))
                    try fh.write(contentsOf: r.body)
                    offset += Int64(r.body.count)
                    bytesSinceStart += Int64(r.body.count)
                    let sec = max(0.05, Double(MeshProtocol.nowMs() - tStart) / 1000.0)
                    runtime.lock.lock()
                    runtime.state.downloadedBytes = offset
                    runtime.state.progress = min(1.0, Double(offset) / Double(max(1, item.size)))
                    runtime.state.speedBytesPerSec = Int64(Double(bytesSinceStart) / sec)
                    runtime.state.transport = activeTr
                    runtime.lock.unlock()
                    self.publishState()
                }
                try? FileManager.default.removeItem(at: finalUrl)
                try FileManager.default.moveItem(at: partUrl, to: finalUrl)
                runtime.lock.lock(); runtime.state.status = "completed"; runtime.state.progress = 1.0; runtime.lock.unlock()
                _ = self.buildLocalCatalog()
            } catch {
                runtime.lock.lock()
                runtime.state.status = runtime.cancelled ? "cancelled" : "error"
                runtime.state.error = runtime.cancelled ? nil : error.localizedDescription
                runtime.lock.unlock()
            }
            self.publishState()
        }
        return initial
    }

    func cancelCopy(_ transferId: String) {
        lock.lock(); let rt = transferRuntimes[transferId]; lock.unlock()
        rt?.lock.lock(); rt?.cancelled = true; rt?.lock.unlock()
        publishState()
    }

    func castToDevice(targetDeviceId: String, sourceDeviceId: String, itemId: String, quality: String = "auto") async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            workQueue.async { [weak self] in
                guard let self = self else { cont.resume(throwing: MeshProtocolError.message("Unavailable")); return }
                do {
                    let body = try JSONSerialization.data(withJSONObject: ["sourceDeviceId": sourceDeviceId, "itemId": itemId, "quality": quality])
                    let r = try self.requestPeerBlocking(targetDeviceId: targetDeviceId, method: "POST", path: "/mesh/remote/play", body: body, timeoutMs: 15_000)
                    guard r.status == 200 else { throw MeshProtocolError.message("Remote cast failed (\(r.status))") }
                    cont.resume()
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    func sendRemoteDownload(targetDeviceId: String, magnet: String, title: String) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            workQueue.async { [weak self] in
                guard let self = self else { cont.resume(throwing: MeshProtocolError.message("Unavailable")); return }
                do {
                    let body = try JSONSerialization.data(withJSONObject: ["magnet": magnet, "title": title])
                    let r = try self.requestPeerBlocking(targetDeviceId: targetDeviceId, method: "POST", path: "/mesh/remote/download", body: body, timeoutMs: 15_000)
                    guard r.status >= 200 && r.status < 300 else {
                        let msg = ((try? JSONSerialization.jsonObject(with: r.body) as? [String: Any])?["error"] as? String) ?? "Remote download failed (\(r.status))"
                        throw MeshProtocolError.message(msg)
                    }
                    cont.resume()
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
    }

    // MARK: - Resume & UI Publishing
    private func recordLocalResume(itemKey: String, title: String, posSec: Int, durationSec: Int, sourceDeviceId: String) {
        let ratio = durationSec > 0 ? min(1.0, Double(posSec) / Double(durationSec)) : 0
        let completed = durationSec > 60 && ratio >= 0.93
        lock.lock()
        let dId = deviceId; let dName = deviceName
        resumeEntries[itemKey] = MeshResumeEntry(
            itemKey: itemKey,
            titleKey: MeshProtocol.normalizeTitleKey(title),
            title: String(title.prefix(180)),
            positionSec: completed ? 0 : posSec,
            durationSec: durationSec,
            progressRatio: completed ? 1.0 : ratio,
            completed: completed,
            sourceDeviceId: sourceDeviceId,
            updatedByDeviceId: dId,
            updatedByDeviceName: dName,
            updatedAt: MeshProtocol.nowMs()
        )
        lock.unlock()
        persistResumeEntries()
    }

    private func mergeRemoteResume(_ arr: [[String: Any]]) {
        var changed = false
        lock.lock()
        for o in arr {
            guard let key = o["itemKey"] as? String, !key.isEmpty,
                  let updatedAt = (o["updatedAt"] as? NSNumber)?.int64Value, updatedAt > 0 else { continue }
            if let existing = resumeEntries[key], updatedAt <= existing.updatedAt { continue }
            let title = (o["title"] as? String) ?? ""
            resumeEntries[key] = MeshResumeEntry(
                itemKey: key,
                titleKey: MeshProtocol.normalizeTitleKey(title),
                title: String(title.prefix(180)),
                positionSec: (o["positionSec"] as? Int) ?? 0,
                durationSec: (o["durationSec"] as? Int) ?? 0,
                progressRatio: (o["progressRatio"] as? Double) ?? 0,
                completed: (o["completed"] as? Bool) ?? false,
                sourceDeviceId: "",
                updatedByDeviceId: (o["updatedByDeviceId"] as? String) ?? "",
                updatedByDeviceName: (o["updatedByDeviceName"] as? String) ?? "",
                updatedAt: updatedAt
            )
            changed = true
        }
        lock.unlock()
        if changed { persistResumeEntries() }
    }

    private func sessionToState(_ s: LocalProxySession) -> MeshActiveStreamState {
        lock.lock(); let pPort = localProxyPort; lock.unlock()
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        let cleanSlug: (String, String) -> String = { raw, fallback in
            let scalars = raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
            let out = String(scalars).trimmingCharacters(in: CharacterSet(charactersIn: "._"))
            return out.isEmpty ? fallback : out
        }
        let ext = (s.item.fileName as NSString).pathExtension.lowercased()
        let baseTitle = (s.item.fileName as NSString).deletingPathExtension
        let stem = cleanSlug(baseTitle, "video")
        let safeName = ext.isEmpty ? "\(stem).mkv" : "\(stem).\(cleanSlug(ext, "mkv"))"
        let url: String
        if let extUrl = s.directExternalUrl {
            url = extUrl
        } else if s.plan.mode == "hls-transcode" {
            url = "http://127.0.0.1:\(pPort)/proxy/\(s.sessionId)/hls/\(stem).m3u8"
        } else {
            url = "http://127.0.0.1:\(pPort)/proxy/\(s.sessionId)/\(safeName)"
        }
        s.stateLock.lock()
        let tr = s.activeTransport; let st = s.status; let spd = s.speedBytesPerSec
        s.stateLock.unlock()
        return MeshActiveStreamState(
            sessionId: s.sessionId, deviceId: s.deviceId, deviceName: s.deviceName,
            itemId: s.item.itemId, title: s.item.title, fileName: s.item.fileName,
            mode: s.plan.mode, preset: s.plan.preset, transport: tr, status: st,
            localUrl: url, subtitlePath: s.subtitlePath,
            bufferAheadBytes: s.bufferAheadBytes(), speedBytesPerSec: spd
        )
    }

    func publishState(isSyncing newSyncing: Bool? = nil) {
        let localItems = buildLocalCatalog()
        let lans = collectLocalLanAddresses()
        let pubUdp = p2pUdp?.getPublicAddressString() ?? ""
        let cloudOk = cloudRelay?.isConnected() == true
        let awdlOk = awdlTransport?.isActive() == true

        lock.lock()
        let localState = MeshLocalDeviceState(
            deviceId: deviceId, deviceName: deviceName, platform: "ios",
            meshId: meshId, meshPort: meshPort, lanAddresses: lans,
            publicUdpAddress: pubUdp, relayUrl: relayUrl, remoteEndpoint: remoteEndpoint,
            relayConnected: false, cloudRelayConnected: cloudOk, awdlReady: awdlOk, localItems: localItems
        )
        let rawPeers = Array(peerMap.values)
        let activeSess = proxySessions.values.filter { s in s.stateLock.lock(); defer { s.stateLock.unlock() }; return !s.closed }
        let txStates = transferRuntimes.values.map { rt -> MeshTransferState in rt.lock.lock(); defer { rt.lock.unlock() }; return rt.state }
        lock.unlock()

        let enrichedPeers = rawPeers.sorted { ($0.online ? 1 : 0) > ($1.online ? 1 : 0) }.map { p -> PairedDeviceInfo in
            var copy = p
            copy.items = p.items.map { item in
                var it = item
                if let r = findResume(itemId: item.itemId, title: item.fileName) {
                    it.resumePositionSec = r.positionSec
                    it.resumeProgress = r.progressRatio
                }
                return it
            }
            if !copy.online, awdlTransport?.hasPeer(copy.deviceId) == true {
                copy.online = true
                copy.transport = "awdl"
                copy.rttMs = 3
            } else if !copy.online, let punched = p2pUdp?.getPunchedPeer(copy.deviceId) {
                copy.online = true
                copy.transport = "p2p"
                copy.rttMs = punched.rttMs
            }
            return copy
        }
        let streamStates = activeSess.map(sessionToState)

        DispatchQueue.main.async {
            self.local = localState
            self.peers = enrichedPeers
            self.activeStreams = streamStates
            self.transfers = txStates
            if let s = newSyncing { self.isSyncing = s }
        }
    }

    // MARK: - Catalog JSON Serialization
    private static func serializeCatalogArray(_ items: [MeshMediaItem]) -> [[String: Any]] {
        items.map { it in
            var d: [String: Any] = [
                "itemId": it.itemId, "title": it.title, "fileName": it.fileName,
                "ext": it.ext, "mimeType": it.mimeType, "size": it.size,
                "progress": it.progress, "done": it.done, "isActiveDownload": it.isActiveDownload,
                "duration": it.duration, "bitrateBps": it.bitrateBps, "resolution": it.resolution,
                "tags": it.tags, "mtime": it.mtime, "resumePositionSec": it.resumePositionSec,
                "resumeProgress": it.resumeProgress,
                "subtitles": it.subtitles.map { ["index": $0.index, "name": $0.name, "ext": $0.ext] }
            ]
            if let h = it.infoHash { d["infoHash"] = h }
            return d
        }
    }

    private static func parseCatalogArray(_ arr: [[String: Any]]?) -> [MeshMediaItem] {
        guard let arr = arr else { return [] }
        return arr.compactMap { o -> MeshMediaItem? in
            guard let itemId = o["itemId"] as? String, !itemId.isEmpty else { return nil }
            let subs = (o["subtitles"] as? [[String: Any]] ?? []).enumerated().map { idx, s in
                MeshSubtitleItem(index: (s["index"] as? Int) ?? idx, name: (s["name"] as? String) ?? "", ext: (s["ext"] as? String) ?? ".srt")
            }
            return MeshMediaItem(
                itemId: itemId,
                infoHash: (o["infoHash"] as? String)?.isEmpty == false ? (o["infoHash"] as? String) : nil,
                title: (o["title"] as? String) ?? (o["fileName"] as? String) ?? "Video",
                fileName: (o["fileName"] as? String) ?? "video.mkv",
                ext: (o["ext"] as? String) ?? ".mkv",
                mimeType: (o["mimeType"] as? String) ?? "video/x-matroska",
                size: (o["size"] as? NSNumber)?.int64Value ?? 0,
                progress: (o["progress"] as? Double) ?? 1.0,
                done: (o["done"] as? Bool) ?? true,
                isActiveDownload: (o["isActiveDownload"] as? Bool) ?? false,
                duration: (o["duration"] as? Int) ?? 5400,
                bitrateBps: (o["bitrateBps"] as? NSNumber)?.int64Value ?? 8_000_000,
                resolution: (o["resolution"] as? String) ?? "",
                tags: (o["tags"] as? [String]) ?? [],
                subtitles: subs,
                mtime: (o["mtime"] as? NSNumber)?.int64Value ?? 0,
                resumePositionSec: (o["resumePositionSec"] as? Int) ?? 0,
                resumeProgress: (o["resumeProgress"] as? Double) ?? 0
            )
        }
    }
}
