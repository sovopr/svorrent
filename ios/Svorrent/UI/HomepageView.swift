import SwiftUI

struct HomepageView: View {
    @ObservedObject var mesh = MeshManager.shared
    @ObservedObject var history = DownloadHistoryStore.shared
    @Environment(\.horizontalSizeClass) private var sizeClass

    let onSelectCard: (MediaPosterCard) -> Void
    let onDownloadStarted: () -> Void
    let onToast: (String) -> Void

    @State private var selectedCategory = "movie"
    @State private var selectedWindow = "7D"
    @State private var resolutionFilter = "all"
    @State private var cards: [MediaPosterCard] = []
    @State private var releases: [TorrentSearchItem] = []
    @State private var loadingCards = false
    @State private var loadingReleases = false
    @State private var selectedItemForAction: TorrentSearchItem?

    private var isWide: Bool { sizeClass == .regular }
    private var cardWidth: CGFloat { isWide ? 142 : 122 }
    private var cardHeight: CGFloat { cardWidth * 1.5 }

    private var onlinePeers: [PairedDeviceInfo] {
        mesh.peers.filter { $0.online }
    }

    private var filteredReleases: [TorrentSearchItem] {
        if resolutionFilter == "all" { return releases }
        return releases.filter { $0.resolution == resolutionFilter }
    }

    private var windowLabel: String {
        switch selectedWindow {
        case "1D": return "Today"
        case "30D": return "This Month"
        default: return "This Week"
        }
    }

    private var categoryHeading: String {
        switch selectedCategory {
        case "tv": return "Trending TV Shows"
        case "anime": return "Trending Anime"
        default: return "Trending Movies"
        }
    }

    private var subtitleText: String {
        let noun = selectedCategory == "tv" ? "TV shows" : (selectedCategory == "anime" ? "anime" : "movies")
        return "Popular \(noun) and trending releases \(windowLabel.lowercased())"
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                // Header + segmented category & timeframe controls (matches Desktop DiscoverPage)
                headerSection

                // Section 1: Sleek horizontal Spotlight poster carousel (fixed compact Retina cards)
                spotlightSection

                // Section 2: Trending Releases table/list with quality filter chips & one-tap download / Send to Mac
                releasesSection
            }
            .padding(.horizontal, isWide ? 24 : 14)
            .padding(.vertical, 16)
            .frame(maxWidth: 1180, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(SvorrentTheme.bgDark)
        .refreshable {
            await loadAll()
        }
        .task(id: "\(selectedCategory)|\(selectedWindow)") {
            await loadAll()
        }
        .confirmationDialog(
            selectedItemForAction?.title ?? "Download torrent",
            isPresented: Binding(get: { selectedItemForAction != nil }, set: { if !$0 { selectedItemForAction = nil } }),
            titleVisibility: .visible
        ) {
            if let item = selectedItemForAction {
                Button("Download on this device") {
                    SwiftTorrentEngine.shared.addMagnet(item.magnet, preferredTitle: item.title)
                    onToast("Download started")
                    onDownloadStarted()
                }
                ForEach(onlinePeers) { peer in
                    Button("Send to \(peer.deviceName)") {
                        Task {
                            do {
                                try await mesh.sendRemoteDownload(targetDeviceId: peer.deviceId, magnet: item.magnet, title: item.title)
                                onToast("Queued on \(peer.deviceName)")
                            } catch {
                                onToast(error.localizedDescription)
                            }
                        }
                    }
                }
                Button("Copy magnet link") {
                    UIPasteboard.general.string = item.magnet
                    onToast("Magnet copied")
                }
                Button("Cancel", role: .cancel) {}
            }
        }
    }

    // MARK: - Header & Controls
    @ViewBuilder
    private var headerSection: some View {
        if isWide {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Homepage")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundColor(SvorrentTheme.textPrimary)
                    Text(subtitleText)
                        .font(.system(size: 12.5))
                        .foregroundColor(SvorrentTheme.textSecondary)
                }
                Spacer()
                controlsCluster
            }
        } else {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Homepage")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        Text(subtitleText)
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)
                    }
                    Spacer()
                    refreshButton
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        categorySegmented
                        windowSegmented
                    }
                }
            }
        }
    }

    private var controlsCluster: some View {
        HStack(spacing: 8) {
            categorySegmented
            windowSegmented
            refreshButton
        }
    }

    private var categorySegmented: some View {
        HStack(spacing: 2) {
            segmentButton("Movies", active: selectedCategory == "movie") { selectedCategory = "movie" }
            segmentButton("TV", active: selectedCategory == "tv") { selectedCategory = "tv" }
            segmentButton("Anime", active: selectedCategory == "anime") { selectedCategory = "anime" }
        }
        .padding(2)
        .background(SvorrentTheme.surface)
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
        .cornerRadius(6)
    }

    private var windowSegmented: some View {
        HStack(spacing: 2) {
            segmentButton("Day", active: selectedWindow == "1D") { selectedWindow = "1D" }
            segmentButton("Week", active: selectedWindow == "7D") { selectedWindow = "7D" }
            segmentButton("Month", active: selectedWindow == "30D") { selectedWindow = "30D" }
        }
        .padding(2)
        .background(SvorrentTheme.surface)
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
        .cornerRadius(6)
    }

    private var refreshButton: some View {
        Button {
            Task { await loadAll() }
        } label: {
            Image(systemName: "arrow.clockwise")
                .font(.system(size: 13, weight: .medium))
                .foregroundColor(SvorrentTheme.textSecondary)
                .frame(width: 32, height: 32)
                .background(SvorrentTheme.surface)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                .cornerRadius(6)
        }
        .buttonStyle(.plain)
        .disabled(loadingCards && loadingReleases)
    }

    private func segmentButton(_ label: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 12, weight: active ? .semibold : .regular))
                .foregroundColor(active ? SvorrentTheme.textPrimary : SvorrentTheme.textSecondary)
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(active ? SvorrentTheme.surface2 : Color.clear)
                .cornerRadius(4)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Section 1: Spotlight Poster Rail
    private var spotlightSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("\(categoryHeading) · \(windowLabel)")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundColor(SvorrentTheme.textPrimary)
                Spacer()
                if !cards.isEmpty {
                    Text("Tap a poster to find releases")
                        .font(.system(size: 11.5))
                        .foregroundColor(SvorrentTheme.textMuted)
                }
            }

            if loadingCards && cards.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 12) {
                        ForEach(0..<8, id: \.self) { _ in
                            VStack(alignment: .leading, spacing: 6) {
                                RoundedRectangle(cornerRadius: 7)
                                    .fill(SvorrentTheme.surface)
                                    .frame(width: cardWidth, height: cardHeight)
                                    .overlay(RoundedRectangle(cornerRadius: 7).stroke(SvorrentTheme.border, lineWidth: 1))
                                RoundedRectangle(cornerRadius: 3)
                                    .fill(SvorrentTheme.surface2)
                                    .frame(width: cardWidth * 0.78, height: 11)
                                RoundedRectangle(cornerRadius: 3)
                                    .fill(SvorrentTheme.surface)
                                    .frame(width: cardWidth * 0.45, height: 9)
                            }
                        }
                    }
                }
            } else if cards.isEmpty {
                Text("No spotlight titles available right now. Pull to refresh.")
                    .font(.system(size: 12))
                    .foregroundColor(SvorrentTheme.textMuted)
                    .padding(.vertical, 12)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 12) {
                        ForEach(cards) { card in
                            spotlightCard(card)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
    }

    private func spotlightCard(_ card: MediaPosterCard) -> some View {
        Button {
            onSelectCard(card)
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                ZStack(alignment: .bottomLeading) {
                    AsyncImage(url: URL(string: card.posterUrl)) { phase in
                        switch phase {
                        case .success(let image):
                            image
                                .resizable()
                                .scaledToFill()
                        default:
                            Rectangle()
                                .fill(SvorrentTheme.surface2)
                                .overlay(
                                    Image(systemName: "film")
                                        .font(.system(size: 20))
                                        .foregroundColor(SvorrentTheme.textMuted)
                                )
                        }
                    }
                    .frame(width: cardWidth, height: cardHeight)
                    .clipped()

                    LinearGradient(
                        colors: [Color.clear, Color.black.opacity(0.65)],
                        startPoint: .center,
                        endPoint: .bottom
                    )
                    .frame(width: cardWidth, height: 54)

                    HStack(spacing: 4) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 9.5, weight: .semibold))
                        Text("Find torrents")
                            .font(.system(size: 10, weight: .medium))
                    }
                    .foregroundColor(SvorrentTheme.textPrimary.opacity(0.92))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 4)
                    .background(Color.black.opacity(0.55))
                    .cornerRadius(4)
                    .padding(6)
                }
                .frame(width: cardWidth, height: cardHeight)
                .clipShape(RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).stroke(SvorrentTheme.border, lineWidth: 1))

                Text(card.title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundColor(SvorrentTheme.textPrimary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .frame(width: cardWidth, alignment: .leading)

                let meta = [card.year, card.subtitle].filter { !$0.isEmpty }.joined(separator: " · ")
                if !meta.isEmpty {
                    Text(meta)
                        .font(.system(size: 10.5))
                        .foregroundColor(SvorrentTheme.textMuted)
                        .lineLimit(1)
                        .frame(width: cardWidth, alignment: .leading)
                }
            }
            .frame(width: cardWidth)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Section 2: Trending Releases Table / List
    private var releasesSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("Trending releases")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundColor(SvorrentTheme.textPrimary)
                if !filteredReleases.isEmpty {
                    SvorrentChip(text: "\(filteredReleases.count)")
                }
                Spacer()
                if loadingReleases {
                    ProgressView()
                        .scaleEffect(0.75)
                        .tint(SvorrentTheme.textSecondary)
                }
            }

            // Quality filter pills
            if !releases.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(["all", "4K", "1080p", "720p"], id: \.self) { res in
                            let active = resolutionFilter == res
                            let count = res == "all" ? releases.count : releases.filter { $0.resolution == res }.count
                            if res == "all" || count > 0 || active {
                                Button {
                                    resolutionFilter = res
                                } label: {
                                    Text(res == "all" ? "All" : "\(res) \(count)")
                                        .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                                        .foregroundColor(active ? SvorrentTheme.textPrimary : SvorrentTheme.textSecondary)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(active ? SvorrentTheme.surface2 : SvorrentTheme.surface)
                                        .overlay(RoundedRectangle(cornerRadius: 4).stroke(active ? SvorrentTheme.borderStrong : SvorrentTheme.border, lineWidth: 1))
                                        .cornerRadius(4)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }

            if loadingReleases && releases.isEmpty {
                VStack(spacing: 8) {
                    ForEach(0..<5, id: \.self) { _ in
                        RoundedRectangle(cornerRadius: 6)
                            .fill(SvorrentTheme.surface)
                            .frame(height: 54)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                    }
                }
            } else if filteredReleases.isEmpty {
                Text("No matching trending releases right now.")
                    .font(.system(size: 12))
                    .foregroundColor(SvorrentTheme.textMuted)
                    .padding(.vertical, 12)
            } else if isWide {
                // Sleek Desktop-style table layout on iPad
                VStack(spacing: 0) {
                    HStack(spacing: 12) {
                        Text("Name")
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text("Size")
                            .frame(width: 78, alignment: .trailing)
                        Text("Seeds")
                            .frame(width: 58, alignment: .trailing)
                        Text("Source")
                            .frame(width: 96, alignment: .leading)
                        Spacer().frame(width: 94)
                    }
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(SvorrentTheme.textMuted)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(SvorrentTheme.surface)

                    ForEach(Array(filteredReleases.enumerated()), id: \.element.id) { idx, item in
                        Rectangle().fill(SvorrentTheme.border).frame(height: 1)
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(item.title)
                                    .font(.system(size: 12.5, weight: .medium))
                                    .foregroundColor(SvorrentTheme.textPrimary)
                                    .lineLimit(1)
                                HStack(spacing: 5) {
                                    let wasDownloaded = history.isDownloaded(infoHash: item.infoHash, title: item.title)
                                    if wasDownloaded {
                                        SvorrentChip(text: "Downloaded")
                                    }
                                    ForEach(item.tags, id: \.self) { tag in
                                        SvorrentChip(text: tag)
                                    }
                                    if !item.ageText.isEmpty {
                                        Text(item.ageText)
                                            .font(.system(size: 10.5))
                                            .foregroundColor(SvorrentTheme.textMuted)
                                    }
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)

                            Text(SvorrentFormatters.bytes(item.sizeBytes))
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundColor(SvorrentTheme.textSecondary)
                                .frame(width: 78, alignment: .trailing)

                            Text("\(item.seeds)")
                                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                                .foregroundColor(SvorrentTheme.textPrimary)
                                .frame(width: 58, alignment: .trailing)

                            Text(item.source)
                                .font(.system(size: 11))
                                .foregroundColor(SvorrentTheme.textMuted)
                                .lineLimit(1)
                                .frame(width: 96, alignment: .leading)

                            let wasDownloaded = history.isDownloaded(infoHash: item.infoHash, title: item.title)
                            SvorrentActionButton(
                                title: wasDownloaded ? "Again" : "Download",
                                systemImage: "arrow.down.circle",
                                primary: false
                            ) {
                                selectedItemForAction = item
                            }
                            .frame(width: 94, alignment: .trailing)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(idx % 2 == 0 ? SvorrentTheme.bgDark : SvorrentTheme.surface.opacity(0.45))
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).stroke(SvorrentTheme.border, lineWidth: 1))
            } else {
                // Clean compact stacked rows on iPhone
                LazyVStack(spacing: 8) {
                    ForEach(filteredReleases) { item in
                        VStack(alignment: .leading, spacing: 7) {
                            Text(item.title)
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                                .lineLimit(2)

                            let wasDownloaded = history.isDownloaded(infoHash: item.infoHash, title: item.title)
                            HStack(spacing: 6) {
                                if wasDownloaded { SvorrentChip(text: "Downloaded") }
                                ForEach(item.tags, id: \.self) { tag in SvorrentChip(text: tag) }
                                Text(SvorrentFormatters.bytes(item.sizeBytes))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(SvorrentTheme.textMuted)
                                Text("\(item.seeds) seeds")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(SvorrentTheme.textSecondary)
                                Spacer()
                            }

                            HStack {
                                Text([item.source, item.ageText].filter { !$0.isEmpty }.joined(separator: " · "))
                                    .font(.system(size: 10.5))
                                    .foregroundColor(SvorrentTheme.textMuted)
                                Spacer()
                                SvorrentActionButton(title: wasDownloaded ? "Download again" : "Download", systemImage: "arrow.down.circle", primary: !wasDownloaded) {
                                    selectedItemForAction = item
                                }
                            }
                        }
                        .padding(11)
                        .background(SvorrentTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                        .cornerRadius(6)
                    }
                }
            }
        }
    }

    private func loadAll() async {
        loadingCards = true
        loadingReleases = true
        resolutionFilter = "all"
        let cat = selectedCategory
        let win = selectedWindow

        async let fetchedCards = SearchRepository.shared.fetchTrending(category: cat)
        async let fetchedReleases = SearchRepository.shared.fetchTrendingReleases(category: cat, window: win)

        let c = await fetchedCards
        await MainActor.run {
            if selectedCategory == cat {
                cards = c
                loadingCards = false
            }
        }

        let r = await fetchedReleases
        await MainActor.run {
            if selectedCategory == cat && selectedWindow == win {
                releases = r
                loadingReleases = false
            }
        }
    }
}
