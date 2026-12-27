import AppKit

/// Builds the standard macOS top menu bar for Fleet.app so Cmd+C/V/W/R/Q/1/2/etc. work natively.
@MainActor
enum MainMenu {
    static func install(target: AppDelegate) {
        let main = NSMenu()

        // App menu ("Fleet")
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "Fleet")
        appMenu.addItem(withTitle: "About Fleet", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let settings = NSMenuItem(title: "Settings…", action: #selector(AppDelegate.openSettings), keyEquivalent: ",")
        settings.target = target
        appMenu.addItem(settings)
        appMenu.addItem(.separator())
        let services = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
        let servicesMenu = NSMenu(title: "Services")
        services.submenu = servicesMenu
        NSApplication.shared.servicesMenu = servicesMenu
        appMenu.addItem(services)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Fleet", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = NSMenuItem(title: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthers)
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Fleet", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        // File menu
        let fileItem = NSMenuItem()
        let fileMenu = NSMenu(title: "File")
        let showMain = NSMenuItem(title: "Open Dashboard Window", action: #selector(AppDelegate.openDashboardWindow), keyEquivalent: "n")
        showMain.target = target
        fileMenu.addItem(showMain)
        let toggleMenuBar = NSMenuItem(title: "Toggle Menu Bar Popover", action: #selector(AppDelegate.togglePopover), keyEquivalent: "m")
        toggleMenuBar.keyEquivalentModifierMask = [.command, .shift]
        toggleMenuBar.target = target
        fileMenu.addItem(toggleMenuBar)
        let openBrowser = NSMenuItem(title: "Open in Browser", action: #selector(AppDelegate.openHubInBrowser), keyEquivalent: "o")
        openBrowser.keyEquivalentModifierMask = [.command, .shift]
        openBrowser.target = target
        fileMenu.addItem(openBrowser)
        fileMenu.addItem(.separator())
        fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu
        main.addItem(fileItem)

        // Edit menu (required for native Cut/Copy/Paste/Select All in WKWebView & SwiftUI TextFields)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redo)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Delete", action: #selector(NSText.delete(_:)), keyEquivalent: "")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        main.addItem(editItem)

        // View menu
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        let navOverview = NSMenuItem(title: "Overview", action: #selector(AppDelegate.showOverview), keyEquivalent: "1")
        navOverview.target = target
        viewMenu.addItem(navOverview)
        let navDrop = NSMenuItem(title: "Drop", action: #selector(AppDelegate.showDrop), keyEquivalent: "2")
        navDrop.target = target
        viewMenu.addItem(navDrop)
        viewMenu.addItem(.separator())
        let reload = NSMenuItem(title: "Reload", action: #selector(AppDelegate.reloadMainWindow), keyEquivalent: "r")
        reload.target = target
        viewMenu.addItem(reload)
        let hardReload = NSMenuItem(title: "Force Reload", action: #selector(AppDelegate.forceReloadMainWindow), keyEquivalent: "R")
        hardReload.keyEquivalentModifierMask = [.command, .shift]
        hardReload.target = target
        viewMenu.addItem(hardReload)
        viewMenu.addItem(.separator())
        let actualSize = NSMenuItem(title: "Actual Size", action: #selector(AppDelegate.zoomReset), keyEquivalent: "0")
        actualSize.target = target
        viewMenu.addItem(actualSize)
        let zoomIn = NSMenuItem(title: "Zoom In", action: #selector(AppDelegate.zoomIn), keyEquivalent: "+")
        zoomIn.target = target
        viewMenu.addItem(zoomIn)
        let zoomOut = NSMenuItem(title: "Zoom Out", action: #selector(AppDelegate.zoomOut), keyEquivalent: "-")
        zoomOut.target = target
        viewMenu.addItem(zoomOut)
        viewMenu.addItem(.separator())
        let fullScreen = NSMenuItem(title: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreen.keyEquivalentModifierMask = [.command, .control]
        viewMenu.addItem(fullScreen)
        viewMenu.addItem(.separator())
        let codecItem = NSMenuItem(title: "Screen Codec", action: nil, keyEquivalent: "")
        let codecMenu = NSMenu(title: "Screen Codec")
        for codec in ScreenCodec.allCases {
            let item = NSMenuItem(title: codec.title, action: #selector(AppDelegate.selectScreenCodec(_:)), keyEquivalent: "")
            item.representedObject = codec.rawValue
            item.target = target
            codecMenu.addItem(item)
        }
        codecItem.submenu = codecMenu
        viewMenu.addItem(codecItem)
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        // Window menu
        let windowItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        NSApplication.shared.windowsMenu = windowMenu
        windowItem.submenu = windowMenu
        main.addItem(windowItem)

        NSApplication.shared.mainMenu = main
    }
}
