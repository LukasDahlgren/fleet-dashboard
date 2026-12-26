import AppKit

/// `rex://session/<id>` opens a session in the Rex app. No other rex:// link is ever opened.
enum RexLink {
    static func parse(_ text: String) -> URL? {
        guard text.wholeMatch(of: /rex:\/\/session\/session:[0-9a-f-]{36}/) != nil else { return nil }
        return URL(string: text)
    }

    /// Bringing Rex forward while it has no window makes it start a session of its own next to the linked one.
    /// So send the link in the background, wait for the window it opens, and only then bring Rex forward.
    @MainActor
    static func open(_ url: URL) async throws {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        let rex = try await NSWorkspace.shared.open(url, configuration: configuration)
        for _ in 0..<40 where !hasWindow(rex.processIdentifier) {
            try await Task.sleep(for: .milliseconds(50))
        }
        if let id = rex.bundleIdentifier { NSApp.yieldActivation(toApplicationWithBundleIdentifier: id) }
        rex.activate()
    }

    private static func hasWindow(_ pid: pid_t) -> Bool {
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        return windows?.contains {
            $0[kCGWindowOwnerPID as String] as? pid_t == pid && $0[kCGWindowLayer as String] as? Int == 0
        } ?? false
    }
}
