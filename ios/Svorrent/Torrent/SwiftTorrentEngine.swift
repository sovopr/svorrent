import CryptoKit
import Darwin
import Foundation

struct SwiftTorrentState: Identifiable {
    var id: String { infoHash }
    let infoHash: String
    var name: String
    var magnet: String
    var totalBytes: Int64
    var downloadedBytes: Int64
    var progress: Double
    var downloadSpeed: Int64
    var peersConnected: Int
    var status: String // metadata | downloading | paused | completed | error
    var primaryVideoPath: String?
    var error: String?
}

/// Pure-Swift native BitTorrent engine (BEP-3 + BEP-9 ut_metadata + BEP-10 + BEP-15 UDP trackers).
/// Zero C++ dependencies — downloads sequentially into Documents/Svorrent so iOS Files and Mesh
/// immediately see completed and active video files!
final class SwiftTorrentEngine: ObservableObject {
    static let shared = SwiftTorrentEngine()

    @Published var torrents: [SwiftTorrentState] = []

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "com.svorrent.bt.engine", attributes: .concurrent)
    private let localPeerId = Data("-SV1012-\(MeshProtocol.randomHex(6))".prefix(20).utf8)
    private var runtimes: [String: TorrentRuntime] = [:]

    private struct TorrentFileEntry {
        let relativePath: String
        let length: Int64
        let offset: Int64
    }

    private struct TorrentMetadata {
        let name: String
        let pieceLength: Int
        let totalLength: Int64
        let pieceHashes: [Data] // 20 bytes each
        let files: [TorrentFileEntry]
        let primaryVideoFile: TorrentFileEntry?
    }

    private final class TorrentRuntime {
        let infoHash: String
        let infoHashBytes: Data
        let magnet: String
        let trackers: [String]
        let lock = NSLock()

        var state: SwiftTorrentState
        var metadata: TorrentMetadata?
        var metaPieces: [Int: Data] = [:]
        var metaSize: Int = 0
        var pieceState: [Int] = [] // 0=missing, 1=in-flight, 2=done
        var activePeers = Set<String>()
        var knownPeers = [(String, Int)]()
        var paused = false
        var deleted = false
        var bytesWindow: Int64 = 0
        var lastSpeedTick = MeshProtocol.nowMs()
        var targetRootDir: URL?

        init(infoHash: String, infoHashBytes: Data, magnet: String, trackers: [String], initialState: SwiftTorrentState) {
            self.infoHash = infoHash
            self.infoHashBytes = infoHashBytes
            self.magnet = magnet
            self.trackers = trackers
            self.state = initialState
        }
    }

    private init() {}

    func addMagnet(_ rawMagnet: String, preferredTitle: String = "") {
        let trimmed = rawMagnet.trimmingCharacters(in: .whitespacesAndNewlines)
        let hash = SearchRepository.extractInfoHash(from: trimmed)
        guard hash.count == 40, let hashBytes = hexToData(hash) else { return }

        lock.lock()
        if let existing = runtimes[hash] {
            existing.lock.lock()
            existing.paused = false
            existing.state.status = existing.metadata == nil ? "metadata" : "downloading"
            existing.lock.unlock()
            lock.unlock()
            publish()
            queue.async { [weak self] in self?.driveTorrent(existing) }
            return
        }

        let name = extractMagnetName(trimmed) ?? (preferredTitle.isEmpty ? "Torrent \(hash.prefix(8))" : preferredTitle)
        var trackers = extractTrackers(trimmed)
        for t in SearchRepository.publicTrackers where !trackers.contains(t) { trackers.append(t) }

        let initial = SwiftTorrentState(
            infoHash: hash, name: name, magnet: trimmed,
            totalBytes: 0, downloadedBytes: 0, progress: 0,
            downloadSpeed: 0, peersConnected: 0, status: "metadata",
            primaryVideoPath: nil, error: nil
        )
        let rt = TorrentRuntime(infoHash: hash, infoHashBytes: hashBytes, magnet: trimmed, trackers: trackers, initialState: initial)
        runtimes[hash] = rt
        lock.unlock()

        BackgroundKeepAlive.shared.acquire()
        publish()
        queue.async { [weak self] in self?.driveTorrent(rt) }
    }

    func togglePause(_ infoHash: String) {
        lock.lock(); let rt = runtimes[infoHash]; lock.unlock()
        guard let runtime = rt else { return }
        runtime.lock.lock()
        let wasPaused = runtime.paused
        runtime.paused = !wasPaused
        if runtime.paused {
            runtime.state.status = "paused"
            runtime.state.downloadSpeed = 0
        } else {
            runtime.state.status = runtime.metadata == nil ? "metadata" : "downloading"
        }
        runtime.lock.unlock()
        publish()
        if wasPaused {
            queue.async { [weak self] in self?.driveTorrent(runtime) }
        }
    }

    func removeTorrent(_ infoHash: String, deleteFiles: Bool = true) {
        lock.lock(); let rt = runtimes.removeValue(forKey: infoHash); lock.unlock()
        guard let runtime = rt else { return }
        runtime.lock.lock()
        runtime.deleted = true
        let root = runtime.targetRootDir
        runtime.lock.unlock()
        if deleteFiles, let dir = root {
            try? FileManager.default.removeItem(at: dir)
            MeshManager.shared.publishState()
        }
        BackgroundKeepAlive.shared.release()
        publish()
    }

    private func publish() {
        lock.lock()
        let list = runtimes.values.map { rt -> SwiftTorrentState in
            rt.lock.lock(); defer { rt.lock.unlock() }
            return rt.state
        }
        lock.unlock()
        DispatchQueue.main.async {
            self.torrents = list
        }
    }

    // MARK: - Swarm Driver
    private func driveTorrent(_ rt: TorrentRuntime) {
        // 1. Discover peers via BEP-15 UDP trackers
        let peers = discoverSwarmPeers(infoHashBytes: rt.infoHashBytes, trackers: rt.trackers)
        rt.lock.lock()
        rt.knownPeers = peers
        let isStopped = rt.paused || rt.deleted
        rt.lock.unlock()
        if isStopped { return }

        if peers.isEmpty {
            rt.lock.lock()
            rt.state.error = "No reachable peers yet — tap Resume to retry or use Send to Mac/PC"
            rt.state.status = "paused"
            rt.paused = true
            rt.lock.unlock()
            publish()
            return
        }

        // 2. Connect to up to 10 peers concurrently
        let maxConns = min(10, peers.count)
        let group = DispatchGroup()
        for i in 0..<maxConns {
            let (ip, port) = peers[i]
            group.enter()
            queue.async { [weak self] in
                defer { group.leave() }
                self?.runPeerSession(rt: rt, ip: ip, port: port)
            }
        }
        group.wait()

        rt.lock.lock()
        let done = rt.state.status == "completed"
        if !done && !rt.paused && !rt.deleted {
            rt.state.downloadSpeed = 0
            rt.state.peersConnected = 0
        }
        rt.lock.unlock()
        publish()
    }

    private func runPeerSession(rt: TorrentRuntime, ip: String, port: Int) {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else { return }
        defer { Darwin.close(fd) }

        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        var tv = timeval(tv_sec: 8, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(port).bigEndian
        guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else { return }

        let connOk = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
        guard connOk else { return }

        // BEP-3 Handshake with BEP-10 extension bit (reserved[5] |= 0x10)
        var hs = Data(capacity: 68)
        hs.append(19)
        hs.append(contentsOf: "BitTorrent protocol".utf8)
        hs.append(contentsOf: [0, 0, 0, 0, 0, 0x10, 0, 0])
        hs.append(rt.infoHashBytes)
        hs.append(localPeerId)
        guard writeExact(fd, hs),
              let peerHs = readExact(fd, count: 68),
              peerHs[0] == 19,
              peerHs.subdata(in: 28..<48) == rt.infoHashBytes else { return }

        let peerKey = "\(ip):\(port)"
        rt.lock.lock()
        rt.activePeers.insert(peerKey)
        rt.state.peersConnected = rt.activePeers.count
        rt.lock.unlock()
        publish()

        defer {
            rt.lock.lock()
            rt.activePeers.remove(peerKey)
            rt.state.peersConnected = rt.activePeers.count
            rt.lock.unlock()
            publish()
        }

        // Send BEP-10 extended handshake advertising ut_metadata = 1
        let supportsExt = (peerHs[25] & 0x10) != 0
        if supportsExt {
            let extDict: BencodeValue = .dict(["m": .dict(["ut_metadata": .int(1)])])
            let extBody = Bencode.encode(extDict)
            var payload = Data([20, 0])
            payload.append(extBody)
            _ = sendPeerMsg(fd, payload: payload)
        }

        // Send INTERESTED (msg id 2)
        _ = sendPeerMsg(fd, payload: Data([2]))

        var peerUtMetadataId: UInt8 = 0
        var peerChoking = true
        var peerHas = Set<Int>()
        var currentPieceIdx: Int?
        var currentPieceBuf = Data()
        var currentPieceExpectedLen = 0
        var requestedBlocks = Set<Int>()
        var receivedBlocks = Set<Int>()
        var metaRequested = false

        func requestMetadataPiecesIfNeeded() {
            guard peerUtMetadataId > 0, !metaRequested else { return }
            rt.lock.lock()
            let hasMeta = rt.metadata != nil
            let mSize = rt.metaSize
            rt.lock.unlock()
            guard !hasMeta, mSize > 0, mSize < 4 * 1024 * 1024 else { return }
            metaRequested = true
            let totalMetaPieces = Int(ceil(Double(mSize) / 16384.0))
            for idx in 0..<totalMetaPieces {
                let req = Bencode.encode(.dict(["msg_type": .int(0), "piece": .int(Int64(idx))]))
                var msg = Data([20, peerUtMetadataId])
                msg.append(req)
                _ = sendPeerMsg(fd, payload: msg)
            }
        }

        func requestNextPieceIfReady() {
            guard !peerChoking, currentPieceIdx == nil else { return }
            rt.lock.lock()
            guard let meta = rt.metadata, !rt.paused, !rt.deleted else { rt.lock.unlock(); return }
            // Sequential priority: first 4 pieces, last 2 pieces (for MP4 moov/MKV Cues), then sequential
            var chosen: Int?
            let total = meta.pieceHashes.count
            var order = Array(0..<min(4, total))
            if total > 4 { order.append(total - 1) }
            if total > 5 { order.append(total - 2) }
            if total > 6 { order.append(contentsOf: 4..<(total - 2)) }

            for idx in order {
                if rt.pieceState[idx] == 0 && (peerHas.isEmpty || peerHas.contains(idx)) {
                    rt.pieceState[idx] = 1
                    chosen = idx
                    break
                }
            }
            rt.lock.unlock()

            guard let pieceIdx = chosen else { return }
            let pieceStart = Int64(pieceIdx) * Int64(meta.pieceLength)
            let pLen = Int(min(Int64(meta.pieceLength), meta.totalLength - pieceStart))
            currentPieceIdx = pieceIdx
            currentPieceExpectedLen = pLen
            currentPieceBuf = Data(repeating: 0, count: pLen)
            requestedBlocks.removeAll()
            receivedBlocks.removeAll()

            let blockSize = 16384
            var off = 0
            while off < pLen {
                let len = min(blockSize, pLen - off)
                requestedBlocks.insert(off)
                var req = Data(capacity: 13)
                req.append(6) // REQUEST
                appendUInt32BE(&req, UInt32(pieceIdx))
                appendUInt32BE(&req, UInt32(off))
                appendUInt32BE(&req, UInt32(len))
                _ = sendPeerMsg(fd, payload: req)
                off += len
            }
        }

        defer {
            if let idx = currentPieceIdx {
                rt.lock.lock()
                if idx < rt.pieceState.count && rt.pieceState[idx] == 1 { rt.pieceState[idx] = 0 }
                rt.lock.unlock()
            }
        }

        while true {
            rt.lock.lock()
            let stop = rt.paused || rt.deleted || rt.state.status == "completed"
            rt.lock.unlock()
            if stop { break }

            guard let lenBytes = readExact(fd, count: 4) else { break }
            let msgLen = Int((UInt32(lenBytes[0]) << 24) | (UInt32(lenBytes[1]) << 16) | (UInt32(lenBytes[2]) << 8) | UInt32(lenBytes[3]))
            if msgLen == 0 { continue } // keep-alive
            if msgLen > 256 * 1024 { break }
            guard let payload = readExact(fd, count: msgLen), !payload.isEmpty else { break }

            let msgId = payload[0]
            switch msgId {
            case 0: // CHOKE
                peerChoking = true
            case 1: // UNCHOKE
                peerChoking = false
                requestNextPieceIfReady()
            case 4: // HAVE
                if payload.count >= 5 {
                    let idx = Int((UInt32(payload[1]) << 24) | (UInt32(payload[2]) << 16) | (UInt32(payload[3]) << 8) | UInt32(payload[4]))
                    peerHas.insert(idx)
                    requestNextPieceIfReady()
                }
            case 5: // BITFIELD
                let bf = payload.subdata(in: 1..<payload.count)
                for byteIdx in 0..<bf.count {
                    let b = bf[byteIdx]
                    for bit in 0..<8 {
                        if (b & (1 << (7 - bit))) != 0 { peerHas.insert(byteIdx * 8 + bit) }
                    }
                }
                requestNextPieceIfReady()
            case 7: // PIECE block
                guard payload.count > 9, let expectedIdx = currentPieceIdx else { break }
                let idx = Int((UInt32(payload[1]) << 24) | (UInt32(payload[2]) << 16) | (UInt32(payload[3]) << 8) | UInt32(payload[4]))
                let begin = Int((UInt32(payload[5]) << 24) | (UInt32(payload[6]) << 16) | (UInt32(payload[7]) << 8) | UInt32(payload[8]))
                guard idx == expectedIdx else { break }
                let block = payload.subdata(in: 9..<payload.count)
                if begin >= 0 && begin + block.count <= currentPieceExpectedLen {
                    currentPieceBuf.replaceSubrange(begin..<(begin + block.count), with: block)
                    receivedBlocks.insert(begin)
                }

                // Update live speed counter
                rt.lock.lock()
                rt.bytesWindow += Int64(block.count)
                let now = MeshProtocol.nowMs()
                let dt = now - rt.lastSpeedTick
                if dt >= 1000 {
                    rt.state.downloadSpeed = (rt.bytesWindow * 1000) / dt
                    rt.bytesWindow = 0
                    rt.lastSpeedTick = now
                }
                rt.lock.unlock()

                if receivedBlocks.count == requestedBlocks.count {
                    // Verify SHA-1 piece hash (BEP-3 standard)
                    let digest = Data(Insecure.SHA1.hash(data: currentPieceBuf))
                    rt.lock.lock()
                    let meta = rt.metadata
                    rt.lock.unlock()
                    if let m = meta, expectedIdx < m.pieceHashes.count, digest == m.pieceHashes[expectedIdx] {
                        writeVerifiedPiece(rt: rt, meta: m, pieceIdx: expectedIdx, data: currentPieceBuf)
                    } else {
                        rt.lock.lock()
                        if expectedIdx < rt.pieceState.count { rt.pieceState[expectedIdx] = 0 }
                        rt.lock.unlock()
                    }
                    currentPieceIdx = nil
                    requestNextPieceIfReady()
                }
            case 20: // BEP-10 EXTENDED
                guard payload.count > 2 else { break }
                let extId = payload[1]
                let extData = payload.subdata(in: 2..<payload.count)
                if extId == 0 {
                    // Extended handshake
                    if let decoded = Bencode.decode(extData)?.value {
                        if let utId = decoded["m"]?["ut_metadata"]?.intValue {
                            peerUtMetadataId = UInt8(clamping: utId)
                        }
                        if let mSize = decoded["metadata_size"]?.intValue, mSize > 0 {
                            rt.lock.lock()
                            if rt.metaSize == 0 { rt.metaSize = Int(mSize) }
                            rt.lock.unlock()
                        }
                        requestMetadataPiecesIfNeeded()
                    }
                } else if extId == 1 {
                    // ut_metadata reply
                    if let parsed = Bencode.decode(extData),
                       parsed.value["msg_type"]?.intValue == 1,
                       let pIdx = parsed.value["piece"]?.intValue {
                        let metaSlice = extData.subdata(in: parsed.consumed..<extData.count)
                        handleMetadataPiece(rt: rt, pieceIdx: Int(pIdx), slice: metaSlice)
                        requestNextPieceIfReady()
                    }
                }
            default:
                break
            }
        }
    }

    private func handleMetadataPiece(rt: TorrentRuntime, pieceIdx: Int, slice: Data) {
        rt.lock.lock()
        guard rt.metadata == nil, rt.metaSize > 0 else { rt.lock.unlock(); return }
        rt.metaPieces[pieceIdx] = slice
        let totalParts = Int(ceil(Double(rt.metaSize) / 16384.0))
        guard rt.metaPieces.count == totalParts else { rt.lock.unlock(); return }

        var rawInfo = Data(capacity: rt.metaSize)
        for i in 0..<totalParts {
            guard let p = rt.metaPieces[i] else { rt.lock.unlock(); return }
            rawInfo.append(p)
        }
        // Verify BEP-9 info dictionary SHA-1 matches magnet infoHash!
        let digest = Data(Insecure.SHA1.hash(data: rawInfo))
        guard digest == rt.infoHashBytes,
              let infoVal = Bencode.decode(rawInfo)?.value,
              let pieceLen = infoVal["piece length"]?.intValue, pieceLen > 0,
              let piecesRaw = infoVal["pieces"]?.dataValue, piecesRaw.count >= 20, piecesRaw.count % 20 == 0 else {
            rt.metaPieces.removeAll()
            rt.lock.unlock()
            return
        }

        let name = infoVal["name"]?.stringValue ?? rt.state.name
        var hashes = [Data]()
        hashes.reserveCapacity(piecesRaw.count / 20)
        var pOff = 0
        while pOff + 20 <= piecesRaw.count {
            hashes.append(piecesRaw.subdata(in: pOff..<(pOff + 20)))
            pOff += 20
        }

        var files = [TorrentFileEntry]()
        var totalLen: Int64 = 0
        if let singleLen = infoVal["length"]?.intValue {
            files.append(TorrentFileEntry(relativePath: sanitizePathComponent(name), length: singleLen, offset: 0))
            totalLen = singleLen
        } else if let list = infoVal["files"]?.listValue {
            var cursor: Int64 = 0
            for f in list {
                guard let len = f["length"]?.intValue, let parts = f["path"]?.listValue else { continue }
                let rel = parts.compactMap { $0.stringValue }.map(sanitizePathComponent).joined(separator: "/")
                files.append(TorrentFileEntry(relativePath: rel.isEmpty ? "file.bin" : rel, length: len, offset: cursor))
                cursor += len
            }
            totalLen = cursor
        }

        let videoExts: Set<String> = ["mkv", "mp4", "m4v", "mov", "avi", "webm", "ts"]
        let primary = files
            .filter { videoExts.contains(($0.relativePath as NSString).pathExtension.lowercased()) }
            .max { $0.length < $1.length }

        let rootDir = files.count > 1
            ? MeshManager.shared.downloadsDirectory.appendingPathComponent(sanitizePathComponent(name), isDirectory: true)
            : MeshManager.shared.downloadsDirectory
        try? FileManager.default.createDirectory(at: rootDir, withIntermediateDirectories: true)

        let meta = TorrentMetadata(name: name, pieceLength: Int(pieceLen), totalLength: totalLen, pieceHashes: hashes, files: files, primaryVideoFile: primary)
        rt.metadata = meta
        rt.pieceState = Array(repeating: 0, count: hashes.count)
        rt.targetRootDir = rootDir
        rt.state.name = name
        rt.state.totalBytes = totalLen
        rt.state.status = "downloading"
        rt.state.error = nil
        if let pv = primary {
            rt.state.primaryVideoPath = rootDir.appendingPathComponent(pv.relativePath).path
        }
        rt.lock.unlock()
        publish()
    }

    private func writeVerifiedPiece(rt: TorrentRuntime, meta: TorrentMetadata, pieceIdx: Int, data: Data) {
        let pieceStart = Int64(pieceIdx) * Int64(meta.pieceLength)
        let pieceEnd = pieceStart + Int64(data.count)
        rt.lock.lock()
        guard let rootDir = rt.targetRootDir else { rt.lock.unlock(); return }
        rt.lock.unlock()

        for f in meta.files {
            let fStart = f.offset
            let fEnd = f.offset + f.length
            let ovStart = max(pieceStart, fStart)
            let ovEnd = min(pieceEnd, fEnd)
            if ovStart >= ovEnd { continue }

            let dstUrl = rootDir.appendingPathComponent(f.relativePath)
            try? FileManager.default.createDirectory(at: dstUrl.deletingLastPathComponent(), withIntermediateDirectories: true)
            if !FileManager.default.fileExists(atPath: dstUrl.path) {
                FileManager.default.createFile(atPath: dstUrl.path, contents: nil)
            }
            if let fh = try? FileHandle(forUpdating: dstUrl) {
                let sliceStart = Int(ovStart - pieceStart)
                let sliceEnd = Int(ovEnd - pieceStart)
                try? fh.seek(toOffset: UInt64(ovStart - fStart))
                try? fh.write(contentsOf: data.subdata(in: sliceStart..<sliceEnd))
                try? fh.close()
            }
        }

        rt.lock.lock()
        rt.pieceState[pieceIdx] = 2
        let doneCount = rt.pieceState.filter { $0 == 2 }.count
        let totalPieces = rt.pieceState.count
        rt.state.downloadedBytes = min(meta.totalLength, Int64(doneCount) * Int64(meta.pieceLength))
        rt.state.progress = totalPieces > 0 ? Double(doneCount) / Double(totalPieces) : 0
        let finished = doneCount == totalPieces
        if finished {
            rt.state.downloadedBytes = meta.totalLength
            rt.state.progress = 1.0
            rt.state.status = "completed"
            rt.state.downloadSpeed = 0
        }
        let completedHash = rt.infoHash
        let completedName = rt.state.name
        rt.lock.unlock()

        if finished {
            DownloadHistoryStore.shared.recordCompleted(infoHash: completedHash, title: completedName)
        }

        publish()
        if finished {
            BackgroundKeepAlive.shared.release()
            MeshManager.shared.publishState()
        }
    }

    // MARK: - BEP-15 UDP Tracker Swarm Peer Discovery
    private func discoverSwarmPeers(infoHashBytes: Data, trackers: [String]) -> [(String, Int)] {
        let udpTrackers = trackers.compactMap { raw -> (String, Int)? in
            guard raw.lowercased().hasPrefix("udp://"),
                  let comps = URLComponents(string: raw),
                  let host = comps.host, let port = comps.port else { return nil }
            return (host, port)
        }
        let group = DispatchGroup()
        let outLock = NSLock()
        var found = [String: (String, Int)]()

        for (host, port) in udpTrackers.prefix(6) {
            group.enter()
            queue.async { [weak self] in
                defer { group.leave() }
                guard let self = self else { return }
                let peers = self.announceUdpTracker(host: host, port: port, infoHash: infoHashBytes)
                outLock.lock()
                for (ip, p) in peers { found["\(ip):\(p)"] = (ip, p) }
                outLock.unlock()
            }
        }
        _ = group.wait(timeout: .now() + .seconds(4))
        outLock.lock()
        defer { outLock.unlock() }
        return Array(found.values)
    }

    private func announceUdpTracker(host: String, port: Int, infoHash: Data) -> [(String, Int)] {
        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_DGRAM
        var res: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, "\(port)", &hints, &res) == 0, let first = res else { return [] }
        defer { freeaddrinfo(res) }

        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return [] }
        defer { Darwin.close(fd) }
        var tv = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        func sendAndRecv(_ pkt: Data) -> Data? {
            let sent = pkt.withUnsafeBytes { raw -> Int in
                guard let ptr = raw.baseAddress else { return -1 }
                return Darwin.sendto(fd, ptr, pkt.count, 0, first.pointee.ai_addr, first.pointee.ai_addrlen)
            }
            guard sent == pkt.count else { return nil }
            var buf = [UInt8](repeating: 0, count: 2048)
            let n = Darwin.recv(fd, &buf, buf.count, 0)
            return n > 0 ? Data(buf.prefix(n)) : nil
        }

        // 1. Connect
        let tx1 = UInt32.random(in: 1...UInt32.max)
        var req = Data(capacity: 16)
        var proto = UInt64(0x41727101980).bigEndian
        var act0 = UInt32(0).bigEndian
        var tx1BE = tx1.bigEndian
        withUnsafeBytes(of: &proto) { req.append(contentsOf: $0) }
        withUnsafeBytes(of: &act0) { req.append(contentsOf: $0) }
        withUnsafeBytes(of: &tx1BE) { req.append(contentsOf: $0) }

        guard let cResp = sendAndRecv(req), cResp.count >= 16 else { return [] }
        let cTx = (UInt32(cResp[4]) << 24) | (UInt32(cResp[5]) << 16) | (UInt32(cResp[6]) << 8) | UInt32(cResp[7])
        guard cTx == tx1 else { return [] }
        let connId = cResp.subdata(in: 8..<16)

        // 2. Announce
        let tx2 = UInt32.random(in: 1...UInt32.max)
        var ann = Data(capacity: 98)
        ann.append(connId)
        appendUInt32BE(&ann, 1)
        appendUInt32BE(&ann, tx2)
        ann.append(infoHash)
        ann.append(localPeerId)
        ann.append(Data(repeating: 0, count: 24))
        appendUInt32BE(&ann, 2) // started
        appendUInt32BE(&ann, 0)
        appendUInt32BE(&ann, UInt32.random(in: 1...UInt32.max))
        appendUInt32BE(&ann, 50) // num_want
        var pBE = UInt16(51413).bigEndian
        withUnsafeBytes(of: &pBE) { ann.append(contentsOf: $0) }

        guard let aResp = sendAndRecv(ann), aResp.count >= 20 else { return [] }
        let aTx = (UInt32(aResp[4]) << 24) | (UInt32(aResp[5]) << 16) | (UInt32(aResp[6]) << 8) | UInt32(aResp[7])
        guard aTx == tx2 else { return [] }

        var peers = [(String, Int)]()
        var off = 20
        while off + 6 <= aResp.count {
            let ip = "\(aResp[off]).\(aResp[off + 1]).\(aResp[off + 2]).\(aResp[off + 3])"
            let p = (Int(aResp[off + 4]) << 8) | Int(aResp[off + 5])
            if p > 0 { peers.append((ip, p)) }
            off += 6
        }
        return peers
    }

    // MARK: - Helpers
    private func sendPeerMsg(_ fd: Int32, payload: Data) -> Bool {
        var msg = Data(capacity: 4 + payload.count)
        appendUInt32BE(&msg, UInt32(payload.count))
        msg.append(payload)
        return writeExact(fd, msg)
    }

    private func writeExact(_ fd: Int32, _ data: Data) -> Bool {
        data.withUnsafeBytes { raw in
            guard let ptr = raw.baseAddress else { return true }
            var sent = 0
            while sent < data.count {
                let n = Darwin.send(fd, ptr.advanced(by: sent), data.count - sent, 0)
                if n <= 0 { return false }
                sent += n
            }
            return true
        }
    }

    private func readExact(_ fd: Int32, count: Int) -> Data? {
        var buf = [UInt8](repeating: 0, count: count)
        var got = 0
        while got < count {
            let n = buf.withUnsafeMutableBytes { raw -> Int in
                guard let base = raw.baseAddress else { return -1 }
                return Darwin.recv(fd, base.advanced(by: got), count - got, 0)
            }
            if n <= 0 { return nil }
            got += n
        }
        return Data(buf)
    }

    private func appendUInt32BE(_ d: inout Data, _ v: UInt32) {
        var be = v.bigEndian
        withUnsafeBytes(of: &be) { d.append(contentsOf: $0) }
    }

    private func hexToData(_ hex: String) -> Data? {
        guard hex.count % 2 == 0 else { return nil }
        var out = Data(capacity: hex.count / 2)
        var idx = hex.startIndex
        while idx < hex.endIndex {
            let next = hex.index(idx, offsetBy: 2)
            guard let b = UInt8(hex[idx..<next], radix: 16) else { return nil }
            out.append(b)
            idx = next
        }
        return out
    }

    private func extractMagnetName(_ magnet: String) -> String? {
        guard let comps = URLComponents(string: magnet),
              let dn = comps.queryItems?.first(where: { $0.name == "dn" })?.value else { return nil }
        return dn.replacingOccurrences(of: "+", with: " ")
    }

    private func extractTrackers(_ magnet: String) -> [String] {
        guard let comps = URLComponents(string: magnet) else { return [] }
        return comps.queryItems?.filter { $0.name == "tr" }.compactMap { $0.value } ?? []
    }

    private func sanitizePathComponent(_ raw: String) -> String {
        let bad = CharacterSet(charactersIn: "<>:\"/\\|?*")
        let clean = raw.components(separatedBy: bad).joined(separator: "_").trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty ? "media" : clean
    }
}
