import SwiftUI

enum SvorrentTheme {
    static let bgDark = Color(hex: 0x121314)
    static let surface = Color(hex: 0x17181A)
    static let surface2 = Color(hex: 0x1E2023)
    static let border = Color(hex: 0x26282C)
    static let borderStrong = Color(hex: 0x34373D)
    static let textPrimary = Color(hex: 0xEDEDEB)
    static let textSecondary = Color(hex: 0xA3A4A8)
    static let textMuted = Color(hex: 0x7D8088)
    static let accent = Color(hex: 0x5B8DEE)
}

extension Color {
    init(hex: UInt32, alpha: Double = 1.0) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0,
            opacity: alpha
        )
    }
}

enum SvorrentFormatters {
    static func bytes(_ value: Int64) -> String {
        let v = max(0, value)
        if v < 1024 { return "\(v) B" }
        let units = ["KB", "MB", "GB", "TB"]
        var d = Double(v) / 1024.0
        var idx = 0
        while d >= 1024.0 && idx < units.count - 1 {
            d /= 1024.0
            idx += 1
        }
        return d >= 100 ? String(format: "%.0f %@", d, units[idx]) : String(format: "%.1f %@", d, units[idx])
    }

    static func speed(_ bytesPerSec: Int64) -> String {
        "\(bytes(max(0, bytesPerSec)))/s"
    }

    static func duration(_ sec: Int) -> String {
        let s = max(0, sec)
        if s < 60 { return "\(s)s" }
        let h = s / 3600
        let m = (s % 3600) / 60
        return h > 0 ? "\(h)h \(m)m" : "\(m)m"
    }

    static func platform(_ raw: String) -> String {
        switch raw.lowercased() {
        case "macos": return "macOS"
        case "windows": return "Windows"
        case "android": return "Android"
        case "ios": return "iOS"
        case "linux": return "Linux"
        default: return "Device"
        }
    }

    static func transport(_ raw: String, online: Bool) -> String {
        if !online || raw == "offline" { return "Offline" }
        switch raw {
        case "awdl": return "Nearby · AirDrop P2P"
        case "lan": return "Nearby · Wi-Fi"
        case "hotspot": return "Nearby · Hotspot"
        case "usb": return "Nearby · USB"
        case "p2p": return "Online · Direct P2P"
        case "cloud": return "Online · Cloud E2EE"
        case "wan": return "Online · Direct"
        case "relay": return "Online · Relay"
        default: return "Online"
        }
    }
}

struct SvorrentChip: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundColor(SvorrentTheme.textSecondary)
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(SvorrentTheme.surface2)
            .overlay(RoundedRectangle(cornerRadius: 4).stroke(SvorrentTheme.border, lineWidth: 1))
            .cornerRadius(4)
    }
}

struct SvorrentActionButton: View {
    let title: String
    var systemImage: String? = nil
    var primary: Bool = false
    var disabled: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let img = systemImage {
                    Image(systemName: img)
                        .font(.system(size: 12, weight: .medium))
                }
                Text(title)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(1)
            }
            .foregroundColor(primary ? .white : SvorrentTheme.textPrimary)
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(primary ? SvorrentTheme.accent : SvorrentTheme.surface2)
            .overlay(
                RoundedRectangle(cornerRadius: 5)
                    .stroke(primary ? SvorrentTheme.accent : SvorrentTheme.borderStrong, lineWidth: 1)
            )
            .cornerRadius(5)
            .opacity(disabled ? 0.45 : 1.0)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }
}

struct SvorrentLogoMark: View {
    var size: CGFloat = 24

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [Color(hex: 0x38BDF8), Color(hex: 0x0284C7)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            .clipShape(RoundedRectangle(cornerRadius: size * 0.23))

            GeometryReader { geo in
                let w = geo.size.width
                let h = geo.size.height
                Path { path in
                    path.move(to: CGPoint(x: w * 0.734, y: h * 0.265))
                    path.addLine(to: CGPoint(x: w * 0.297, y: h * 0.265))
                    path.addLine(to: CGPoint(x: w * 0.562, y: h * 0.500))
                    path.addLine(to: CGPoint(x: w * 0.297, y: h * 0.734))
                    path.addLine(to: CGPoint(x: w * 0.734, y: h * 0.734))
                }
                .stroke(
                    Color(hex: 0x0B1220),
                    style: StrokeStyle(lineWidth: w * 0.105, lineCap: .round, lineJoin: .round)
                )
            }
        }
        .frame(width: size, height: size)
    }
}
