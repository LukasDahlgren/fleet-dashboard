import AppKit
import WebKit

/// The open machine screens, one window per machine.
@MainActor
final class ScreenWindows {
    private var open: [String: ScreenWindowController] = [:]

    /// Brings the machine's window to the front if it's open, so there is never a second session.
    func show(_ machine: Machine, title: String) {
        guard let url = machine.screenURL else { return }
        if let existing = open[machine.id] {
            if existing.home == url { return existing.show() }
            existing.window.close()
        }
        let id = machine.id
        let controller = ScreenWindowController(id: id, title: title, url: url)
        controller.onClose = { [weak self, weak controller] in
            if let self, self.open[id] === controller { self.open[id] = nil }
        }
        open[id] = controller
        controller.show()
    }

    /// The screen that has the keyboard, if any.
    var key: ScreenWindowController? { open.values.first { $0.window.isKeyWindow } }

    func closeAll() {
        for controller in Array(open.values) { controller.window.close() }
    }
}

/// A machine's live screen in a window of its own. TailRemote's page can't be shown inside the dashboard page,
/// so it gets its own web view, which has none of Fleet's bridges.
@MainActor
final class ScreenWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let window: NSWindow
    let home: URL
    var onClose: (() -> Void)?
    private let web: WKWebView
    private let message = NSTextField(wrappingLabelWithString: "")
    private let frameName: NSWindow.FrameAutosaveName
    private let fullScreenKey: String
    private var retry: Task<Void, Never>?

    private static let retryDelay: Duration = .seconds(4)

    init(id: String, title: String, url: URL) {
        home = url
        frameName = "FleetScreen-\(id)"
        fullScreenKey = "screenFullScreen-\(id)"

        let visible = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        let width = min(1440, visible.width * 0.85, visible.height * 0.85 * 16 / 9).rounded()
        let rect = NSRect(x: 0, y: 0, width: width, height: (width * 9 / 16).rounded())
        window = ScreenNSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )

        let config = WKWebViewConfiguration()
        // The window has its own full screen, so the page's button for it is left out.
        config.preferences.isElementFullscreenEnabled = false
        config.mediaTypesRequiringUserActionForPlayback = []
        web = WKWebView(frame: rect, configuration: config)
        super.init()

        let black = NSColor(red: 0.055, green: 0.055, blue: 0.055, alpha: 1)
        window.title = title
        window.appearance = NSAppearance(named: .darkAqua)
        window.titlebarAppearsTransparent = true
        window.backgroundColor = black
        window.minSize = NSSize(width: 640, height: 400)
        window.isReleasedWhenClosed = false
        window.collectionBehavior = [.fullScreenPrimary]
        window.tabbingMode = .disallowed
        window.delegate = self
        if !window.setFrameUsingName(frameName) { window.center() }

        let root = NSView(frame: NSRect(origin: .zero, size: window.contentLayoutRect.size))
        web.frame = root.bounds
        web.autoresizingMask = [.width, .height]
        web.underPageBackgroundColor = .black
        web.navigationDelegate = self
        web.uiDelegate = self
        root.addSubview(web)

        message.alignment = .center
        message.textColor = .secondaryLabelColor
        message.font = .systemFont(ofSize: 13)
        message.frame = NSRect(x: 40, y: root.bounds.midY - 30, width: max(0, root.bounds.width - 80), height: 60)
        message.autoresizingMask = [.width, .minYMargin, .maxYMargin]
        message.isHidden = true
        root.addSubview(message)
        window.contentView = root
        load()
    }

    func show() {
        let isNew = !window.isVisible && !window.isMiniaturized
        NSApplication.shared.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
        if isNew, UserDefaults.standard.bool(forKey: fullScreenKey) { window.toggleFullScreen(nil) }
    }

    func reload() {
        retry?.cancel()
        load()
    }

    private func load() {
        web.load(URLRequest(url: home, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 15))
    }

    /// A machine that just woke up may take a moment to answer.
    private func failed(_ error: Error) {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        // 102: the page load became a download.
        if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
        message.stringValue = "The screen isn't answering yet. Trying again…\n\(error.localizedDescription)"
        message.isHidden = false
        web.isHidden = true
        retry?.cancel()
        retry = Task { [weak self] in
            try? await Task.sleep(for: Self.retryDelay)
            if !Task.isCancelled { self?.load() }
        }
    }

    // MARK: - NSWindowDelegate

    func windowWillEnterFullScreen(_ notification: Notification) {
        window.saveFrame(usingName: frameName)
    }

    /// Closing the window ends the session: the page disconnects when it goes.
    func windowWillClose(_ notification: Notification) {
        let isFullScreen = window.styleMask.contains(.fullScreen)
        UserDefaults.standard.set(isFullScreen, forKey: fullScreenKey)
        if !isFullScreen { window.saveFrame(usingName: frameName) }
        retry?.cancel()
        web.stopLoading()
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.loadHTMLString("", baseURL: nil)
        // AppKit still uses the window during this call.
        Task { self.onClose?() }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        message.isHidden = true
        web.isHidden = false
        if window.isKeyWindow { window.makeFirstResponder(web) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        load()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if MainWindowPolicy.isSameOrigin(url, as: home) {
            decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow)
        } else {
            // Its few outside links belong in the browser.
            if navigationAction.navigationType == .linkActivated, url.scheme?.lowercased() == "https" {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(url.scheme == "about" ? .allow : .cancel)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
    ) {
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    // MARK: - WKDownloadDelegate

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
    ) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename.isEmpty ? "download" : suggestedFilename
        panel.directoryURL = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { result in
            Task { @MainActor in completionHandler(result == .OK ? panel.url : nil) }
        }
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { result in
            Task { @MainActor in completionHandler(result == .OK ? panel.urls : nil) }
        }
    }
}

/// The page sends every shortcut to the machine, so the window takes the one for full screen first.
final class ScreenNSWindow: NSWindow {
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if Self.isFullScreenShortcut(event) {
            if !event.isARepeat { toggleFullScreen(nil) }
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    static func isFullScreenShortcut(_ event: NSEvent) -> Bool {
        event.type == .keyDown
            && event.modifierFlags.intersection([.command, .control, .option, .shift]) == [.command, .control]
            && event.charactersIgnoringModifiers?.lowercased() == "f"
    }
}
