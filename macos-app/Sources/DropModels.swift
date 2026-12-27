import Foundation

struct DropTarget: Codable, Equatable, Sendable, Identifiable {
    var id: String
    var name: String
    var kind: String?

    var symbolName: String {
        switch kind {
        case "phone": "iphone"
        case "tablet": "ipad"
        case "pc": "desktopcomputer"
        case "mac": "laptopcomputer"
        default: "tray.and.arrow.down"
        }
    }
}

struct DropItem: Codable, Equatable, Sendable, Identifiable {
    var id: String
    var kind: String
    var target: String?
    var from: String?
    var fromDeviceId: String?
    var createdAt: Double?
    var expiresAt: Double?
    var pinned: Bool?
    var text: String?
    var fileName: String?
    var mimeType: String?
    var size: Int?

    var isPinned: Bool { pinned ?? false }
    var isSecret: Bool { kind == "secret" }
    var isTextLike: Bool { kind == "text" || kind == "link" }

    var displayTitle: String {
        if isSecret { return "Secret" }
        if let fileName, !fileName.isEmpty { return fileName }
        if let text, !text.isEmpty {
            let first = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
            return first.count > 44 ? String(first.prefix(43)) + "…" : first
        }
        return id
    }

    var symbolName: String {
        switch kind {
        case "secret": "lock"
        case "image": "photo"
        case "link": "link"
        case "text": "doc.text"
        default: "doc"
        }
    }

    /// How long ago it was sent, e.g. "2m".
    func ageText(now: Date = Date()) -> String {
        guard let createdAt else { return "" }
        let minutes = max(0, Int((now.timeIntervalSince1970 - createdAt / 1000) / 60))
        if minutes < 1 { return "now" }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 48 * 60 { return "\(minutes / 60)h" }
        return "\(minutes / 1440)d"
    }

    func ttlText(now: Date = Date()) -> String {
        if isPinned { return "Pinned" }
        guard let expiresAt else { return "" }
        let remSec = max(0, Int(ceil((expiresAt / 1000.0) - now.timeIntervalSince1970)))
        if remSec < 3600 {
            return "\(max(1, Int(ceil(Double(remSec) / 60.0))))m"
        }
        let hours = Int(ceil(Double(remSec) / 3600.0))
        if hours < 48 { return "\(hours)h" }
        return "\(Int(ceil(Double(hours) / 24.0)))d"
    }
}

struct DropStats: Codable, Equatable, Sendable {
    var count: Int
    var sentCount: Int?
    var totalBytes: Int
    var maxTotalBytes: Int?
}

struct DropWebAuthnStatus: Codable, Equatable, Sendable {
    var enrolled: Bool?
    var eligible: Bool?
}

struct DropSecretReveal: Codable, Equatable, Sendable {
    var id: String
    var text: String
    var expiresAt: Double?
}

struct DropSnapshot: Codable, Equatable, Sendable {
    var authorized: Bool?
    var targets: [DropTarget]
    var items: [DropItem]
    var sent: [DropItem]?
    var stats: DropStats?
    var detectedDeviceId: String?
    var webauthn: DropWebAuthnStatus?

    var isAuthorized: Bool { authorized ?? true }
    var sentItems: [DropItem] { sent ?? [] }
    var isWebAuthnEnrolled: Bool { webauthn?.enrolled == true }

    /// Strips all secret items before writing to the on-disk snapshot cache.
    func sanitizedForCache() -> DropSnapshot {
        let hadSecret = items.contains(where: \.isSecret) || (sent?.contains(where: \.isSecret) ?? false)
        guard hadSecret else { return self }
        var copy = self
        copy.items = items.filter { !$0.isSecret }
        copy.sent = sent?.filter { !$0.isSecret }
        if var s = copy.stats {
            s.count = copy.items.count
            if s.sentCount != nil { s.sentCount = copy.sent?.count ?? 0 }
            copy.stats = s
        }
        return copy
    }
}

extension Format {
    static func bytes(_ count: Int?) -> String {
        guard let count else { return "" }
        if count < 1024 { return "\(count) B" }
        let kb = Double(count) / 1024
        if kb < 1024 { return "\(number(kb)) KB" }
        let mb = kb / 1024
        if mb < 1024 { return "\(number(mb)) MB" }
        return "\(number(mb / 1024)) GB"
    }
}
