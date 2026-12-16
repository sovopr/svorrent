import SwiftUI

struct SearchView: View {
    @ObservedObject var mesh = MeshManager.shared
    @ObservedObject var history = DownloadHistoryStore.shared
    @Binding var externalQuery: String
    @Binding var externalCard: MediaPosterCard?
    @Binding var externalNonce: Int
    let onDownloadStarted: () -> Void
    let onToast: (String) -> Void

    @State private var queryText = ""
    @State private var posters: [MediaPosterCard] = []
    @State private var selectedPoster: MediaPosterCard?
    @State private var results: [TorrentSearchItem] = []
    @State private var resolutionFilter = "all"
    @State private var searching = false
    @State private var selectedItemForAction: TorrentSearchItem?

    private var filteredResults: [TorrentSearchItem] {
        if resolutionFilter == "all" { return results }
        return results.filter { $0.resolution == resolutionFilter }
    }

    private var onlinePeers: [PairedDeviceInfo] {
        mesh.peers.filter { $0.online }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Search input bar
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 13))
                        .foregroundColor(SvorrentTheme.textMuted)
                    TextField("Search movies, shows, anime, or magnet…", text: $queryText)
                        .font(.system(size: 13.5))
                        .foregroundColor(SvorrentTheme.textPrimary)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { runSearch() }
                    if !queryText.isEmpty {
                        Button {
                            queryText = ""
                            posters = []
                            selectedPoster = nil
                            results = []
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 13))
                                .foregroundColor(SvorrentTheme.textMuted)
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(SvorrentTheme.surface)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                .cornerRadius(6)

                SvorrentActionButton(title: "Search", primary: true) { runSearch() }
            }
            .padding(14)

            Rectangle().fill(SvorrentTheme.border).frame(height: 1)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if searching {
                        ProgressView()
                            .tint(SvorrentTheme.textSecondary)
                            .frame(maxWidth: .infinity, minHeight: 160)
                    } else if !posters.isEmpty && selectedPoster == nil {
                        HStack {
                            Text("Select a title")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundColor(SvorrentTheme.textPrimary)
                            Spacer()
                            Button("Show all releases") {
                                Task { await fetchTorrents(for: queryText, card: nil) }
                            }
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)
                        }

                        let cols = [GridItem(.adaptive(minimum: 124, maximum: 152), spacing: 12)]
                        LazyVGrid(columns: cols, spacing: 14) {
                            ForEach(posters) { card in
                                Button {
                                    Task { await fetchTorrents(for: card.searchQuery, card: card) }
                                } label: {
                                    VStack(alignment: .leading, spacing: 6) {
                                        AsyncImage(url: URL(string: card.posterUrl)) { phase in
                                            switch phase {
                                            case .success(let img):
                                                img.resizable().aspectRatio(2.0 / 3.0, contentMode: .fill).clipped()
                                            default:
                                                Rectangle().fill(SvorrentTheme.surface2).aspectRatio(2.0 / 3.0, contentMode: .fit)
                                                    .overlay(Image(systemName: "film").foregroundColor(SvorrentTheme.textMuted))
                                            }
                                        }
                                        .clipShape(RoundedRectangle(cornerRadius: 7))
                                        .overlay(RoundedRectangle(cornerRadius: 7).stroke(SvorrentTheme.border, lineWidth: 1))

                                        Text(card.title)
                                            .font(.system(size: 12, weight: .medium))
                                            .foregroundColor(SvorrentTheme.textPrimary)
                                            .lineLimit(2)
                                            .multilineTextAlignment(.leading)

                                        if !card.year.isEmpty {
                                            Text(card.year)
                                                .font(.system(size: 10.5, design: .monospaced))
                                                .foregroundColor(SvorrentTheme.textMuted)
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    } else {
                        if let card = selectedPoster {
                            HStack(spacing: 10) {
                                if !posters.isEmpty {
                                    Button {
                                        selectedPoster = nil
                                        results = []
                                    } label: {
                                        Image(systemName: "chevron.left")
                                            .foregroundColor(SvorrentTheme.textPrimary)
                                            .padding(6)
                                            .background(SvorrentTheme.surface2)
                                            .cornerRadius(5)
                                    }
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(card.title)
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundColor(SvorrentTheme.textPrimary)
                                    Text("\(card.year.isEmpty ? "" : "\(card.year) · ")\(results.count) releases")
                                        .font(.system(size: 11.5))
                                        .foregroundColor(SvorrentTheme.textMuted)
                                }
                                Spacer()
                            }
                        }

                        if !results.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(["all", "4K", "1080p", "720p"], id: \.self) { res in
                                        let active = resolutionFilter == res
                                        Button(res == "all" ? "All" : res) { resolutionFilter = res }
                                            .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                                            .foregroundColor(active ? SvorrentTheme.textPrimary : SvorrentTheme.textSecondary)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 5)
                                            .background(active ? SvorrentTheme.surface2 : SvorrentTheme.surface)
                                            .overlay(RoundedRectangle(cornerRadius: 4).stroke(active ? SvorrentTheme.borderStrong : SvorrentTheme.border, lineWidth: 1))
                                            .cornerRadius(4)
                                    }
                                }
                            }

                            ForEach(filteredResults) { item in
                                VStack(alignment: .leading, spacing: 7) {
                                    Text(item.title)
                                        .font(.system(size: 12.5, weight: .medium))
                                        .foregroundColor(SvorrentTheme.textPrimary)
                                        .lineLimit(2)

                                    HStack(spacing: 6) {
                                        Text(SvorrentFormatters.bytes(item.sizeBytes))
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundColor(SvorrentTheme.textSecondary)
                                        Text("· \(item.seeds) seeds")
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundColor(SvorrentTheme.textPrimary)
                                        Text("· \(item.source)")
                                            .font(.system(size: 11))
                                            .foregroundColor(SvorrentTheme.textMuted)
                                            .lineLimit(1)
                                        Spacer()
                                    }

                                    let wasDownloaded = history.isDownloaded(infoHash: item.infoHash, title: item.title)
                                    HStack(spacing: 6) {
                                        if wasDownloaded { SvorrentChip(text: "Downloaded") }
                                        ForEach(item.tags, id: \.self) { t in SvorrentChip(text: t) }
                                        Spacer()
                                        SvorrentActionButton(title: wasDownloaded ? "Download again" : "Download", systemImage: "arrow.down", primary: !wasDownloaded) {
                                            if onlinePeers.isEmpty {
                                                SwiftTorrentEngine.shared.addMagnet(item.magnet, preferredTitle: item.title)
                                                onToast("Download started")
                                                onDownloadStarted()
                                            } else {
                                                selectedItemForAction = item
                                            }
                                        }
                                    }
                                }
                                .padding(12)
                                .background(SvorrentTheme.surface)
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                                .cornerRadius(6)
                            }
                        } else if !queryText.isEmpty && !searching {
                            Text("No healthy seeded releases found for \"\(queryText)\".")
                                .font(.system(size: 12.5))
                                .foregroundColor(SvorrentTheme.textMuted)
                                .padding(.top, 20)
                        } else {
                            Text("Search any movie, TV show, or anime by title — or paste a magnet:? link.")
                                .font(.system(size: 12.5))
                                .foregroundColor(SvorrentTheme.textMuted)
                                .padding(.top, 20)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .frame(maxWidth: 1180, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
        .background(SvorrentTheme.bgDark)
        .onChange(of: externalNonce) { _ in
            guard !externalQuery.isEmpty else { return }
            queryText = externalQuery
            Task { await fetchTorrents(for: externalQuery, card: externalCard) }
        }
        .confirmationDialog("Download destination", isPresented: Binding(get: { selectedItemForAction != nil }, set: { if !$0 { selectedItemForAction = nil } })) {
            if let item = selectedItemForAction {
                Button("Download on this device") {
                    SwiftTorrentEngine.shared.addMagnet(item.magnet, preferredTitle: item.title)
                    onToast("Download started")
                    onDownloadStarted()
                    selectedItemForAction = nil
                }
                ForEach(onlinePeers) { peer in
                    Button("Send to \(peer.deviceName)") {
                        Task {
                            do {
                                try await mesh.sendRemoteDownload(targetDeviceId: peer.deviceId, magnet: item.magnet, title: item.title)
                                onToast("Sent download to \(peer.deviceName)")
                            } catch {
                                onToast(error.localizedDescription)
                            }
                        }
                        selectedItemForAction = nil
                    }
                }
                Button("Cancel", role: .cancel) { selectedItemForAction = nil }
            }
        }
    }

    private func runSearch() {
        let q = queryText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }
        if q.lowercased().hasPrefix("magnet:?") {
            SwiftTorrentEngine.shared.addMagnet(q)
            onToast("Magnet added to Downloads")
            onDownloadStarted()
            return
        }
        resolutionFilter = "all"
        selectedPoster = nil
        results = []
        Task {
            await MainActor.run { searching = true }
            let posterHits = await SearchRepository.shared.searchPosters(query: q)
            if !posterHits.isEmpty {
                await MainActor.run {
                    posters = posterHits
                    searching = false
                }
            } else {
                await fetchTorrents(for: q, card: nil)
            }
        }
    }

    private func fetchTorrents(for query: String, card: MediaPosterCard?) async {
        await MainActor.run {
            selectedPoster = card
            resolutionFilter = "all"
            searching = true
        }
        let hits = await SearchRepository.shared.searchTorrents(query: query)
        await MainActor.run {
            results = hits
            searching = false
        }
    }
}
