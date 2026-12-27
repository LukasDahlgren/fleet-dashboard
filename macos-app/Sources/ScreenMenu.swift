import AppKit

/// The menu bar's Screen menu, shown while a machine's screen is in front.
@MainActor
final class ScreenMenu: NSObject, NSMenuDelegate {
    let item = NSMenuItem()
    private let screens: ScreenWindows
    private let menu = NSMenu(title: "Screen")

    init(screens: ScreenWindows) {
        self.screens = screens
        super.init()
        menu.autoenablesItems = false
        menu.delegate = self
        item.submenu = menu
        item.isHidden = true
        screens.onKeyChange = { [weak self] in
            guard let self else { return }
            self.item.isHidden = self.screens.key == nil
        }
    }

    // MARK: - NSMenuDelegate

    /// Shows what was last known at once, then corrects it if the page says otherwise.
    func menuWillOpen(_ menu: NSMenu) {
        guard let screen = screens.key else { return menu.removeAllItems() }
        build(for: screen)
        let shown = screen.pageState
        Task {
            await screen.refreshPageState()
            if screen.pageState != shown { build(for: screen) }
        }
    }

    /// None of the items has a shortcut: those go to the machine.
    func menuHasKeyEquivalent(
        _ menu: NSMenu,
        for event: NSEvent,
        target: AutoreleasingUnsafeMutablePointer<AnyObject?>,
        action: UnsafeMutablePointer<Selector?>
    ) -> Bool {
        false
    }

    // MARK: - Items

    func build(for screen: ScreenWindowController) {
        let state = screen.pageState
        menu.removeAllItems()

        func add(_ title: String, on: Bool = false, _ action: ScreenPageAction) {
            let item = ScreenMenuItem(title, on: on) { [weak screen] in screen?.perform(action) }
            item.isEnabled = state.ready
            menu.addItem(item)
        }

        add("Sound", on: state.sound, .sound)
        add("Data Saver", on: state.dataSaver, .dataSaver(!state.dataSaver))
        add("Actual Size", on: state.actualSize, .actualSize(!state.actualSize))
        add("Show Stats", on: state.stats, .stats(!state.stats))
        menu.addItem(codecItem(for: screen))

        menu.addItem(.separator())
        for display in state.displays {
            add(display.name, on: display.active, .display(display.id))
        }
        add("Display and Resolution…", .displayPanel)
        add("Stream Details…", .streamPanel)
        if !state.update.isEmpty { add(state.update, .updatePanel) }

        menu.addItem(.separator())
        if screen.isPC {
            add("Use ⌘ as Ctrl", on: state.commandIsCtrl, .commandIsCtrl(!state.commandIsCtrl))
            add("Send Ctrl+Alt+Del", .ctrlAltDel)
        }
        menu.addItem(ScreenMenuItem("Reconnect") { [weak screen] in screen?.reload() })
    }

    private func codecItem(for screen: ScreenWindowController) -> NSMenuItem {
        let codecs = NSMenu(title: "Codec")
        for codec in ScreenCodec.allCases {
            codecs.addItem(ScreenMenuItem(codec.title, on: screen.codec == codec) { [weak screen] in
                screen?.setCodec(codec)
            })
        }
        let item = NSMenuItem(title: "Codec", action: nil, keyEquivalent: "")
        item.submenu = codecs
        return item
    }
}

private final class ScreenMenuItem: NSMenuItem {
    private let run: @MainActor () -> Void

    init(_ title: String, on: Bool = false, run: @escaping @MainActor () -> Void) {
        self.run = run
        super.init(title: title, action: #selector(pick), keyEquivalent: "")
        target = self
        state = on ? .on : .off
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError("init(coder:) is not used") }

    @MainActor @objc private func pick() { run() }
}
