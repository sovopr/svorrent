import AudioToolbox
import AVFoundation
import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit

/// Crisp CoreImage QR renderer matching Svorrent's dark monochrome modal style.
struct QrCodeImageView: View {
    let text: String
    private let context = CIContext()
    private let filter = CIFilter.qrCodeGenerator()

    var body: some View {
        if let uiImage = generateImage() {
            Image(uiImage: uiImage)
                .interpolation(.none)
                .resizable()
                .scaledToFit()
                .padding(10)
                .background(Color(hex: 0xF4F4F6))
                .cornerRadius(6)
        } else {
            RoundedRectangle(cornerRadius: 6)
                .fill(SvorrentTheme.surface2)
                .overlay(Text("QR unavailable").foregroundColor(SvorrentTheme.textMuted).font(.caption))
        }
    }

    private func generateImage() -> UIImage? {
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 10, y: 10))
        guard let cgImg = context.createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cgImg)
    }
}

/// Native iOS AVFoundation hardware-accelerated QR camera scanner with instant haptic/sound
/// capture, camera freeze-and-stop, and Google Pay-style lock-on animation.
struct QrScannerOverlayView: View {
    let isLinking: Bool
    let linkedDeviceName: String?
    let errorMessage: String?
    let onClearError: () -> Void
    let onQrScanned: (String) -> Void
    let onSwitchToManual: () -> Void
    let onDismiss: () -> Void

    @State private var torchOn = false
    @State private var hasTorch = false
    @State private var cameraError: String?
    @State private var capturedDeviceName: String?
    @State private var captureLocked = false
    @State private var rippleExpanded = false
    @State private var checkScale: CGFloat = 0.4
    @State private var hintText = "Point camera at the QR code in Svorrent -> Devices -> Link device"

    private var isCapturedOrDone: Bool {
        captureLocked || isLinking || linkedDeviceName != nil
    }

    var body: some View {
        VStack(spacing: 0) {
            // Zone 1: Top bar
            HStack {
                Text("Scan pairing QR")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundColor(SvorrentTheme.textPrimary)
                Spacer()
                HStack(spacing: 8) {
                    if hasTorch && !isCapturedOrDone {
                        Button {
                            torchOn.toggle()
                        } label: {
                            Image(systemName: torchOn ? "bolt.fill" : "bolt.slash")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundColor(SvorrentTheme.textPrimary)
                                .frame(width: 34, height: 34)
                                .background(SvorrentTheme.surface)
                                .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                                .cornerRadius(6)
                        }
                    }
                    Button(action: onDismiss) {
                        Image(systemName: "xmark")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundColor(SvorrentTheme.textPrimary)
                            .frame(width: 34, height: 34)
                            .background(SvorrentTheme.surface)
                            .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                            .cornerRadius(6)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(SvorrentTheme.bgDark)

            Rectangle().fill(SvorrentTheme.border).frame(height: 1)

            // Zone 2: Rounded camera viewport with instant lock-on animation
            ZStack {
                Color(hex: 0x0A0B0D)
                if let err = cameraError {
                    Text(err)
                        .font(.system(size: 13))
                        .foregroundColor(SvorrentTheme.textSecondary)
                        .multilineTextAlignment(.center)
                        .padding(24)
                } else {
                    CameraQrPreviewRepresentable(
                        paused: isCapturedOrDone || errorMessage != nil,
                        stopCamera: isCapturedOrDone || errorMessage != nil,
                        torchOn: torchOn && !isCapturedOrDone,
                        onTorchAvailable: { hasTorch = $0 },
                        onCameraError: { cameraError = $0 },
                        onCodeDetected: { raw in
                            if MeshProtocol.isSvorrentPairingText(raw) {
                                // Instant Google Pay-style haptic + crisp scan chime
                                let notif = UINotificationFeedbackGenerator()
                                notif.prepare()
                                notif.notificationOccurred(.success)
                                AudioServicesPlaySystemSound(1057)

                                let parsedName = (try? MeshProtocol.parsePairingInput(raw))?.deviceName
                                torchOn = false
                                capturedDeviceName = parsedName
                                rippleExpanded = false
                                checkScale = 0.4
                                withAnimation(.spring(response: 0.34, dampingFraction: 0.72)) {
                                    captureLocked = true
                                    checkScale = 1.0
                                }
                                withAnimation(.easeOut(duration: 0.65)) {
                                    rippleExpanded = true
                                }
                                hintText = "QR captured — you can lower your device now"
                                onQrScanned(raw)
                            } else {
                                let warn = UIImpactFeedbackGenerator(style: .light)
                                warn.impactOccurred()
                                hintText = "Not a Svorrent pairing QR — aim at the Devices QR code"
                            }
                        }
                    )
                    .opacity(isCapturedOrDone ? 0.22 : 1.0)
                    .animation(.easeOut(duration: 0.25), value: isCapturedOrDone)

                    ScannerReticleOverlay(
                        locked: isCapturedOrDone,
                        linked: linkedDeviceName != nil,
                        rippleExpanded: rippleExpanded,
                        checkScale: checkScale,
                        deviceName: linkedDeviceName ?? capturedDeviceName
                    )
                    .allowsHitTesting(false)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(SvorrentTheme.border, lineWidth: 1))
            .padding(.horizontal, 16)
            .padding(.vertical, 14)

            // Zone 3: Solid dark bottom panel cleanly inside iOS safe area
            VStack(spacing: 10) {
                if let err = errorMessage {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Could not pair")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        Text(err)
                            .font(.system(size: 12))
                            .foregroundColor(SvorrentTheme.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                        HStack {
                            Spacer()
                            SvorrentActionButton(title: "Retry scan", systemImage: "arrow.clockwise") {
                                captureLocked = false
                                capturedDeviceName = nil
                                rippleExpanded = false
                                checkScale = 0.4
                                hintText = "Point camera at the QR code in Svorrent -> Devices -> Link device"
                                onClearError()
                            }
                        }
                    }
                    .padding(12)
                    .background(SvorrentTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                    .cornerRadius(8)
                } else {
                    Text(statusBannerText)
                        .font(.system(size: 12))
                        .foregroundColor(SvorrentTheme.textSecondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(SvorrentTheme.surface)
                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(SvorrentTheme.border, lineWidth: 1))
                        .cornerRadius(8)
                }

                Button(action: onSwitchToManual) {
                    HStack(spacing: 8) {
                        Image(systemName: "keyboard")
                            .font(.system(size: 14, weight: .medium))
                        Text("Enter code manually")
                            .font(.system(size: 13, weight: .medium))
                    }
                    .foregroundColor(SvorrentTheme.textPrimary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 11)
                    .background(SvorrentTheme.surface)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(SvorrentTheme.borderStrong, lineWidth: 1))
                    .cornerRadius(6)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
            .background(SvorrentTheme.bgDark)
        }
        .background(SvorrentTheme.bgDark.ignoresSafeArea())
        .onChange(of: linkedDeviceName) { newName in
            if newName != nil {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                withAnimation(.spring(response: 0.30, dampingFraction: 0.65)) {
                    checkScale = 1.08
                }
            }
        }
        .onChange(of: errorMessage) { newErr in
            if newErr != nil {
                captureLocked = false
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        }
    }

    private var statusBannerText: String {
        if let done = linkedDeviceName {
            return "Linked \(done)"
        }
        if isCapturedOrDone {
            if let name = capturedDeviceName, !name.isEmpty {
                return "QR captured — linking \(name)… You can lower your device"
            }
            return "QR captured — linking device… You can lower your device"
        }
        return hintText
    }
}

private struct ScannerReticleOverlay: View {
    let locked: Bool
    let linked: Bool
    let rippleExpanded: Bool
    let checkScale: CGFloat
    let deviceName: String?

    @State private var scanSweepDown = false
    @State private var spinAngle: Double = 0

    var body: some View {
        GeometryReader { geo in
            let baseSide = min(geo.size.width, geo.size.height) * 0.60
            let side: CGFloat = locked ? 116 : baseSide
            let left = (geo.size.width - side) / 2
            let top = (geo.size.height - side) / 2
            let right = left + side
            let bottom = top + side
            let corner: CGFloat = locked ? 18 : 22

            ZStack {
                Color.black.opacity(locked ? 0.68 : 0.42)
                    .mask(
                        Rectangle()
                            .overlay(
                                RoundedRectangle(cornerRadius: locked ? 16 : 4)
                                    .frame(width: side, height: side)
                                    .blendMode(.destinationOut)
                            )
                    )
                    .compositingGroup()
                    .animation(.spring(response: 0.34, dampingFraction: 0.72), value: locked)

                // Subtle horizontal scan beam while actively scanning
                if !locked {
                    Rectangle()
                        .fill(
                            LinearGradient(
                                colors: [Color.clear, SvorrentTheme.textPrimary.opacity(0.65), Color.clear],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                        )
                        .frame(width: side - 24, height: 2)
                        .position(
                            x: geo.size.width / 2,
                            y: scanSweepDown ? (bottom - 18) : (top + 18)
                        )
                        .onAppear {
                            withAnimation(.easeInOut(duration: 1.75).repeatForever(autoreverses: true)) {
                                scanSweepDown = true
                            }
                        }
                }

                // Dual concentric ripple rings bursting outward on capture
                if locked {
                    Circle()
                        .stroke(SvorrentTheme.textPrimary.opacity(rippleExpanded ? 0.0 : 0.45), lineWidth: 2)
                        .frame(width: 96, height: 96)
                        .scaleEffect(rippleExpanded ? 2.2 : 0.7)
                        .position(x: geo.size.width / 2, y: geo.size.height / 2)

                    Circle()
                        .stroke(SvorrentTheme.accent.opacity(rippleExpanded ? 0.0 : 0.45), lineWidth: 1.5)
                        .frame(width: 96, height: 96)
                        .scaleEffect(rippleExpanded ? 1.65 : 0.65)
                        .position(x: geo.size.width / 2, y: geo.size.height / 2)
                }

                // 4 corner brackets smoothly springing inward to lock onto the badge
                Path { p in
                    p.move(to: CGPoint(x: left, y: top + corner))
                    p.addLine(to: CGPoint(x: left, y: top))
                    p.addLine(to: CGPoint(x: left + corner, y: top))

                    p.move(to: CGPoint(x: right - corner, y: top))
                    p.addLine(to: CGPoint(x: right, y: top))
                    p.addLine(to: CGPoint(x: right, y: top + corner))

                    p.move(to: CGPoint(x: left, y: bottom - corner))
                    p.addLine(to: CGPoint(x: left, y: bottom))
                    p.addLine(to: CGPoint(x: left + corner, y: bottom))

                    p.move(to: CGPoint(x: right - corner, y: bottom))
                    p.addLine(to: CGPoint(x: right, y: bottom))
                    p.addLine(to: CGPoint(x: right, y: bottom - corner))
                }
                .stroke(
                    locked ? SvorrentTheme.accent : SvorrentTheme.textPrimary,
                    style: StrokeStyle(lineWidth: 2.8, lineCap: .round, lineJoin: .round)
                )
                .animation(.spring(response: 0.34, dampingFraction: 0.72), value: locked)

                // Center captured / linking / linked confirmation emblem framed symmetrically by the locked brackets
                if locked {
                    ZStack {
                        Circle()
                            .fill(SvorrentTheme.surface)
                            .frame(width: 68, height: 68)
                            .overlay(
                                Circle()
                                    .stroke(
                                        linked ? SvorrentTheme.textPrimary : SvorrentTheme.borderStrong,
                                        lineWidth: 2
                                    )
                            )

                        if !linked {
                            Circle()
                                .trim(from: 0.0, to: 0.32)
                                .stroke(SvorrentTheme.textPrimary, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                                .frame(width: 68, height: 68)
                                .rotationEffect(.degrees(spinAngle))
                                .onAppear {
                                    spinAngle = 0
                                    withAnimation(.linear(duration: 0.95).repeatForever(autoreverses: false)) {
                                        spinAngle = 360
                                    }
                                }
                        }

                        Image(systemName: "checkmark")
                            .font(.system(size: 26, weight: .bold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                            .scaleEffect(checkScale)
                    }
                    .position(x: geo.size.width / 2, y: geo.size.height / 2)
                    .transition(.opacity.combined(with: .scale(scale: 0.85)))

                    VStack(spacing: 4) {
                        Text(linked ? "Device linked" : "QR captured")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundColor(SvorrentTheme.textPrimary)
                        if let name = deviceName, !name.isEmpty {
                            Text(linked ? name : "Connecting to \(name)…")
                                .font(.system(size: 12))
                                .foregroundColor(SvorrentTheme.textSecondary)
                        }
                        if !linked {
                            Text("You can lower your device now")
                                .font(.system(size: 11))
                                .foregroundColor(SvorrentTheme.textMuted)
                                .padding(.top, 2)
                        }
                    }
                    .multilineTextAlignment(.center)
                    .position(x: geo.size.width / 2, y: min(geo.size.height - 36, bottom + 44))
                    .transition(.opacity)
                }
            }
        }
    }
}

private struct CameraQrPreviewRepresentable: UIViewControllerRepresentable {
    let paused: Bool
    let stopCamera: Bool
    let torchOn: Bool
    let onTorchAvailable: (Bool) -> Void
    let onCameraError: (String) -> Void
    let onCodeDetected: (String) -> Void

    func makeUIViewController(context: Context) -> QrCameraVC {
        let vc = QrCameraVC()
        vc.onTorchAvailable = onTorchAvailable
        vc.onCameraError = onCameraError
        vc.onCodeDetected = onCodeDetected
        return vc
    }

    func updateUIViewController(_ uiViewController: QrCameraVC, context: Context) {
        uiViewController.isScanningPaused = paused
        uiViewController.setCameraActive(!stopCamera)
        uiViewController.setTorch(torchOn)
    }
}

private final class QrCameraVC: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var isScanningPaused = false
    var onTorchAvailable: ((Bool) -> Void)?
    var onCameraError: ((String) -> Void)?
    var onCodeDetected: ((String) -> Void)?

    private let session = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var videoDevice: AVCaptureDevice?
    private let sessionQueue = DispatchQueue(label: "com.svorrent.qr.camera")
    private var isConfigured = false
    private var shouldRun = true

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 10/255, green: 11/255, blue: 13/255, alpha: 1)
        checkPermissionAndConfigure()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        setTorch(false)
        sessionQueue.async { [weak self] in
            if self?.session.isRunning == true {
                self?.session.stopRunning()
            }
        }
    }

    func setCameraActive(_ active: Bool) {
        sessionQueue.async { [weak self] in
            guard let self = self else { return }
            self.shouldRun = active
            guard self.isConfigured else { return }
            if active && !self.session.isRunning {
                self.session.startRunning()
            } else if !active && self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    func setTorch(_ on: Bool) {
        guard let dev = videoDevice, dev.hasTorch else { return }
        sessionQueue.async {
            try? dev.lockForConfiguration()
            dev.torchMode = on ? .on : .off
            dev.unlockForConfiguration()
        }
    }

    private func checkPermissionAndConfigure() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                DispatchQueue.main.async {
                    if granted { self?.configureSession() }
                    else { self?.onCameraError?("Camera permission denied — tap Enter code manually below.") }
                }
            }
        default:
            onCameraError?("Camera access disabled in Settings — tap Enter code manually below.")
        }
    }

    private func configureSession() {
        sessionQueue.async { [weak self] in
            guard let self = self else { return }
            guard let device = AVCaptureDevice.default(for: .video) else {
                DispatchQueue.main.async { self.onCameraError?("Camera unavailable on this device.") }
                return
            }
            self.videoDevice = device
            DispatchQueue.main.async { self.onTorchAvailable?(device.hasTorch) }

            do {
                let input = try AVCaptureDeviceInput(device: device)
                if self.session.canAddInput(input) { self.session.addInput(input) }

                let metaOut = AVCaptureMetadataOutput()
                if self.session.canAddOutput(metaOut) {
                    self.session.addOutput(metaOut)
                    metaOut.setMetadataObjectsDelegate(self, queue: .main)
                    metaOut.metadataObjectTypes = [.qr]
                }

                self.isConfigured = true
                DispatchQueue.main.async {
                    let layer = AVCaptureVideoPreviewLayer(session: self.session)
                    layer.videoGravity = .resizeAspectFill
                    layer.frame = self.view.bounds
                    self.view.layer.insertSublayer(layer, at: 0)
                    self.previewLayer = layer
                }
                if self.shouldRun {
                    self.session.startRunning()
                }
            } catch {
                DispatchQueue.main.async { self.onCameraError?(error.localizedDescription) }
            }
        }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !isScanningPaused,
              let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let val = obj.stringValue, !val.isEmpty else { return }
        if MeshProtocol.isSvorrentPairingText(val) {
            isScanningPaused = true
            setTorch(false)
            setCameraActive(false)
        }
        onCodeDetected?(val)
    }
}
