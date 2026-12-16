import SwiftUI

@main
struct SvorrentApp: App {
    init() {
        MeshManager.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            SvorrentRootView()
                .preferredColorScheme(.dark)
        }
    }
}

struct SvorrentRootView: View {
    @ObservedObject var mesh = MeshManager.shared
    @ObservedObject var engine = SwiftTorrentEngine.shared
    @ObservedObject var updater = IosAutoUpdater.shared
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase

    @State private var currentTab = "homepage"
    @State private var externalSearchQuery = ""
    @State private var externalSearchCard: MediaPosterCard?
    @State private var externalSearchNonce = 0
    @State private var activePlayerRequest: StreamPlayRequest?
    @State private var toastText: String?

    var body: some View {
        ZStack(alignment: .bottom) {
            VStack(spacing: 0) {
                // Svorrent top header + navigation bar (single sleek desktop-style bar on iPad, compact 2-row on iPhone)
                VStack(spacing: 0) {
                    if sizeClass == .regular {
                        HStack(spacing: 18) {
                            brandButton
                            HStack(spacing: 6) {
                                navTab("Homepage", id: "homepage", badge: nil)
                                navTab("Search", id: "search", badge: nil)
                                navTab("Downloads", id: "downloads", badge: engine.torrents.isEmpty ? nil : engine.torrents.count)
                                let onlineCount = mesh.peers.filter { $0.online }.count
                                navTab("Devices", id: "devices", badge: onlineCount > 0 ? onlineCount : nil)
                                navTab("Networks", id: "networks", badge: nil)
                            }
                            Spacer()
                            if mesh.local.cloudRelayConnected {
                                SvorrentChip(text: "Cloud E2EE")
                            }
                        }
                        .padding(.leading, 24)
                        .padding(.trailing, 28)
                        .padding(.top, 8)
                    } else {
                        HStack(spacing: 8) {
                            brandButton
                            Spacer()
                            if mesh.local.cloudRelayConnected {
                                SvorrentChip(text: "Cloud E2EE")
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.top, 8)
                        .padding(.bottom, 6)

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 4) {
                                navTab("Homepage", id: "homepage", badge: nil)
                                navTab("Search", id: "search", badge: nil)
                                navTab("Downloads", id: "downloads", badge: engine.torrents.isEmpty ? nil : engine.torrents.count)
                                let onlineCount = mesh.peers.filter { $0.online }.count
                                navTab("Devices", id: "devices", badge: onlineCount > 0 ? onlineCount : nil)
                                navTab("Networks", id: "networks", badge: nil)
                            }
                            .padding(.horizontal, 12)
                        }
                    }
                    Rectangle().fill(SvorrentTheme.border).frame(height: 1)

                    // Global in-app Update Available banner (mirrors Desktop & Android)
                    if updater.state.status == "available" && !updater.state.dismissed {
                        HStack(spacing: 10) {
                            Image(systemName: "arrow.down.circle")
                                .font(.system(size: 14, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("Update available (\(updater.state.latestSha))")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundColor(SvorrentTheme.textPrimary)
                                Text(updater.state.latestMessage)
                                    .font(.system(size: 11))
                                    .foregroundColor(SvorrentTheme.textSecondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            SvorrentActionButton(title: updater.updateActionTitle(), primary: true) {
                                updater.openUpdate()
                            }
                            Button {
                                updater.dismissBanner()
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundColor(SvorrentTheme.textMuted)
                                    .frame(width: 26, height: 26)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, sizeClass == .regular ? 24 : 14)
                        .padding(.vertical, 8)
                        .background(SvorrentTheme.surface)
                        Rectangle().fill(SvorrentTheme.border).frame(height: 1)
                    }
                }
                .background(SvorrentTheme.bgDark)

                // Active screen
                Group {
                    switch currentTab {
                    case "homepage":
                        HomepageView(
                            onSelectCard: { card in
                                externalSearchQuery = card.searchQuery
                                externalSearchCard = card
                                externalSearchNonce += 1
                                currentTab = "search"
                            },
                            onDownloadStarted: { currentTab = "downloads" },
                            onToast: showToast
                        )
                    case "search":
                        SearchView(
                            externalQuery: $externalSearchQuery,
                            externalCard: $externalSearchCard,
                            externalNonce: $externalSearchNonce,
                            onDownloadStarted: { currentTab = "downloads" },
                            onToast: showToast
                        )
                    case "downloads":
                        DownloadsView(
                            onPlayStream: { activePlayerRequest = $0 },
                            onToast: showToast
                        )
                    case "devices":
                        DevicesView(
                            onPlayStream: { activePlayerRequest = $0 },
                            onToast: showToast
                        )
                    default:
                        NetworksView(onToast: showToast)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(SvorrentTheme.bgDark.ignoresSafeArea())

            if let msg = toastText {
                Text(msg)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundColor(SvorrentTheme.textPrimary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(SvorrentTheme.surface2)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                    .cornerRadius(6)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
                    .transition(.opacity)
            }
        }
        .onOpenURL { url in
            let str = url.absoluteString
            if str.lowercased().hasPrefix("magnet:?") {
                engine.addMagnet(str)
                currentTab = "downloads"
                showToast("Added magnet to Downloads")
            } else if str.lowercased().hasPrefix("svorrent://pair?") {
                currentTab = "devices"
                Task {
                    do {
                        let paired = try await mesh.pairWithCode(str)
                        showToast("Linked \(paired.deviceName)")
                    } catch {
                        showToast(error.localizedDescription)
                    }
                }
            }
        }
        .onChange(of: mesh.pendingRemotePlay?.id) { _ in
            guard let evt = mesh.pendingRemotePlay else { return }
            mesh.pendingRemotePlay = nil
            if !PlayerLauncher.openPreferred(streamUrl: evt.streamUrl, title: evt.title) {
                activePlayerRequest = StreamPlayRequest(url: evt.streamUrl, title: evt.title, startTimeSec: evt.startTimeSec)
            }
        }
        .sheet(item: $activePlayerRequest) { req in
            BuiltInVideoPlayerSheet(urlString: req.url, startTimeSec: req.startTimeSec)
                .ignoresSafeArea()
        }
        .task {
            await updater.checkForUpdatesIfStale()
        }
        .onChange(of: scenePhase) { phase in
            if phase == .active {
                Task { await updater.checkForUpdatesIfStale() }
            }
        }
    }

    private var brandButton: some View {
        Button {
            currentTab = "homepage"
        } label: {
            HStack(spacing: 8) {
                SvorrentLogoMark(size: 22)
                Text("svorrent")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundColor(SvorrentTheme.textPrimary)
            }
        }
        .buttonStyle(.plain)
    }

    private func navTab(_ title: String, id: String, badge: Int?) -> some View {
        let selected = currentTab == id
        return Button {
            currentTab = id
        } label: {
            VStack(spacing: 6) {
                HStack(spacing: 5) {
                    Text(title)
                        .font(.system(size: 13, weight: selected ? .semibold : .regular))
                        .foregroundColor(selected ? SvorrentTheme.textPrimary : SvorrentTheme.textSecondary)
                    if let count = badge {
                        Text("\(count)")
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundColor(SvorrentTheme.textSecondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(SvorrentTheme.surface2)
                            .cornerRadius(3)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.top, 4)

                Rectangle()
                    .fill(selected ? SvorrentTheme.textPrimary : Color.clear)
                    .frame(height: 2)
            }
        }
        .buttonStyle(.plain)
    }

    private func showToast(_ message: String) {
        DispatchQueue.main.async {
            withAnimation { toastText = message }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.8) {
                if toastText == message {
                    withAnimation { toastText = nil }
                }
            }
        }
    }
}
