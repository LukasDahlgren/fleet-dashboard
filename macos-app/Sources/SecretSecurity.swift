import AppKit
import Foundation
import LocalAuthentication

/// Manages concealed, host-local pasteboard writes with automatic expiry and quit cleanup.
@MainActor
final class ConcealedPasteboard {
    static let concealedType = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
    static let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
    static let defaultClearDelay: Duration = .seconds(60)
    static let shared = ConcealedPasteboard(pasteboard: .general)

    private let pasteboard: NSPasteboard
    private let clearDelay: Duration
    private(set) var trackedChangeCount: Int?
    private var clearTask: Task<Void, Never>?

    init(pasteboard: NSPasteboard = .general, clearDelay: Duration = ConcealedPasteboard.defaultClearDelay) {
        self.pasteboard = pasteboard
        self.clearDelay = clearDelay
    }

    /// Writes `secret` marked as concealed, transient, and restricted to this Mac (no Universal Clipboard).
    /// Clears automatically after `clearDelay` only if the pasteboard changeCount has not changed.
    @discardableResult
    func copySecret(_ secret: String) -> Int {
        clearTask?.cancel()
        pasteboard.prepareForNewContents(with: [.currentHostOnly])
        let item = NSPasteboardItem()
        item.setString(secret, forType: .string)
        item.setData(Data(), forType: Self.concealedType)
        item.setData(Data(), forType: Self.transientType)
        pasteboard.writeObjects([item])

        let count = pasteboard.changeCount
        trackedChangeCount = count
        let delay = clearDelay
        clearTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            self?.clearIfUnchanged()
        }
        return count
    }

    /// Clears the pasteboard only if it still holds the secret we wrote (changeCount unchanged).
    @discardableResult
    func clearIfUnchanged() -> Bool {
        clearTask?.cancel()
        clearTask = nil
        guard let expected = trackedChangeCount else { return false }
        trackedChangeCount = nil
        guard pasteboard.changeCount == expected else { return false }
        pasteboard.clearContents()
        return true
    }
}

enum SecretAuthResult: Equatable, Sendable {
    case authenticated
    case cancelled
    case unavailable(String)
    case failed(String)
}

/// Evaluates Touch ID / macOS user authentication for revealing secrets.
struct SecretAuthenticator: Sendable {
    typealias Evaluator = @Sendable (String) async -> SecretAuthResult
    let evaluate: Evaluator

    static let live = SecretAuthenticator { reason in
        let context = LAContext()
        var policyError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &policyError) else {
            let detail = policyError?.localizedDescription
            let suffix = "Turn off “Require Touch ID to reveal secrets” in Settings to reveal without authentication."
            if let detail, !detail.isEmpty {
                return .unavailable("Touch ID / Mac authentication unavailable (\(detail)). \(suffix)")
            }
            return .unavailable("Touch ID / Mac authentication is unavailable on this Mac. \(suffix)")
        }
        do {
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            return ok ? .authenticated : .failed("Authentication failed.")
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .appCancel, .systemCancel:
                return .cancelled
            default:
                return .failed(error.localizedDescription)
            }
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    func authenticate(required: Bool, reason: String) async -> SecretAuthResult {
        guard required else { return .authenticated }
        return await evaluate(reason)
    }
}
