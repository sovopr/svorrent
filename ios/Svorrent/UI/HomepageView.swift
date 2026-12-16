import SwiftUI

struct HomepageView: View {
    let onSelectCard: (MediaPosterCard) -> Void

    @State private var selectedCategory = "movie"
    @State private var cards: [MediaPosterCard] = []
    @State private var loading = false

    private let columns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10)
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("Homepage")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundColor(SvorrentTheme.textPrimary)

                HStack(spacing: 8) {
                    categoryButton("Movies", id: "movie")
                    categoryButton("TV Shows", id: "tv")
                    categoryButton("Anime", id: "anime")
                }

                if loading && cards.isEmpty {
                    ProgressView()
                        .tint(SvorrentTheme.textSecondary)
                        .frame(maxWidth: .infinity, minHeight: 200)
                } else if cards.isEmpty {
                    Text("No trending titles loaded yet. Pull to refresh.")
                        .font(.system(size: 12.5))
                        .foregroundColor(SvorrentTheme.textMuted)
                        .padding(.top, 24)
                } else {
                    LazyVGrid(columns: columns, spacing: 12) {
                        ForEach(cards) { card in
                            Button {
                                onSelectCard(card)
                            } label: {
                                VStack(alignment: .leading, spacing: 5) {
                                    AsyncImage(url: URL(string: card.posterUrl)) { phase in
                                        switch phase {
                                        case .success(let image):
                                            image
                                                .resizable()
                                                .aspectRatio(2.0 / 3.0, contentMode: .fill)
                                                .clipped()
                                        default:
                                            Rectangle()
                                                .fill(SvorrentTheme.surface2)
                                                .aspectRatio(2.0 / 3.0, contentMode: .fit)
                                                .overlay(
                                                    Image(systemName: "film")
                                                        .foregroundColor(SvorrentTheme.textMuted)
                                                )
                                        }
                                    }
                                    .cornerRadius(6)
                                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))

                                    Text(card.title)
                                        .font(.system(size: 11.5, weight: .medium))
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
                }
            }
            .padding(14)
        }
        .background(SvorrentTheme.bgDark)
        .refreshable {
            await loadCards()
        }
        .task(id: selectedCategory) {
            await loadCards()
        }
    }

    private func categoryButton(_ label: String, id: String) -> some View {
        let active = selectedCategory == id
        return Button(label) { selectedCategory = id }
            .font(.system(size: 12, weight: active ? .semibold : .regular))
            .foregroundColor(active ? SvorrentTheme.textPrimary : SvorrentTheme.textSecondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(active ? SvorrentTheme.surface2 : SvorrentTheme.surface)
            .overlay(RoundedRectangle(cornerRadius: 5).stroke(active ? SvorrentTheme.borderStrong : SvorrentTheme.border, lineWidth: 1))
            .cornerRadius(5)
    }

    private func loadCards() async {
        loading = true
        let fetched = await SearchRepository.shared.fetchTrending(category: selectedCategory)
        await MainActor.run {
            cards = fetched
            loading = false
        }
    }
}
