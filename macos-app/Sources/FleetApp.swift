import SwiftUI
import AppKit
import Carbon.HIToolbox

/// Pure URL scheme router shared with `--self-test`.
enum AppURLRouter {
    enum Destination: Equatable {
        case window(route: String)
        case popover(tab: FleetStore.Tab, pinned: Bool)
    }

    static func parse(_ url: URL) -> Destination? {
        guard let scheme = url.scheme?.lowercased() else { return nil }
        let host = (url.host ?? "").lowercased()
        let path = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))

        switch scheme {
        case "fleetbar":
            if host == "drop" {
                return .popover(tab: .drop, pinned: true)
            }
            return .popover(tab: .fleet, pinned: false)
        case "fleet":
            if host == "popover" {
                let isDrop = path.lowercased() == "drop"
                return .popover(tab: isDrop ? .drop : .fleet, pinned: isDrop)
            }
            if host == "drop" {
                return .window(route: "/drop")
            }
            if host == "machine", !path.isEmpty {
                return .window(route: "/machine/\(path)")
            }
            return .window(route: "/")
        default:
            return nil
        }
    }
}

@main
enum Main {
    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        switch args.first {
        case "--self-test":
            let hub = args.dropFirst().first.map { HubClient.parseURL($0) } ?? HubClient.defaultURL
            guard let hub else {
                print("Not a Hub address: \(args[1])")
                exit(2)
            }
            Task { exit(await SelfTest.run(hub: hub) ? 0 : 1) }
            // Keep thread 0 alive (pthread_main_np() == 1) so WebKit can initialize in --self-test.
            RunLoop.main.add(Port(), forMode: .default)
            RunLoop.main.run()
        case "--render":
            guard args.count == 2 else {
                print("Usage: Fleet --render <folder>")
                exit(2)
            }
            MainActor.assumeIsolated { exit(Render.run(folder: args[1]) ? 0 : 1) }
        default:
            let startInBackground = args.contains("--background")
            MainActor.assumeIsolated {
                let app = NSApplication.shared
                app.setActivationPolicy(.regular)
                let delegate = AppDelegate(startInBackground: startInBackground)
                app.delegate = delegate
                app.run()
            }
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate {
    private let store = FleetStore()
    private let startInBackground: Bool
    private var mainWindow: MainWindowController?
    private let screens = ScreenWindows()
    private lazy var screenMenu = ScreenMenu(screens: screens)
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var popoverHost: NSHostingController<PopoverView>!
    private var lastPopoverHeight: CGFloat = 0
    private var dropNotifications: DropNotificationCenter?
    private var lastIconKey: String?
    private var workspaceObservers: [NSObjectProtocol] = []
    private var hotKeyRef: EventHotKeyRef?
    private var hotKeyHandler: EventHandlerRef?
    private var keyMonitor: Any?
    private var outsideClickMonitor: Any?
    /// The app ⌘Ö was pressed in, which gets focus back when the popover closes.
    private var previousApp: NSRunningApplication?
    private var clearSuppressionTask: Task<Void, Never>?
    private var fallbackActivationTask: Task<Void, Never>?

    init(startInBackground: Bool = false) {
        self.startInBackground = startInBackground
        super.init()
    }

    private func ensureMainWindow() -> MainWindowController {
        if let mainWindow { return mainWindow }
        let controller = MainWindowController(store: store)
        mainWindow = controller
        return controller
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        MainMenu.install(target: self, screenMenu: screenMenu)
        store.start()

        let popover = NSPopover()
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
        popover.appearance = NSAppearance(named: .darkAqua)
        let host = NSHostingController(rootView: PopoverView(
            store: store,
            onPreferredHeightChange: { [weak self] height in
                self?.updatePopoverHeight(height)
            }
        ))
        host.sizingOptions = []
        popover.contentViewController = host
        self.popoverHost = host
        self.popover = popover

        store.onRequestClose = { [weak self] in
            self?.closePopover()
        }
        store.onPinChanged = { [weak self] pinned in
            self?.applyPinned(pinned)
        }
        store.onActivatePopover = { [weak self] in
            self?.activatePopoverOnly()
        }
        store.onOpenScreen = { [weak self] machine in
            guard let self else { return }
            self.closePopover()
            self.screens.show(machine, title: self.store.machineLabel(machine), hub: HubClient(baseURL: self.store.hubURL))
        }
        store.onOpenMainWindow = { [weak self] route in
            self?.closePopover()
            self?.ensureMainWindow().show(route: route)
        }
        store.onHubURLChanged = { [weak self] in
            self?.mainWindow?.handleHubURLChanged()
        }
        store.onConnectionChanged = { [weak self] _ in
            self?.updateIcon(isDragging: false)
        }
        store.onConnectionRecovered = { [weak self] in
            self?.mainWindow?.handleConnectionRecovered()
        }

        let notifier = DropNotificationCenter()
        notifier.shouldShowBanner = { [weak self] in
            guard let self else { return true }
            return !(self.popover.isShown && self.store.activeTab == .drop)
        }
        notifier.onOpenDrop = { [weak self] in
            guard let self else { return }
            self.closePopover()
            self.ensureMainWindow().show(route: "/drop")
        }
        notifier.start()
        self.dropNotifications = notifier
        store.onNewDropItems = { [weak self] items in
            self?.dropNotifications?.notify(items)
        }

        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        self.statusItem = item
        if let button = item.button {
            updateIcon(isDragging: false)
            button.target = self
            button.action = #selector(togglePopover)
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])

            let dropView = DropReceiverView(frame: button.bounds)
            dropView.autoresizingMask = [.width, .height]
            dropView.onTargeted = { [weak self] isTargeted in
                guard let self else { return }
                self.updateIcon(isDragging: isTargeted)
                if isTargeted {
                    self.store.activeTab = .drop
                    self.showPopover(pinned: true, activate: false)
                }
            }
            dropView.onFiles = { [weak self] urls in
                guard let self else { return }
                self.updateIcon(isDragging: false)
                self.store.stageDrop(files: urls)
                self.showPopover(pinned: true, activate: true)
            }
            dropView.onText = { [weak self] text in
                guard let self else { return }
                self.updateIcon(isDragging: false)
                self.store.stageDrop(text: text)
                self.showPopover(pinned: true, activate: true)
            }
            dropView.onImage = { [weak self] data in
                guard let self else { return }
                self.updateIcon(isDragging: false)
                self.store.stageDrop(imageData: data)
                self.showPopover(pinned: true, activate: true)
            }
            dropView.onFailure = { [weak self] in self?.store.dropFailed() }
            button.addSubview(dropView)
        }

        registerDropHotKey()

        // Esc closes the popover when pinned on top; ⌘V on the Drop tab also takes files and images.
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.popover.isShown else { return event }
            if event.modifierFlags.intersection([.command, .shift, .option, .control]) == .command,
               event.charactersIgnoringModifiers?.lowercased() == "v",
               let window = event.window, window === self.popover.contentViewController?.view.window,
               self.store.activeTab == .drop {
                let focused = self.store.isDropFieldFocused
                // Another text field, such as the Hub address, pastes for itself.
                if !focused, window.firstResponder is NSText { return event }
                return self.store.pasteIntoDrop(fieldFocused: focused) ? nil : event
            }
            guard event.keyCode == 53 else { return event }
            if self.store.hasStagedAttachment {
                self.store.clearStagedDrop()
            } else {
                self.closePopoverReturningFocus()
            }
            return nil
        }

        // A transient popover may miss clicks in other apps while Fleet isn't active.
        outsideClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.popover.isShown, !self.store.isPinnedOpen else { return }
                // The icon's own click toggles the popover.
                if self.statusItem.button?.window?.frame.contains(NSEvent.mouseLocation) == true { return }
                self.closePopover()
            }
        }

        // Pause background polling & SSE during system/screen sleep and reconnect cleanly on wake.
        let wsCenter = NSWorkspace.shared.notificationCenter
        workspaceObservers = [
            wsCenter.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.store.handleSystemWillSleep() }
            },
            wsCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.store.handleSystemDidWake() }
            },
            wsCenter.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.store.handleScreensDidSleep() }
            },
            wsCenter.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.store.handleScreensDidWake() }
            },
        ]

        if !startInBackground {
            ensureMainWindow().show(route: nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        for observer in workspaceObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
        }
        workspaceObservers.removeAll()
        screens.closeAll()
        store.flushCacheSync()
        ConcealedPasteboard.shared.clearIfUnchanged()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        fallbackActivationTask?.cancel()
        fallbackActivationTask = nil
        if clearSuppressionTask != nil {
            DispatchQueue.main.async { [weak self] in
                self?.clearWindowSuppression()
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        clearWindowSuppression()
        if !flag {
            ensureMainWindow().show(route: nil)
        } else {
            NSApplication.shared.activate(ignoringOtherApps: true)
        }
        return false
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            guard let dest = AppURLRouter.parse(url) else { continue }
            switch dest {
            case .window(let route):
                closePopover()
                ensureMainWindow().show(route: route)
            case .popover(let tab, let pinned):
                store.activeTab = tab
                showPopover(pinned: pinned, activate: !pinned)
                if tab == .drop { Task { await store.refreshDropIfNeeded() } }
            }
        }
    }

    // MARK: - Menu actions

    @objc func openDashboardWindow() {
        closePopover()
        ensureMainWindow().show(route: nil)
    }

    @objc func showOverview() {
        closePopover()
        ensureMainWindow().navigateToRoute("/")
    }

    @objc func showDrop() {
        closePopover()
        ensureMainWindow().navigateToRoute("/drop")
    }

    @objc func openSettings() {
        closePopover()
        ensureMainWindow().openSettingsSheet()
    }

    @objc func openHubInBrowser() {
        NSWorkspace.shared.open(store.hubURL)
    }

    @objc func reloadMainWindow() {
        if let screen = screens.key { return screen.reload() }
        mainWindow?.reload(ignoreCache: false)
        Task {
            await store.refresh(fresh: true)
            await store.refreshDrop()
        }
    }

    @objc func forceReloadMainWindow() {
        if let screen = screens.key { return screen.reload() }
        mainWindow?.reload(ignoreCache: true)
        Task {
            await store.refresh(fresh: true)
            await store.refreshDrop()
        }
    }

    @objc func zoomIn() {
        if screens.key == nil { mainWindow?.adjustZoom(0.1) }
    }

    @objc func zoomOut() {
        if screens.key == nil { mainWindow?.adjustZoom(-0.1) }
    }

    @objc func zoomReset() {
        if screens.key == nil { mainWindow?.adjustZoom(nil) }
    }

    // MARK: - Global ⌘Ö Drop shortcut

    private func registerDropHotKey() {
        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, userData in
                guard let userData else { return noErr }
                MainActor.assumeIsolated {
                    Unmanaged<AppDelegate>.fromOpaque(userData).takeUnretainedValue().handleDropHotKey()
                }
                return noErr
            },
            1,
            &eventSpec,
            selfPtr,
            &hotKeyHandler
        )
        guard status == noErr else { return }

        let keyCode = Self.keyCodeForCharacter("ö") ?? UInt32(kVK_ANSI_Semicolon)
        let hotKeyID = EventHotKeyID(signature: 0x464C4554, id: 1) // 'FLET'
        RegisterEventHotKey(keyCode, UInt32(cmdKey), hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
    }

    private static func keyCodeForCharacter(_ target: String) -> UInt32? {
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let rawPtr = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
        else { return nil }
        let layoutData = Unmanaged<CFData>.fromOpaque(rawPtr).takeUnretainedValue()
        guard let bytes = CFDataGetBytePtr(layoutData) else { return nil }
        let layoutPtr = UnsafeRawPointer(bytes).assumingMemoryBound(to: UCKeyboardLayout.self)
        let kbdType = UInt32(LMGetKbdType())
        for code in UInt16(0)..<UInt16(128) {
            var deadKeyState: UInt32 = 0
            var chars = [UniChar](repeating: 0, count: 4)
            var len = 0
            let err = UCKeyTranslate(
                layoutPtr, code, UInt16(kUCKeyActionDown), 0, kbdType,
                OptionBits(kUCKeyTranslateNoDeadKeysBit), &deadKeyState, chars.count, &len, &chars
            )
            if err == noErr, len > 0 {
                let s = String(utf16CodeUnits: chars, count: len).lowercased()
                if s == target.lowercased() { return UInt32(code) }
            }
        }
        return nil
    }

    /// Global ⌘Ö: opens Drop pinned on top (so you can drag from Finder without dismissing), or closes if already on Drop.
    private func handleDropHotKey() {
        if popover.isShown && store.activeTab == .drop {
            closePopoverReturningFocus()
            return
        }
        if !NSApplication.shared.isActive {
            previousApp = NSWorkspace.shared.frontmostApplication
        }
        store.activeTab = .drop
        // Typing needs the app to be active.
        showPopover(pinned: true, activate: true)
        Task { await store.refreshDropIfNeeded() }
    }

    private func applyPinned(_ pinned: Bool) {
        store.isPinnedOpen = pinned
        popover?.behavior = pinned ? .applicationDefined : .transient
    }

    private func updateIcon(isDragging: Bool) {
        guard let button = statusItem?.button else { return }
        let isUnreachable = if case .unreachable = store.connection { true } else { false }
        let symbol = isDragging ? "tray.and.arrow.down.fill" : isUnreachable ? "exclamationmark.triangle" : "server.rack"
        let title = store.title
        let key = "\(symbol)|\(title)"
        guard key != lastIconKey else { return }
        lastIconKey = key
        let img = NSImage(systemSymbolName: symbol, accessibilityDescription: "Fleet: \(title)")
        img?.isTemplate = true
        button.image = img
    }

    @objc func togglePopover() {
        if popover.isShown {
            closePopover()
        } else {
            // Activating would also bring the main window in front of other apps.
            showPopover(pinned: false, activate: false)
            popover.contentViewController?.view.window?.makeKey()
        }
    }

    private func updatePopoverHeight(_ rawHeight: CGFloat) {
        let clamped = min(max(ceil(rawHeight), 120), 760)
        guard abs(clamped - lastPopoverHeight) >= 1 else { return }
        lastPopoverHeight = clamped
        let target = NSSize(width: PopoverView.width, height: clamped)
        guard popover.isShown else {
            popover.contentSize = target
            return
        }
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if reduceMotion {
            popover.contentSize = target
        } else {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.24
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                ctx.allowsImplicitAnimation = true
                popover.contentSize = target
            }
        }
    }

    private func setWindowSuppression(_ suppressed: Bool) {
        mainWindow?.setSuppressActivationRaise(suppressed)
        screens.setSuppressActivationRaise(suppressed)
    }

    private func clearWindowSuppression() {
        clearSuppressionTask?.cancel()
        clearSuppressionTask = nil
        fallbackActivationTask?.cancel()
        fallbackActivationTask = nil
        setWindowSuppression(false)
    }

    /// Activates Fleet for typing in the popover without bringing the main or screen windows forward.
    private func activatePopoverOnly() {
        guard let popoverWindow = popover.contentViewController?.view.window else { return }
        if NSApplication.shared.isActive {
            popoverWindow.makeKeyAndOrderFront(nil)
            return
        }
        clearSuppressionTask?.cancel()
        fallbackActivationTask?.cancel()
        setWindowSuppression(true)
        popoverWindow.makeKeyAndOrderFront(nil)
        NSRunningApplication.current.activate(options: [])
        fallbackActivationTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(50))
            guard !Task.isCancelled, let self, self.popover.isShown, !NSApplication.shared.isActive else { return }
            NSApplication.shared.activate(ignoringOtherApps: true)
            self.popover.contentViewController?.view.window?.makeKey()
        }
        clearSuppressionTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
            self?.clearWindowSuppression()
        }
    }

    private func showPopover(pinned: Bool, activate: Bool) {
        guard let button = statusItem?.button else { return }
        applyPinned(pinned)
        if !popover.isShown {
            let measured = NSHostingView(rootView: PopoverView(store: store)).fittingSize
            let initial = min(max(ceil(measured.height), 140), 760)
            lastPopoverHeight = initial
            popover.contentSize = NSSize(width: PopoverView.width, height: initial)
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
        if activate {
            activatePopoverOnly()
        }
    }

    private func closePopoverReturningFocus() {
        closePopover()
        if NSApplication.shared.isActive { previousApp?.activate() }
        previousApp = nil
    }

    private func closePopover() {
        applyPinned(false)
        if popover.isShown {
            popover.performClose(nil)
        }
    }

    func popoverDidShow(_ notification: Notification) {
        store.setOpen(true)
    }

    func popoverDidClose(_ notification: Notification) {
        previousApp = nil
        store.isPinnedOpen = false
        popover.behavior = .transient
        store.setOpen(false)
    }
}
