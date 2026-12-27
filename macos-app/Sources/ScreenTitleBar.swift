import AppKit

/// Keeps the title bar of a screen's window out of the way. It comes back over the picture when the pointer rests
/// at the top edge, and stays while there is no picture. In full screen, macOS shows and hides it.
@MainActor
final class ScreenTitleBar {
    /// Thin, and only after a rest, because the machine has things to click there too.
    static let edge: CGFloat = 10
    /// Left to macOS, which resizes the window from there.
    private static let resizeMargin: CGFloat = 4
    private static let revealDelay: Duration = .milliseconds(300)
    private static let hideDelay: Duration = .milliseconds(500)

    /// Set while there is no picture yet.
    var staysVisible = true { didSet { update() } }
    var isFullScreen = false { didSet { update() } }

    private(set) var isVisible = true
    private var isRevealed = false
    private var pending: (reveal: Bool, task: Task<Void, Never>)?
    private weak var window: NSWindow?
    private let backdrop = NSView()
    private let height: CGFloat

    init(window: NSWindow, content: ScreenContentView) {
        self.window = window
        height = window.frame.height - window.contentLayoutRect.height
        backdrop.wantsLayer = true
        backdrop.layer?.backgroundColor = NSColor(white: 0.08, alpha: 0.85).cgColor
        backdrop.frame = NSRect(x: 0, y: content.bounds.height - height, width: content.bounds.width, height: height)
        backdrop.autoresizingMask = [.width, .minYMargin]
        content.addSubview(backdrop)
        content.onPointer = { [weak self, weak content] point in
            guard let content else { return }
            self?.pointerMoved(to: point, in: content.bounds.size)
        }
        update()
    }

    /// The pointer's place in the window's content, or nil once it has left.
    func pointerMoved(to point: NSPoint?, in size: NSSize) {
        guard !isFullScreen else { return }
        let wanted = point.map { $0.y >= size.height - (isRevealed ? height : Self.edge) } ?? false
        guard wanted != isRevealed else {
            pending?.task.cancel()
            pending = nil
            return
        }
        if pending?.reveal == wanted { return }
        pending?.task.cancel()
        pending = (wanted, Task { [weak self] in
            try? await Task.sleep(for: wanted ? Self.revealDelay : Self.hideDelay)
            guard let self, !Task.isCancelled else { return }
            self.pending = nil
            self.isRevealed = wanted
            self.update()
        })
    }

    /// Whether a press there, in the window's coordinates, should move the window: on the bar, but not on its buttons.
    func canDrag(from point: NSPoint) -> Bool {
        guard isVisible, !isFullScreen, let window else { return false }
        let size = window.frame.size
        let buttons = window.standardWindowButton(.zoomButton).map { $0.convert($0.bounds, to: nil).maxX + 6 } ?? 0
        return point.x > buttons && point.x < size.width - Self.resizeMargin
            && point.y >= size.height - height && point.y < size.height - Self.resizeMargin
    }

    private func update() {
        isVisible = isFullScreen || staysVisible || isRevealed
        backdrop.isHidden = isFullScreen || !isVisible
        // The bar takes clicks even where it is empty, so all of it goes, not only its buttons.
        window?.standardWindowButton(.closeButton)?.superview?.superview?.isHidden = !isVisible
    }
}

/// Reports the pointer, which otherwise only the web view on top would see.
final class ScreenContentView: NSView {
    var onPointer: ((NSPoint?) -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        addTrackingArea(NSTrackingArea(
            rect: .zero,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect],
            owner: self
        ))
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func mouseMoved(with event: NSEvent) { onPointer?(convert(event.locationInWindow, from: nil)) }
    override func mouseEntered(with event: NSEvent) { onPointer?(convert(event.locationInWindow, from: nil)) }
    override func mouseExited(with event: NSEvent) { onPointer?(nil) }
}
