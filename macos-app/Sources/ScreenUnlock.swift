import AppKit
import LocalAuthentication
import WebKit

/// Unlocks a PC from its screen's window: Touch ID or the Mac's password, then Fleet types the PIN on the lock screen.
/// The PIN comes from this Mac's Keychain and never passes through the Hub.
@MainActor
final class ScreenUnlock {
    private let machineId: String
    private let name: String
    private let hub: HubClient
    private let web: WKWebView
    private let card = NSVisualEffectView()
    private let label = NSTextField(labelWithString: "")
    private let button = NSButton(title: "Unlock", target: nil, action: nil)
    private var watch: Task<Void, Never>?
    private var isBusy = false
    /// Asks by itself once per window, so a cancelled prompt doesn't come back.
    private var hasAsked = false
    private var isHolding = false
    /// Windows asks for more than the PIN after a few wrong ones.
    private var failures = 0

    private static let maxFailures = 2
    private static let checkEvery: Duration = .seconds(5)
    /// The PC locks itself when it hasn't heard from Fleet for 90 seconds.
    private static let holdEvery: TimeInterval = 15
    private var lastHold = Date.distantPast

    init(machineId: String, name: String, hub: HubClient, web: WKWebView, in root: NSView) {
        self.machineId = machineId
        self.name = name
        self.hub = hub
        self.web = web
        build(in: root)
    }

    /// Follows the lock for as long as the window is open.
    func start() {
        guard watch == nil else { return }
        watch = Task { [weak self] in
            while !Task.isCancelled {
                await self?.check()
                try? await Task.sleep(for: Self.checkEvery)
            }
        }
    }

    func stop() {
        watch?.cancel()
        watch = nil
        card.isHidden = true
    }

    private func check() async {
        guard !isBusy, let lock = try? await hub.lockState(machineId: machineId), !isBusy, !Task.isCancelled else { return }
        card.isHidden = !lock.locked
        if lock.locked {
            isHolding = false
            if label.stringValue.isEmpty { label.stringValue = "\(name) is locked" }
            if !hasAsked, web.window?.isKeyWindow == true { unlock() }
            return
        }
        failures = 0
        label.stringValue = ""
        // A window opened again soon after takes over from the last one.
        if lock.held { isHolding = true }
        if isHolding, Date().timeIntervalSince(lastHold) >= Self.holdEvery - 1 {
            lastHold = Date()
            try? await hub.holdUnlocked(machineId: machineId)
        }
    }

    @objc private func unlock() {
        guard !isBusy else { return }
        isBusy = true
        hasAsked = true
        button.isEnabled = false
        label.stringValue = "Unlocking \(name)…"
        Task {
            let problem = await attempt()
            isBusy = false
            button.isEnabled = true
            label.stringValue = problem ?? ""
            card.isHidden = problem == nil
            web.window?.makeFirstResponder(web)
        }
    }

    /// Nil when the PC is unlocked, or what to show instead.
    private func attempt() async -> String? {
        guard failures < Self.maxFailures else { return "The PIN didn't work twice. Type it yourself this time." }
        switch await SecretAuthenticator.live.evaluate("unlock \(name)") {
        case .authenticated: break
        case .cancelled: return "\(name) is locked"
        case .unavailable: return "Touch ID and the Mac password aren't available."
        case .failed(let message): return message
        }
        guard let pin = await Self.readPIN(for: machineId) else { return "No PIN for \(name) is saved in this Mac's Keychain." }
        guard await ScreenPage.pictureReady(in: web) else { return "The screen isn't showing yet. Try again." }
        // Someone may have unlocked it since, and the PIN must not end up in another app.
        guard let lock = try? await hub.lockState(machineId: machineId) else { return "The Hub didn't answer." }
        if lock.locked {
            failures += 1
            guard await ScreenPage.typePIN(pin, in: web) else { return "Couldn't type the PIN." }
            if await !unlocks(within: 5) {
                await ScreenPage.pressEnter(in: web)
                if await !unlocks(within: 8) { return "\(name) is still locked. Check what its screen says." }
            }
        }
        failures = 0
        isHolding = true
        lastHold = Date()
        try? await hub.holdUnlocked(machineId: machineId)
        return nil
    }

    private func unlocks(within seconds: TimeInterval) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            try? await Task.sleep(for: .seconds(1))
            if let lock = try? await hub.lockState(machineId: machineId), !lock.locked { return true }
        }
        return false
    }

    /// Through the `security` tool, which saved it, so macOS doesn't ask again after each update of Fleet.
    private nonisolated static func readPIN(for id: String) async -> String? {
        await withCheckedContinuation { done in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                let output = Pipe()
                process.executableURL = URL(fileURLWithPath: "/usr/bin/security")
                process.arguments = ["find-generic-password", "-a", "fleet-dashboard", "-s", "fleet-unlock-\(id)", "-w"]
                process.standardOutput = output
                process.standardError = FileHandle.nullDevice
                guard (try? process.run()) != nil else { return done.resume(returning: nil) }
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                done.resume(returning: process.terminationStatus == 0 ? parsePIN(data) : nil)
            }
        }
    }

    /// Only what the lock screen can be typed with.
    nonisolated static func parsePIN(_ data: Data) -> String? {
        var text = String(decoding: data, as: UTF8.self)
        if text.hasSuffix("\n") { text.removeLast() }
        guard (4...127).contains(text.utf8.count), text.utf8.allSatisfy({ (0x20...0x7e).contains($0) }) else { return nil }
        return text
    }

    private func build(in root: NSView) {
        card.material = .hudWindow
        card.state = .active
        card.wantsLayer = true
        card.layer?.cornerRadius = 14
        card.isHidden = true
        label.textColor = .labelColor
        label.font = .systemFont(ofSize: 13, weight: .medium)
        button.target = self
        button.action = #selector(unlock)
        button.bezelStyle = .rounded
        let stack = NSStackView(views: [label, button])
        stack.spacing = 12
        stack.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 10, right: 12)
        stack.translatesAutoresizingMaskIntoConstraints = false
        card.translatesAutoresizingMaskIntoConstraints = false
        card.addSubview(stack)
        root.addSubview(card)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: card.topAnchor),
            stack.bottomAnchor.constraint(equalTo: card.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: card.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: card.trailingAnchor),
            card.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            card.bottomAnchor.constraint(equalTo: root.bottomAnchor, constant: -24),
        ])
    }
}
