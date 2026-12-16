import AVKit
import SwiftUI
import UIKit

struct StreamPlayRequest: Identifiable {
    let id = UUID()
    let url: String
    let title: String
    let startTimeSec: Int
}

enum ExternalPlayer: String, CaseIterable, Identifiable {
    case vlc = "VLC"
    case infuse = "Infuse"
    case outplayer = "Outplayer"
    case builtIn = "Built-in Player"

    var id: String { rawValue }

    var schemePrefix: String? {
        switch self {
        case .vlc: return "vlc-x-callback://"
        case .infuse: return "infuse://"
        case .outplayer: return "outplayer://"
        case .builtIn: return nil
        }
    }

    func isInstalled() -> Bool {
        guard let prefix = schemePrefix, let u = URL(string: prefix) else { return true }
        return UIApplication.shared.canOpenURL(u)
    }

    func launchUrl(for streamUrl: String, title: String) -> URL? {
        switch self {
        case .vlc:
            var comps = URLComponents()
            comps.scheme = "vlc-x-callback"
            comps.host = "x-callback-url"
            comps.path = "/stream"
            comps.queryItems = [
                URLQueryItem(name: "url", value: streamUrl),
                URLQueryItem(name: "filename", value: title.isEmpty ? "Svorrent" : title)
            ]
            return comps.url
        case .infuse:
            var comps = URLComponents()
            comps.scheme = "infuse"
            comps.host = "x-callback-url"
            comps.path = "/play"
            comps.queryItems = [
                URLQueryItem(name: "url", value: streamUrl)
            ]
            return comps.url
        case .outplayer:
            return URL(string: "outplayer://\(streamUrl)")
        case .builtIn:
            return URL(string: streamUrl)
        }
    }
}

enum PlayerLauncher {
    static func availableExternalPlayers() -> [ExternalPlayer] {
        [ExternalPlayer.vlc, .infuse, .outplayer].filter { $0.isInstalled() }
    }

    /// Opens VLC automatically if installed, else Infuse, else falls back to built-in AVPlayer.
    @discardableResult
    static func openPreferred(streamUrl: String, title: String) -> Bool {
        for player in [ExternalPlayer.vlc, .infuse, .outplayer] {
            if player.isInstalled(), let u = player.launchUrl(for: streamUrl, title: title) {
                UIApplication.shared.open(u, options: [:], completionHandler: nil)
                return true
            }
        }
        return false
    }

    static func open(_ player: ExternalPlayer, streamUrl: String, title: String) {
        guard let u = player.launchUrl(for: streamUrl, title: title) else { return }
        UIApplication.shared.open(u, options: [:], completionHandler: nil)
    }
}

struct BuiltInVideoPlayerSheet: UIViewControllerRepresentable {
    let urlString: String
    let startTimeSec: Int

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let vc = AVPlayerViewController()
        let url: URL
        if urlString.hasPrefix("http://") || urlString.hasPrefix("https://") {
            url = URL(string: urlString)!
        } else {
            url = URL(fileURLWithPath: urlString)
        }
        let player = AVPlayer(url: url)
        if startTimeSec > 5 {
            player.seek(to: CMTime(seconds: Double(startTimeSec), preferredTimescale: 1))
        }
        vc.player = player
        player.play()
        return vc
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {}
}
