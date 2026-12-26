import AppKit
import SwiftUI

// MARK: - SwiftUI

extension View {
    /// Native Liquid Glass on macOS 26 and later, a plain fill before that.
    @ViewBuilder
    func glassSurface(
        _ isOn: Bool = true,
        in shape: some Shape = Capsule(),
        interactive: Bool = false,
        fallback: Color = Theme.fillActive
    ) -> some View {
        if #available(macOS 26.0, *) {
            glassEffect(isOn ? .clear.interactive(interactive) : .identity, in: shape)
        } else {
            background(isOn ? fallback : .clear, in: shape)
        }
    }

    /// The popover draws its own glass on macOS 26, so only darken it enough to keep text readable.
    @ViewBuilder
    func popoverSurface() -> some View {
        if #available(macOS 26.0, *) {
            background(Theme.background.opacity(0.45))
        } else {
            background(Theme.background)
        }
    }
}

/// The selected pill behind a tab or segment. Give the same `namespace` to a group and it slides between them.
struct GlassThumb: View {
    var namespace: Namespace.ID

    var body: some View {
        Color.clear
            .glassSurface(interactive: true)
            .matchedGeometryEffect(id: "thumb", in: namespace)
    }
}

extension Animation {
    /// The popover's springy move; nil when the user asked for less motion. The main window is calmer on purpose.
    static func liquid(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .spring(duration: 0.45, bounce: 0.32)
    }
}

// MARK: - Main window

/// Where the web page wants native glass, in web view points from the top left.
struct GlassLayout: Equatable {
    var pane: CGRect?
    var pill: CGRect?
    var animated: Bool

    /// The page reports CSS pixels. `viewport` is its width in the same unit, so page zoom cancels out.
    init?(message body: [String: Any], viewWidth: CGFloat) {
        guard let viewport = Self.number(body["viewport"]), viewport > 0, viewWidth > 0 else { return nil }
        let scale = viewWidth / viewport
        pane = Self.rect(body["pane"], scale: scale)
        pill = Self.rect(body["pill"], scale: scale)
        animated = body["animated"] as? Bool ?? false
    }

    private static func number(_ value: Any?) -> CGFloat? {
        guard let number = (value as? NSNumber)?.doubleValue, number.isFinite, abs(number) < 100_000 else { return nil }
        return CGFloat(number)
    }

    private static func rect(_ value: Any?, scale: CGFloat) -> CGRect? {
        guard let dict = value as? [String: Any],
              let x = number(dict["x"]), let y = number(dict["y"]),
              let width = number(dict["width"]), let height = number(dict["height"]),
              width > 0, height > 0
        else { return nil }
        return CGRect(x: x * scale, y: y * scale, width: width * scale, height: height * scale)
    }
}

/// Sits under the transparent web view and holds the glass for the main pane and the sidebar.
@available(macOS 26.0, *)
@MainActor
final class GlassUnderlay: NSView {
    private static let paneRadius: CGFloat = 16
    private let pane = NSGlassEffectView()
    private let pill = NSGlassEffectView()
    private var pillTarget: CGRect?

    override var isFlipped: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        for glass in [pane, pill] {
            glass.style = .regular
            glass.isHidden = true
        }
        pane.cornerRadius = Self.paneRadius
        pane.tintColor = NSColor.black.withAlphaComponent(0.4)
        // Follows a live resize at once; the page then confirms the exact frame.
        pane.autoresizingMask = [.width, .height]
        addSubview(pane)
        addSubview(pill)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func apply(_ layout: GlassLayout) {
        if let frame = layout.pane { pane.frame = frame }
        pane.isHidden = layout.pane == nil
        if layout.pill != pillTarget { movePill(to: layout.pill, animated: layout.animated) }
    }

    private func movePill(to target: CGRect?, animated: Bool) {
        pillTarget = target
        pill.isHidden = target == nil
        guard let target else { return }
        pill.cornerRadius = target.height / 2
        if animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            NSAnimationContext.animate(.snappy(duration: 0.18)) { pill.frame = target }
        } else {
            pill.frame = target
        }
    }

    func reset() {
        pillTarget = nil
        for glass in [pane, pill] { glass.isHidden = true }
    }
}
