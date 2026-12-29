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

    /// Snappy, low-overshoot spring for switching popover tabs and panels smoothly.
    static func tabSwitch(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.14)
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
/// On macOS 26+, `NSGlassEffectView` turns into a bright opaque gray when its window is unfocused,
/// so while inactive we swap in dark translucent fallback layers over the active vibrancy backdrop.
@available(macOS 26.0, *)
@MainActor
final class GlassUnderlay: NSView {
    private static let paneRadius: CGFloat = 16
    private let pane = NSGlassEffectView()
    private let pill = NSGlassEffectView()
    private let paneFallback = GlassFallbackView(
        cornerRadius: paneRadius,
        fillColor: NSColor(srgbRed: 14 / 255, green: 14 / 255, blue: 16 / 255, alpha: 0.62),
        borderColor: NSColor.white.withAlphaComponent(0.1),
        borderWidth: 1
    )
    private let pillFallback = GlassFallbackView(
        cornerRadius: 0,
        fillColor: NSColor.white.withAlphaComponent(0.1),
        borderColor: NSColor.white.withAlphaComponent(0.14),
        borderWidth: 0.5
    )
    private var hasPane = false
    private var pillTarget: CGRect?
    private(set) var isWindowActive = true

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
        paneFallback.autoresizingMask = [.width, .height]
        addSubview(paneFallback)
        addSubview(pane)
        addSubview(pillFallback)
        addSubview(pill)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func setWindowActive(_ active: Bool) {
        guard active != isWindowActive else { return }
        isWindowActive = active
        updateVisibility()
    }

    func apply(_ layout: GlassLayout) {
        if let frame = layout.pane {
            pane.frame = frame
            paneFallback.frame = frame
        }
        hasPane = layout.pane != nil
        if layout.pill != pillTarget { movePill(to: layout.pill, animated: layout.animated) }
        updateVisibility()
    }

    private func movePill(to target: CGRect?, animated: Bool) {
        pillTarget = target
        guard let target else { return }
        let radius = target.height / 2
        pill.cornerRadius = radius
        pillFallback.cornerRadius = radius
        if animated, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            NSAnimationContext.animate(.snappy(duration: 0.18)) {
                pill.frame = target
                pillFallback.frame = target
            }
        } else {
            pill.frame = target
            pillFallback.frame = target
        }
    }

    func reset() {
        hasPane = false
        pillTarget = nil
        updateVisibility()
    }

    private func updateVisibility() {
        let showGlass = isWindowActive
        pane.isHidden = !hasPane || !showGlass
        paneFallback.isHidden = !hasPane || showGlass
        let hasPill = pillTarget != nil
        pill.isHidden = !hasPill || !showGlass
        pillFallback.isHidden = !hasPill || showGlass
    }

    /// Exposed for `--self-test` verification of active vs unfocused glass layers.
    var debugLayerVisibility: (paneGlass: Bool, paneFallback: Bool, pillGlass: Bool, pillFallback: Bool) {
        (!pane.isHidden, !paneFallback.isHidden, !pill.isHidden, !pillFallback.isHidden)
    }
}

@MainActor
private final class GlassFallbackView: NSView {
    var cornerRadius: CGFloat {
        didSet {
            guard cornerRadius != oldValue else { return }
            needsDisplay = true
        }
    }
    private let fillColor: NSColor
    private let borderColor: NSColor
    private let borderWidth: CGFloat

    init(cornerRadius: CGFloat, fillColor: NSColor, borderColor: NSColor, borderWidth: CGFloat) {
        self.cornerRadius = cornerRadius
        self.fillColor = fillColor
        self.borderColor = borderColor
        self.borderWidth = borderWidth
        super.init(frame: .zero)
        wantsLayer = true
        isHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override var wantsUpdateLayer: Bool { true }

    override func updateLayer() {
        guard let layer else { return }
        layer.cornerRadius = cornerRadius
        layer.cornerCurve = .continuous
        layer.backgroundColor = fillColor.cgColor
        layer.borderColor = borderColor.cgColor
        layer.borderWidth = borderWidth
    }
}
