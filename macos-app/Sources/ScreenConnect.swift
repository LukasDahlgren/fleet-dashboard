import Foundation
import WebKit

/// Gives TailRemote's connecting, error and unlock screen Fleet's look and the machine's name in Fleet.
/// Phones get the same two files from the Hub; build.sh copies them from hub/.
@MainActor
enum ScreenConnect {
    /// Nil when the files aren't in the bundle, which leaves TailRemote's own look.
    static func script(machine: String, in bundle: Bundle = .main) -> WKUserScript? {
        guard let css = text("css", in: bundle), let js = text("js", in: bundle) else { return nil }
        return WKUserScript(
            // In a block, because Fleet's scripts in the page share their top-level names.
            source: """
            {
              const sheet = new CSSStyleSheet();
              sheet.replaceSync(\(literal(css)));
              document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
              globalThis.fleetMachine = \(literal(machine));
            }
            \(js)
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true,
            in: ScreenPage.world
        )
    }

    private static func text(_ type: String, in bundle: Bundle) -> String? {
        guard let url = bundle.url(forResource: "screen-connect", withExtension: type) else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    private static func literal(_ text: String) -> String {
        guard let data = try? JSONEncoder().encode(text) else { return "''" }
        return String(decoding: data, as: UTF8.self)
    }
}
