import Foundation
import UIKit

enum SideloaderKind: String, CaseIterable {
    case sideStore = "SideStore"
    case altStore = "AltStore"
    case trollStore = "TrollStore"
    case browser = "Safari"

    var installSchemePrefix: String? {
        switch self {
        case .sideStore: return "sidestore://install?url="
        case .altStore: return "altstore://install?url="
        case .trollStore: return "apple-magnifier://install?url="
        case .browser: return nil
        }
    }

    var sourceSchemePrefix: String? {
        switch self {
        case .sideStore: return "sidestore://source?url="
        case .altStore: return "altstore://source?url="
        default: return nil
        }
    }

    var probeUrl: URL? {
        switch self {
        case .sideStore: return URL(string: "sidestore://")
        case .altStore: return URL(string: "altstore://")
        case .trollStore: return URL(string: "apple-magnifier://")
        case .browser: return nil
        }
    }
}

struct IosUpdateState: Equatable {
    var status: String = "idle" // idle | checking | up-to-date | available | error
    var currentVersion: String = IosAutoUpdater.bundleVersionString
    var currentBuild: Int = IosAutoUpdater.bundleBuildNumber
    var currentSha: String = IosAutoUpdater.bundleGitSha
    var latestVersion: String = IosAutoUpdater.bundleVersionString
    var latestSha: String = IosAutoUpdater.bundleGitSha
    var latestBuild: Int = IosAutoUpdater.bundleBuildNumber
    var latestMessage: String = "Up to date"
    var ipaDownloadUrl: String = IosAutoUpdater.mainIpaUrl
    var sourceFeedUrl: String = IosAutoUpdater.altSourceFeedUrl
    var lastCheckedAt: Date? = nil
    var dismissed: Bool = false
}

/// Native iOS/iPadOS in-app update checker with 1-tap SideStore / AltStore / TrollStore handoff
/// and AltSource auto-updating repository integration (mirrors Android AutoUpdater.kt).
final class IosAutoUpdater: ObservableObject {
    static let shared = IosAutoUpdater()

    static let mainIpaUrl = "https://github.com/sovopr/svorrent/releases/download/ios-main/Svorrent.ipa"
    static let mainManifestUrl = "https://github.com/sovopr/svorrent/releases/download/ios-main/ios-main-build.json"
    static let altSourceFeedUrl = "https://github.com/sovopr/svorrent/releases/download/ios-main/altstore-source.json"
    static let latestReleaseUrl = "https://github.com/sovopr/svorrent/releases/latest"

    static var bundleVersionString: String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.0.12"
    }

    static var bundleBuildNumber: Int {
        Int((Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "") ?? 10012
    }

    static var bundleGitSha: String {
        let raw = ((Bundle.main.infoDictionary?["SvorrentGitSha"] as? String) ?? "local")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? "local" : raw
    }

    @Published var state = IosUpdateState()

    private var lastCheckMs: Int64 = 0
    private var checking = false

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 8
        cfg.timeoutIntervalForResource = 10
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpAdditionalHeaders = [
            "User-Agent": "Svorrent/\(bundleVersionString) (iOS)",
            "Cache-Control": "no-cache"
        ]
        return URLSession(configuration: cfg)
    }()

    private init() {}

    static func isNewerSemver(current: String, candidate: String) -> Bool {
        func parse(_ s: String) -> [Int] {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "^[vV]", with: "", options: .regularExpression)
            let parts = trimmed.split(separator: ".").map { part -> Int in
                let digits = part.prefix { $0.isNumber }
                return Int(digits) ?? 0
            }
            return [
                parts.count > 0 ? parts[0] : 0,
                parts.count > 1 ? parts[1] : 0,
                parts.count > 2 ? parts[2] : 0
            ]
        }
        let c = parse(current)
        let l = parse(candidate)
        for i in 0..<3 {
            if l[i] > c[i] { return true }
            if l[i] < c[i] { return false }
        }
        return false
    }

    static func isMainBuildNewer(
        currentVersion: String,
        currentBuild: Int,
        currentSha: String,
        remoteVersion: String,
        remoteBuild: Int,
        remoteShortSha: String
    ) -> Bool {
        let cleanRemote = String(remoteShortSha.trimmingCharacters(in: .whitespacesAndNewlines).prefix(7))
        let cleanCurrent = String(currentSha.trimmingCharacters(in: .whitespacesAndNewlines).prefix(7))
        if !cleanRemote.isEmpty && !cleanCurrent.isEmpty &&
            cleanCurrent.caseInsensitiveCompare("local") != .orderedSame &&
            cleanRemote.caseInsensitiveCompare(cleanCurrent) == .orderedSame {
            return false
        }
        if remoteBuild > 0 && currentBuild > 0 && remoteBuild < currentBuild {
            return false
        }
        if !remoteVersion.isEmpty && isNewerSemver(current: currentVersion, candidate: remoteVersion) {
            return true
        }
        if !cleanRemote.isEmpty && remoteBuild > currentBuild {
            return true
        }
        return false
    }

    func detectedSideloaders() -> [SideloaderKind] {
        var found = [SideloaderKind]()
        for kind in [SideloaderKind.sideStore, .altStore, .trollStore] {
            if let url = kind.probeUrl, UIApplication.shared.canOpenURL(url) {
                found.append(kind)
            }
        }
        return found
    }

    func preferredSideloader() -> SideloaderKind {
        detectedSideloaders().first ?? .browser
    }

    func updateActionTitle() -> String {
        switch preferredSideloader() {
        case .sideStore: return "Update in SideStore"
        case .altStore: return "Update in AltStore"
        case .trollStore: return "Update in TrollStore"
        case .browser: return "Download IPA"
        }
    }

    func openUpdate(via kind: SideloaderKind? = nil) {
        let chosen = kind ?? preferredSideloader()
        let ipaUrl = state.ipaDownloadUrl.isEmpty ? Self.mainIpaUrl : state.ipaDownloadUrl
        if let prefix = chosen.installSchemePrefix,
           let encoded = ipaUrl.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
           let target = URL(string: "\(prefix)\(encoded)"),
           UIApplication.shared.canOpenURL(target) {
            UIApplication.shared.open(target)
            return
        }
        if let fallback = URL(string: ipaUrl) {
            UIApplication.shared.open(fallback)
        }
    }

    @discardableResult
    func openAddSource(via kind: SideloaderKind) -> Bool {
        guard let prefix = kind.sourceSchemePrefix,
              let encoded = state.sourceFeedUrl.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "\(prefix)\(encoded)"),
              UIApplication.shared.canOpenURL(url) else {
            return false
        }
        UIApplication.shared.open(url)
        return true
    }

    func dismissBanner() {
        DispatchQueue.main.async {
            self.state.dismissed = true
        }
    }

    func checkForUpdatesIfStale(minIntervalMs: Int64 = 45_000) async {
        let now = MeshProtocol.nowMs()
        if checking { return }
        if state.status == "available" { return }
        if state.status == "up-to-date" && (now - lastCheckMs) < minIntervalMs { return }
        await checkForUpdates(silent: true)
    }

    func checkForUpdates(silent: Bool = false) async {
        if checking { return }
        checking = true
        defer { checking = false }

        if !silent {
            await MainActor.run {
                self.state.status = "checking"
                self.state.latestMessage = "Checking for updates…"
            }
        }

        let curVer = Self.bundleVersionString
        let curBuild = Self.bundleBuildNumber
        let curSha = Self.bundleGitSha

        do {
            guard let url = URL(string: Self.mainManifestUrl) else {
                throw MeshProtocolError.message("Invalid manifest URL")
            }
            let (data, resp) = try await session.data(from: url)
            guard let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw MeshProtocolError.message("Rolling iOS manifest unavailable")
            }

            let remoteVer = (json["version"] as? String) ?? curVer
            let remoteBuild = (json["buildNumber"] as? Int) ?? (json["versionCode"] as? Int) ?? 0
            let remoteShortSha = (json["shortSha"] as? String) ?? String(((json["sha"] as? String) ?? "").prefix(7))
            let remoteMsg = ((json["message"] as? String) ?? "New Svorrent iOS build").trimmingCharacters(in: .whitespacesAndNewlines)
            let remoteIpa = ((json["ipaUrl"] as? String) ?? Self.mainIpaUrl).trimmingCharacters(in: .whitespacesAndNewlines)
            let remoteSrc = ((json["sourceUrl"] as? String) ?? Self.altSourceFeedUrl).trimmingCharacters(in: .whitespacesAndNewlines)

            let newer = Self.isMainBuildNewer(
                currentVersion: curVer,
                currentBuild: curBuild,
                currentSha: curSha,
                remoteVersion: remoteVer,
                remoteBuild: remoteBuild,
                remoteShortSha: remoteShortSha
            )
            lastCheckMs = MeshProtocol.nowMs()

            await MainActor.run {
                self.state.currentVersion = curVer
                self.state.currentBuild = curBuild
                self.state.currentSha = curSha
                self.state.latestVersion = remoteVer
                self.state.latestBuild = remoteBuild
                self.state.latestSha = remoteShortSha.isEmpty ? curSha : remoteShortSha
                self.state.ipaDownloadUrl = remoteIpa.isEmpty ? Self.mainIpaUrl : remoteIpa
                self.state.sourceFeedUrl = remoteSrc.isEmpty ? Self.altSourceFeedUrl : remoteSrc
                self.state.lastCheckedAt = Date()
                if newer {
                    self.state.status = "available"
                    self.state.latestMessage = remoteMsg.isEmpty ? "New build \(remoteShortSha) available" : remoteMsg
                    self.state.dismissed = false
                } else {
                    self.state.status = "up-to-date"
                    self.state.latestMessage = "Up to date"
                }
            }
        } catch {
            lastCheckMs = MeshProtocol.nowMs()
            await MainActor.run {
                self.state.lastCheckedAt = Date()
                if silent {
                    if self.state.status == "idle" || self.state.status == "checking" {
                        self.state.status = "up-to-date"
                        self.state.latestMessage = "Up to date"
                    }
                } else {
                    self.state.status = "error"
                    self.state.latestMessage = error.localizedDescription
                }
            }
        }
    }
}
