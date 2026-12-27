import Foundation

/// The Hub's Windows App link. Only a bare address is ever opened: a longer rdp:// link could also turn on
/// things like folder sharing.
enum RemoteLink {
    static func parse(_ text: String) -> URL? {
        guard text.wholeMatch(of: /rdp:\/\/full%20address=s%3A[A-Za-z0-9.\-]+%3A[0-9]{1,5}/) != nil else { return nil }
        return URL(string: text)
    }
}
