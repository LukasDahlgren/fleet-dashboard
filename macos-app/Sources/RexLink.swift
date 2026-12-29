import AppKit

/// `rex://session/<id>` opens a session in the Rex app. No other rex:// link is ever opened.
enum RexLink {
    static func parse(_ text: String) -> URL? {
        guard text.wholeMatch(of: /rex:\/\/session\/session:[0-9a-f-]{36}/) != nil else { return nil }
        return URL(string: text)
    }

    /// Bringing Rex forward while it has no window makes it start a session of its own next to the linked one.
    /// When Rex already has a window, open directly with `activates = true` so LaunchServices brings it forward
    /// even when Fleet isn't the active app (e.g. from the menu bar popover). Otherwise send the link in the
    /// background, wait for the window it opens, and then activate it.
    @MainActor
    static func open(_ url: URL) async throws {
        if alreadyHasWindow(for: url) {
            let activating = NSWorkspace.OpenConfiguration()
            activating.activates = true
            _ = try await NSWorkspace.shared.open(url, configuration: activating)
            return
        }

        let background = NSWorkspace.OpenConfiguration()
        background.activates = false
        let rex = try await NSWorkspace.shared.open(url, configuration: background)
        for _ in 0..<40 where !hasWindow(rex.processIdentifier) {
            try await Task.sleep(for: .milliseconds(50))
        }
        if NSApp.isActive {
            if let id = rex.bundleIdentifier { NSApp.yieldActivation(toApplicationWithBundleIdentifier: id) }
            rex.activate()
        } else if let bundleURL = rex.bundleURL {
            // Yielding activation only works while Fleet is active; LaunchServices activation works from the popover too.
            let activating = NSWorkspace.OpenConfiguration()
            activating.activates = true
            _ = try? await NSWorkspace.shared.openApplication(at: bundleURL, configuration: activating)
            rex.activate()
        } else {
            rex.activate()
        }
    }

    @MainActor
    private static func alreadyHasWindow(for url: URL) -> Bool {
        guard let appURL = NSWorkspace.shared.urlForApplication(toOpen: url),
              let bundleId = Bundle(url: appURL)?.bundleIdentifier
        else { return false }
        return NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
            .contains { hasWindow($0.processIdentifier) }
    }

    private static func hasWindow(_ pid: pid_t) -> Bool {
        // Omit `.optionOnScreenOnly` so an existing Rex window on another Space still counts.
        let windows = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        return windows?.contains {
            guard $0[kCGWindowOwnerPID as String] as? pid_t == pid,
                  $0[kCGWindowLayer as String] as? Int == 0
            else { return false }
            if let bounds = $0[kCGWindowBounds as String] as? [String: Any],
               let width = bounds["Width"] as? Double,
               let height = bounds["Height"] as? Double {
                return width >= 100 && height >= 100
            }
            return true
        } ?? false
    }
}
