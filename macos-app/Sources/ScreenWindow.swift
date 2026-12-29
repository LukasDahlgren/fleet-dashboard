import AppKit
import WebKit

/// The open machine screens, one window per machine.
@MainActor
final class ScreenWindows {
    /// Called when a screen comes to the front or leaves it.
    var onKeyChange: (() -> Void)?
    private var open: [String: ScreenWindowController] = [:]

    /// Brings the machine's window to the front if it's open, so there is never a second session.
    func show(_ machine: Machine, title: String, hub: HubClient) {
        guard let url = machine.screenURL else { return }
        if let existing = open[machine.id] {
            if existing.home == url { return existing.show() }
            existing.window.close()
        }
        let id = machine.id
        let controller = ScreenWindowController(id: id, title: title, url: url, isPC: machine.isPC)
        if machine.remote?.unlock == true { controller.offerUnlock(id: id, name: title, hub: hub) }
        controller.onKeyChange = { [weak self] in self?.onKeyChange?() }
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

    func setSuppressActivationRaise(_ suppressed: Bool) {
        for controller in open.values {
            controller.window.suppressActivationRaise = suppressed
            if suppressed && controller.window.isMainWindow {
                controller.window.resignMain()
            }
        }
    }
}

/// A machine's live screen in a window of its own. TailRemote's page can't be shown inside the dashboard page,
/// so it gets its own web view, which has none of Fleet's bridges.
@MainActor
final class ScreenWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let window: ScreenNSWindow
    let home: URL
    let isPC: Bool
    var onClose: (() -> Void)?
    var onKeyChange: (() -> Void)?
    private(set) var pageState = ScreenPageState()
    private let web: WKWebView
    private let message = NSTextField(wrappingLabelWithString: "")
    private let frameName: NSWindow.FrameAutosaveName
    private let fullScreenKey: String
    private let codecKey: String
    private let activity = LatencyActivity()
    private let titleBar: ScreenTitleBar
    private var retry: Task<Void, Never>?
    private var pictureWatch: Task<Void, Never>?
    private var pictureSize = CGSize.zero
    private var unlock: ScreenUnlock?
    private(set) var codec: ScreenCodec

    private static let retryDelay: Duration = .seconds(4)
    private static let minWidth: CGFloat = 640

    init(id: String, title: String, url: URL, isPC: Bool) {
        home = url
        self.isPC = isPC
        frameName = "FleetScreen-\(id)"
        fullScreenKey = "screenFullScreen-\(id)"
        codecKey = "screenCodec-\(id)"
        codec = UserDefaults.standard.string(forKey: codecKey).flatMap(ScreenCodec.init(rawValue:)) ?? .auto

        let visible = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        let width = min(1440, visible.width * 0.85, visible.height * 0.85 * 16 / 9).rounded()
        let rect = NSRect(x: 0, y: 0, width: width, height: (width * 9 / 16).rounded())
        window = ScreenNSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )

        let config = WKWebViewConfiguration()
        ScreenWebKitTuning.apply(to: config)
        config.userContentController.addUserScript(ScreenPage.hideToolbar)
        if isPC { config.userContentController.addUserScript(ScreenPage.commandIsCtrl) }
        if let connect = ScreenConnect.script(machine: title) { config.userContentController.addUserScript(connect) }
        web = WKWebView(frame: rect, configuration: config)
        let root = ScreenContentView(frame: rect)
        window.titlebarAppearsTransparent = true
        window.contentView = root
        web.frame = root.bounds
        web.autoresizingMask = [.width, .height]
        root.addSubview(web)
        titleBar = ScreenTitleBar(window: window, content: root)
        super.init()
        window.canDrag = { [weak titleBar] in titleBar?.canDrag(from: $0) ?? false }

        let black = NSColor(red: 0.055, green: 0.055, blue: 0.055, alpha: 1)
        window.title = title
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = black
        window.minSize = NSSize(width: Self.minWidth, height: 240)
        window.isReleasedWhenClosed = false
        window.collectionBehavior = [.fullScreenPrimary]
        window.tabbingMode = .disallowed
        window.delegate = self
        if !window.setFrameUsingName(frameName) { window.center() }

        web.underPageBackgroundColor = .black
        web.navigationDelegate = self
        web.uiDelegate = self

        message.alignment = .center
        message.textColor = .secondaryLabelColor
        message.font = .systemFont(ofSize: 13)
        message.frame = NSRect(x: 40, y: root.bounds.midY - 30, width: max(0, root.bounds.width - 80), height: 60)
        message.autoresizingMask = [.width, .minYMargin, .maxYMargin]
        message.isHidden = true
        root.addSubview(message)
        load()
    }

    func show() {
        window.suppressActivationRaise = false
        let isNew = !window.isVisible && !window.isMiniaturized
        NSApplication.shared.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
        if !window.isMiniaturized { activity.begin() }
        if isNew, UserDefaults.standard.bool(forKey: fullScreenKey) { window.toggleFullScreen(nil) }
    }

    func offerUnlock(id: String, name: String, hub: HubClient) {
        guard let root = window.contentView else { return }
        unlock = ScreenUnlock(machineId: id, name: name, hub: hub, web: web, in: root)
    }

    func reload() {
        retry?.cancel()
        load()
    }

    func setCodec(_ next: ScreenCodec) {
        guard codec != next else { return }
        codec = next
        if next == .auto {
            UserDefaults.standard.removeObject(forKey: codecKey)
        } else {
            UserDefaults.standard.set(next.rawValue, forKey: codecKey)
        }
        reload()
    }

    func perform(_ action: ScreenPageAction) {
        window.makeFirstResponder(web)
        Task {
            await ScreenPage.perform(action, in: web)
            await refreshPageState()
        }
    }

    func refreshPageState() async {
        pageState = await ScreenPage.state(of: web) ?? ScreenPageState()
    }

    private func load() {
        pictureWatch?.cancel()
        pageState = ScreenPageState()
        titleBar.staysVisible = true
        web.load(URLRequest(url: codec.url(for: home), cachePolicy: .useProtocolCachePolicy, timeoutInterval: 15))
    }

    /// A machine that just woke up may take a moment to answer.
    private func failed(_ error: Error) {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        // 102: the page load became a download.
        if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
        message.stringValue = "The screen isn't answering yet. Trying again…\n\(error.localizedDescription)"
        message.isHidden = false
        titleBar.staysVisible = true
        web.isHidden = true
        retry?.cancel()
        retry = Task { [weak self] in
            try? await Task.sleep(for: Self.retryDelay)
            if !Task.isCancelled { self?.load() }
        }
    }

    // MARK: - Picture

    /// Follows the picture's size for as long as the page is open.
    private func watchPicture() {
        pictureWatch?.cancel()
        pictureWatch = Task { [weak self, web] in
            var size = CGSize.zero
            while let next = await ScreenPage.nextPictureSize(after: size, in: web), !Task.isCancelled {
                size = next
                self?.showPicture(next)
            }
        }
    }

    private func showPicture(_ size: CGSize) {
        titleBar.staysVisible = false
        unlock?.start()
        Task { await refreshPageState() }
        let known = pictureSize
        pictureSize = size
        // A smaller stream of the same screen has the same shape.
        if known != .zero, abs(known.width / known.height - size.width / size.height) < 0.01 { return }
        guard !titleBar.isFullScreen else { return }
        window.setFrame(
            Self.frame(window.frame, fitting: size, within: window.screen?.visibleFrame),
            display: true
        )
    }

    /// The frame in the picture's shape, without the black bars, keeping its top left corner if it can.
    static func frame(_ frame: NSRect, fitting picture: CGSize, within visible: NSRect?) -> NSRect {
        var size = NSSize(width: frame.width, height: (frame.width * picture.height / picture.width).rounded())
        if let visible, size.height > visible.height {
            size = NSSize(width: (visible.height * picture.width / picture.height).rounded(), height: visible.height)
        }
        var fitted = NSRect(x: frame.minX, y: frame.maxY - size.height, width: size.width, height: size.height)
        if let visible, fitted.minY < visible.minY { fitted.origin.y = visible.minY }
        return fitted
    }

    // MARK: - NSWindowDelegate

    /// Keeps the picture's shape while the window is resized by hand.
    func windowWillResize(_ sender: NSWindow, to size: NSSize) -> NSSize {
        guard window.inLiveResize, !titleBar.isFullScreen, pictureSize != .zero else { return size }
        let shape = pictureSize.width / pictureSize.height
        // Only the height changes when the top or bottom edge is dragged.
        let width = max(size.width == window.frame.width ? size.height * shape : size.width, Self.minWidth)
        return NSSize(width: width.rounded(), height: (width / shape).rounded())
    }

    func windowDidBecomeKey(_ notification: Notification) {
        onKeyChange?()
    }

    func windowDidResignKey(_ notification: Notification) {
        onKeyChange?()
    }

    func windowWillEnterFullScreen(_ notification: Notification) {
        window.saveFrame(usingName: frameName)
        titleBar.isFullScreen = true
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        titleBar.isFullScreen = false
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        titleBar.isFullScreen = false
    }

    func windowDidMiniaturize(_ notification: Notification) {
        activity.end()
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        activity.begin()
    }

    /// Closing the window ends the session: the page disconnects when it goes.
    func windowWillClose(_ notification: Notification) {
        let isFullScreen = window.styleMask.contains(.fullScreen)
        UserDefaults.standard.set(isFullScreen, forKey: fullScreenKey)
        if !isFullScreen { window.saveFrame(usingName: frameName) }
        activity.end()
        unlock?.stop()
        retry?.cancel()
        pictureWatch?.cancel()
        web.stopLoading()
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.loadHTMLString("", baseURL: nil)
        // AppKit still uses the window during this call.
        Task {
            self.onClose?()
            self.onKeyChange?()
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        message.isHidden = true
        web.isHidden = false
        watchPicture()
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
final class ScreenNSWindow: FleetWindow {
    /// Whether a press at this point moves the window.
    var canDrag: ((NSPoint) -> Bool)?

    /// The web view fills the window, so macOS can't be relied on to move it by a title bar that comes and goes.
    /// A double click is left to macOS, which zooms or minimizes as set in System Settings.
    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown, event.clickCount == 1, canDrag?(event.locationInWindow) == true {
            makeKeyAndOrderFront(nil)
            return performDrag(with: event)
        }
        super.sendEvent(event)
    }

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

/// Optional TailRemote codec override passed via `?codec=`.
enum ScreenCodec: String, CaseIterable {
    case auto
    case h265
    case h264

    var title: String {
        switch self {
        case .auto: "Auto"
        case .h265: "H.265 (HEVC)"
        case .h264: "H.264"
        }
    }

    func url(for base: URL) -> URL {
        guard self != .auto, var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            return base
        }
        var items = (comps.queryItems ?? []).filter { $0.name != "codec" }
        items.append(URLQueryItem(name: "codec", value: rawValue))
        comps.queryItems = items
        return comps.url ?? base
    }
}

/// Tunes WKWebViewConfiguration for low-latency live screen streaming, using runtime selector
/// lookup for private WebKit feature flags so it degrades safely if Apple changes them.
@MainActor
enum ScreenWebKitTuning {
    static let prefer60FPSKey = "PreferPageRenderingUpdatesNear60FPSEnabled"
    static let lowPowerAudioBufferKey = "LowPowerVideoAudioBufferSizeEnabled"

    private static let featuresSelector = NSSelectorFromString("_features")
    private static let keySelector = NSSelectorFromString("key")
    private static let isEnabledSelector = NSSelectorFromString("_isEnabledForFeature:")
    private static let setEnabledSelector = NSSelectorFromString("_setEnabled:forFeature:")

    static func apply(to config: WKWebViewConfiguration) {
        // The window has its own full screen, so the page's button for it is left out.
        config.preferences.isElementFullscreenEnabled = false
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = false
        // Unlock >60 Hz rAF/compositor/pointer updates and avoid enlarged low-power audio buffering.
        setFeature(prefer60FPSKey, enabled: false, on: config.preferences)
        setFeature(lowPowerAudioBufferKey, enabled: false, on: config.preferences)
        allowClipboardWrites(on: config.preferences)
    }

    /// Lets text copied on the machine reach this Mac's clipboard, which otherwise needs a click in the page.
    /// The page still can't read the clipboard on its own.
    private static func allowClipboardWrites(on preferences: WKPreferences) {
        let selector = NSSelectorFromString("_setJavaScriptCanAccessClipboard:")
        guard preferences.responds(to: selector), let imp = preferences.method(for: selector) else { return }
        typealias SetIMP = @convention(c) (AnyObject, Selector, ObjCBool) -> Void
        unsafeBitCast(imp, to: SetIMP.self)(preferences, selector, ObjCBool(true))
    }

    static func isFeatureEnabled(_ key: String, on preferences: WKPreferences) -> Bool? {
        guard let feature = feature(named: key),
              preferences.responds(to: isEnabledSelector),
              let imp = preferences.method(for: isEnabledSelector)
        else { return nil }
        typealias IsEnabledIMP = @convention(c) (AnyObject, Selector, AnyObject) -> ObjCBool
        let getEnabled = unsafeBitCast(imp, to: IsEnabledIMP.self)
        return getEnabled(preferences, isEnabledSelector, feature).boolValue
    }

    @discardableResult
    static func setFeature(_ key: String, enabled: Bool, on preferences: WKPreferences) -> Bool {
        guard let feature = feature(named: key),
              preferences.responds(to: setEnabledSelector),
              let imp = preferences.method(for: setEnabledSelector)
        else { return false }
        typealias SetEnabledIMP = @convention(c) (AnyObject, Selector, ObjCBool, AnyObject) -> Void
        let setEnabled = unsafeBitCast(imp, to: SetEnabledIMP.self)
        setEnabled(preferences, setEnabledSelector, ObjCBool(enabled), feature)
        return true
    }

    private static func feature(named key: String) -> AnyObject? {
        guard WKPreferences.responds(to: featuresSelector),
              let imp = WKPreferences.method(for: featuresSelector)
        else { return nil }
        typealias FeaturesIMP = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>?
        let getFeatures = unsafeBitCast(imp, to: FeaturesIMP.self)
        guard let list = getFeatures(WKPreferences.self, featuresSelector)?.takeUnretainedValue() as? [AnyObject] else {
            return nil
        }
        typealias KeyIMP = @convention(c) (AnyObject, Selector) -> Unmanaged<AnyObject>?
        for item in list {
            guard let obj = item as? NSObject,
                  obj.responds(to: keySelector),
                  let keyIMP = obj.method(for: keySelector)
            else { continue }
            let getKey = unsafeBitCast(keyIMP, to: KeyIMP.self)
            if let itemKey = getKey(obj, keySelector)?.takeUnretainedValue() as? String, itemKey == key {
                return obj
            }
        }
        return nil
    }
}

/// Holds at most one latency-critical ProcessInfo activity assertion and releases it on deinit.
private final class LatencyActivity: @unchecked Sendable {
    private let lock = NSLock()
    private var token: NSObjectProtocol?

    func begin() {
        lock.withLock {
            guard token == nil else { return }
            token = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiated, .latencyCritical],
                reason: "Live remote screen"
            )
        }
    }

    func end() {
        let old: NSObjectProtocol? = lock.withLock {
            let current = token
            token = nil
            return current
        }
        if let old { ProcessInfo.processInfo.endActivity(old) }
    }

    deinit { end() }
}
