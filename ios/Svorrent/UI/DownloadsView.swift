import SwiftUI
import UIKit

struct DownloadsView: View {
    @ObservedObject var engine = SwiftTorrentEngine.shared
    @ObservedObject var mesh = MeshManager.shared
    let onPlayStream: (StreamPlayRequest) -> Void
    let onToast: (String) -> Void

    @State private var showMagnetPrompt = false
    @State private var magnetInput = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Downloads")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        Text("Saved in Files -> On My iPhone -> Svorrent")
                            .font(.system(size: 11.5))
                            .foregroundColor(SvorrentTheme.textMuted)
                    }
                    Spacer()
                    SvorrentActionButton(title: "Add magnet", systemImage: "link") {
                        magnetInput = ""
                        showMagnetPrompt = true
                    }
                }

                // Active & completed BitTorrent tasks
                if !engine.torrents.isEmpty {
                    Text("Torrents (\(engine.torrents.count))")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(SvorrentTheme.textPrimary)

                    ForEach(engine.torrents) { t in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(t.name)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                                .lineLimit(2)

                            HStack(spacing: 8) {
                                Text("\(Int(t.progress * 100))%")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(SvorrentTheme.textPrimary)
                                if t.totalBytes > 0 {
                                    Text(SvorrentFormatters.bytes(t.totalBytes))
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundColor(SvorrentTheme.textSecondary)
                                }
                                Text("· \(t.status)")
                                    .font(.system(size: 11))
                                    .foregroundColor(SvorrentTheme.textMuted)
                                if t.downloadSpeed > 0 {
                                    Text("· \(SvorrentFormatters.speed(t.downloadSpeed))")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundColor(SvorrentTheme.textSecondary)
                                }
                                if t.peersConnected > 0 {
                                    Text("· \(t.peersConnected) peers")
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundColor(SvorrentTheme.textMuted)
                                }
                            }

                            if let err = t.error {
                                Text(err)
                                    .font(.system(size: 11.5))
                                    .foregroundColor(SvorrentTheme.textSecondary)
                            }

                            ProgressView(value: t.progress)
                                .tint(SvorrentTheme.textSecondary)

                            HStack(spacing: 8) {
                                if t.status != "completed" {
                                    SvorrentActionButton(title: t.status == "paused" ? "Resume" : "Pause", systemImage: t.status == "paused" ? "play" : "pause") {
                                        engine.togglePause(t.infoHash)
                                    }
                                }
                                if let path = t.primaryVideoPath, t.progress > 0.03 {
                                    SvorrentActionButton(title: "Play", systemImage: "play.fill", primary: true) {
                                        onPlayStream(StreamPlayRequest(url: path, title: t.name, startTimeSec: 0))
                                    }
                                }
                                Spacer()
                                Button("Delete") {
                                    engine.removeTorrent(t.infoHash, deleteFiles: true)
                                }
                                .font(.system(size: 12))
                                .foregroundColor(SvorrentTheme.textMuted)
                            }
                        }
                        .padding(12)
                        .background(SvorrentTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                        .cornerRadius(6)
                    }
                }

                // Local saved media files in Documents/Svorrent
                Text("Saved on iPhone (\(mesh.local.localItems.count))")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(SvorrentTheme.textPrimary)

                if mesh.local.localItems.isEmpty && engine.torrents.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "arrow.down.doc")
                            .font(.system(size: 24))
                            .foregroundColor(SvorrentTheme.textMuted)
                        Text("No local downloads yet")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        Text("Search for a movie to download directly on iPhone, or tap Save on a paired Mac/PC item in Devices.")
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                    .background(SvorrentTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                    .cornerRadius(6)
                } else {
                    ForEach(mesh.local.localItems) { item in
                        VStack(alignment: .leading, spacing: 7) {
                            Text(item.title)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                                .lineLimit(2)
                            HStack(spacing: 6) {
                                Text(SvorrentFormatters.bytes(item.size))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(SvorrentTheme.textMuted)
                                ForEach(item.tags, id: \.self) { t in SvorrentChip(text: t) }
                                Spacer()
                            }
                            HStack(spacing: 8) {
                                SvorrentActionButton(title: "Play", systemImage: "play.fill", primary: true) {
                                    let fileUrl = mesh.downloadsDirectory.appendingPathComponent(item.fileName)
                                    if FileManager.default.fileExists(atPath: fileUrl.path) {
                                        onPlayStream(StreamPlayRequest(url: fileUrl.path, title: item.title, startTimeSec: item.resumePositionSec))
                                    } else {
                                        onToast("File moved or deleted")
                                    }
                                }
                                Spacer()
                                Button("Delete") {
                                    let fileUrl = mesh.downloadsDirectory.appendingPathComponent(item.fileName)
                                    try? FileManager.default.removeItem(at: fileUrl)
                                    mesh.publishState()
                                    onToast("Removed \(item.fileName)")
                                }
                                .font(.system(size: 12))
                                .foregroundColor(SvorrentTheme.textMuted)
                            }
                        }
                        .padding(12)
                        .background(SvorrentTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                        .cornerRadius(6)
                    }
                }
            }
            .padding(14)
        }
        .background(SvorrentTheme.bgDark)
        .refreshable {
            mesh.publishState()
        }
        .alert("Add Magnet Link", isPresented: $showMagnetPrompt) {
            TextField("magnet:?xt=urn:btih:...", text: $magnetInput)
            Button("Paste & Add") {
                let raw = magnetInput.isEmpty ? (UIPasteboard.general.string ?? "") : magnetInput
                if raw.lowercased().hasPrefix("magnet:?") {
                    engine.addMagnet(raw)
                    onToast("Magnet queued")
                } else {
                    onToast("Invalid magnet link")
                }
            }
            Button("Cancel", role: .cancel) {}
        }
    }
}
