import Darwin
import SwiftUI
import UIKit

struct NetworkInterfaceInfo: Identifiable {
    var id: String { "\(name):\(ipv4)" }
    let name: String
    let displayName: String
    let kind: String
    let ipv4: String
}

struct NetworksView: View {
    @ObservedObject var mesh = MeshManager.shared
    @ObservedObject var engine = SwiftTorrentEngine.shared
    @ObservedObject var updater = IosAutoUpdater.shared
    @Environment(\.horizontalSizeClass) private var sizeClass

    let onToast: (String) -> Void

    @State private var interfaces: [NetworkInterfaceInfo] = []

    private var isWide: Bool { sizeClass == .regular }

    private var totalDownloadSpeed: Int64 {
        let bt = engine.torrents.reduce(Int64(0)) { $0 + $1.downloadSpeed }
        let tx = mesh.transfers.filter { $0.status == "downloading" }.reduce(Int64(0)) { $0 + $1.speedBytesPerSec }
        let st = mesh.activeStreams.reduce(Int64(0)) { $0 + $1.speedBytesPerSec }
        return bt + tx + st
    }

    private var totalPeers: Int {
        engine.torrents.reduce(0) { $0 + $1.peersConnected } + mesh.peers.filter { $0.online }.count
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // Header
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Networks")
                            .font(.system(size: isWide ? 20 : 18, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        Text("Active network adapters, Mesh transports, and application updates.")
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)
                    }
                    Spacer()
                    SvorrentActionButton(title: "Refresh", systemImage: "arrow.clockwise") {
                        refreshInterfaces()
                        Task { await mesh.syncAllPeers(silent: true) }
                        onToast("Adapters refreshed")
                    }
                }

                // 2x2 KPI Grid matching Desktop & Android Networks tab
                let kpiCols = isWide
                    ? [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
                    : [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]

                LazyVGrid(columns: kpiCols, spacing: 10) {
                    kpiCard(
                        title: "Transfer speed",
                        value: SvorrentFormatters.speed(totalDownloadSpeed),
                        sub: "\(totalPeers) active peers"
                    )
                    kpiCard(
                        title: "Interfaces",
                        value: "\(interfaces.count)",
                        sub: interfaces.first?.displayName ?? "No IPv4 interface"
                    )
                    kpiCard(
                        title: "AirDrop P2P",
                        value: mesh.local.awdlReady ? "Ready" : "Standby",
                        sub: "Direct 5 GHz peer Wi-Fi"
                    )
                    kpiCard(
                        title: "Cloud E2EE",
                        value: mesh.local.cloudRelayConnected ? "Ready" : "Connecting",
                        sub: "TLS 1.3 outbound relay"
                    )
                }

                // Active Network Interfaces table
                VStack(alignment: .leading, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Interfaces")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        Text("iOS uses a single active internet route at a time; multi-adapter bonding is available on macOS, Windows, and Linux.")
                            .font(.system(size: 11.5))
                            .foregroundColor(SvorrentTheme.textMuted)
                    }

                    if interfaces.isEmpty {
                        Text("No active IPv4 adapters detected.")
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textMuted)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(SvorrentTheme.surface)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                            .cornerRadius(6)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(interfaces.enumerated()), id: \.element.id) { idx, nic in
                                if idx > 0 {
                                    Rectangle().fill(SvorrentTheme.border).frame(height: 1)
                                }
                                HStack(spacing: 10) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(nic.displayName)
                                            .font(.system(size: 13, weight: .medium))
                                            .foregroundColor(SvorrentTheme.textPrimary)
                                        Text(nic.name)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundColor(SvorrentTheme.textMuted)
                                    }
                                    Spacer()
                                    SvorrentChip(text: nic.kind)
                                    Text(nic.ipv4)
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundColor(SvorrentTheme.textSecondary)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                            }
                        }
                        .background(SvorrentTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                        .cornerRadius(6)
                    }
                }

                // Application & Sideloader Updates section (mirrors Desktop & Android Networks page)
                VStack(alignment: .leading, spacing: 10) {
                    Text("Application")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundColor(SvorrentTheme.textPrimary)

                    VStack(alignment: .leading, spacing: 12) {
                        HStack(alignment: .center, spacing: 10) {
                            VStack(alignment: .leading, spacing: 3) {
                                let shaTag = updater.state.currentSha == "local" ? "" : " (\(updater.state.currentSha))"
                                Text("Svorrent v\(updater.state.currentVersion)\(shaTag)")
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundColor(SvorrentTheme.textPrimary)

                                Text(updateSubtitle)
                                    .font(.system(size: 12))
                                    .foregroundColor(SvorrentTheme.textSecondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer()

                            if updater.state.status == "available" {
                                SvorrentActionButton(
                                    title: updater.updateActionTitle(),
                                    systemImage: "arrow.down.circle",
                                    primary: true
                                ) {
                                    updater.openUpdate()
                                }
                            } else {
                                SvorrentActionButton(
                                    title: updater.state.status == "checking" ? "Checking…" : "Check for update",
                                    systemImage: "arrow.clockwise",
                                    disabled: updater.state.status == "checking"
                                ) {
                                    Task { await updater.checkForUpdates(silent: false) }
                                }
                            }
                        }

                        Rectangle().fill(SvorrentTheme.border).frame(height: 1)

                        // SideStore / AltStore 1-tap auto-updating Source setup
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Automatic updates via SideStore / AltStore")
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                            Text("Add the Svorrent Source once in SideStore or AltStore to get automatic updates on every new main build without AirDropping.")
                                .font(.system(size: 11.5))
                                .foregroundColor(SvorrentTheme.textSecondary)

                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    SvorrentActionButton(title: "Add to SideStore", systemImage: "plus.circle") {
                                        if !updater.openAddSource(via: .sideStore) {
                                            UIPasteboard.general.string = updater.state.sourceFeedUrl
                                            onToast("SideStore not detected — Source URL copied")
                                        }
                                    }
                                    SvorrentActionButton(title: "Add to AltStore", systemImage: "plus.circle") {
                                        if !updater.openAddSource(via: .altStore) {
                                            UIPasteboard.general.string = updater.state.sourceFeedUrl
                                            onToast("AltStore not detected — Source URL copied")
                                        }
                                    }
                                    SvorrentActionButton(title: "Copy Source URL", systemImage: "doc.on.doc") {
                                        UIPasteboard.general.string = updater.state.sourceFeedUrl
                                        onToast("Source URL copied")
                                    }
                                    SvorrentActionButton(title: "Download IPA", systemImage: "safari") {
                                        updater.openUpdate(via: .browser)
                                    }
                                }
                            }
                        }
                    }
                    .padding(14)
                    .background(SvorrentTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                    .cornerRadius(6)
                }
            }
            .padding(.horizontal, isWide ? 24 : 14)
            .padding(.vertical, 16)
            .frame(maxWidth: 1180, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(SvorrentTheme.bgDark)
        .onAppear {
            refreshInterfaces()
            Task { await updater.checkForUpdatesIfStale() }
        }
    }

    private var updateSubtitle: String {
        switch updater.state.status {
        case "available":
            return "New build \(updater.state.latestSha) available · \(updater.state.latestMessage)"
        case "checking":
            return "Checking GitHub ios-main build manifest…"
        case "error":
            return "Update check failed · \(updater.state.latestMessage)"
        default:
            if let dt = updater.state.lastCheckedAt {
                let fmt = DateFormatter()
                fmt.timeStyle = .short
                return "Up to date · Checked \(fmt.string(from: dt))"
            }
            return "Up to date"
        }
    }

    private func kpiCard(title: String, value: String, sub: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.system(size: 11))
                .foregroundColor(SvorrentTheme.textMuted)
            Text(value)
                .font(.system(size: 17, weight: .semibold, design: .monospaced))
                .foregroundColor(SvorrentTheme.textPrimary)
                .lineLimit(1)
            Text(sub)
                .font(.system(size: 11))
                .foregroundColor(SvorrentTheme.textSecondary)
                .lineLimit(1)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SvorrentTheme.surface)
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
        .cornerRadius(6)
    }

    private func refreshInterfaces() {
        var list = [NetworkInterfaceInfo]()
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else {
            interfaces = []
            return
        }
        defer { freeifaddrs(ifaddr) }

        var ptr: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = ptr {
            let flags = Int32(cur.pointee.ifa_flags)
            let up = (flags & IFF_UP) != 0 && (flags & IFF_RUNNING) != 0 && (flags & IFF_LOOPBACK) == 0
            if up, let sa = cur.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) {
                let name = String(cString: cur.pointee.ifa_name)
                var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &hostBuf, socklen_t(hostBuf.count), nil, 0, NI_NUMERICHOST) == 0 {
                    let ip = String(cString: hostBuf)
                    if !ip.hasPrefix("169.254.") {
                        let (display, kind): (String, String)
                        if name == "en0" { (display, kind) = ("Wi-Fi", "Wi-Fi") }
                        else if name.hasPrefix("pdp_ip") { (display, kind) = ("Cellular Data", "Cellular") }
                        else if name.hasPrefix("utun") || name.hasPrefix("ipsec") { (display, kind) = ("VPN Tunnel", "VPN") }
                        else if name.hasPrefix("bridge") { (display, kind) = ("Personal Hotspot", "Hotspot") }
                        else { (display, kind) = ("Adapter \(name)", "Ethernet") }
                        list.append(NetworkInterfaceInfo(name: name, displayName: display, kind: kind, ipv4: ip))
                    }
                }
            }
            ptr = cur.pointee.ifa_next
        }
        interfaces = list.sorted { a, b in
            if a.name == "en0" { return true }
            if b.name == "en0" { return false }
            return a.name < b.name
        }
    }
}
