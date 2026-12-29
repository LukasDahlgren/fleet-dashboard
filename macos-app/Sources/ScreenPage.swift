import WebKit

/// TailRemote's settings as its page has them now.
struct ScreenPageState: Decodable, Equatable {
    struct Display: Decodable, Equatable {
        var id: String
        var name: String
        var active: Bool
    }

    /// Whether a session is running, which the page needs before it takes any setting.
    var ready = false
    var sound = false
    var dataSaver = false
    var stats = false
    var actualSize = false
    /// Whether ⌘ is sent to a PC as Ctrl, and ⌃ as the Windows key.
    var commandIsCtrl = false
    /// The page's text for a newer TailRemote, or empty.
    var update = ""
    /// Empty unless there is more than one to pick from.
    var displays: [Display] = []
}

enum ScreenPageAction {
    case sound
    case dataSaver(Bool)
    case stats(Bool)
    case actualSize(Bool)
    case commandIsCtrl(Bool)
    case display(String)
    case ctrlAltDel
    case displayPanel
    case streamPanel
    case updatePanel
}

/// Runs TailRemote's own controls for the menu bar. Its floating toolbar is hidden, but its buttons still work,
/// so its settings stay saved and applied by its own code.
@MainActor
enum ScreenPage {
    /// Kept apart from the page's own scripts.
    static let world = WKContentWorld.world(name: "FleetScreen")

    static let hideToolbar = WKUserScript(
        source: """
        const sheet = new CSSStyleSheet();
        sheet.replaceSync('#toolbar, #revealBar { display: none !important } dialog#panel { top: 40px !important }');
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true,
        in: world
    )

    /// Turns on TailRemote's own swap of Ctrl and Cmd, so ⌘C is Ctrl+C on a PC. It reads this once, as it starts.
    /// Only sets it the first time, so the menu's choice is kept.
    static let commandIsCtrl = WKUserScript(
        source: """
        try {
          if (localStorage.getItem('tailremote.swapCtrlCmd') === null) localStorage.setItem('tailremote.swapCtrlCmd', '1');
        } catch {}
        """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true,
        in: world
    )

    static func state(of web: WKWebView) async -> ScreenPageState? {
        guard let json = await run(stateScript, in: web) else { return nil }
        return try? JSONDecoder().decode(ScreenPageState.self, from: Data(json.utf8))
    }

    static func perform(_ action: ScreenPageAction, in web: WKWebView) async {
        switch action {
        case .sound: await click("sound", in: web)
        case .dataSaver(let on): await choose(field: 0, option: on ? 1 : 0, trigger: "qualityButton", in: web)
        case .stats(let on): await choose(field: 1, option: on ? 1 : 0, trigger: "qualityButton", in: web)
        case .actualSize(let on): await choose(field: 0, option: on ? 1 : 0, trigger: "displayButton", in: web)
        case .commandIsCtrl(let on): await choose(field: 2, option: on ? 1 : 0, trigger: "qualityButton", in: web)
        case .display(let id): _ = await run(displayScript, ["id": id], in: web)
        case .ctrlAltDel: _ = await run(ctrlAltDelScript, in: web)
        case .displayPanel: await click("displayButton", in: web)
        case .streamPanel: await click("qualityButton", in: web)
        case .updatePanel: await click("updateButton", in: web)
        }
    }

    /// Waits until the picture has a size other than the given one. Nil when the page goes away.
    static func nextPictureSize(after size: CGSize, in web: WKWebView) async -> CGSize? {
        let arguments: [String: Any] = ["width": size.width, "height": size.height]
        guard let json = await run(pictureSizeScript, arguments, in: web),
              let numbers = try? JSONDecoder().decode([Double].self, from: Data(json.utf8)),
              numbers.count == 2, numbers[0] > 0, numbers[1] > 0
        else { return nil }
        return CGSize(width: numbers[0], height: numbers[1])
    }

    // MARK: Unlocking, with the script phones use too; build.sh copies it from hub/.

    static let unlockScript: String? = Bundle.main.url(forResource: "screen-unlock", withExtension: "js")
        .flatMap { try? String(contentsOf: $0, encoding: .utf8) }
        .map { $0.replacingOccurrences(of: "export ", with: "") }

    static func pictureReady(in web: WKWebView) async -> Bool {
        await unlock("return String(await pictureReady());", in: web) == "true"
    }

    static func typePIN(_ pin: String, in web: WKWebView) async -> Bool {
        await unlock("await typePin(pin); return 'typed';", ["pin": pin], in: web) == "typed"
    }

    static func pressEnter(in web: WKWebView) async {
        _ = await unlock("pressEnter();", in: web)
    }

    private static func unlock(_ call: String, _ arguments: [String: Any] = [:], in web: WKWebView) async -> String? {
        guard let unlockScript else { return nil }
        return await run(unlockScript + "\n" + call, arguments, in: web)
    }

    private static func click(_ id: String, in web: WKWebView) async {
        _ = await run("document.getElementById(id)?.click()", ["id": id], in: web)
    }

    /// Picks an option in one of the page's panels, which opens and closes before it can be drawn.
    private static func choose(field: Int, option: Int, trigger: String, in web: WKWebView) async {
        _ = await run(chooseScript, ["trigger": trigger, "field": field, "option": option], in: web)
    }

    private static func run(_ script: String, _ arguments: [String: Any] = [:], in web: WKWebView) async -> String? {
        await withCheckedContinuation { done in
            web.callAsyncJavaScript(script, arguments: arguments, in: nil, in: world) { result in
                done.resume(returning: (try? result.get()) as? String)
            }
        }
    }

    private static let stateScript = """
    const $ = (id) => document.getElementById(id);
    let saved = {};
    let swapped = false;
    try {
      swapped = localStorage.getItem('tailremote.swapCtrlCmd') === '1';
      const display = decodeURIComponent(location.pathname.match(/^\\/display\\/([^/]+)/)?.[1] ?? '');
      saved = JSON.parse(localStorage.getItem('tailremote.display.' + display)) ?? {};
    } catch {}
    const update = $('updateButton');
    return JSON.stringify({
      ready: Boolean($('screen')?.videoWidth && $('connection')?.hidden),
      sound: $('sound')?.getAttribute('aria-pressed') === 'true',
      dataSaver: Boolean(saved.dataSaver),
      stats: Boolean(saved.hud),
      actualSize: saved.view === 'actual',
      commandIsCtrl: swapped,
      update: update && !update.hidden ? update.title : '',
      displays: [...document.querySelectorAll('.disp-item')].map((item) => ({
        id: item.dataset.displayId,
        name: item.title,
        active: item.classList.contains('active'),
      })),
    });
    """

    private static let openPanel = """
    const button = document.getElementById(trigger);
    if (!button) return;
    if (button.getAttribute('aria-expanded') !== 'true') button.click();
    const content = document.getElementById('panelContent');
    """

    private static let chooseScript = openPanel + """

    content.querySelectorAll('.segmented')[field]?.children[option]?.click();
    if (button.getAttribute('aria-expanded') === 'true') button.click();
    """

    /// The page closes the panel itself after sending the keys.
    private static let ctrlAltDelScript = "const trigger = 'qualityButton';\n" + openPanel + """

    const send = content.querySelector('.panelActionBtn');
    if (send) send.click();
    else button.click();
    """

    private static let displayScript = """
    const item = [...document.querySelectorAll('.disp-item')].find((item) => item.dataset.displayId === id);
    if (item && !item.classList.contains('active')) item.click();
    """

    private static let pictureSizeScript = """
    const video = document.getElementById('screen');
    if (!video) return;
    while (!video.videoWidth || (video.videoWidth === width && video.videoHeight === height)) {
      await new Promise((resolve) => {
        const events = new AbortController();
        for (const type of ['loadedmetadata', 'resize']) {
          video.addEventListener(type, () => { events.abort(); resolve(); }, { signal: events.signal });
        }
      });
    }
    return JSON.stringify([video.videoWidth, video.videoHeight]);
    """
}
