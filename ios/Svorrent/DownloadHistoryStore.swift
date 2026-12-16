import Foundation

struct DownloadHistoryEntry: Codable, Equatable {
    let infoHash: String
    let title: String
    let normalizedTitle: String
    let completedAt: Int64
}

/// Persists completed downloads across restarts and manual file deletions
/// (mirrors Android DownloadHistoryManager.kt and Desktop backend/lib/history.js).
final class DownloadHistoryStore: ObservableObject {
    static let shared = DownloadHistoryStore()

    @Published private(set) var completedHashes = Set<String>()
    @Published private(set) var completedTitles = Set<String>()

    private let lock = NSLock()
    private var entries: [String: DownloadHistoryEntry] = [:]

    private var fileUrl: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("Svorrent", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("download-history.json")
    }

    private init() {
        load()
    }

    func recordCompleted(infoHash: String, title: String) {
        let cleanHash = infoHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normTitle = MeshProtocol.normalizeTitleKey(title)
        guard cleanHash.count == 40 || !normTitle.isEmpty else { return }

        let key = cleanHash.count == 40 ? cleanHash : "title:\(normTitle)"
        let entry = DownloadHistoryEntry(
            infoHash: cleanHash,
            title: String(title.prefix(200)),
            normalizedTitle: normTitle,
            completedAt: MeshProtocol.nowMs()
        )

        lock.lock()
        entries[key] = entry
        let allHashes = Set(entries.values.map { $0.infoHash }.filter { $0.count == 40 })
        let allTitles = Set(entries.values.map { $0.normalizedTitle }.filter { !$0.isEmpty })
        let snapshot = Array(entries.values)
        lock.unlock()

        persist(snapshot)
        DispatchQueue.main.async {
            self.completedHashes = allHashes
            self.completedTitles = allTitles
        }
    }

    func isDownloaded(infoHash: String, title: String) -> Bool {
        let h = infoHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if h.count == 40 && completedHashes.contains(h) { return true }
        let norm = MeshProtocol.normalizeTitleKey(title)
        return !norm.isEmpty && completedTitles.contains(norm)
    }

    private func load() {
        guard let data = try? Data(contentsOf: fileUrl),
              let decoded = try? JSONDecoder().decode([DownloadHistoryEntry].self, from: data) else { return }
        var map = [String: DownloadHistoryEntry]()
        for e in decoded {
            let key = e.infoHash.count == 40 ? e.infoHash : "title:\(e.normalizedTitle)"
            map[key] = e
        }
        lock.lock()
        entries = map
        let hashes = Set(map.values.map { $0.infoHash }.filter { $0.count == 40 })
        let titles = Set(map.values.map { $0.normalizedTitle }.filter { !$0.isEmpty })
        lock.unlock()
        completedHashes = hashes
        completedTitles = titles
    }

    private func persist(_ list: [DownloadHistoryEntry]) {
        guard let data = try? JSONEncoder().encode(list) else { return }
        try? data.write(to: fileUrl, options: .atomic)
    }
}
