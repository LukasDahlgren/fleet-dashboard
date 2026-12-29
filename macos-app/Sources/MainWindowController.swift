import AppKit
import SwiftUI
import WebKit

/// Pure navigation/routing helpers shared with `--self-test`.
enum MainWindowPolicy {
    enum LinkDecision: Equatable {
        case allow
        case download
        case openExternal
        case cancel
    }

    static func targetURL(base: URL, route: String?) -> URL {
        guard let route, !route.isEmpty, route != "/" else {
            return base
        }
        let clean = route.hasPrefix("/") ? route : "/\(route)"
        var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)
        comps?.fragment = clean
        return comps?.url ?? base
    }

    static func isSameOrigin(_ url: URL, as base: URL) -> Bool {
        guard let s1 = url.scheme?.lowercased(), let s2 = base.scheme?.lowercased(), s1 == s2,
              let h1 = url.host?.lowercased(), let h2 = base.host?.lowercased(), h1 == h2
        else { return false }
        let p1 = url.port ?? (s1 == "https" ? 443 : 80)
        let p2 = base.port ?? (s2 == "https" ? 443 : 80)
        return p1 == p2
    }

    static func isTrustedBridgeMessage(isMainFrame: Bool, frameURL: URL?, hubURL: URL) -> Bool {
        guard isMainFrame, let frameURL else { return false }
        return isSameOrigin(frameURL, as: hubURL)
    }

    /// The machine whose screen this link opens, if any. Only an address the Hub gave counts.
    static func screenMachine(for url: URL, in machines: [Machine]) -> Machine? {
        guard url.path.isEmpty || url.path == "/" else { return nil }
        return machines.first { $0.screenURL.map { isSameOrigin(url, as: $0) } ?? false }
    }

    static func classify(
        url: URL,
        hubURL: URL,
        isMainFrame: Bool,
        targetFrameIsNil: Bool,
        shouldPerformDownload: Bool = false
    ) -> LinkDecision {
        guard let scheme = url.scheme?.lowercased() else { return .cancel }
        if isMainFrame, RexLink.parse(url.absoluteString) != nil { return .openExternal }
        if isMainFrame, RemoteLink.parse(url.absoluteString) != nil { return .openExternal }
        if isMainFrame, T3Link.parse(url.absoluteString) != nil { return .openExternal }
        // Only the bare link, which just opens the Bitwarden app.
        if isMainFrame, url.absoluteString == "bitwarden://" { return .openExternal }
        guard scheme == "http" || scheme == "https" else {
            return scheme == "about" ? .allow : .cancel
        }
        if shouldPerformDownload {
            return isSameOrigin(url, as: hubURL) ? .download : .openExternal
        }
        if targetFrameIsNil {
            return .openExternal
        }
        if isSameOrigin(url, as: hubURL) {
            return .allow
        }
        return isMainFrame ? .openExternal : .allow
    }
}

/// An app window that can refuse to be raised or focused while activating for the menu bar popover.
@MainActor
class FleetWindow: NSWindow {
    var suppressActivationRaise = false

    override var canBecomeMain: Bool {
        suppressActivationRaise ? false : super.canBecomeMain
    }

    override var canBecomeKey: Bool {
        suppressActivationRaise ? false : super.canBecomeKey
    }

    override func order(_ place: NSWindow.OrderingMode, relativeTo otherWin: Int) {
        if suppressActivationRaise && place == .above { return }
        super.order(place, relativeTo: otherWin)
    }

    override func orderFront(_ sender: Any?) {
        if suppressActivationRaise { return }
        super.orderFront(sender)
    }

    override func orderFrontRegardless() {
        if suppressActivationRaise { return }
        super.orderFrontRegardless()
    }

    override func makeKeyAndOrderFront(_ sender: Any?) {
        if suppressActivationRaise { return }
        super.makeKeyAndOrderFront(sender)
    }
}

/// Manages the unified Lumex-style main desktop window hosting the Fleet Hub dashboard.
@MainActor
final class MainWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    private let store: FleetStore
    private let window: FleetWindow
    private let webView: FleetWebView
    private let glass: NSView?
    private var offlineHost: NSHostingView<MainWindowOfflineView>?
    private var settingsSheet: NSWindow?
    private var loadedHubURL: URL?
    private var hasLoadedPage = false
    private var loadError: String?
    private var zoomLevel: CGFloat = 1.0
    private var activeDownloads: [ObjectIdentifier: WKDownload] = [:]

    private static let autosaveName = NSWindow.FrameAutosaveName("FleetMainWindow")
    private static let zoomKey = "mainWindowZoom"
    private static let trafficLightOrigin = CGPoint(x: 16, y: 18)

    var isVisible: Bool { window.isVisible }

    init(store: FleetStore) {
        self.store = store

        let defaultRect = NSRect(x: 0, y: 0, width: 1180, height: 780)
        let win = FleetWindow(
            contentRect: defaultRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = "Fleet"
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isOpaque = false
        win.backgroundColor = .clear
        win.appearance = NSAppearance(named: .darkAqua)
        win.minSize = NSSize(width: 780, height: 520)
        win.isReleasedWhenClosed = false
        win.collectionBehavior = [.fullScreenPrimary]
        if !win.setFrameUsingName(Self.autosaveName) {
            win.center()
        }
        win.setFrameAutosaveName(Self.autosaveName)
        self.window = win

        // Keep under-window vibrancy active so losing focus doesn't wash out to flat light gray.
        let effect = NSVisualEffectView(frame: win.contentView?.bounds ?? defaultRect)
        effect.autoresizingMask = [.width, .height]
        effect.material = .underWindowBackground
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.appearance = NSAppearance(named: .darkAqua)

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.preferences.isElementFullscreenEnabled = true

        let ucc = WKUserContentController()
        let appScript = WKUserScript(
            source: """
            document.documentElement.classList.add('fleet-app');
            window.__fleetNativeBridge = {
              copyText: function(text) {
                try {
                  window.webkit.messageHandlers.fleetApp.postMessage({ type: 'copyText', text: String(text ?? '') });
                  return true;
                } catch (_) { return false; }
              },
              openExternal: function(url) {
                try {
                  window.webkit.messageHandlers.fleetApp.postMessage({ type: 'openExternal', url: String(url ?? '') });
                  return true;
                } catch (_) { return false; }
              },
              authenticateSecret: function(reason) {
                return window.webkit.messageHandlers.fleetSecrets.postMessage({
                  type: 'authenticateSecret',
                  reason: String(reason || 'reveal a secret')
                });
              },
              copySecret: function(text) {
                return window.webkit.messageHandlers.fleetSecrets.postMessage({
                  type: 'copySecret',
                  text: String(text ?? '')
                });
              }
            };
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        ucc.addUserScript(appScript)
        if #available(macOS 26.0, *) {
            // The page leaves its pane and active pill unpainted and reports their frames instead.
            ucc.addUserScript(WKUserScript(
                source: "document.documentElement.classList.add('native-glass');",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
            glass = GlassUnderlay(frame: effect.bounds)
        } else {
            glass = nil
        }
        config.userContentController = ucc

        let web = FleetWebView(frame: effect.bounds, configuration: config)
        web.autoresizingMask = [.width, .height]
        web.setValue(false, forKey: "drawsBackground")
        web.allowsBackForwardNavigationGestures = true
        self.webView = web

        super.init()

        ucc.add(self, name: "fleetApp")
        ucc.addScriptMessageHandler(self, contentWorld: .page, name: "fleetSecrets")
        web.navigationDelegate = self
        web.uiDelegate = self
        win.delegate = self

        let savedZoom = UserDefaults.standard.double(forKey: Self.zoomKey)
        if savedZoom >= 0.7 && savedZoom <= 1.6 {
            zoomLevel = CGFloat(savedZoom)
            web.pageZoom = zoomLevel
        }

        if let glass {
            glass.autoresizingMask = [.width, .height]
            effect.addSubview(glass)
        }
        effect.addSubview(web)
        win.contentView = effect

        syncGlassActiveState()
        positionTrafficLights()
    }

    // MARK: - Window lifecycle & navigation

    func setSuppressActivationRaise(_ suppressed: Bool) {
        window.suppressActivationRaise = suppressed
        if suppressed && window.isMainWindow {
            window.resignMain()
        }
    }

    func show(route: String? = nil) {
        window.suppressActivationRaise = false
        NSApplication.shared.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        positionTrafficLights()

        if loadedHubURL != store.hubURL || !hasLoadedPage || loadError != nil {
            loadHub(route: route)
        } else if let route {
            navigateInPage(route: route)
        }
    }

    func hide() {
        window.orderOut(nil)
    }

    func reload(ignoreCache: Bool = false) {
        if loadedHubURL != store.hubURL || loadError != nil || !hasLoadedPage {
            loadHub(route: nil)
            return
        }
        if ignoreCache {
            webView.reloadFromOrigin()
        } else {
            webView.reload()
        }
    }

    func handleHubURLChanged() {
        hasLoadedPage = false
        loadError = nil
        if window.isVisible {
            loadHub(route: nil)
        }
    }

    func handleConnectionRecovered() {
        guard window.isVisible, loadError != nil else { return }
        loadHub(route: nil)
    }

    func navigateToRoute(_ route: String) {
        if !window.isVisible {
            show(route: route)
            return
        }
        window.makeKeyAndOrderFront(nil)
        if loadedHubURL == store.hubURL && hasLoadedPage && loadError == nil {
            navigateInPage(route: route)
        } else {
            loadHub(route: route)
        }
    }

    func adjustZoom(_ delta: CGFloat?) {
        if let delta {
            let current = webView.pageZoom
            zoomLevel = min(1.5, max(0.75, ((current + delta) * 10).rounded() / 10))
        } else {
            zoomLevel = 1.0
        }
        webView.pageZoom = zoomLevel
        UserDefaults.standard.set(Double(zoomLevel), forKey: Self.zoomKey)
        syncPageZoom()
    }

    /// The page's title sits beside the window buttons, which don't zoom, so the page needs the zoom to line up.
    private func syncPageZoom() {
        webView.evaluateJavaScript(
            "document.documentElement.style.setProperty('--app-zoom', '\(Double(zoomLevel))');",
            completionHandler: nil
        )
    }

    func openSettingsSheet() {
        if !window.isVisible {
            show(route: nil)
        }
        if let existing = settingsSheet {
            existing.makeKeyAndOrderFront(nil)
            return
        }
        let sheet = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 380, height: 210),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        sheet.title = "Fleet Settings"
        sheet.appearance = NSAppearance(named: .darkAqua)
        sheet.backgroundColor = NSColor(red: 0.043, green: 0.043, blue: 0.043, alpha: 1)
        sheet.isReleasedWhenClosed = false
        let root = MainWindowSettingsView(store: store) { [weak self] in
            self?.closeSettingsSheet()
        }
        sheet.contentView = NSHostingView(rootView: root)
        settingsSheet = sheet
        window.beginSheet(sheet) { [weak self] _ in
            self?.settingsSheet = nil
        }
    }

    private func closeSettingsSheet() {
        guard let sheet = settingsSheet else { return }
        window.endSheet(sheet)
        sheet.orderOut(nil)
        settingsSheet = nil
    }

    private func loadHub(route: String?) {
        let hub = store.hubURL
        loadedHubURL = hub
        loadError = nil
        hideOfflineOverlay()
        if #available(macOS 26.0, *) { (glass as? GlassUnderlay)?.reset() }
        let url = MainWindowPolicy.targetURL(base: hub, route: route)
        let req = URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 15)
        webView.load(req)
    }

    private func navigateInPage(route: String) {
        let clean = route.hasPrefix("/") ? route : "/\(route)"
        let escaped = clean.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
        let js = "window.location.hash = '#\(escaped)';"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - Traffic lights layout

    private func positionTrafficLights() {
        guard !window.styleMask.contains(.fullScreen) else { return }
        let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        guard let close = window.standardWindowButton(.closeButton),
              let titlebar = close.superview
        else { return }

        let titlebarHeight = titlebar.bounds.height
        let buttonHeight = close.frame.height
        let y = titlebarHeight - Self.trafficLightOrigin.y - buttonHeight
        for (idx, type) in buttons.enumerated() {
            guard let btn = window.standardWindowButton(type) else { continue }
            var frame = btn.frame
            frame.origin.x = Self.trafficLightOrigin.x + CGFloat(idx) * 20
            frame.origin.y = max(4, y)
            btn.setFrameOrigin(frame.origin)
        }
    }

    func windowDidResize(_ notification: Notification) {
        positionTrafficLights()
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        positionTrafficLights()
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        positionTrafficLights()
    }

    private func syncGlassActiveState() {
        guard #available(macOS 26.0, *), let underlay = glass as? GlassUnderlay else { return }
        underlay.setWindowActive(window.isMainWindow || window.isKeyWindow)
    }

    func windowDidBecomeKey(_ notification: Notification) {
        positionTrafficLights()
        syncGlassActiveState()
    }

    func windowDidResignKey(_ notification: Notification) {
        syncGlassActiveState()
    }

    func windowDidBecomeMain(_ notification: Notification) {
        syncGlassActiveState()
    }

    func windowDidResignMain(_ notification: Notification) {
        syncGlassActiveState()
    }

    // MARK: - Offline overlay

    private func showOfflineOverlay(message: String) {
        loadError = message
        let view = MainWindowOfflineView(
            store: store,
            message: message,
            onRetry: { [weak self] in self?.loadHub(route: nil) },
            onOpenBrowser: { [weak self] in
                guard let self else { return }
                NSWorkspace.shared.open(self.store.hubURL)
            }
        )
        if let existing = offlineHost {
            existing.rootView = view
            existing.isHidden = false
        } else if let container = window.contentView {
            let host = NSHostingView(rootView: view)
            host.frame = container.bounds
            host.autoresizingMask = [.width, .height]
            container.addSubview(host)
            offlineHost = host
        }
    }

    private func hideOfflineOverlay() {
        offlineHost?.isHidden = true
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncPageZoom()
        hasLoadedPage = true
        loadError = nil
        hideOfflineOverlay()
        webView.pageZoom = zoomLevel
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        showOfflineOverlay(message: error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        showOfflineOverlay(message: error.localizedDescription)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if isMainFrame, let machine = MainWindowPolicy.screenMachine(for: url, in: store.snapshot?.machines ?? []) {
            decisionHandler(.cancel)
            store.onOpenScreen?(machine)
            return
        }
        let targetFrameIsNil = navigationAction.targetFrame == nil
        let decision = MainWindowPolicy.classify(
            url: url,
            hubURL: store.hubURL,
            isMainFrame: isMainFrame,
            targetFrameIsNil: targetFrameIsNil,
            shouldPerformDownload: navigationAction.shouldPerformDownload
        )
        switch decision {
        case .allow:
            decisionHandler(.allow)
        case .download:
            decisionHandler(.download)
        case .openExternal:
            if let link = RexLink.parse(url.absoluteString) {
                store.openRex(link)
            } else {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
        case .cancel:
            decisionHandler(.cancel)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
    ) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
        activeDownloads[ObjectIdentifier(download)] = download
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
        activeDownloads[ObjectIdentifier(download)] = download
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
            Task { @MainActor in
                completionHandler(result == .OK ? panel.url : nil)
            }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        activeDownloads.removeValue(forKey: ObjectIdentifier(download))
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        activeDownloads.removeValue(forKey: ObjectIdentifier(download))
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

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
            Task { @MainActor in
                completionHandler(result == .OK ? panel.urls : nil)
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Fleet"
        alert.informativeText = message
        alert.beginSheetModal(for: window) { _ in
            Task { @MainActor in completionHandler() }
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "Fleet"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { resp in
            Task { @MainActor in completionHandler(resp == .alertFirstButtonReturn) }
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard MainWindowPolicy.isTrustedBridgeMessage(
            isMainFrame: message.frameInfo.isMainFrame,
            frameURL: message.frameInfo.request.url,
            hubURL: store.hubURL
        ) else { return }
        guard message.name == "fleetApp",
              let body = message.body as? [String: Any],
              let type = body["type"] as? String
        else { return }
        switch type {
        case "glass":
            if #available(macOS 26.0, *),
               let layout = GlassLayout(message: body, viewWidth: webView.bounds.width) {
                (glass as? GlassUnderlay)?.apply(layout)
            }
        case "copyText":
            if let text = body["text"] as? String {
                let pb = NSPasteboard.general
                pb.clearContents()
                pb.setString(text, forType: .string)
            }
        case "openExternal":
            if let raw = body["url"] as? String,
               let url = URL(string: raw),
               let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) {
                NSWorkspace.shared.open(url)
            }
        default:
            break
        }
    }

    // MARK: - WKScriptMessageHandlerWithReply (Secrets & Biometrics bridge)

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor (Any?, String?) -> Void
    ) {
        guard MainWindowPolicy.isTrustedBridgeMessage(
            isMainFrame: message.frameInfo.isMainFrame,
            frameURL: message.frameInfo.request.url,
            hubURL: store.hubURL
        ) else {
            replyHandler(nil, "Untrusted frame or origin.")
            return
        }
        guard message.name == "fleetSecrets",
              let body = message.body as? [String: Any],
              let type = body["type"] as? String
        else {
            replyHandler(nil, "Invalid bridge message.")
            return
        }
        switch type {
        case "authenticateSecret":
            let reason = (body["reason"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "reveal a secret"
            Task { @MainActor in
                let result = await store.authenticateForSecret(reason: reason)
                switch result {
                case .authenticated:
                    replyHandler(["ok": true], nil)
                case .cancelled:
                    replyHandler(["ok": false, "cancelled": true, "error": "Authentication cancelled."], nil)
                case .unavailable(let msg), .failed(let msg):
                    replyHandler(["ok": false, "cancelled": false, "error": msg], nil)
                }
            }
        case "copySecret":
            guard let text = body["text"] as? String else {
                replyHandler(nil, "Missing secret text.")
                return
            }
            ConcealedPasteboard.shared.copySecret(text)
            replyHandler(["ok": true], nil)
        default:
            replyHandler(nil, "Unsupported bridge action.")
        }
    }
}

/// WKWebView subclass that makes the Lumex-style sidebar titlebar & top inset natively draggable.
@MainActor
private final class FleetWebView: WKWebView {
    override func mouseDown(with event: NSEvent) {
        guard let window, !window.styleMask.contains(.fullScreen) else {
            super.mouseDown(with: event)
            return
        }
        let loc = event.locationInWindow
        let yFromTop = window.frame.height - loc.y
        let sidebarWidth: CGFloat = window.frame.width <= 860 ? 176 : 220
        let inTrafficLights = loc.x <= 76 && yFromTop <= 34
        let inSidebarTitlebar = loc.x < sidebarWidth && yFromTop <= 48 && !inTrafficLights
        let inTopInset = yFromTop <= 14 && !inTrafficLights

        if inSidebarTitlebar || inTopInset {
            if event.clickCount == 2 {
                window.performZoom(nil)
            } else {
                window.performDrag(with: event)
            }
            return
        }
        super.mouseDown(with: event)
    }
}

// MARK: - Native Offline Fallback & Settings Sheet

struct MainWindowOfflineView: View {
    let store: FleetStore
    let message: String
    var onRetry: () -> Void
    var onOpenBrowser: () -> Void
    @ViewState private var draft = ""
    @ViewState private var isInvalid = false

    var body: some View {
        ZStack {
            Theme.background.ignoresSafeArea()
            VStack(spacing: 16) {
                Image(systemName: "server.rack")
                    .font(.system(size: 28, weight: .light))
                    .foregroundStyle(Theme.muted)
                VStack(spacing: 5) {
                    Text("Cannot connect to Hub")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(Theme.text)
                    Text(message)
                        .font(Theme.body)
                        .foregroundStyle(Theme.text2)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 340)
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("Hub address")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(Theme.muted)
                    HStack(spacing: 6) {
                        TextField("Hub address", text: $draft, prompt: Text(HubClient.defaultURL.absoluteString))
                            .textFieldStyle(.plain)
                            .font(Theme.mono)
                            .padding(.horizontal, 9)
                            .frame(width: 240, height: 28)
                            .background(Theme.control, in: .rect(cornerRadius: Theme.radius))
                            .overlay {
                                RoundedRectangle(cornerRadius: Theme.radius)
                                    .strokeBorder(isInvalid ? Theme.red : Theme.border)
                            }
                            .onSubmit { save() }
                            .onChange(of: draft) { isInvalid = false }
                        Button("Connect") { save() }
                            .buttonStyle(FleetButtonStyle(kind: .primary))
                    }
                    if isInvalid {
                        Text("Enter a valid http:// or https:// address.")
                            .font(.system(size: 11))
                            .foregroundStyle(Theme.red)
                    }
                }
                .padding(14)
                .background(Theme.control, in: .rect(cornerRadius: 16))
                .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Theme.border) }

                HStack(spacing: 8) {
                    Button("Retry", action: onRetry)
                        .buttonStyle(FleetButtonStyle())
                    Button("Open in Browser", action: onOpenBrowser)
                        .buttonStyle(FleetButtonStyle(kind: .quiet))
                }
            }
            .padding(32)
        }
        .foregroundStyle(Theme.text)
        .environment(\.colorScheme, .dark)
        .onAppear { draft = store.hubURL.absoluteString }
    }

    private func save() {
        if store.saveHubURL(draft) {
            onRetry()
        } else {
            isInvalid = true
        }
    }
}

private struct MainWindowSettingsView: View {
    let store: FleetStore
    var onClose: () -> Void
    @ViewState private var draft = ""
    @ViewState private var isInvalid = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Hub address")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Theme.text2)
            TextField("Hub address", text: $draft, prompt: Text(HubClient.defaultURL.absoluteString))
                .textFieldStyle(.plain)
                .font(Theme.mono)
                .padding(.horizontal, 9)
                .frame(height: 28)
                .background(Theme.control, in: .rect(cornerRadius: Theme.radius))
                .overlay {
                    RoundedRectangle(cornerRadius: Theme.radius)
                        .strokeBorder(isInvalid ? Theme.red : Theme.border)
                }
                .onSubmit { save(draft) }
                .onChange(of: draft) { isInvalid = false }
            if isInvalid {
                Text("Invalid Hub address.")
                    .font(Theme.body)
                    .foregroundStyle(Theme.red)
            } else {
                Text("Used by both the main window and the menu bar popover.")
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.muted)
            }
            Separator()
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Require Touch ID to reveal secrets")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Theme.text)
                    Text("Applies to both the popover and the main window.")
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.muted)
                }
                Spacer(minLength: 8)
                Toggle("Require Touch ID to reveal secrets", isOn: Binding(
                    get: { store.requireTouchIDForSecrets },
                    set: { store.setRequireTouchID($0) }
                ))
                .toggleStyle(.switch)
                .controlSize(.mini)
                .labelsHidden()
                .tint(Theme.green)
            }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                Button("Reset") { save(HubClient.defaultURL.absoluteString) }
                    .buttonStyle(FleetButtonStyle(kind: .quiet))
                Spacer()
                Button("Cancel", action: onClose)
                    .buttonStyle(FleetButtonStyle())
                Button("Save") { save(draft) }
                    .buttonStyle(FleetButtonStyle(kind: .primary))
            }
        }
        .padding(18)
        .frame(width: 380, height: 210)
        .background(Theme.background)
        .foregroundStyle(Theme.text)
        .environment(\.colorScheme, .dark)
        .onAppear { draft = store.hubURL.absoluteString }
    }

    private func save(_ text: String) {
        if store.saveHubURL(text) {
            onClose()
        } else {
            isInvalid = true
        }
    }
}
