import Foundation

/// The Hub's link to a new T3 Code draft. Other t3code:// links, such as pairing with a server, are never opened.
enum T3Link {
    static func parse(_ text: String) -> URL? {
        guard text.wholeMatch(of: /t3code:\/\/new\?repo=[A-Za-z0-9.\-_%]+&prompt=[^&#\s]+/) != nil else { return nil }
        return URL(string: text)
    }
}
