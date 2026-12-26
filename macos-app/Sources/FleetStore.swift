import Foundation
import Observation
import AppKit

@MainActor
@Observable
final class FleetStore {
    enum Tab: Equatable {
        case fleet
        case drop
    }

    enum Connection: Equatable {
        case connecting
        case connected
        case unreachable(String)
    }

    enum Confirmation: Equatable {
        case power(machineId: String)
        case service(id: String)
    }

    struct RestartState: Equatable {
        var since: Date
        var sawOffline: Bool
    }

    struct Notice: Equatable {
        var text: String
        var isError: Bool
    }

    struct ModeTransition: Equatable {
        var mode: EnergyMode
        var since: Date
    }

    struct ServiceTransition: Equatable {
        var kind: String // "starting" | "closing"
        var since: Date
    }

    struct StagedImage: Equatable {
        var data: Data
        var fileName: String
    }

    struct RevealedSecret: Equatable, Identifiable {
        var id: String
        var from: String
        var text: String
        var isVisible: Bool
        var expiresAt: Date
    }

    static let openInterval: Duration = .seconds(3)
    static let closedInterval: Duration = .seconds(30)
    static let wakeTimeout: TimeInterval = 150
    static let shutdownTimeout: TimeInterval = 90
    static let actionTimeout: TimeInterval = 35
    static let secretRevealDuration: Duration = .seconds(30)
    private static let hubURLKey = "hubURL"
    private static let dropTargetKey = "dropTarget"
    private static let requireTouchIDKey = "requireTouchIDForSecrets"

    private(set) var snapshot: FleetSnapshot?
    private(set) var dropSnapshot: DropSnapshot?
    private(set) var connection: Connection = .connecting
    private(set) var hubURL: URL
    private(set) var notice: Notice?
    var activeTab: Tab = .fleet
    var isPinnedOpen = false
    var selectedDropTarget: String = "all" {
        didSet {
            if selectedDropTarget != oldValue { defaults?.set(selectedDropTarget, forKey: Self.dropTargetKey) }
        }
    }
    var requireTouchIDForSecrets: Bool = true {
        didSet {
            if requireTouchIDForSecrets != oldValue { defaults?.set(requireTouchIDForSecrets, forKey: Self.requireTouchIDKey) }
        }
    }
    var stagedFiles: [URL] = []
    var stagedText: String?
    var stagedSecret = false
    var stagedImage: StagedImage?
    private(set) var stagedThumbnail: NSImage?
    /// Goes up each time the popover opens, so the Drop field can take focus again.
    private(set) var openCount = 0
    @ObservationIgnored var isDropFieldFocused = false
    /// Typed text set aside while files or an image are staged.
    @ObservationIgnored private var draft: (text: String, secret: Bool)?
    private(set) var isUploadingDrop = false
    private(set) var revealedSecrets: [String: RevealedSecret] = [:]
    private(set) var secretBusyIDs: Set<String> = []
    /// Running requests, keyed by machine id or service id.
    private(set) var pending: [String: FleetAction] = [:]
    /// Active transitions held until the Hub confirms the new state or time runs out.
    private(set) var waking: [String: Date] = [:]
    private(set) var stopping: [String: Date] = [:]
    private(set) var restarting: [String: RestartState] = [:]
    private(set) var modeTransitions: [String: ModeTransition] = [:]
    private(set) var serviceTransitions: [String: ServiceTransition] = [:]
    var confirming: Confirmation?
    var timerOpenFor: String?

    @ObservationIgnored private let defaults: UserDefaults?
    @ObservationIgnored private let authenticator: SecretAuthenticator
    @ObservationIgnored private let concealedPasteboard: ConcealedPasteboard
    @ObservationIgnored private var secretHideTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var isOpen = false
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var dropEventsTask: Task<Void, Never>?
    @ObservationIgnored private var dropNotifier = DropNotificationTracker()
    @ObservationIgnored private var noticeTask: Task<Void, Never>?
    @ObservationIgnored private var lastRequest = 0
    @ObservationIgnored private var lastApplied = 0
    @ObservationIgnored var onRequestClose: (() -> Void)?
    @ObservationIgnored var onPinChanged: ((Bool) -> Void)?
    @ObservationIgnored var onOpenMainWindow: ((String?) -> Void)?
    @ObservationIgnored var onHubURLChanged: (() -> Void)?
    @ObservationIgnored var onConnectionRecovered: (() -> Void)?
    @ObservationIgnored var onNewDropItems: (([DropItem]) -> Void)?

    /// Pass `defaults: nil` to neither read nor write saved settings.
    init(
        defaults: UserDefaults? = .standard,
        authenticator: SecretAuthenticator = .live,
        concealedPasteboard: ConcealedPasteboard = .shared
    ) {
        self.defaults = defaults
        self.authenticator = authenticator
        self.concealedPasteboard = concealedPasteboard
        let legacyDefaults = defaults != nil ? UserDefaults(suiteName: "com.lukasdahlgren.fleetbar") : nil
        let savedURL = defaults?.string(forKey: Self.hubURLKey) ?? legacyDefaults?.string(forKey: Self.hubURLKey)
        hubURL = savedURL.flatMap(HubClient.parseURL) ?? HubClient.defaultURL
        selectedDropTarget = defaults?.string(forKey: Self.dropTargetKey)
            ?? legacyDefaults?.string(forKey: Self.dropTargetKey)
            ?? "all"
        if let defaults, defaults.object(forKey: Self.requireTouchIDKey) != nil {
            requireTouchIDForSecrets = defaults.bool(forKey: Self.requireTouchIDKey)
        } else {
            requireTouchIDForSecrets = true
        }
    }

    // MARK: State shown in the UI

    var isConnected: Bool { connection == .connected }

    var title: String { snapshot?.hubName ?? "Home Fleet" }
    var dropCount: Int { dropSnapshot?.stats?.count ?? dropSnapshot?.items.count ?? 0 }
    var isDropAuthorized: Bool { dropSnapshot?.isAuthorized ?? true }
    var hasStagedDrop: Bool { !stagedFiles.isEmpty || (stagedText?.isEmpty == false) || stagedImage != nil }

    var allDropTargets: [DropTarget] {
        if let snap = dropSnapshot { return snap.targets }
        return [
            DropTarget(id: "all", name: "All", kind: "all"),
            DropTarget(id: "iphone", name: "iPhone", kind: "phone"),
            DropTarget(id: "pc", name: "Windows PC", kind: "pc"),
            DropTarget(id: "mac", name: "MacBook Air", kind: "mac"),
        ]
    }

    var localHostName: String {
        let name = Host.current().localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "Mac" : name
    }

    /// Server-verified identity for this Mac (from Tailscale / loopback on the Hub).
    var resolvedThisDeviceId: String? {
        let devices = allDropTargets.filter { $0.id != "all" }
        if let detected = dropSnapshot?.detectedDeviceId, devices.contains(where: { $0.id == detected }) {
            return detected
        }
        if dropSnapshot == nil {
            let host = localHostName.lowercased()
            if let matched = devices.first(where: { $0.kind == "mac" && $0.name.lowercased() == host }) {
                return matched.id
            }
        }
        return nil
    }

    var thisDeviceName: String {
        if let id = resolvedThisDeviceId, let found = allDropTargets.first(where: { $0.id == id }) {
            return found.name
        }
        return localHostName
    }

    /// What to call a machine on screen: the one this app runs on is "This machine".
    func machineLabel(_ machine: Machine) -> String {
        machine.id == resolvedThisDeviceId ? "This machine" : machine.displayName
    }

    func statusLine(for service: FleetService) -> String {
        guard let id = service.machineId, id == resolvedThisDeviceId else { return service.statusLine }
        return [service.statusText, "This machine"].compactMap { $0 }.joined(separator: " · ")
    }

    /// Sendable Drop targets: always includes "All" + every device except this Mac.
    var dropTargets: [DropTarget] {
        let me = resolvedThisDeviceId
        return allDropTargets.filter { $0.id == "all" || $0.id != me }
    }

    /// Sendable targets for secrets: specific registered devices only (never "all" or self).
    var secretDropTargets: [DropTarget] {
        dropTargets.filter { $0.id != "all" }
    }

    var hasStagedAttachment: Bool { stagedImage != nil || !stagedFiles.isEmpty }

    var isStagedTextOnly: Bool {
        stagedText != nil && stagedFiles.isEmpty && stagedImage == nil
    }

    var effectiveStagedTarget: String? {
        if stagedSecret && isStagedTextOnly {
            guard selectedDropTarget != "all",
                  secretDropTargets.contains(where: { $0.id == selectedDropTarget })
            else { return nil }
            return selectedDropTarget
        }
        return selectedDropTarget
    }

    var canSendStaged: Bool {
        guard hasStagedDrop, !isUploadingDrop else { return false }
        if isStagedTextOnly, stagedText?.contains(where: { !$0.isWhitespace }) != true { return false }
        if stagedSecret && isStagedTextOnly {
            return effectiveStagedTarget != nil
        }
        return true
    }

    func dropTargetName(for id: String) -> String {
        allDropTargets.first(where: { $0.id == id })?.name ?? id
    }

    private func normalizeSelectedDropTarget() {
        if let me = resolvedThisDeviceId, selectedDropTarget == me {
            selectedDropTarget = "all"
        }
        if !dropTargets.contains(where: { $0.id == selectedDropTarget }) {
            selectedDropTarget = "all"
        }
    }

    var connectionBadge: String? {
        switch connection {
        case .connecting: return "Connecting…"
        case .unreachable: return "Offline"
        case .connected: return nil
        }
    }

    func pendingMode(for machine: Machine) -> EnergyMode? {
        if let local = modeTransitions[machine.id]?.mode { return local }
        if machine.modeBusy == true, let remote = machine.targetEnergyMode { return remote }
        return nil
    }

    enum WakePhase { case waking, starting }

    /// Set while the machine wakes, including a Wake & Start until its service is up. Counts
    /// requests the Hub hasn't confirmed yet, so the power button locks on the first press.
    func wakePhase(for machine: Machine) -> WakePhase? {
        let phase: WakePhase = machine.isOnline ? .starting : .waking
        if machine.wakeStartPhase != nil { return phase }
        if pending[machine.id] == .wake { return .waking }
        if !machine.isOnline && (waking[machine.id] != nil || machine.waking == true) { return .waking }
        let startsService = snapshot?.services.contains {
            $0.machineId == machine.id && serviceTransitions[$0.id]?.kind == "waking"
        } ?? false
        return startsService ? phase : nil
    }

    /// The Hub's label and status lag behind a wake pressed here, so show the queued wording at once.
    func queuesBehindWake(_ service: FleetService) -> Bool {
        guard service.startAction?.action.contains("wake") == true,
              let machine = snapshot?.machines.first(where: { $0.id == service.machineId }) else { return false }
        return wakePhase(for: machine) == .waking
    }

    func transitionKind(for service: FleetService) -> String? {
        if let remote = service.transition, !remote.isEmpty { return remote }
        if let local = serviceTransitions[service.id]?.kind { return local }
        return nil
    }

    func isStreaming(on machineId: String) -> Bool {
        snapshot?.services.contains {
            $0.machineId == machineId
                && ($0.streaming == true || $0.statusText?.localizedCaseInsensitiveContains("streaming") == true)
        } ?? false
    }

    // MARK: Polling

    func start() {
        restartPolling(refreshNow: true)
        restartDropEvents()
    }

    func setOpen(_ open: Bool) {
        guard open != isOpen else { return }
        isOpen = open
        if open { openCount += 1 }
        if !open {
            confirming = nil
            timerOpenFor = nil
            clearAllRevealedSecrets()
        }
        restartPolling(refreshNow: open)
        if open { Task { await refreshDrop() } }
    }

    private func restartPolling(refreshNow: Bool) {
        pollTask?.cancel()
        let interval = isOpen ? Self.openInterval : Self.closedInterval
        pollTask = Task { [weak self] in
            if refreshNow { await self?.refresh() }
            while !Task.isCancelled {
                try? await Task.sleep(for: interval, tolerance: interval / 5)
                if Task.isCancelled { return }
                await self?.refresh()
            }
        }
    }

    func refresh(fresh: Bool = false) async {
        lastRequest += 1
        let request = lastRequest
        let url = hubURL
        let result: Result<FleetSnapshot, HubError>
        do {
            result = .success(try await HubClient(baseURL: url).fetchFleet(fresh: fresh))
        } catch let error as HubError {
            result = .failure(error)
        } catch {
            return // cancelled
        }
        guard url == hubURL, request > lastApplied else { return }
        lastApplied = request
        apply(result)
        if isOpen { await refreshDrop() }
    }

    func refreshDrop() async {
        let url = hubURL
        guard let snap = try? await HubClient(baseURL: url).fetchDrop(), url == hubURL else { return }
        applyDropSnapshot(snap)
    }

    private func applyDropSnapshot(_ snap: DropSnapshot) {
        if dropSnapshot != snap { dropSnapshot = snap }
        normalizeSelectedDropTarget()
        let incoming = dropNotifier.process(snap)
        if !incoming.isEmpty {
            onNewDropItems?(incoming)
        }
    }

    private func restartDropEvents() {
        dropEventsTask?.cancel()
        let url = hubURL
        dropEventsTask = Task { [weak self] in
            var backoffSec = 2
            while !Task.isCancelled {
                do {
                    try await HubClient(baseURL: url).observeDropEvents { snap in
                        await MainActor.run {
                            guard let self, self.hubURL == url else { return }
                            self.applyDropSnapshot(snap)
                        }
                    }
                    backoffSec = 2
                } catch is CancellationError {
                    return
                } catch {
                    backoffSec = min(backoffSec * 2, 15)
                }
                if Task.isCancelled { return }
                try? await Task.sleep(for: .seconds(backoffSec))
            }
        }
    }

    // MARK: Drop actions

    private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "webp", "gif", "heic", "tiff", "tif", "bmp"]
    private static let maxThumbnailBytes = 25_000_000

    func stageDrop(files: [URL]) {
        guard !isUploadingDrop else { return }
        let valid = files.filter { !$0.hasDirectoryPath }
        guard !valid.isEmpty else {
            show("Drop files, not folders.", isError: true)
            return
        }
        setDraftAside()
        stagedFiles = valid
        stagedText = nil
        stagedSecret = false
        stagedImage = nil
        stagedThumbnail = Self.makeThumbnail(for: valid)
        activeTab = .drop
    }

    func stageDrop(text: String) {
        guard !isUploadingDrop else { return }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        draft = nil
        stagedText = text
        stagedFiles = []
        stagedImage = nil
        stagedThumbnail = nil
        activeTab = .drop
    }

    func stageDrop(imageData: Data, fileName: String? = nil) {
        guard !isUploadingDrop, !imageData.isEmpty else { return }
        let name = fileName ?? "screenshot-\(Int(Date().timeIntervalSince1970)).png"
        setDraftAside()
        stagedImage = StagedImage(data: imageData, fileName: name)
        stagedFiles = []
        stagedText = nil
        stagedSecret = false
        stagedThumbnail = NSImage(data: imageData)
        activeTab = .drop
    }

    private func setDraftAside() {
        if let text = stagedText, !text.isEmpty { draft = (text, stagedSecret) }
    }

    private static func makeThumbnail(for urls: [URL]) -> NSImage? {
        guard urls.count == 1 else { return nil }
        let url = urls[0]
        guard imageExtensions.contains(url.pathExtension.lowercased()) else { return nil }
        if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
           let size = attrs[.size] as? Int, size > maxThumbnailBytes {
            return nil
        }
        return NSImage(contentsOf: url)
    }

    func dropFailed() {
        show("Couldn’t receive the dropped file.", isError: true)
    }

    /// Clears what is staged. Removing files or an image brings back any text typed before them.
    func clearStagedDrop() {
        stagedFiles = []
        stagedText = draft?.text
        stagedSecret = draft?.secret ?? false
        draft = nil
        stagedImage = nil
        stagedThumbnail = nil
    }

    func sendStaged(to target: String? = nil) {
        let resolvedTarget = target ?? effectiveStagedTarget
        guard let resolvedTarget else {
            show("Choose a specific recipient device for secrets.", isError: true)
            return
        }
        let files = stagedFiles
        let text = stagedText
        let secret = stagedSecret && isStagedTextOnly
        let image = stagedImage
        if secret && (resolvedTarget == "all" || !secretDropTargets.contains(where: { $0.id == resolvedTarget })) {
            show("Choose a specific recipient device for secrets.", isError: true)
            return
        }
        clearStagedDrop()
        if !files.isEmpty {
            sendFiles(files, to: resolvedTarget)
        } else if let image {
            uploadClipboardImage(image.data, fileName: image.fileName, target: resolvedTarget)
        } else if let text {
            sendText(text, to: resolvedTarget, secret: secret)
        }
    }

    func sendFiles(_ urls: [URL], to target: String) {
        let valid = urls.filter { !$0.hasDirectoryPath }
        guard !valid.isEmpty, !isUploadingDrop else {
            if valid.isEmpty { show("Drop files, not folders.", isError: true) }
            return
        }
        selectedDropTarget = target
        isUploadingDrop = true
        let url = hubURL
        let sender = thisDeviceName
        let label = target == "all" ? "everyone" : dropTargetName(for: target)
        Task {
            defer { if url == hubURL { isUploadingDrop = false } }
            do {
                let client = HubClient(baseURL: url)
                for file in valid {
                    try await client.uploadDropFile(url: file, target: target, from: sender)
                }
                if url == hubURL {
                    await refreshDrop()
                    show(valid.count == 1 ? "Sent \(valid[0].lastPathComponent) to \(label)." : "Sent \(valid.count) files to \(label).")
                }
            } catch let error as HubError {
                if url == hubURL { show(error.message, isError: true) }
            } catch {}
        }
    }

    func sendText(_ text: String, to target: String, secret: Bool = false) {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !isUploadingDrop else { return }
        if secret {
            guard target != "all", secretDropTargets.contains(where: { $0.id == target }) else {
                show("Choose a specific recipient device for secrets.", isError: true)
                return
            }
            if text.utf8.count > 16 * 1024 {
                show("Secret exceeds 16 KB limit.", isError: true)
                return
            }
        }
        let payloadText = secret ? text : text.trimmingCharacters(in: .whitespacesAndNewlines)
        selectedDropTarget = target
        isUploadingDrop = true
        let url = hubURL
        let sender = thisDeviceName
        let label = target == "all" ? "everyone" : dropTargetName(for: target)
        Task {
            defer { if url == hubURL { isUploadingDrop = false } }
            do {
                try await HubClient(baseURL: url).uploadDropText(payloadText, target: target, from: sender, secret: secret)
                if url == hubURL {
                    await refreshDrop()
                    show(secret ? "Sent secret to \(label)." : "Sent to \(label).")
                }
            } catch let error as HubError {
                if url == hubURL {
                    show(error.message, isError: true)
                    // Typed text exists nowhere else, so put it back for another try.
                    if !hasStagedDrop {
                        stagedText = text
                        stagedSecret = secret
                    }
                }
            } catch {}
        }
    }

    /// Handles ⌘V on the Drop tab where the text field cannot: files, images, secrets (which may
    /// span lines), and text while the field lacks focus. Returns false to let the field paste.
    func pasteIntoDrop(from pb: NSPasteboard = .general, fieldFocused: Bool) -> Bool {
        guard isDropAuthorized, !isUploadingDrop else { return false }
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           !urls.isEmpty {
            stageDrop(files: urls)
            return true
        }
        if let str = pb.string(forType: .string), !str.isEmpty {
            guard stagedSecret || !fieldFocused, !hasStagedAttachment else { return false }
            stageDrop(text: str)
            return true
        }
        if let png = pb.data(forType: .png) {
            stageDrop(imageData: png)
            return true
        }
        if let tiff = pb.data(forType: .tiff),
           let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
            stageDrop(imageData: png)
            return true
        }
        return false
    }

    // MARK: Secret reveal & concealed copy

    /// Turning the requirement off needs authentication, unless this Mac cannot authenticate at all.
    func setRequireTouchID(_ required: Bool) {
        guard required != requireTouchIDForSecrets else { return }
        if required {
            requireTouchIDForSecrets = true
            return
        }
        Task {
            switch await authenticator.evaluate("stop requiring Touch ID for secrets") {
            case .authenticated, .unavailable: requireTouchIDForSecrets = false
            case .cancelled: break
            case .failed(let msg): show(msg, isError: true)
            }
        }
    }

    func authenticateForSecret(reason: String = "reveal a secret") async -> SecretAuthResult {
        await authenticator.authenticate(required: requireTouchIDForSecrets, reason: reason)
    }

    func revealSecret(_ item: DropItem) {
        guard item.isSecret, !secretBusyIDs.contains(item.id) else { return }
        if dropSnapshot?.isWebAuthnEnrolled == true {
            show("This device uses browser biometrics. Open Drop in your HTTPS browser to reveal this secret.", isError: true)
            return
        }
        secretBusyIDs.insert(item.id)
        let url = hubURL
        let from = item.from ?? "Device"
        Task {
            defer { secretBusyIDs.remove(item.id) }
            let auth = await authenticateForSecret(reason: "reveal a secret from \(from)")
            switch auth {
            case .authenticated:
                break
            case .cancelled:
                show("Authentication cancelled.")
                return
            case .unavailable(let msg), .failed(let msg):
                show(msg, isError: true)
                return
            }
            do {
                let client = HubClient(baseURL: url)
                let revealed = try await client.revealDropSecret(id: item.id)
                guard url == hubURL else { return }
                storeRevealedSecret(id: item.id, from: from, text: revealed.text)
                try? await client.ackDropSecret(id: item.id)
                await refreshDrop()
            } catch let error as HubError {
                if url == hubURL {
                    let msg = error.code == "WEBAUTHN_REQUIRED"
                        ? "This device uses browser biometrics. Open Drop in your HTTPS browser to reveal this secret."
                        : error.message
                    show(msg, isError: true)
                }
            } catch {}
        }
    }

    func copySecret(_ item: DropItem) {
        guard item.isSecret, !secretBusyIDs.contains(item.id) else { return }
        if let revealed = revealedSecrets[item.id] {
            concealedPasteboard.copySecret(revealed.text)
            show("Secret copied (clears in 60s).")
            return
        }
        if dropSnapshot?.isWebAuthnEnrolled == true {
            show("This device uses browser biometrics. Open Drop in your HTTPS browser to reveal this secret.", isError: true)
            return
        }
        secretBusyIDs.insert(item.id)
        let url = hubURL
        let from = item.from ?? "Device"
        Task {
            defer { secretBusyIDs.remove(item.id) }
            let auth = await authenticateForSecret(reason: "copy a secret from \(from)")
            switch auth {
            case .authenticated:
                break
            case .cancelled:
                show("Authentication cancelled.")
                return
            case .unavailable(let msg), .failed(let msg):
                show(msg, isError: true)
                return
            }
            do {
                let client = HubClient(baseURL: url)
                let revealed = try await client.revealDropSecret(id: item.id)
                guard url == hubURL else { return }
                concealedPasteboard.copySecret(revealed.text)
                try? await client.ackDropSecret(id: item.id)
                await refreshDrop()
                show("Secret copied (clears in 60s).")
            } catch let error as HubError {
                if url == hubURL {
                    let msg = error.code == "WEBAUTHN_REQUIRED"
                        ? "This device uses browser biometrics. Open Drop in your HTTPS browser to reveal this secret."
                        : error.message
                    show(msg, isError: true)
                }
            } catch {}
        }
    }

    func copyRevealedSecret(_ id: String) {
        guard let rec = revealedSecrets[id] else { return }
        concealedPasteboard.copySecret(rec.text)
        show("Secret copied (clears in 60s).")
    }

    func toggleRevealedSecretVisibility(_ id: String) {
        guard var rec = revealedSecrets[id] else { return }
        rec.isVisible.toggle()
        revealedSecrets[id] = rec
    }

    func dismissRevealedSecret(_ id: String) {
        secretHideTasks[id]?.cancel()
        secretHideTasks[id] = nil
        revealedSecrets[id] = nil
    }

    func clearAllRevealedSecrets() {
        for task in secretHideTasks.values { task.cancel() }
        secretHideTasks.removeAll()
        revealedSecrets.removeAll()
    }

    private func storeRevealedSecret(id: String, from: String, text: String) {
        secretHideTasks[id]?.cancel()
        let expiresAt = Date().addingTimeInterval(30)
        revealedSecrets[id] = RevealedSecret(id: id, from: from, text: text, isVisible: false, expiresAt: expiresAt)
        secretHideTasks[id] = Task { [weak self] in
            try? await Task.sleep(for: Self.secretRevealDuration)
            guard !Task.isCancelled else { return }
            self?.dismissRevealedSecret(id)
        }
    }

    private func uploadClipboardImage(_ png: Data, fileName: String, target: String) {
        selectedDropTarget = target
        isUploadingDrop = true
        let url = hubURL
        let sender = thisDeviceName
        let label = target == "all" ? "everyone" : dropTargetName(for: target)
        Task {
            defer { if url == hubURL { isUploadingDrop = false } }
            do {
                try await HubClient(baseURL: url).uploadDropData(png, fileName: fileName, mimeType: "image/png", target: target, from: sender)
                if url == hubURL {
                    await refreshDrop()
                    show("Sent screenshot to \(label).")
                }
            } catch let error as HubError {
                if url == hubURL { show(error.message, isError: true) }
            } catch {}
        }
    }

    func copyDrop(_ item: DropItem) {
        guard let text = item.text else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        show("Copied.")
    }

    func openDrop(_ item: DropItem) {
        if item.kind == "link", let text = item.text, let url = URL(string: text),
           ["http", "https"].contains(url.scheme?.lowercased()) {
            NSWorkspace.shared.open(url)
            return
        }
        let url = HubClient(baseURL: hubURL).dropFileURL(id: item.id, inline: item.kind == "image")
        NSWorkspace.shared.open(url)
    }

    func extendDrop(_ item: DropItem, hours: Int? = nil, pinned: Bool? = nil) {
        let url = hubURL
        Task {
            do {
                try await HubClient(baseURL: url).extendDrop(id: item.id, hours: hours, pinned: pinned)
                if url == hubURL {
                    await refreshDrop()
                    if let pinned { show(pinned ? "Pinned." : "Unpinned.") }
                    else { show("Extended +24h.") }
                }
            } catch let error as HubError {
                if url == hubURL { show(error.message, isError: true) }
            } catch {}
        }
    }

    func deleteDrop(_ item: DropItem) {
        let url = hubURL
        Task {
            do {
                try await HubClient(baseURL: url).deleteDrop(id: item.id)
                if url == hubURL { await refreshDrop() }
            } catch let error as HubError {
                if url == hubURL { show(error.message, isError: true) }
            } catch {}
        }
    }

    func apply(_ result: Result<FleetSnapshot, HubError>, now: Date = Date()) {
        switch result {
        case .success(let new):
            let wasConnected = connection == .connected
            if snapshot != new { snapshot = new }
            if !wasConnected {
                connection = .connected
                onConnectionRecovered?()
            }
            settleTransitions(now: now)
            dropStaleConfirmation()
        case .failure(let error):
            if connection != .unreachable(error.message) { connection = .unreachable(error.message) }
            if confirming != nil { confirming = nil }
        }
    }

    private func settleTransitions(now: Date) {
        for machine in snapshot?.machines ?? [] {
            if let since = waking[machine.id] {
                if machine.isOnline {
                    waking[machine.id] = nil
                    show("\(machine.displayName) is on.")
                } else if now.timeIntervalSince(since) > Self.wakeTimeout {
                    waking[machine.id] = nil
                    show("\(machine.displayName) didn't wake up.", isError: true)
                }
            }
            if let since = stopping[machine.id] {
                if !machine.isOnline {
                    stopping[machine.id] = nil
                } else if now.timeIntervalSince(since) > Self.shutdownTimeout {
                    stopping[machine.id] = nil
                    show("\(machine.displayName) is still on.", isError: true)
                }
            }
            if var rst = restarting[machine.id] {
                if !machine.isOnline { rst.sawOffline = true }
                if (rst.sawOffline && machine.isOnline) || now.timeIntervalSince(rst.since) > 120 {
                    restarting[machine.id] = nil
                } else {
                    restarting[machine.id] = rst
                }
            }
            if let mt = modeTransitions[machine.id] {
                if !machine.isOnline || machine.energyMode == mt.mode || now.timeIntervalSince(mt.since) > Self.actionTimeout {
                    modeTransitions[machine.id] = nil
                }
            }
        }
        for svc in snapshot?.services ?? [] {
            if let st = serviceTransitions[svc.id] {
                let limit = st.kind == "waking" ? Self.wakeTimeout : Self.actionTimeout
                let done = (st.kind == "closing" && !svc.isRunning && svc.stopAction == nil)
                    || (st.kind == "starting" && svc.isRunning)
                    || (st.kind == "waking" && (svc.isRunning || (svc.transition == nil && now.timeIntervalSince(st.since) > 12)))
                    || now.timeIntervalSince(st.since) > limit
                if done {
                    serviceTransitions[svc.id] = nil
                }
            }
        }
    }

    private func dropStaleConfirmation() {
        let stillValid = switch confirming {
        case nil: true
        case .power(let id): snapshot?.machines.contains { $0.id == id && $0.isOnline } ?? false
        case .service(let id): snapshot?.services.contains { $0.id == id && $0.stopAction != nil } ?? false
        }
        if !stillValid { confirming = nil }
        if let tid = timerOpenFor, !(snapshot?.machines.contains { $0.id == tid && $0.isOnline } ?? false) {
            timerOpenFor = nil
        }
    }

    // MARK: Actions

    func run(_ action: FleetAction, on machine: Machine) {
        timerOpenFor = nil
        if case .mode(let target) = action {
            modeTransitions[machine.id] = ModeTransition(mode: target, since: Date())
        }
        send(action, machineId: machine.id, key: machine.id, onStart: {}, onSuccess: { store in
            switch action {
            case .wake:
                store.waking[machine.id] = Date()
            case .shutdown:
                store.waking[machine.id] = nil
                store.restarting[machine.id] = nil
                store.stopping[machine.id] = Date()
            case .restart:
                store.waking[machine.id] = nil
                store.stopping[machine.id] = nil
                store.restarting[machine.id] = RestartState(since: Date(), sawOffline: false)
            case .autoShutdown, .mode, .keepAwake, .openTerminal, .service:
                break
            }
        }, onError: { store in
            if case .mode = action {
                store.modeTransitions[machine.id] = nil
            }
        })
    }

    /// Also used for the terminal links on the dashboard page.
    func openRex(_ url: URL) {
        Task {
            do {
                try await RexLink.open(url)
            } catch {
                show("Couldn't open Rex.", isError: true)
            }
        }
    }

    /// Opens the machine's Fleet session in the Rex app, asking the Hub to create it first if needed.
    func openTerminal(on machine: Machine) {
        if let url = machine.terminalURL {
            openRex(url)
            return
        }
        guard pending[machine.id] == nil else { return }
        pending[machine.id] = .openTerminal
        clearNotice()
        let hub = hubURL
        Task {
            do {
                let url = try await HubClient(baseURL: hub).openTerminal(machineId: machine.id)
                if hub == hubURL { openRex(url) }
            } catch let error as HubError {
                if hub == hubURL { show(error.message, isError: true) }
            } catch {}
            if hub == hubURL { await refresh(fresh: true) }
            if hub == hubURL { pending[machine.id] = nil }
        }
    }

    func run(_ action: FleetService.Action, on service: FleetService) {
        guard let machineId = service.machineId else { return }
        let kind: String? = action.action.contains("wake")
            ? "waking"
            : action.action.contains("stop") ? "closing" : action.action.contains("start") ? "starting" : nil
        send(.service(action.action), machineId: machineId, key: service.id, onStart: {
            if let kind {
                self.serviceTransitions[service.id] = ServiceTransition(kind: kind, since: Date())
            }
        }, onSuccess: { _ in }, onError: { store in
            store.serviceTransitions[service.id] = nil
        })
    }

    private func send(
        _ action: FleetAction, machineId: String, key: String,
        onStart: @MainActor () -> Void,
        onSuccess: @escaping @MainActor (FleetStore) -> Void,
        onError: @escaping @MainActor (FleetStore) -> Void
    ) {
        confirming = nil
        guard pending[key] == nil else { return }
        pending[key] = action
        onStart()
        clearNotice()
        let url = hubURL
        Task {
            do {
                try await HubClient(baseURL: url).perform(action, machineId: machineId)
                if url == hubURL { onSuccess(self) }
            } catch let error as HubError {
                if url == hubURL {
                    onError(self)
                    show(error.message, isError: true)
                }
            } catch {
                if url == hubURL { onError(self) }
            }
            if url == hubURL { await refresh(fresh: true) }
            if url == hubURL { pending[key] = nil }
        }
    }

    // MARK: Settings

    func saveHubURL(_ text: String) -> Bool {
        guard let url = HubClient.parseURL(text) else { return false }
        defaults?.set(url.absoluteString, forKey: Self.hubURLKey)
        guard url != hubURL else { return true }
        hubURL = url
        snapshot = nil
        dropSnapshot = nil
        connection = .connecting
        pending = [:]
        waking = [:]
        stopping = [:]
        restarting = [:]
        modeTransitions = [:]
        serviceTransitions = [:]
        draft = nil
        stagedFiles = []
        stagedText = nil
        stagedSecret = false
        stagedImage = nil
        stagedThumbnail = nil
        clearAllRevealedSecrets()
        confirming = nil
        timerOpenFor = nil
        clearNotice()
        dropNotifier.reset()
        restartPolling(refreshNow: true)
        restartDropEvents()
        onHubURLChanged?()
        return true
    }

    // MARK: Notices

    private func show(_ text: String, isError: Bool = false) {
        noticeTask?.cancel()
        notice = Notice(text: text, isError: isError)
        noticeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(isError ? 7 : 4))
            if !Task.isCancelled { self?.notice = nil }
        }
    }

    private func clearNotice() {
        noticeTask?.cancel()
        notice = nil
    }
}

extension FleetStore {
    func markForTesting(waking id: String, at date: Date) { waking[id] = date }
    func markForTesting(stopping id: String, at date: Date) { stopping[id] = date }
    func markForTesting(modeSwitching id: String, to mode: EnergyMode, at date: Date) {
        modeTransitions[id] = ModeTransition(mode: mode, since: date)
    }
    func markForTesting(serviceTransition id: String, kind: String, at date: Date) {
        serviceTransitions[id] = ServiceTransition(kind: kind, since: date)
    }
    func applyDropForTesting(_ snap: DropSnapshot) {
        dropSnapshot = snap
        normalizeSelectedDropTarget()
    }
}
