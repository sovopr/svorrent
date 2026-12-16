import SwiftUI
import UIKit

struct DevicesView: View {
    @ObservedObject var mesh = MeshManager.shared
    let onPlayStream: (StreamPlayRequest) -> Void
    let onToast: (String) -> Void

    @State private var selectedDeviceId = "all"
    @State private var selectedQuality = "auto"
    @State private var forceLocalServer = false
    @State private var busyKey: String?

    @State private var showQrScanner = false
    @State private var showLinkSheet = false
    @State private var linkTab = "show"
    @State private var pairSession: PairingSessionUI?
    @State private var pairCodeInput = ""
    @State private var pairingBusy = false
    @State private var scannerError: String?
    @State private var scannerLinkedName: String?

    @State private var showSettingsSheet = false
    @State private var castTarget: (String, MeshMediaItem)?
    @State private var playerChoiceStream: StreamPlayRequest?

    private var onlinePeers: [PairedDeviceInfo] {
        mesh.peers.filter { $0.online }
    }

    private var mediaRows: [(PairedDeviceInfo, MeshMediaItem)] {
        let targets = selectedDeviceId == "all" ? mesh.peers : mesh.peers.filter { $0.deviceId == selectedDeviceId }
        return targets.flatMap { peer in peer.items.map { (peer, $0) } }
    }

    var body: some View {
        ZStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    // Header
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Devices")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        Text("Stream in VLC or Infuse, or save media across your paired Mac, Windows, Android, and iOS devices.")
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                SvorrentActionButton(title: "Scan QR", systemImage: "camera", primary: true) {
                                    scannerError = nil
                                    scannerLinkedName = nil
                                    showQrScanner = true
                                }
                                SvorrentActionButton(title: "My QR / Code", systemImage: "qrcode") {
                                    pairSession = mesh.createPairingSession()
                                    linkTab = "show"
                                    pairCodeInput = ""
                                    showLinkSheet = true
                                }
                                SvorrentActionButton(title: "Remote", systemImage: "gearshape") {
                                    showSettingsSheet = true
                                }
                                SvorrentActionButton(title: mesh.isSyncing ? "Syncing…" : "Sync", systemImage: "arrow.clockwise") {
                                    Task {
                                        await mesh.syncAllPeers(silent: false)
                                        onToast("Devices synced")
                                    }
                                }
                            }
                        }
                        .padding(.top, 2)
                    }

                    // Local device strip
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Image(systemName: "iphone")
                                .font(.system(size: 13))
                                .foregroundColor(SvorrentTheme.textSecondary)
                            Text(mesh.local.deviceName)
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                                .lineLimit(1)
                            Spacer()
                            SvorrentChip(text: "\(mesh.local.localItems.count) local")
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                if let firstLan = mesh.local.lanAddresses.first {
                                    SvorrentChip(text: firstLan)
                                } else {
                                    SvorrentChip(text: "Mobile data")
                                }
                                if mesh.local.awdlReady {
                                    SvorrentChip(text: "AirDrop P2P ready")
                                }
                                if mesh.local.cloudRelayConnected {
                                    SvorrentChip(text: "Cloud E2EE ready")
                                } else if !mesh.local.publicUdpAddress.isEmpty {
                                    SvorrentChip(text: "P2P ready")
                                }
                                if !mesh.local.relayUrl.isEmpty {
                                    SvorrentChip(text: "Relay configured")
                                }
                            }
                        }
                    }
                    .padding(12)
                    .background(SvorrentTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                    .cornerRadius(6)

                    // Saved devices
                    Text("Saved devices (\(mesh.peers.count))")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(SvorrentTheme.textPrimary)

                    if mesh.peers.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "qrcode.viewfinder")
                                .font(.system(size: 26))
                                .foregroundColor(SvorrentTheme.textMuted)
                            Text("No paired devices yet")
                                .font(.system(size: 14, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                            Text("Tap Scan QR to point your camera at Svorrent on your Mac, Windows PC, or Android phone, or enter a pairing code manually.")
                                .font(.system(size: 12))
                                .foregroundColor(SvorrentTheme.textSecondary)
                                .multilineTextAlignment(.center)
                            HStack(spacing: 8) {
                                SvorrentActionButton(title: "Scan QR code", systemImage: "camera", primary: true) {
                                    scannerError = nil
                                    showQrScanner = true
                                }
                                SvorrentActionButton(title: "Enter code", systemImage: "keyboard") {
                                    pairSession = mesh.createPairingSession()
                                    linkTab = "enter"
                                    pairCodeInput = ""
                                    showLinkSheet = true
                                }
                            }
                            .padding(.top, 4)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(20)
                        .background(SvorrentTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                        .cornerRadius(6)
                    } else {
                        ForEach(mesh.peers) { peer in
                            let isSelected = selectedDeviceId == peer.deviceId
                            VStack(alignment: .leading, spacing: 6) {
                                HStack {
                                    HStack(spacing: 7) {
                                        Image(systemName: (peer.platform == "android" || peer.platform == "ios") ? "iphone" : "laptopcomputer")
                                            .font(.system(size: 13))
                                            .foregroundColor(SvorrentTheme.textSecondary)
                                        Text(peer.deviceName)
                                            .font(.system(size: 13.5, weight: .medium))
                                            .foregroundColor(SvorrentTheme.textPrimary)
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                    SvorrentChip(text: SvorrentFormatters.transport(peer.transport, online: peer.online))
                                }
                                HStack {
                                    let rttStr = (peer.online && peer.rttMs != nil) ? " · \(peer.rttMs!) ms" : ""
                                    Text("\(SvorrentFormatters.platform(peer.platform)) · \(peer.items.count) items\(rttStr)")
                                        .font(.system(size: 11.5))
                                        .foregroundColor(SvorrentTheme.textMuted)
                                    Spacer()
                                    HStack(spacing: 12) {
                                        Button("Sync") {
                                            Task { await mesh.syncPeer(peer.deviceId) }
                                        }
                                        .font(.system(size: 11.5))
                                        .foregroundColor(SvorrentTheme.textSecondary)

                                        Button("Unlink") {
                                            mesh.unpairDevice(peer.deviceId)
                                            if selectedDeviceId == peer.deviceId { selectedDeviceId = "all" }
                                        }
                                        .font(.system(size: 11.5))
                                        .foregroundColor(SvorrentTheme.textMuted)
                                    }
                                }
                            }
                            .padding(12)
                            .background(isSelected ? SvorrentTheme.surface2 : SvorrentTheme.surface)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(isSelected ? SvorrentTheme.borderStrong : SvorrentTheme.border, lineWidth: 1))
                            .cornerRadius(6)
                            .onTapGesture {
                                selectedDeviceId = isSelected ? "all" : peer.deviceId
                            }
                        }
                    }

                    // Active streams
                    if !mesh.activeStreams.isEmpty {
                        Text("Active streams (\(mesh.activeStreams.count))")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        ForEach(mesh.activeStreams) { s in
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(s.title)
                                        .font(.system(size: 12.5))
                                        .foregroundColor(SvorrentTheme.textPrimary)
                                        .lineLimit(1)
                                    let streamMetric = s.mode == "direct-lan" && s.bufferAheadBytes == 0
                                        ? "Direct zero-copy"
                                        : "\(SvorrentFormatters.bytes(s.bufferAheadBytes)) buffered"
                                    Text("\(s.deviceName) · \(s.transport.uppercased()) · \(s.preset) · \(streamMetric)")
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundColor(SvorrentTheme.textMuted)
                                }
                                Spacer()
                                Button("Open") {
                                    playerChoiceStream = StreamPlayRequest(url: s.localUrl, title: s.title, startTimeSec: 0)
                                }
                                .font(.system(size: 12, weight: .medium))
                                .foregroundColor(SvorrentTheme.accent)
                                .padding(.trailing, 8)
                                Button("Stop") {
                                    mesh.stopStream(s.sessionId)
                                }
                                .font(.system(size: 12))
                                .foregroundColor(SvorrentTheme.textSecondary)
                            }
                            .padding(12)
                            .background(SvorrentTheme.surface)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                            .cornerRadius(6)
                        }
                    }

                    // Active transfers
                    if !mesh.transfers.isEmpty {
                        Text("Device transfers (\(mesh.transfers.count))")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        ForEach(mesh.transfers) { tx in
                            VStack(alignment: .leading, spacing: 5) {
                                HStack {
                                    Text(tx.title)
                                        .font(.system(size: 12.5))
                                        .foregroundColor(SvorrentTheme.textPrimary)
                                        .lineLimit(1)
                                    Spacer()
                                    if tx.status == "downloading" {
                                        Button("Cancel") { mesh.cancelCopy(tx.transferId) }
                                            .font(.system(size: 11.5))
                                            .foregroundColor(SvorrentTheme.textSecondary)
                                    }
                                }
                                Text(tx.status == "downloading"
                                     ? "\(Int(tx.progress * 100))% · \(SvorrentFormatters.speed(tx.speedBytesPerSec)) · \(tx.transport.uppercased())"
                                     : "\(tx.status)\(tx.error.map { " · \($0)" } ?? "")")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(SvorrentTheme.textMuted)
                                if tx.status == "downloading" {
                                    ProgressView(value: tx.progress)
                                        .tint(SvorrentTheme.textSecondary)
                                }
                            }
                            .padding(12)
                            .background(SvorrentTheme.surface)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                            .cornerRadius(6)
                        }
                    }

                    // Available media on linked devices
                    if !mesh.peers.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                Text("Available media (\(mediaRows.count))")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundColor(SvorrentTheme.textPrimary)
                                Spacer()
                                Button {
                                    forceLocalServer.toggle()
                                    if forceLocalServer {
                                        onToast("Force local ON · Nearby server only, zero cloud fallback")
                                    } else {
                                        onToast("Force local OFF · Automatic nearby or remote")
                                    }
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "wifi")
                                            .font(.system(size: 10.5, weight: .medium))
                                        Text(forceLocalServer ? "Force local: On" : "Force local")
                                            .font(.system(size: 11.5, weight: forceLocalServer ? .semibold : .regular))
                                    }
                                    .foregroundColor(forceLocalServer ? SvorrentTheme.textPrimary : SvorrentTheme.textSecondary)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(forceLocalServer ? SvorrentTheme.surface2 : SvorrentTheme.surface)
                                    .overlay(RoundedRectangle(cornerRadius: 4).stroke(forceLocalServer ? SvorrentTheme.borderStrong : SvorrentTheme.border, lineWidth: 1))
                                    .cornerRadius(4)
                                }
                            }
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach([("auto", "Auto (Native nearby)"), ("original", "Original (Native)"), ("1080p", "1080p"), ("720p", "720p"), ("480p", "480p")], id: \.0) { id, label in
                                        let active = selectedQuality == id
                                        Button(label) { selectedQuality = id }
                                            .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                                            .foregroundColor(active ? SvorrentTheme.textPrimary : SvorrentTheme.textSecondary)
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 5)
                                            .background(active ? SvorrentTheme.surface2 : SvorrentTheme.surface)
                                            .overlay(RoundedRectangle(cornerRadius: 4).stroke(active ? SvorrentTheme.borderStrong : SvorrentTheme.border, lineWidth: 1))
                                            .cornerRadius(4)
                                    }
                                }
                            }
                        }

                        if mediaRows.isEmpty {
                            Text("No playable media found yet. Download a movie on a paired device and tap Sync.")
                                .font(.system(size: 12))
                                .foregroundColor(SvorrentTheme.textMuted)
                        } else {
                            ForEach(mediaRows, id: \.1.itemId) { peer, item in
                                let key = "s:\(peer.deviceId):\(item.itemId)"
                                let isBuffering = busyKey == key
                                VStack(alignment: .leading, spacing: 8) {
                                    Text(item.title)
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundColor(SvorrentTheme.textPrimary)
                                        .lineLimit(2)

                                    ScrollView(.horizontal, showsIndicators: false) {
                                        HStack(spacing: 6) {
                                            SvorrentChip(text: peer.deviceName)
                                            Text(SvorrentFormatters.bytes(item.size))
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundColor(SvorrentTheme.textMuted)
                                            ForEach(item.tags, id: \.self) { tag in SvorrentChip(text: tag) }
                                            if item.resumePositionSec > 10 {
                                                SvorrentChip(text: "Resume \(SvorrentFormatters.duration(item.resumePositionSec))")
                                            }
                                        }
                                    }

                                    if item.resumeProgress > 0.02 && item.resumeProgress < 0.93 {
                                        ProgressView(value: item.resumeProgress)
                                            .tint(SvorrentTheme.textSecondary)
                                    }

                                    HStack(spacing: 8) {
                                        SvorrentActionButton(title: isBuffering ? (forceLocalServer ? "Connecting local…" : "Buffering…") : (forceLocalServer ? "Stream local" : "Stream"), systemImage: "play.fill", primary: true, disabled: (!peer.online && !forceLocalServer) || isBuffering) {
                                            busyKey = key
                                            Task {
                                                do {
                                                    let stream = try await mesh.prepareStream(targetDeviceId: peer.deviceId, itemId: item.itemId, quality: selectedQuality, startTimeSec: item.resumePositionSec, forceLocal: forceLocalServer)
                                                    let req = StreamPlayRequest(url: stream.localUrl, title: stream.title, startTimeSec: item.resumePositionSec)
                                                    await MainActor.run {
                                                        let label = SvorrentFormatters.transport(stream.transport, online: true)
                                                        let qLabel = stream.preset == "original" ? "Original (Native)" : stream.preset
                                                        onToast("\(label) · \(qLabel)")
                                                        if PlayerLauncher.availableExternalPlayers().isEmpty {
                                                            onPlayStream(req)
                                                        } else {
                                                            playerChoiceStream = req
                                                        }
                                                    }
                                                } catch {
                                                    await MainActor.run {
                                                        onToast(error.localizedDescription)
                                                    }
                                                }
                                                await MainActor.run { busyKey = nil }
                                            }
                                        }
                                        SvorrentActionButton(title: "Save", systemImage: "arrow.down.circle", disabled: !peer.online) {
                                            do {
                                                _ = try mesh.startCopy(targetDeviceId: peer.deviceId, itemId: item.itemId)
                                                onToast("Saving to Files -> Svorrent")
                                            } catch {
                                                onToast(error.localizedDescription)
                                            }
                                        }
                                        if !onlinePeers.isEmpty {
                                            SvorrentActionButton(title: "Cast", systemImage: "airplayvideo", disabled: !peer.online) {
                                                castTarget = (peer.deviceId, item)
                                            }
                                        }
                                    }
                                }
                                .padding(12)
                                .background(SvorrentTheme.surface)
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                                .cornerRadius(6)
                            }
                        }
                    }
                }
                .padding(14)
            }
            .background(SvorrentTheme.bgDark)

            if showQrScanner {
                QrScannerOverlayView(
                    isLinking: pairingBusy,
                    linkedDeviceName: scannerLinkedName,
                    errorMessage: scannerError,
                    onClearError: { scannerError = nil },
                    onQrScanned: { raw in
                        guard !pairingBusy else { return }
                        scannerError = nil
                        scannerLinkedName = nil
                        pairingBusy = true
                        Task {
                            do {
                                let paired = try await mesh.pairWithCode(raw)
                                await MainActor.run {
                                    scannerLinkedName = paired.deviceName
                                    onToast("Linked \(paired.deviceName)")
                                }
                                try? await Task.sleep(nanoseconds: 650_000_000)
                                await MainActor.run {
                                    showQrScanner = false
                                    scannerLinkedName = nil
                                }
                            } catch {
                                await MainActor.run {
                                    scannerLinkedName = nil
                                    scannerError = error.localizedDescription
                                }
                            }
                            await MainActor.run { pairingBusy = false }
                        }
                    },
                    onSwitchToManual: {
                        scannerError = nil
                        scannerLinkedName = nil
                        showQrScanner = false
                        pairSession = mesh.createPairingSession()
                        linkTab = "enter"
                        pairCodeInput = ""
                        showLinkSheet = true
                    },
                    onDismiss: {
                        scannerError = nil
                        scannerLinkedName = nil
                        showQrScanner = false
                    }
                )
            }
        }
        .task {
            await mesh.syncAllPeers(silent: true)
        }
        .sheet(isPresented: $showLinkSheet) {
            LinkDeviceSheet(
                linkTab: $linkTab,
                pairSession: pairSession,
                pairCodeInput: $pairCodeInput,
                pairingBusy: $pairingBusy,
                onOpenCamera: {
                    showLinkSheet = false
                    scannerError = nil
                    showQrScanner = true
                },
                onCopy: { str in
                    UIPasteboard.general.string = str
                    onToast("Copied pairing code")
                },
                onConnect: {
                    guard !pairCodeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !pairingBusy else { return }
                    pairingBusy = true
                    Task {
                        do {
                            let paired = try await mesh.pairWithCode(pairCodeInput)
                            await MainActor.run {
                                onToast("Linked \(paired.deviceName)")
                                showLinkSheet = false
                            }
                        } catch {
                            onToast(error.localizedDescription)
                        }
                        await MainActor.run { pairingBusy = false }
                    }
                }
            )
            .preferredColorScheme(.dark)
        }
        .sheet(isPresented: $showSettingsSheet) {
            MeshSettingsSheet(local: mesh.local, onSave: { name, relay, ep in
                do {
                    try mesh.updateSettings(name: name, relayUrl: relay, remoteEndpoint: ep)
                    onToast("Device settings saved")
                    showSettingsSheet = false
                } catch {
                    onToast(error.localizedDescription)
                }
            }, onCopyRecovery: {
                UIPasteboard.general.string = mesh.exportRecoveryKey()
                onToast("Recovery key copied")
            }, onImportRecovery: { key in
                do {
                    try mesh.importRecoveryKey(key)
                    onToast("Mesh recovery key imported")
                } catch {
                    onToast(error.localizedDescription)
                }
            })
            .preferredColorScheme(.dark)
        }
        .confirmationDialog("Open stream in", isPresented: Binding(get: { playerChoiceStream != nil }, set: { if !$0 { playerChoiceStream = nil } })) {
            if let req = playerChoiceStream {
                ForEach(PlayerLauncher.availableExternalPlayers()) { player in
                    Button(player.rawValue) {
                        PlayerLauncher.open(player, streamUrl: req.url, title: req.title)
                        playerChoiceStream = nil
                    }
                }
                Button("Built-in Player") {
                    onPlayStream(req)
                    playerChoiceStream = nil
                }
                Button("Copy Stream URL") {
                    UIPasteboard.general.string = req.url
                    onToast("Stream URL copied")
                    playerChoiceStream = nil
                }
                Button("Cancel", role: .cancel) { playerChoiceStream = nil }
            }
        }
        .confirmationDialog("Cast to device", isPresented: Binding(get: { castTarget != nil }, set: { if !$0 { castTarget = nil } })) {
            if let (sourceId, item) = castTarget {
                ForEach(onlinePeers) { target in
                    Button("\(target.deviceName) (\(SvorrentFormatters.transport(target.transport, online: target.online)))") {
                        Task {
                            do {
                                try await mesh.castToDevice(targetDeviceId: target.deviceId, sourceDeviceId: sourceId, itemId: item.itemId, quality: selectedQuality)
                                onToast("Sent to \(target.deviceName)")
                            } catch {
                                onToast(error.localizedDescription)
                            }
                        }
                        castTarget = nil
                    }
                }
                Button("Cancel", role: .cancel) { castTarget = nil }
            }
        }
    }
}

private struct LinkDeviceSheet: View {
    @Binding var linkTab: String
    let pairSession: PairingSessionUI?
    @Binding var pairCodeInput: String
    @Binding var pairingBusy: Bool
    let onOpenCamera: () -> Void
    let onCopy: (String) -> Void
    let onConnect: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 8) {
                        SvorrentActionButton(title: "Show QR & code", primary: linkTab == "show") { linkTab = "show" }
                        SvorrentActionButton(title: "Enter code", primary: linkTab == "enter") { linkTab = "enter" }
                        Spacer()
                        SvorrentActionButton(title: "Scan", systemImage: "camera") { onOpenCamera() }
                    }

                    if linkTab == "show", let sess = pairSession {
                        Text("Scan this QR code from Svorrent on your Mac, Windows PC, or Android phone. Works across same Wi-Fi, 5G, and different networks.")
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)

                        QrCodeImageView(text: sess.uri)
                            .frame(maxWidth: 230, maxHeight: 230)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 6)

                        HStack {
                            Text(sess.code)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundColor(SvorrentTheme.textSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            SvorrentActionButton(title: "Copy", systemImage: "doc.on.doc") { onCopy(sess.code) }
                        }
                        .padding(10)
                        .background(SvorrentTheme.bgDark)
                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.border, lineWidth: 1))
                        .cornerRadius(6)
                    } else {
                        Text("Paste the SV1-... pairing code or svorrent://pair?... link from your other device.")
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)

                        TextEditor(text: $pairCodeInput)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundColor(SvorrentTheme.textPrimary)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 90)
                            .padding(8)
                            .background(SvorrentTheme.bgDark)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                            .cornerRadius(6)

                        HStack {
                            SvorrentActionButton(title: "Paste") {
                                if let s = UIPasteboard.general.string { pairCodeInput = s }
                            }
                            Spacer()
                            SvorrentActionButton(title: pairingBusy ? "Linking…" : "Link device", primary: true, disabled: pairingBusy) {
                                onConnect()
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(SvorrentTheme.surface)
            .navigationTitle("Link a device")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .foregroundColor(SvorrentTheme.textPrimary)
                }
            }
        }
    }
}

private struct MeshSettingsSheet: View {
    let local: MeshLocalDeviceState
    let onSave: (String, String, String) -> Void
    let onCopyRecovery: () -> Void
    let onImportRecovery: (String) -> Void

    @State private var name: String
    @State private var relayUrl: String
    @State private var remoteEp: String
    @State private var importKey = ""
    @Environment(\.dismiss) private var dismiss

    init(local: MeshLocalDeviceState, onSave: @escaping (String, String, String) -> Void, onCopyRecovery: @escaping () -> Void, onImportRecovery: @escaping (String) -> Void) {
        self.local = local
        self.onSave = onSave
        self.onCopyRecovery = onCopyRecovery
        self.onImportRecovery = onImportRecovery
        _name = State(initialValue: local.deviceName)
        _relayUrl = State(initialValue: local.relayUrl)
        _remoteEp = State(initialValue: local.remoteEndpoint)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    field("Device name", text: $name, placeholder: "My iPhone")
                    field("Optional self-hosted Relay URL", text: $relayUrl, placeholder: "https://relay.example.com:51595")
                    field("Optional direct remote endpoint", text: $remoteEp, placeholder: "http://100.x.y.z:51590")

                    SvorrentActionButton(title: "Save settings", primary: true) {
                        onSave(name, relayUrl, remoteEp)
                    }

                    Rectangle().fill(SvorrentTheme.border).frame(height: 1).padding(.vertical, 4)

                    Text("Mesh recovery key")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(SvorrentTheme.textPrimary)
                    SvorrentActionButton(title: "Copy recovery key", systemImage: "key") { onCopyRecovery() }

                    field("Import SVKEY-...", text: $importKey, placeholder: "SVKEY-...")
                    SvorrentActionButton(title: "Import key") { onImportRecovery(importKey) }
                }
                .padding(16)
            }
            .background(SvorrentTheme.surface)
            .navigationTitle("Remote & Mesh Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }.foregroundColor(SvorrentTheme.textPrimary)
                }
            }
        }
    }

    private func field(_ label: String, text: Binding<String>, placeholder: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label)
                .font(.system(size: 12))
                .foregroundColor(SvorrentTheme.textSecondary)
            TextField(placeholder, text: text)
                .font(.system(size: 13))
                .foregroundColor(SvorrentTheme.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(10)
                .background(SvorrentTheme.bgDark)
                .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                .cornerRadius(6)
        }
    }
}
