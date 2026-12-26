import SwiftUI

/// In the macOS 27 SDK `@State` is a macro whose compiler plugin ships only with Xcode. Going through
/// the type instead keeps the build working with just the Command Line Tools.
typealias ViewState = SwiftUI.State

/// Lumex tokens (`design.md` and `styles.css` in the Lumex repo). Fills and lines are translucent so glass shows through.
enum Theme {
    static let background = Color(hex: 0x0b0b0b)
    static let control = Color.white.opacity(0.06)
    static let hover = Color.white.opacity(0.09)
    static let active = Color.white.opacity(0.15)
    static let border = Color.white.opacity(0.13)
    static let separator = Color.white.opacity(0.09)
    static let text = Color(hex: 0xf3f3f3)
    static let text2 = Color(hex: 0xa8a8a8)
    static let muted = Color(hex: 0x808080)
    static let accent = Color(hex: 0xededed)
    static let accentHover = Color(hex: 0xd4d4d4)
    static let onAccent = Color(hex: 0x111111)
    static let green = Color(hex: 0x34d399)
    static let yellow = Color(hex: 0xfbbf24)
    static let red = Color(hex: 0xf87171)

    static let radius: CGFloat = 8
    /// Icon buttons and tags follow the web sidebar: no outline, soft corners, fill on hover or when active.
    static let softRadius: CGFloat = 12
    static let fillHover = Color.white.opacity(0.06)
    static let fillActive = Color.white.opacity(0.11)
    static let mono = Font.system(size: 11, design: .monospaced)
    static let body = Font.system(size: 12)
}

private extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double(hex >> 16 & 0xff) / 255,
            green: Double(hex >> 8 & 0xff) / 255,
            blue: Double(hex & 0xff) / 255
        )
    }
}

struct FleetButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, quiet, destructive }
    var kind: Kind = .secondary
    var fullWidth = false

    func makeBody(configuration: Configuration) -> some View {
        Chrome(configuration: configuration, kind: kind, fullWidth: fullWidth)
    }

    private struct Chrome: View {
        let configuration: Configuration
        let kind: Kind
        let fullWidth: Bool
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion
        @ViewState private var isHovered = false

        var body: some View {
            let lit = isEnabled && (isHovered || configuration.isPressed)
            configuration.label
                .font(.system(size: 12, weight: kind == .primary || kind == .destructive ? .medium : .regular))
                .lineLimit(1)
                .foregroundStyle(foreground(lit))
                .padding(.horizontal, kind == .quiet ? 6 : 9)
                .frame(maxWidth: fullWidth ? .infinity : nil)
                .frame(height: kind == .primary ? 28 : 24)
                .background(fill(lit), in: .capsule)
                .glassSurface(kind == .secondary, interactive: isEnabled, fallback: Theme.control)
                .contentShape(.capsule)
                .opacity(isEnabled ? 1 : 0.45)
                .scaleEffect(configuration.isPressed && !reduceMotion ? 0.93 : 1)
                .animation(.liquid(reduceMotion: reduceMotion), value: configuration.isPressed)
                .onHover { isHovered = $0 }
        }

        private func foreground(_ lit: Bool) -> Color {
            switch kind {
            case .primary, .destructive: Theme.onAccent
            case .secondary: Theme.text
            case .quiet: lit ? Theme.text : Theme.text2
            }
        }

        private func fill(_ lit: Bool) -> Color {
            switch kind {
            case .primary: lit ? Theme.accentHover : Theme.accent
            case .destructive: lit ? Theme.red.opacity(0.85) : Theme.red
            case .secondary: lit ? Theme.hover : .clear
            case .quiet: lit ? Theme.hover : .clear
            }
        }
    }
}

struct StatusDot: View {
    var color: Color

    var body: some View {
        Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
    }
}

struct Separator: View {
    var body: some View {
        Rectangle().fill(Theme.separator).frame(height: 1)
    }
}
