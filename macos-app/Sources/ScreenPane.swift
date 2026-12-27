import AppKit
import SwiftUI
import WebKit

/// A machine's live screen over the main window. TailRemote's page can't be shown inside the dashboard page,
/// so it gets a web view of its own. That view has none of Fleet's bridges.
@MainActor
final class ScreenPane: NSObject, WKNavigationDelegate, WKUIDelegate {
    let view: NSView
    private let web: WKWebView
    private let home: URL
    private let message = NSTextField(wrappingLabelWithString: "")
    private weak var downloads: WKDownloadDelegate?
    private var retry: Task<Void, Never>?

    private static let barHeight: CGFloat = 46
    private static let retryDelay: Duration = .seconds(4)

    init(name: String, url: URL, frame: NSRect, downloads: WKDownloadDelegate, onClose: @escaping () -> Void) {
        home = url
        self.downloads = downloads
        let root = ScreenBackdrop(frame: frame)
        root.autoresizingMask = [.width, .height]
        view = root

        let config = WKWebViewConfiguration()
        config.preferences.isElementFullscreenEnabled = true
        config.mediaTypesRequiringUserActionForPlayback = []
        web = WKWebView(
            frame: NSRect(x: 0, y: 0, width: frame.width, height: max(0, frame.height - Self.barHeight)),
            configuration: config
        )
        super.init()

        web.autoresizingMask = [.width, .height]
        web.underPageBackgroundColor = .black
        web.navigationDelegate = self
        web.uiDelegate = self
        root.addSubview(web)

        message.alignment = .center
        message.textColor = .secondaryLabelColor
        message.font = .systemFont(ofSize: 13)
        message.frame = NSRect(x: 40, y: frame.height / 2 - 30, width: max(0, frame.width - 80), height: 60)
        message.autoresizingMask = [.width, .minYMargin, .maxYMargin]
        message.isHidden = true
        root.addSubview(message)

        let title = NSTextField(labelWithString: name)
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = .labelColor
        title.frame = NSRect(x: 90, y: frame.height - Self.barHeight + 14, width: 300, height: 18)
        title.autoresizingMask = [.minYMargin]
        root.addSubview(title)

        let close = NSHostingView(rootView: Button("Back to Fleet", action: onClose)
            .buttonStyle(FleetButtonStyle())
            .environment(\.colorScheme, .dark))
        let size = close.fittingSize
        close.frame = NSRect(
            x: frame.width - size.width - 12, y: frame.height - (Self.barHeight + size.height) / 2,
            width: size.width, height: size.height
        )
        close.autoresizingMask = [.minXMargin, .minYMargin]
        root.addSubview(close)
        load()
    }

    /// Ends the session: the page disconnects when its web view goes.
    func close() {
        retry?.cancel()
        web.stopLoading()
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.loadHTMLString("", baseURL: nil)
        view.removeFromSuperview()
    }

    func focus() {
        view.window?.makeFirstResponder(web)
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

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        message.isHidden = true
        web.isHidden = false
        focus()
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
        download.delegate = downloads
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = downloads
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor ([URL]?) -> Void
    ) {
        guard let window = view.window else { return completionHandler(nil) }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { result in
            Task { @MainActor in completionHandler(result == .OK ? panel.urls : nil) }
        }
    }
}

/// Dark background whose top bar drags the window.
private final class ScreenBackdrop: NSView {
    override func draw(_ dirtyRect: NSRect) {
        NSColor(red: 0.055, green: 0.055, blue: 0.055, alpha: 1).setFill()
        dirtyRect.fill()
    }

    override func mouseDown(with event: NSEvent) {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        if event.clickCount == 2 { window.performZoom(nil) } else { window.performDrag(with: event) }
    }
}
