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

/// Native iOS AVFoundation hardware-accelerated QR camera scanner in a clean 3-zone dark monochrome UI.
struct QrScannerOverlayView: View {
    let isLinking: Bool
    let errorMessage: String?
    let onClearError: () -> Void
    let onQrScanned: (String) -> Void
    let onSwitchToManual: () -> Void
    let onDismiss: () -> Void

    @State private var torchOn = false
    @State private var hasTorch = false
    @State private var cameraError: String?
    @State private var hintText = "Point camera at the QR code in Svorrent -> Devices -> Link device"

    var body: some View {
        VStack(spacing: 0) {
            // Zone 1: Top bar
            HStack {
                Text("Scan pairing QR")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundColor(SvorrentTheme.textPrimary)
                Spacer()
                HStack(spacing: 8) {
                    if hasTorch {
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

            // Zone 2: Rounded camera viewport with corner reticle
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
                        paused: isLinking || errorMessage != nil,
                        torchOn: torchOn,
                        onTorchAvailable: { hasTorch = $0 },
                        onCameraError: { cameraError = $0 },
                        onCodeDetected: { raw in
                            if MeshProtocol.isSvorrentPairingText(raw) {
                                hintText = "QR detected — linking device…"
                                onQrScanned(raw)
                            } else {
                                hintText = "Not a Svorrent pairing QR — aim at the Devices QR code"
                            }
                        }
                    )
                    ScannerReticleOverlay()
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
                    Text(isLinking ? "QR detected — linking device…" : hintText)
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
    }
}

private struct ScannerReticleOverlay: View {
    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width, geo.size.height) * 0.60
            let left = (geo.size.width - side) / 2
            let top = (geo.size.height - side) / 2
            let right = left + side
            let bottom = top + side
            let corner: CGFloat = 22

            ZStack {
                Color.black.opacity(0.42)
                    .mask(
                        Rectangle()
                            .overlay(
                                RoundedRectangle(cornerRadius: 4)
                                    .frame(width: side, height: side)
                                    .blendMode(.destinationOut)
                            )
                    )
                    .compositingGroup()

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
                .stroke(SvorrentTheme.textPrimary, style: StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
            }
        }
    }
}

private struct CameraQrPreviewRepresentable: UIViewControllerRepresentable {
    let paused: Bool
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
        sessionQueue.async { [weak self] in self?.session.stopRunning() }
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

                DispatchQueue.main.async {
                    let layer = AVCaptureVideoPreviewLayer(session: self.session)
                    layer.videoGravity = .resizeAspectFill
                    layer.frame = self.view.bounds
                    self.view.layer.insertSublayer(layer, at: 0)
                    self.previewLayer = layer
                }
                self.session.startRunning()
            } catch {
                DispatchQueue.main.async { self.onCameraError?(error.localizedDescription) }
            }
        }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !isScanningPaused,
              let obj = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let val = obj.stringValue, !val.isEmpty else { return }
        isScanningPaused = true
        onCodeDetected?(val)
    }
}
