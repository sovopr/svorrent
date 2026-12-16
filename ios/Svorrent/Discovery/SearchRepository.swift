import Foundation

struct MediaPosterCard: Identifiable, Hashable {
    let id: String
    let title: String
    let year: String
    let category: String // movie | tv | anime
    let posterUrl: String
    let searchQuery: String
    let subtitle: String
}

struct TorrentSearchItem: Identifiable, Hashable {
    var id: String { infoHash.isEmpty ? title : infoHash }
    let title: String
    let infoHash: String
    let magnet: String
    let sizeBytes: Int64
    let seeds: Int
    let leechers: Int
    let source: String
    let resolution: String
    let tags: [String]
    var ageText: String = ""
    var addedEpoch: TimeInterval = 0
}

final class SearchRepository {
    static let shared = SearchRepository()

    static let publicTrackers: [String] = [
        "udp://tracker.opentrackr.org:1337/announce",
        "udp://open.stealth.si:80/announce",
        "udp://tracker.torrent.eu.org:451/announce",
        "udp://exodus.desync.com:6969/announce",
        "udp://tracker.bittorrent.com:6969/announce",
        "udp://tracker.openbittorrent.com:6969/announce"
    ]

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 10
        cfg.timeoutIntervalForResource = 14
        cfg.httpAdditionalHeaders = ["User-Agent": "Svorrent/1.0.12 (iOS)"]
        return URLSession(configuration: cfg)
    }()

    private init() {}

    static func buildMagnet(infoHash: String, title: String) -> String {
        let hash = infoHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let dn = title.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "Svorrent"
        let tr = publicTrackers.compactMap { t -> String? in
            guard let enc = t.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) else { return nil }
            return "&tr=\(enc)"
        }.joined()
        return "magnet:?xt=urn:btih:\(hash)&dn=\(dn)\(tr)"
    }

    static func extractInfoHash(from magnet: String) -> String {
        let lower = magnet.lowercased()
        guard let r = lower.range(of: "xt=urn:btih:") else { return "" }
        let after = lower[r.upperBound...]
        let token = String(after.prefix { $0 != "&" })
        if token.count == 40, token.allSatisfy({ $0.isHexDigit }) { return token }
        if token.count == 32, let decoded = base32Decode(token), decoded.count == 20 {
            return MeshProtocol.bytesToHex(decoded)
        }
        return ""
    }

    static func base32Decode(_ input: String) -> Data? {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
        var lookup = [Character: Int]()
        for (i, c) in alphabet.enumerated() { lookup[c] = i }
        var buffer = 0
        var bitsLeft = 0
        var out = Data()
        for ch in input.uppercased() {
            guard let val = lookup[ch] else { continue }
            buffer = (buffer << 5) | val
            bitsLeft += 5
            if bitsLeft >= 8 {
                bitsLeft -= 8
                out.append(UInt8((buffer >> bitsLeft) & 0xFF))
            }
        }
        return out
    }

    // MARK: - Homepage Trending Spotlight (Apple Movies/TV + AniList Anime)
    func fetchTrending(category: String) async -> [MediaPosterCard] {
        switch category {
        case "anime":
            return await fetchAniListTrending()
        case "tv":
            return await fetchAppleFeed(url: "https://itunes.apple.com/us/rss/toptvepisodes/limit=24/json", category: "tv")
        default:
            return await fetchAppleFeed(url: "https://itunes.apple.com/us/rss/topmovies/limit=24/json", category: "movie")
        }
    }

    // MARK: - Homepage Trending Torrent Releases (APIBay + Knaben)
    func fetchTrendingReleases(category: String, window: String) async -> [TorrentSearchItem] {
        let isDay = window == "1D"
        async let knaben = queryKnabenTrending(category: category, window: window)
        async let apibay: [TorrentSearchItem] = {
            switch category {
            case "tv":
                let ep = isDay ? "data_top100_48h_208.json" : "data_top100_208.json"
                return await queryApiBayTop(endpoint: ep)
            case "anime":
                return []
            default:
                let ep = isDay ? "data_top100_48h_207.json" : "data_top100_207.json"
                return await queryApiBayTop(endpoint: ep)
            }
        }()

        let combined = await (apibay + knaben)
        let now = Date().timeIntervalSince1970
        let maxAgeSec: TimeInterval = window == "1D" ? 4 * 86_400 : (window == "7D" ? 21 * 86_400 : 120 * 86_400)
        var byHash = [String: TorrentSearchItem]()

        for item in combined {
            guard item.seeds >= (isDay ? 4 : 10),
                  !isSuspiciousTitle(item.title),
                  !item.infoHash.isEmpty else { continue }
            if item.addedEpoch > 0 && (now - item.addedEpoch) > maxAgeSec && window != "30D" {
                continue
            }
            if let existing = byHash[item.infoHash] {
                if item.seeds > existing.seeds { byHash[item.infoHash] = item }
            } else {
                byHash[item.infoHash] = item
            }
        }

        let sorted = byHash.values.sorted { a, b in
            if window == "1D" {
                let aRecent = a.addedEpoch > 0 && (now - a.addedEpoch) <= 48 * 3600
                let bRecent = b.addedEpoch > 0 && (now - b.addedEpoch) <= 48 * 3600
                if aRecent != bRecent { return aRecent }
            }
            if a.seeds != b.seeds { return a.seeds > b.seeds }
            return a.sizeBytes > b.sizeBytes
        }
        return Array(sorted.prefix(40))
    }

    static func upscaleAppleArtworkUrl(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        if let regex = try? NSRegularExpression(pattern: "/\\d+x\\d+bb\\.(png|jpg|webp)$", options: [.caseInsensitive]) {
            let range = NSRange(raw.startIndex..<raw.endIndex, in: raw)
            let replaced = regex.stringByReplacingMatches(in: raw, options: [], range: range, withTemplate: "/480x720bb.jpg")
            if replaced != raw { return replaced }
        }
        return raw
    }

    static func upscaleImdbArtworkUrl(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        if let range = raw.range(of: "._V1_") {
            return String(raw[..<range.lowerBound]) + "._V1_UX480_.jpg"
        }
        return raw
    }

    static func formatRelativeAge(epoch: TimeInterval) -> String {
        guard epoch > 0 else { return "" }
        let diff = max(0, Date().timeIntervalSince1970 - epoch)
        if diff < 3600 { return "\(max(1, Int(diff / 60)))m ago" }
        if diff < 86_400 { return "\(Int(diff / 3600))h ago" }
        let days = Int(diff / 86_400)
        if days < 30 { return "\(days)d ago" }
        return "\(max(1, days / 30))mo ago"
    }

    private func fetchAppleFeed(url urlStr: String, category: String) async -> [MediaPosterCard] {
        guard let url = URL(string: urlStr),
              let (data, _) = try? await session.data(from: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let feed = json["feed"] as? [String: Any],
              let entries = feed["entry"] as? [[String: Any]] else { return [] }

        var cards = [MediaPosterCard]()
        var seen = Set<String>()
        for entry in entries {
            let rawTitle = ((entry["im:name"] as? [String: Any])?["label"] as? String)
                ?? ((entry["title"] as? [String: Any])?["label"] as? String)
                ?? ""
            let clean = rawTitle
                .replacingOccurrences(of: " - Single", with: "")
                .replacingOccurrences(of: ", Season \\d+$", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty, seen.insert(clean.lowercased()).inserted else { continue }

            let releaseDate = ((entry["im:releaseDate"] as? [String: Any])?["label"] as? String) ?? ""
            let year = String(releaseDate.prefix(4))
            var poster = ""
            if let imgs = entry["im:image"] as? [[String: Any]], let last = imgs.last?["label"] as? String {
                poster = Self.upscaleAppleArtworkUrl(last)
            }
            let genre = (((entry["category"] as? [String: Any])?["attributes"] as? [String: Any])?["label"] as? String) ?? ""
            let q = (year.count == 4 && category == "movie") ? "\(clean) \(year)" : clean
            cards.append(MediaPosterCard(
                id: "\(category):\(clean.lowercased())",
                title: clean,
                year: year.count == 4 ? year : "",
                category: category,
                posterUrl: poster,
                searchQuery: q,
                subtitle: genre
            ))
        }
        return cards
    }

    private func fetchAniListTrending() async -> [MediaPosterCard] {
        guard let url = URL(string: "https://graphql.anilist.co") else { return [] }
        let query = """
        query { Page(page: 1, perPage: 24) { media(type: ANIME, sort: TRENDING_DESC, isAdult: false) { id title { english romaji } seasonYear coverImage { extraLarge large } genres } } }
        """
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["query": query])
        guard let (data, _) = try? await session.data(for: req),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let d = json["data"] as? [String: Any],
              let page = d["Page"] as? [String: Any],
              let list = page["media"] as? [[String: Any]] else { return [] }

        return list.compactMap { m -> MediaPosterCard? in
            let titleObj = m["title"] as? [String: Any]
            let title = (titleObj?["english"] as? String) ?? (titleObj?["romaji"] as? String) ?? ""
            guard !title.isEmpty else { return nil }
            let yr = (m["seasonYear"] as? Int).map(String.init) ?? ""
            let cover = m["coverImage"] as? [String: Any]
            let poster = (cover?["extraLarge"] as? String) ?? (cover?["large"] as? String) ?? ""
            let genres = (m["genres"] as? [String])?.prefix(2).joined(separator: " · ") ?? "Anime"
            return MediaPosterCard(id: "anime:\(m["id"] ?? title)", title: title, year: yr, category: "anime", posterUrl: poster, searchQuery: title, subtitle: genres)
        }
    }

    // MARK: - Poster-First Search (IMDb Suggestion Posters)
    func searchPosters(query: String) async -> [MediaPosterCard] {
        let clean = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count >= 2, !isDirectReleaseQuery(clean) else { return [] }
        let first = clean.lowercased().first(where: { $0.isLetter || $0.isNumber }) ?? "a"
        guard let encoded = clean.lowercased().addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let url = URL(string: "https://v3.sg.media-imdb.com/suggestion/\(first)/\(encoded).json"),
              let (data, _) = try? await session.data(from: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = json["d"] as? [[String: Any]] else { return [] }

        var out = [MediaPosterCard]()
        for item in list {
            guard let id = item["id"] as? String, id.hasPrefix("tt"),
                  let title = item["l"] as? String, !title.isEmpty else { continue }
            let qid = ((item["qid"] as? String) ?? "").lowercased()
            let cat = qid.contains("tv") ? "tv" : "movie"
            let yr = (item["y"] as? Int).map(String.init) ?? ""
            let rawImg = ((item["i"] as? [String: Any])?["imageUrl"] as? String) ?? ""
            guard !rawImg.isEmpty else { continue }
            let imgUrl = Self.upscaleImdbArtworkUrl(rawImg)
            let sub = (item["s"] as? String) ?? (cat == "tv" ? "Series" : "Movie")
            let sq = (!yr.isEmpty && cat == "movie") ? "\(title) \(yr)" : title
            out.append(MediaPosterCard(id: id, title: title, year: yr, category: cat, posterUrl: imgUrl, searchQuery: sq, subtitle: sub))
            if out.count >= 12 { break }
        }
        return out
    }

    func isDirectReleaseQuery(_ q: String) -> Bool {
        let lower = q.lowercased()
        let markers = ["1080p", "2160p", "720p", "4k", "remux", "bluray", "web-dl", "x265", "hevc", "s0", "s1", "magnet:"]
        return markers.contains { lower.contains($0) }
    }

    // MARK: - Federated Torrent Search (Knaben + APIBay + Torrents-CSV)
    func searchTorrents(query: String) async -> [TorrentSearchItem] {
        let clean = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return [] }

        async let knaben = queryKnaben(clean)
        async let tpb = queryApiBay(clean)
        async let csv = queryTorrentsCsv(clean)

        let combined = await (knaben + tpb + csv)
        var byHash = [String: TorrentSearchItem]()
        for item in combined {
            guard item.seeds > 0, !isSuspiciousTitle(item.title), !item.infoHash.isEmpty else { continue }
            if let existing = byHash[item.infoHash] {
                if item.seeds > existing.seeds { byHash[item.infoHash] = item }
            } else {
                byHash[item.infoHash] = item
            }
        }
        return byHash.values.sorted { a, b in
            if a.seeds != b.seeds { return a.seeds > b.seeds }
            return a.sizeBytes > b.sizeBytes
        }
    }

    private func queryApiBayTop(endpoint: String) async -> [TorrentSearchItem] {
        guard let url = URL(string: "https://apibay.org/precompiled/\(endpoint)"),
              let (data, _) = try? await session.data(from: url),
              let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }

        return arr.compactMap { o -> TorrentSearchItem? in
            guard let name = o["name"] as? String, !name.isEmpty, name != "No results returned",
                  let hash = (o["info_hash"] as? String)?.lowercased(), hash.count == 40,
                  hash != String(repeating: "0", count: 40) else { return nil }
            let seeds = Int("\(o["seeders"] ?? 0)") ?? 0
            let leech = Int("\(o["leechers"] ?? 0)") ?? 0
            let size = Int64("\(o["size"] ?? 0)") ?? 0
            let added = TimeInterval("\(o["added"] ?? 0)") ?? 0
            let (res, tags) = extractSpecs(name)
            return TorrentSearchItem(
                title: name, infoHash: hash, magnet: Self.buildMagnet(infoHash: hash, title: name),
                sizeBytes: size, seeds: seeds, leechers: leech, source: "ThePirateBay",
                resolution: res, tags: tags, ageText: Self.formatRelativeAge(epoch: added), addedEpoch: added
            )
        }
    }

    private func queryKnabenTrending(category: String, window: String) async -> [TorrentSearchItem] {
        guard let url = URL(string: "https://api.knaben.org/v1") else { return [] }
        let yr = Calendar.current.component(.year, from: Date())
        let (queryStr, catId): (String, Int)
        switch category {
        case "tv": (queryStr, catId) = ("S0", 2000000)
        case "anime": (queryStr, catId) = ("1080p", 6000000)
        default: (queryStr, catId) = ("\(yr)", 3000000)
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = [
            "search_field": "title",
            "query": queryStr,
            "categories": [catId],
            "size": 50,
            "order_by": window == "1D" ? "date" : "seeders",
            "order_direction": "desc",
            "hide_unsafe": true,
            "hide_xxx": true
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, _) = try? await session.data(for: req),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let hits = json["hits"] as? [[String: Any]] else { return [] }

        let iso = ISO8601DateFormatter()
        return hits.compactMap { h -> TorrentSearchItem? in
            guard let title = h["title"] as? String, !title.isEmpty else { return nil }
            let tracker = (h["cachedOrigin"] as? String) ?? "Knaben"
            if category != "anime" && (tracker == "Nyaa" || tracker == "TokyoTosho") { return nil }
            let rawMagnet = (h["magnetUrl"] as? String) ?? ""
            let hash = ((h["hash"] as? String)?.lowercased()).flatMap { $0.count == 40 ? $0 : nil } ?? Self.extractInfoHash(from: rawMagnet)
            guard hash.count == 40 else { return nil }
            let seeds = (h["seeders"] as? Int) ?? 0
            let leech = (h["peers"] as? Int) ?? 0
            let bytes = (h["bytes"] as? NSNumber)?.int64Value ?? 0
            let dateStr = (h["date"] as? String) ?? ""
            let epoch = iso.date(from: dateStr)?.timeIntervalSince1970 ?? 0
            let magnet = rawMagnet.hasPrefix("magnet:?") ? rawMagnet : Self.buildMagnet(infoHash: hash, title: title)
            let (res, tags) = extractSpecs(title)
            return TorrentSearchItem(
                title: title, infoHash: hash, magnet: magnet, sizeBytes: bytes,
                seeds: seeds, leechers: leech, source: tracker, resolution: res, tags: tags,
                ageText: Self.formatRelativeAge(epoch: epoch), addedEpoch: epoch
            )
        }
    }

    private func queryKnaben(_ query: String) async -> [TorrentSearchItem] {
        guard let url = URL(string: "https://api.knaben.org/v1") else { return [] }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = ["query": query, "size": 45, "order_by": "seeders", "order_direction": "desc", "hide_unsafe": true, "hide_xxx": true]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, _) = try? await session.data(for: req),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let hits = json["hits"] as? [[String: Any]] else { return [] }

        return hits.compactMap { h -> TorrentSearchItem? in
            guard let title = h["title"] as? String, !title.isEmpty else { return nil }
            let rawMagnet = (h["magnetUrl"] as? String) ?? ""
            let hash = ((h["hash"] as? String)?.lowercased()).flatMap { $0.count == 40 ? $0 : nil } ?? Self.extractInfoHash(from: rawMagnet)
            guard hash.count == 40 else { return nil }
            let seeds = (h["seeders"] as? Int) ?? 0
            let leech = (h["peers"] as? Int) ?? 0
            let bytes = (h["bytes"] as? NSNumber)?.int64Value ?? 0
            let tracker = (h["cachedOrigin"] as? String) ?? "Knaben"
            let magnet = rawMagnet.hasPrefix("magnet:?") ? rawMagnet : Self.buildMagnet(infoHash: hash, title: title)
            let (res, tags) = extractSpecs(title)
            return TorrentSearchItem(title: title, infoHash: hash, magnet: magnet, sizeBytes: bytes, seeds: seeds, leechers: leech, source: tracker, resolution: res, tags: tags)
        }
    }

    private func queryApiBay(_ query: String) async -> [TorrentSearchItem] {
        guard let enc = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "https://apibay.org/q.php?q=\(enc)&cat=200"),
              let (data, _) = try? await session.data(from: url),
              let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }

        return arr.compactMap { o -> TorrentSearchItem? in
            guard let name = o["name"] as? String, name != "No results returned",
                  let hash = (o["info_hash"] as? String)?.lowercased(), hash.count == 40,
                  hash != String(repeating: "0", count: 40) else { return nil }
            let seeds = Int("\(o["seeders"] ?? 0)") ?? 0
            let leech = Int("\(o["leechers"] ?? 0)") ?? 0
            let size = Int64("\(o["size"] ?? 0)") ?? 0
            let (res, tags) = extractSpecs(name)
            return TorrentSearchItem(title: name, infoHash: hash, magnet: Self.buildMagnet(infoHash: hash, title: name), sizeBytes: size, seeds: seeds, leechers: leech, source: "ThePirateBay", resolution: res, tags: tags)
        }
    }

    private func queryTorrentsCsv(_ query: String) async -> [TorrentSearchItem] {
        guard let enc = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "https://torrents-csv.com/service/search?q=\(enc)&size=30"),
              let (data, _) = try? await session.data(from: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let arr = json["torrents"] as? [[String: Any]] else { return [] }

        return arr.compactMap { o -> TorrentSearchItem? in
            guard let name = o["name"] as? String, !name.isEmpty,
                  let hash = (o["infohash"] as? String)?.lowercased(), hash.count == 40 else { return nil }
            let seeds = (o["seeders"] as? Int) ?? 0
            let leech = (o["leechers"] as? Int) ?? 0
            let size = (o["size_bytes"] as? NSNumber)?.int64Value ?? 0
            let (res, tags) = extractSpecs(name)
            return TorrentSearchItem(title: name, infoHash: hash, magnet: Self.buildMagnet(infoHash: hash, title: name), sizeBytes: size, seeds: seeds, leechers: leech, source: "Torrents-CSV", resolution: res, tags: tags)
        }
    }

    private func isSuspiciousTitle(_ title: String) -> Bool {
        let l = title.lowercased()
        let bad = [".exe", ".scr", ".bat", ".msi", ".apk", "password.txt", "codec_install"]
        return bad.contains { l.contains($0) }
    }

    private func extractSpecs(_ name: String) -> (String, [String]) {
        let l = name.lowercased()
        var res = ""
        var tags = [String]()
        if l.contains("2160p") || l.contains("4k") || l.contains("uhd") { res = "4K"; tags.append("4K") }
        else if l.contains("1080p") { res = "1080p"; tags.append("1080p") }
        else if l.contains("720p") { res = "720p"; tags.append("720p") }

        if l.contains("remux") { tags.append("Remux") }
        else if l.contains("bluray") || l.contains("blu-ray") { tags.append("BluRay") }
        else if l.contains("web-dl") || l.contains("webrip") { tags.append("WEB-DL") }
        if l.contains("hdr") || l.contains("dv") || l.contains("dolby vision") { tags.append("HDR") }
        if l.contains("hevc") || l.contains("x265") || l.contains("h265") { tags.append("HEVC") }
        return (res, Array(tags.prefix(4)))
    }
}
