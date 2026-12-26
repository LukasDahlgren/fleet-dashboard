import Foundation
import UserNotifications

/// Pure formatter for Drop notifications, shared with `--self-test`.
enum DropNotificationContent {
    static func make(for item: DropItem) -> (title: String, body: String) {
        let sender = item.from?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = "Drop from \(sender?.isEmpty == false ? sender! : "Home Fleet")"

        let body: String = switch item.kind {
        case "image": "New image"
        case "file": "New file"
        case "link": "New link"
        case "text": "New text"
        case "secret": "New secret"
        default: "New item"
        }
        return (title, body)
    }
}

/// Tracks seen Drop item IDs so only newly arriving items from other devices notify.
struct DropNotificationTracker: Sendable {
    private var initialized = false
    private var seenIDs: Set<String> = []

    mutating func reset() {
        initialized = false
        seenIDs.removeAll()
    }

    mutating func process(_ snapshot: DropSnapshot) -> [DropItem] {
        guard snapshot.isAuthorized else { return [] }
        let currentIDs = Set(snapshot.items.map(\.id))
        guard initialized else {
            initialized = true
            seenIDs = currentIDs
            return []
        }

        let me = snapshot.detectedDeviceId
        let fresh = snapshot.items.filter { item in
            guard !seenIDs.contains(item.id) else { return false }
            if let me, let fromId = item.fromDeviceId, fromId == me {
                return false
            }
            return true
        }
        seenIDs.formUnion(currentIDs)
        return fresh.sorted { ($0.createdAt ?? 0) < ($1.createdAt ?? 0) }
    }
}

/// Delivers native macOS UserNotifications for incoming Drop items.
@MainActor
final class DropNotificationCenter: NSObject, UNUserNotificationCenterDelegate {
    private let center = UNUserNotificationCenter.current()
    var onOpenDrop: (() -> Void)?
    var shouldShowBanner: (() -> Bool)?

    func start() {
        center.delegate = self
        Task { [weak self] in
            guard let self else { return }
            let settings = await self.center.notificationSettings()
            guard settings.authorizationStatus == .notDetermined else { return }
            _ = try? await self.center.requestAuthorization(options: [.alert, .sound])
        }
    }

    func notify(_ items: [DropItem]) {
        for item in items {
            let formatted = DropNotificationContent.make(for: item)
            let content = UNMutableNotificationContent()
            content.title = formatted.title
            content.body = formatted.body
            content.sound = .default
            content.userInfo = ["itemId": item.id]

            let request = UNNotificationRequest(
                identifier: "drop-\(item.id)",
                content: content,
                trigger: nil
            )
            center.add(request)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let show = await MainActor.run { self.shouldShowBanner?() ?? true }
        return show ? [.banner, .sound] : []
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        await MainActor.run {
            self.onOpenDrop?()
        }
    }
}
