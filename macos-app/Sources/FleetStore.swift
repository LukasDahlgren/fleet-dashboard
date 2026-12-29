import Foundation
import Observation
import AppKit
import ImageIO

struct SnapshotCachePayload: Codable, Sendable {
    var version: Int = 1
    var hubURL: String
    var savedAt: Date
    var fleet: FleetSnapshot?
    var drop: DropSnapshot?
}

enum SnapshotDiskCache {
    private static let maxCacheBytes = 5_000_000

    static var defaultURL: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base
            .appending(path: "com.lukasdahlgren.fleet", directoryHint: .isDirectory)
            .appending(path: "snapshot-cache.json", directoryHint: .notDirectory)
    }

    nonisolated static func load(for hubURL: URL, from cacheURL: URL = defaultURL) -> SnapshotCachePayload? {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: cacheURL.path),
              let size = attrs[.size] as? Int, size > 0, size <= maxCacheBytes,
              let data = try? Data(contentsOf: cacheURL),
              var payload = try? JSONDecoder().decode(SnapshotCachePayload.self, from: data),
              payload.hubURL == hubURL.absoluteString
        else { return nil }
        payload.drop = payload.drop?.sanitizedForCache()
        return payload
    }

    nonisolated static func save(_ payload: SnapshotCachePayload, to cacheURL: URL = defaultURL) {
        var sanitized = payload
        sanitized.drop = payload.drop?.sanitizedForCache()
        guard let data = try? JSONEncoder().encode(sanitized) else { return }
        let dir = cacheURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? data.write(to: cacheURL, options: .atomic)
    }

    nonisolated static func clear(at cacheURL: URL = defaultURL) {
        try? FileManager.default.removeItem(at: cacheURL)
    }
}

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
    static let closedIdleInterval: Duration = .seconds(120)
    static let wakeTimeout: TimeInterval = 150
    static let shutdownTimeout: TimeInterval = 90
    static let actionTimeout: TimeInterval = 35
    static let secretRevealDuration: Duration = .seconds(30)
    private static let cacheSaveMinInterval: TimeInterval = 12
    private static let hubURLKey = "hubURL"
    private static let dropTargetKey = "dropTarget"
    private static let requireTouchIDKey = "requireTouchIDForSecrets"

    private static let cachedLocalHostName: String = {
        let name = Host.current().localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "Mac" : name
    }()

    private(set) var snapshot: FleetSnapshot?
    private(set) var dropSnapshot: DropSnapshot?
    private(set) var isShowingCachedData = false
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
    private(set) var stagedFileSummary: String = ""
    private(set) var stagedFileSubtitle: String?
    /// Pre-derived Drop & Fleet collections to keep SwiftUI body evaluation O(1).
    private(set) var visibleDropItems: [DropItem] = []
    private(set) var visibleSentItems: [DropItem] = []
    private(set) var streamingMachineIDs: Set<String> = []
    private(set) var wakingMachineIDs: Set<String> = []
    private(set) var serviceWakingMachineIDs: Set<String> = []
    private(set) var machinesByID: [String: Machine] = [:]
    private(set) var dropTargetNamesByID: [String: String] = [:]
    private(set) var machineArtwork: [String: NSImage] = [:]
    /// Pending local layout edits per surface, preserved until saved so SSE updates don't snap them back.
    private var layoutDrafts: [MenuBarLayout.Surface: MenuBarLayout.List] = [:]
    @ObservationIgnored private var savingLayoutSurfaces: Set<MenuBarLayout.Surface> = []
    @ObservationIgnored private let artworkCache: MachineArtworkCache
    @ObservationIgnored private let allowArtworkNetwork: Bool
    /// Goes up each time the popover opens, so the Drop field can take focus again.
    private(set) var openCount = 0
    @ObservationIgnored var isDropFieldFocused = false
    /// Typed text set aside while files or an image are staged.
    @ObservationIgnored private var draft: (text: String, secret: Bool)?
    private(set) var isUploadingDrop = false
    private(set) var revealedSecrets: [String: RevealedSecret] = [:]
    private(set) var secretBusyIDs: Set<String> = []
    /// Running requests, keyed by machine id or service id.
    private(set) var pending: [String: FleetAction] = [:] {
        didSet { if pending != oldValue { rebuildFleetDerived() } }
    }
    /// Machines whose screen opens once they're awake.
    private(set) var screenWake: [String: Date] = [:]
    /// Active transitions held until the Hub confirms the new state or time runs out.
    private(set) var waking: [String: Date] = [:] {
        didSet { if waking != oldValue { rebuildFleetDerived() } }
    }
    private(set) var stopping: [String: Date] = [:]
    private(set) var restarting: [String: RestartState] = [:]
    private(set) var modeTransitions: [String: ModeTransition] = [:]
    private(set) var serviceTransitions: [String: ServiceTransition] = [:] {
        didSet { if serviceTransitions != oldValue { rebuildFleetDerived() } }
    }
    var confirming: Confirmation?
    var timerOpenFor: String?

    @ObservationIgnored private let defaults: UserDefaults?
    @ObservationIgnored private let cacheURL: URL?
    @ObservationIgnored private let authenticator: SecretAuthenticator
    @ObservationIgnored private let concealedPasteboard: ConcealedPasteboard
    @ObservationIgnored private var secretHideTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var isOpen = false
    @ObservationIgnored private var isSystemAsleep = false
    @ObservationIgnored private var isScreenAsleep = false
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var fleetEventsTask: Task<Void, Never>?
    @ObservationIgnored private var dropEventsTask: Task<Void, Never>?
    @ObservationIgnored private(set) var isFleetStreamConnected = false
    @ObservationIgnored private(set) var isDropStreamConnected = false
    @ObservationIgnored private var fleetSSEUnsupported = false
    @ObservationIgnored private var fleetETag: String?
    @ObservationIgnored private var activeFleetRefresh: (id: Int, isFresh: Bool, task: Task<Void, Never>)?
    @ObservationIgnored private var activeDropRefresh: (id: Int, task: Task<Void, Never>)?
    @ObservationIgnored private var dropSeq = 0
    @ObservationIgnored private var lastAppliedDropSeq = 0
    @ObservationIgnored private var stagingGeneration = 0
    @ObservationIgnored private var cacheSaveTask: Task<Void, Never>?
    @ObservationIgnored private var lastCacheSaveAt: Date?
    @ObservationIgnored private var dropNotifier = DropNotificationTracker()
    @ObservationIgnored private var noticeTask: Task<Void, Never>?
    @ObservationIgnored private var lastRequest = 0
    @ObservationIgnored private var lastApplied = 0
    @ObservationIgnored var onRequestClose: (() -> Void)?
    @ObservationIgnored var onPinChanged: ((Bool) -> Void)?
    @ObservationIgnored var onActivatePopover: (() -> Void)?
    @ObservationIgnored var onOpenMainWindow: ((String?) -> Void)?
    @ObservationIgnored var onOpenScreen: ((Machine) -> Void)?
    @ObservationIgnored var onHubURLChanged: (() -> Void)?
    @ObservationIgnored var onConnectionChanged: ((Connection) -> Void)?
    @ObservationIgnored var onConnectionRecovered: (() -> Void)?
    @ObservationIgnored var onNewDropItems: (([DropItem]) -> Void)?

    /// Pass `defaults: nil` to neither read nor write saved settings (and disable disk snapshot cache).
    init(
        defaults: UserDefaults? = .standard,
        authenticator: SecretAuthenticator = .live,
        concealedPasteboard: ConcealedPasteboard = .shared
    ) {
        self.defaults = defaults
        self.cacheURL = defaults != nil ? SnapshotDiskCache.defaultURL : nil
        self.artworkCache = MachineArtworkCache(cacheDir: defaults != nil ? MachineArtworkCache.defaultDirectory : nil)
        self.allowArtworkNetwork = defaults != nil
        self.authenticator = authenticator
        self.concealedPasteboard = concealedPasteboard
        let stdURL = defaults?.string(forKey: Self.hubURLKey)
        let stdTarget = defaults?.string(forKey: Self.dropTargetKey)
        let legacyDefaults: UserDefaults? = (defaults != nil && (stdURL == nil || stdTarget == nil))
            ? UserDefaults(suiteName: "com.lukasdahlgren.fleetbar")
            : nil
        let savedURL = stdURL ?? legacyDefaults?.string(forKey: Self.hubURLKey)
        hubURL = savedURL.flatMap(HubClient.parseURL) ?? HubClient.defaultURL
        selectedDropTarget = stdTarget
            ?? legacyDefaults?.string(forKey: Self.dropTargetKey)
            ?? "all"
        if let defaults, defaults.object(forKey: Self.requireTouchIDKey) != nil {
            requireTouchIDForSecrets = defaults.bool(forKey: Self.requireTouchIDKey)
        } else {
            requireTouchIDForSecrets = true
        }
        rebuildDropDerived()
        if let cacheURL, let cached = SnapshotDiskCache.load(for: hubURL, from: cacheURL) {
            if let fleet = cached.fleet {
                snapshot = fleet
                rebuildFleetDerived()
                syncMachineArtwork(for: fleet.machines)
            }
            if let drop = cached.drop {
                dropSnapshot = drop
                rebuildDropDerived()
                normalizeSelectedDropTarget()
            }
            isShowingCachedData = (snapshot != nil || dropSnapshot != nil)
        }
    }

    // MARK: State shown in the UI

    var isConnected: Bool { connection == .connected }

    var title: String { snapshot?.hubName ?? "Fleet" }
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

    var localHostName: String { Self.cachedLocalHostName }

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
        dropTargetNamesByID[id] ?? id
    }

    private func rebuildDropDerived() {
        let allItems = dropSnapshot?.items ?? []
        let nextVisible = Array((allItems.filter(\.isPinned) + allItems.filter { !$0.isPinned }).prefix(5))
        if visibleDropItems != nextVisible { visibleDropItems = nextVisible }

        let allSent = dropSnapshot?.sentItems ?? []
        let sentLimit = nextVisible.isEmpty ? 5 : 3
        let nextSent = Array((allSent.filter(\.isPinned) + allSent.filter { !$0.isPinned }).prefix(sentLimit))
        if visibleSentItems != nextSent { visibleSentItems = nextSent }

        var names: [String: String] = [:]
        names.reserveCapacity(allDropTargets.count)
        for target in allDropTargets {
            names[target.id] = target.name
        }
        if dropTargetNamesByID != names { dropTargetNamesByID = names }
    }

    private func rebuildFleetDerived() {
        let machines = snapshot?.machines ?? []
        let services = snapshot?.services ?? []

        var byID: [String: Machine] = [:]
        byID.reserveCapacity(machines.count)
        for m in machines { byID[m.id] = m }
        if machinesByID != byID { machinesByID = byID }

        var streaming: Set<String> = []
        var svcWaking: Set<String> = []
        for s in services {
            guard let mid = s.machineId else { continue }
            if s.streaming == true || s.statusText?.localizedCaseInsensitiveContains("streaming") == true {
                streaming.insert(mid)
            }
            if serviceTransitions[s.id]?.kind == "waking" {
                svcWaking.insert(mid)
            }
        }
        if streamingMachineIDs != streaming { streamingMachineIDs = streaming }
        if serviceWakingMachineIDs != svcWaking { serviceWakingMachineIDs = svcWaking }

        var wakingIDs: Set<String> = []
        for m in machines {
            if !m.isOnline && (
                m.wakeStartPhase != nil
                || pending[m.id] == .wake
                || waking[m.id] != nil
                || m.waking == true
                || svcWaking.contains(m.id)
            ) {
                wakingIDs.insert(m.id)
            }
        }
        if wakingMachineIDs != wakingIDs { wakingMachineIDs = wakingIDs }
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
        return serviceWakingMachineIDs.contains(machine.id) ? phase : nil
    }

    /// The Hub's label and status lag behind a wake pressed here, so show the queued wording at once.
    func queuesBehindWake(_ service: FleetService) -> Bool {
        guard service.startAction?.action.contains("wake") == true,
              let mid = service.machineId,
              let machine = machinesByID[mid]
        else { return false }
        return wakePhase(for: machine) == .waking
    }

    func transitionKind(for service: FleetService) -> String? {
        if let remote = service.transition, !remote.isEmpty { return remote }
        if let local = serviceTransitions[service.id]?.kind { return local }
        return nil
    }

    func isStreaming(on machineId: String) -> Bool {
        streamingMachineIDs.contains(machineId)
    }

    private var hasActiveTransitions: Bool {
        !pending.isEmpty || !waking.isEmpty || !stopping.isEmpty || !restarting.isEmpty
            || !modeTransitions.isEmpty || !serviceTransitions.isEmpty
    }

    // MARK: Polling, SSE & Sleep/Wake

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
            stopFleetEvents()
            if !isSystemAsleep && !isScreenAsleep {
                restartPolling(refreshNow: false)
            } else {
                pollTask?.cancel()
                pollTask = nil
            }
            return
        }
        guard !isSystemAsleep else { return }
        if !fleetSSEUnsupported {
            restartFleetEvents()
        } else {
            restartPolling(refreshNow: true)
        }
        Task { await refreshDropIfNeeded() }
    }

    func handleSystemWillSleep() {
        isSystemAsleep = true
        pollTask?.cancel()
        pollTask = nil
        stopFleetEvents()
        dropEventsTask?.cancel()
        dropEventsTask = nil
        isDropStreamConnected = false
        flushCacheSync()
    }

    func handleSystemDidWake() {
        isSystemAsleep = false
        isScreenAsleep = false
        fleetSSEUnsupported = false
        restartDropEvents()
        if isOpen {
            restartFleetEvents()
            Task { await refresh(fresh: true) }
        } else {
            restartPolling(refreshNow: false)
        }
    }

    func handleScreensDidSleep() {
        isScreenAsleep = true
        if !isOpen {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    func handleScreensDidWake() {
        isScreenAsleep = false
        guard !isSystemAsleep else { return }
        if dropEventsTask == nil {
            restartDropEvents()
        }
        if isOpen {
            if !fleetSSEUnsupported && fleetEventsTask == nil {
                restartFleetEvents()
            } else if fleetSSEUnsupported && pollTask == nil {
                restartPolling(refreshNow: false)
            }
            Task { await refresh(fresh: true) }
        } else if pollTask == nil {
            restartPolling(refreshNow: false)
        }
    }

    private func stopFleetEvents() {
        fleetEventsTask?.cancel()
        fleetEventsTask = nil
        isFleetStreamConnected = false
    }

    private func restartFleetEvents() {
        stopFleetEvents()
        guard isOpen, !isSystemAsleep, !fleetSSEUnsupported else { return }
        let url = hubURL
        fleetEventsTask = Task { [weak self] in
            var backoffSec = 2
            while !Task.isCancelled {
                do {
                    try await HubClient(baseURL: url).observeFleetEvents(
                        compact: true,
                        onConnected: {
                            await MainActor.run {
                                guard let self, self.hubURL == url, self.isOpen else { return }
                                self.isFleetStreamConnected = true
                                // SSE is live; pause 3s HTTP polling.
                                self.pollTask?.cancel()
                                self.pollTask = nil
                            }
                        },
                        onPing: {
                            await MainActor.run {
                                guard let self, self.hubURL == url, self.hasActiveTransitions else { return }
                                self.settleTransitions(now: Date())
                                self.dropStaleConfirmation()
                            }
                        },
                        onSnapshot: { snap, etag in
                            await MainActor.run {
                                guard let self, self.hubURL == url else { return }
                                if let etag { self.fleetETag = etag }
                                self.lastApplied = max(self.lastApplied, self.lastRequest)
                                self.apply(.success(snap))
                            }
                        }
                    )
                    backoffSec = 2
                    await MainActor.run {
                        guard let self, self.hubURL == url else { return }
                        self.isFleetStreamConnected = false
                    }
                } catch is CancellationError {
                    await MainActor.run { [weak self] in
                        self?.isFleetStreamConnected = false
                    }
                    return
                } catch let error as HubError where error.code == "NOT_FOUND" {
                    await MainActor.run {
                        guard let self, self.hubURL == url else { return }
                        self.isFleetStreamConnected = false
                        self.fleetSSEUnsupported = true
                        self.fleetEventsTask = nil
                        if self.isOpen && !self.isSystemAsleep {
                            self.restartPolling(refreshNow: true)
                        }
                    }
                    return
                } catch {
                    backoffSec = min(backoffSec * 2, 15)
                    await MainActor.run {
                        guard let self, self.hubURL == url else { return }
                        self.isFleetStreamConnected = false
                        if self.isOpen && !self.isSystemAsleep && self.pollTask == nil {
                            self.restartPolling(refreshNow: self.snapshot == nil || self.isShowingCachedData)
                        }
                    }
                }
                if Task.isCancelled { return }
                try? await Task.sleep(for: .seconds(backoffSec))
            }
        }
    }

    private func nextPollInterval() -> Duration {
        if isOpen { return Self.openInterval }
        return hasActiveTransitions ? Self.closedInterval : Self.closedIdleInterval
    }

    private func restartPolling(refreshNow: Bool) {
        pollTask?.cancel()
        guard !isSystemAsleep, !(isScreenAsleep && !isOpen) else {
            pollTask = nil
            return
        }
        pollTask = Task { [weak self] in
            if refreshNow { await self?.refresh() }
            while !Task.isCancelled {
                guard let self else { return }
                if self.isSystemAsleep || (self.isScreenAsleep && !self.isOpen) { return }
                if self.isOpen && self.isFleetStreamConnected { return }
                let interval = self.nextPollInterval()
                try? await Task.sleep(for: interval, tolerance: interval / 5)
                if Task.isCancelled { return }
                if self.isSystemAsleep || (self.isScreenAsleep && !self.isOpen) { return }
                if self.isOpen && self.isFleetStreamConnected { return }
                await self.refresh()
            }
        }
    }

    func refresh(fresh: Bool = false) async {
        if let active = activeFleetRefresh {
            if !fresh || active.isFresh {
                await active.task.value
                return
            }
            active.task.cancel()
        }
        lastRequest += 1
        let request = lastRequest
        let url = hubURL
        let etag = fresh ? nil : fleetETag
        let task = Task { [weak self] in
            let outcome: Result<FetchResult<FleetSnapshot>, HubError>
            do {
                outcome = .success(try await HubClient(baseURL: url).fetchFleetConditional(
                    fresh: fresh,
                    compact: true,
                    ifNoneMatch: etag
                ))
            } catch let error as HubError {
                outcome = .failure(error)
            } catch {
                return // cancelled
            }
            guard let self, url == self.hubURL, request > self.lastApplied else { return }
            self.lastApplied = request
            switch outcome {
            case .success(.updated(let snap, let newETag)):
                if let newETag { self.fleetETag = newETag }
                self.apply(.success(snap))
            case .success(.notModified):
                self.applyNotModified()
            case .failure(let error):
                self.apply(.failure(error))
            }
            if self.isOpen && !self.isDropStreamConnected {
                Task { await self.refreshDropIfNeeded() }
            }
        }
        activeFleetRefresh = (id: request, isFresh: fresh, task: task)
        await task.value
        if activeFleetRefresh?.id == request {
            activeFleetRefresh = nil
        }
    }

    func refreshDropIfNeeded() async {
        guard !isDropStreamConnected || dropSnapshot == nil || isShowingCachedData else { return }
        await refreshDrop()
    }

    func refreshDrop() async {
        if let active = activeDropRefresh {
            await active.task.value
            return
        }
        dropSeq += 1
        let seq = dropSeq
        let url = hubURL
        let task = Task { [weak self] in
            guard let snap = try? await HubClient(baseURL: url).fetchDrop(),
                  let self, url == self.hubURL, seq > self.lastAppliedDropSeq
            else { return }
            self.lastAppliedDropSeq = seq
            self.applyDropSnapshot(snap)
        }
        activeDropRefresh = (id: seq, task: task)
        await task.value
        if activeDropRefresh?.id == seq {
            activeDropRefresh = nil
        }
    }

    private func applyDropSnapshot(_ snap: DropSnapshot) {
        if dropSnapshot != snap {
            dropSnapshot = snap
            rebuildDropDerived()
            scheduleCacheSave()
        }
        normalizeSelectedDropTarget()
        let incoming = dropNotifier.process(snap)
        if !incoming.isEmpty {
            onNewDropItems?(incoming)
        }
    }

    private func restartDropEvents() {
        dropEventsTask?.cancel()
        isDropStreamConnected = false
        guard !isSystemAsleep else {
            dropEventsTask = nil
            return
        }
        let url = hubURL
        dropEventsTask = Task { [weak self] in
            var backoffSec = 2
            while !Task.isCancelled {
                do {
                    try await HubClient(baseURL: url).observeDropEvents(
                        onConnected: {
                            await MainActor.run {
                                guard let self, self.hubURL == url else { return }
                                self.isDropStreamConnected = true
                            }
                        },
                        onSnapshot: { snap in
                            await MainActor.run {
                                guard let self, self.hubURL == url else { return }
                                self.dropSeq += 1
                                self.lastAppliedDropSeq = self.dropSeq
                                self.applyDropSnapshot(snap)
                            }
                        }
                    )
                    backoffSec = 2
                    await MainActor.run {
                        guard let self, self.hubURL == url else { return }
                        self.isDropStreamConnected = false
                    }
                } catch is CancellationError {
                    await MainActor.run { [weak self] in
                        self?.isDropStreamConnected = false
                    }
                    return
                } catch {
                    backoffSec = min(backoffSec * 2, 15)
                    await MainActor.run {
                        guard let self, self.hubURL == url else { return }
                        self.isDropStreamConnected = false
                    }
                }
                if Task.isCancelled { return }
                try? await Task.sleep(for: .seconds(backoffSec))
            }
        }
    }

    // MARK: Snapshot Disk Cache

    private func scheduleCacheSave() {
        guard let cacheURL else { return }
        cacheSaveTask?.cancel()
        let now = Date()
        let delay: TimeInterval
        if let last = lastCacheSaveAt {
            let elapsed = now.timeIntervalSince(last)
            delay = elapsed >= Self.cacheSaveMinInterval ? 1.5 : (Self.cacheSaveMinInterval - elapsed)
        } else {
            delay = 1.5
        }
        cacheSaveTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, let self else { return }
            self.lastCacheSaveAt = Date()
            let payload = SnapshotCachePayload(
                hubURL: self.hubURL.absoluteString,
                savedAt: Date(),
                fleet: self.snapshot,
                drop: self.dropSnapshot?.sanitizedForCache()
            )
            await Task.detached(priority: .utility) {
                SnapshotDiskCache.save(payload, to: cacheURL)
            }.value
        }
    }

    func flushCacheSync() {
        guard let cacheURL else { return }
        cacheSaveTask?.cancel()
        cacheSaveTask = nil
        guard snapshot != nil || dropSnapshot != nil else { return }
        let payload = SnapshotCachePayload(
            hubURL: hubURL.absoluteString,
            savedAt: Date(),
            fleet: snapshot,
            drop: dropSnapshot?.sanitizedForCache()
        )
        lastCacheSaveAt = Date()
        SnapshotDiskCache.save(payload, to: cacheURL)
    }

    // MARK: Drop actions

    private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "webp", "gif", "heic", "tiff", "tif", "bmp"]
    private static let syncThumbnailLimitBytes = 1_048_576
    private static let maxThumbnailBytes = 25_000_000
    nonisolated private static let thumbnailMaxPixelSize = 96

    func stageDrop(files: [URL]) {
        guard !isUploadingDrop else { return }
        let valid = files.filter { !$0.hasDirectoryPath }
        guard !valid.isEmpty else {
            show("Drop files, not folders.", isError: true)
            return
        }
        stagingGeneration += 1
        let gen = stagingGeneration
        setDraftAside()
        stagedFiles = valid
        stagedText = nil
        stagedSecret = false
        stagedImage = nil
        activeTab = .drop

        if valid.count == 1 {
            let url = valid[0]
            stagedFileSummary = url.lastPathComponent
            let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int)
            stagedFileSubtitle = size.map(Format.bytes)
            if Self.imageExtensions.contains(url.pathExtension.lowercased()),
               (size ?? 0) <= Self.maxThumbnailBytes {
                if (size ?? 0) <= Self.syncThumbnailLimitBytes {
                    stagedThumbnail = Self.makeThumbnail(for: url)
                } else {
                    stagedThumbnail = nil
                    Task.detached(priority: .userInitiated) { [weak self] in
                        let cg = Self.makeCGThumbnail(for: url)
                        await MainActor.run {
                            guard let self, self.stagingGeneration == gen else { return }
                            self.stagedThumbnail = cg.map { NSImage(cgImage: $0, size: NSSize(width: $0.width, height: $0.height)) }
                        }
                    }
                }
            } else {
                stagedThumbnail = nil
            }
        } else {
            stagedThumbnail = nil
            stagedFileSummary = "\(valid.count) files"
            let names = valid.prefix(2).map(\.lastPathComponent).joined(separator: ", ")
            let suffix = valid.count > 2 ? ", …" : ""
            let baseSubtitle = "\(names)\(suffix)"
            stagedFileSubtitle = baseSubtitle
            Task.detached(priority: .utility) { [weak self] in
                let total = valid.reduce(0) { sum, url in
                    let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
                    return sum + size
                }
                guard total > 0 else { return }
                let fullSubtitle = "\(baseSubtitle) · \(Format.bytes(total))"
                await MainActor.run {
                    guard let self, self.stagingGeneration == gen else { return }
                    self.stagedFileSubtitle = fullSubtitle
                }
            }
        }
    }

    func stageDrop(text: String) {
        guard !isUploadingDrop else { return }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        stagingGeneration += 1
        draft = nil
        stagedText = text
        stagedFiles = []
        stagedImage = nil
        stagedThumbnail = nil
        stagedFileSummary = ""
        stagedFileSubtitle = nil
        activeTab = .drop
    }

    func stageDrop(imageData: Data, fileName: String? = nil) {
        guard !isUploadingDrop, !imageData.isEmpty else { return }
        stagingGeneration += 1
        let gen = stagingGeneration
        let name = fileName ?? "screenshot-\(Int(Date().timeIntervalSince1970)).png"
        setDraftAside()
        stagedImage = StagedImage(data: imageData, fileName: name)
        stagedFiles = []
        stagedText = nil
        stagedSecret = false
        stagedFileSummary = "Screenshot"
        stagedFileSubtitle = Format.bytes(imageData.count)
        if imageData.count <= Self.syncThumbnailLimitBytes {
            stagedThumbnail = Self.makeThumbnail(from: imageData)
        } else {
            stagedThumbnail = nil
            Task.detached(priority: .userInitiated) { [weak self] in
                let cg = Self.makeCGThumbnail(from: imageData)
                await MainActor.run {
                    guard let self, self.stagingGeneration == gen else { return }
                    self.stagedThumbnail = cg.map { NSImage(cgImage: $0, size: NSSize(width: $0.width, height: $0.height)) }
                }
            }
        }
        activeTab = .drop
    }

    private func setDraftAside() {
        if let text = stagedText, !text.isEmpty { draft = (text, stagedSecret) }
    }

    nonisolated private static func makeCGThumbnail(from source: CGImageSource) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: thumbnailMaxPixelSize,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    nonisolated private static func makeCGThumbnail(for url: URL) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        return makeCGThumbnail(from: source)
    }

    nonisolated private static func makeCGThumbnail(from data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        return makeCGThumbnail(from: source)
    }

    static func makeThumbnail(for url: URL) -> NSImage? {
        guard let cg = makeCGThumbnail(for: url) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
    }

    static func makeThumbnail(from data: Data) -> NSImage? {
        guard let cg = makeCGThumbnail(from: data) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
    }

    func dropFailed() {
        show("Couldn’t receive the dropped file.", isError: true)
    }

    /// Clears what is staged. Removing files or an image brings back any text typed before them.
    func clearStagedDrop() {
        stagingGeneration += 1
        stagedFiles = []
        stagedText = draft?.text
        stagedSecret = draft?.secret ?? false
        draft = nil
        stagedImage = nil
        stagedThumbnail = nil
        stagedFileSummary = ""
        stagedFileSubtitle = nil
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
        if let tiff = pb.data(forType: .tiff) {
            let url = hubURL
            Task.detached(priority: .userInitiated) { [weak self] in
                let png = DropPayload.convertTIFFToPNG(tiff)
                await MainActor.run {
                    guard let self, self.hubURL == url, !self.isUploadingDrop else { return }
                    if let png {
                        self.stageDrop(imageData: png)
                    } else {
                        self.dropFailed()
                    }
                }
            }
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

    private func applyNotModified(now: Date = Date()) {
        isShowingCachedData = false
        if connection != .connected {
            connection = .connected
            onConnectionChanged?(connection)
            onConnectionRecovered?()
        }
        settleTransitions(now: now)
        dropStaleConfirmation()
    }

    func apply(_ result: Result<FleetSnapshot, HubError>, now: Date = Date()) {
        switch result {
        case .success(let new):
            let wasConnected = connection == .connected
            isShowingCachedData = false
            var merged = new
            if !layoutDrafts.isEmpty {
                var layout = merged.menuBar ?? MenuBarLayout()
                for (surface, draft) in layoutDrafts {
                    layout[surface] = draft
                }
                merged.menuBar = layout.isDefault ? nil : layout
            }
            if snapshot != merged {
                snapshot = merged
                rebuildFleetDerived()
                scheduleCacheSave()
            }
            syncMachineArtwork(for: merged.machines)
            if !wasConnected {
                connection = .connected
                onConnectionChanged?(connection)
                onConnectionRecovered?()
            }
            settleTransitions(now: now)
            dropStaleConfirmation()
        case .failure(let error):
            if connection != .unreachable(error.message) {
                connection = .unreachable(error.message)
                onConnectionChanged?(connection)
            }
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
            if let since = screenWake[machine.id] {
                if machine.isOnline {
                    screenWake[machine.id] = nil
                    openScreen(on: machine)
                } else if now.timeIntervalSince(since) > Self.wakeTimeout {
                    screenWake[machine.id] = nil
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
            if case .wake = action { store.screenWake[machine.id] = nil }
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
        if !isShowingCachedData, let url = machine.terminalURL {
            onRequestClose?()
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
                if hub == hubURL {
                    onRequestClose?()
                    openRex(url)
                }
            } catch let error as HubError {
                if hub == hubURL { show(error.message, isError: true) }
            } catch {}
            if hub == hubURL { await refresh(fresh: true) }
            if hub == hubURL { pending[machine.id] = nil }
        }
    }

    /// Opens the machine's screen in its own window, waking it first if needed.
    func openScreen(on machine: Machine) {
        guard machine.screenURL != nil else { return }
        if machine.isOnline {
            onOpenScreen?(machine)
            return
        }
        screenWake[machine.id] = Date()
        if wakePhase(for: machine) == nil { run(.wake, on: machine) }
    }

    func openT3Chat(on machine: Machine) {
        guard let url = machine.t3ChatURL else { return }
        NSWorkspace.shared.open(url)
    }

    // MARK: Machine artwork

    func artwork(for machine: Machine) -> NSImage? {
        machineArtwork[machine.id]
    }

    private func syncMachineArtwork(for machines: [Machine]) {
        guard allowArtworkNetwork, !machines.isEmpty else { return }
        artworkCache.sync(machines: machines, hubURL: hubURL) { [weak self] id, image in
            self?.machineArtwork[id] = image
        }
    }

    // MARK: Menu bar layout customization

    var menuBarLayout: MenuBarLayout {
        snapshot?.menuBar ?? MenuBarLayout()
    }

    var activeServiceTransitionIDs: Set<String> {
        Set(serviceTransitions.keys)
    }

    func toggleMenuBarItem(_ id: String, in surface: MenuBarLayout.Surface) {
        var list = menuBarLayout[surface]
        if let idx = list.hidden.firstIndex(of: id) {
            list.hidden.remove(at: idx)
        } else {
            list.hidden.append(id)
        }
        updateMenuBarSurface(surface, to: list)
    }

    func moveMenuBarItem(_ id: String, in surface: MenuBarLayout.Surface, defaultOrder: [String], delta: Int) {
        var list = menuBarLayout[surface]
        var ids = MenuBarLayout.List.arrange(defaultOrder, order: list.order)
        guard let from = ids.firstIndex(of: id) else { return }
        let target = max(0, min(ids.count - 1, from + delta))
        guard target != from else { return }
        let moved = ids.remove(at: from)
        ids.insert(moved, at: target)
        let merged = MenuBarLayout.List.mergeOrder(ids, previous: list.order)
        // Clear `order` if it matches the default sequence so Reset stays accurate.
        list.order = merged == defaultOrder ? [] : merged
        updateMenuBarSurface(surface, to: list)
    }

    func setMenuBarOption(_ key: String, value: LayoutOptionValue?, in surface: MenuBarLayout.Surface) {
        var list = menuBarLayout[surface]
        if let value {
            list.options[key] = value
        } else {
            list.options.removeValue(forKey: key)
        }
        updateMenuBarSurface(surface, to: list)
    }

    func resetMenuBarLayout() {
        for surface in MenuBarLayout.Surface.allCases {
            if !menuBarLayout[surface].isDefault || layoutDrafts[surface] != nil {
                updateMenuBarSurface(surface, to: MenuBarLayout.List())
            }
        }
    }

    private func updateMenuBarSurface(_ surface: MenuBarLayout.Surface, to list: MenuBarLayout.List) {
        var layout = menuBarLayout
        layout[surface] = list
        if var snap = snapshot {
            snap.menuBar = layout.isDefault ? nil : layout
            snapshot = snap
            scheduleCacheSave()
        }
        guard defaults != nil else { return }
        layoutDrafts[surface] = list
        flushLayoutDraft(for: surface)
    }

    func setServiceParent(childId: String, parentId: String?) {
        guard let index = snapshot?.services.firstIndex(where: { $0.id == childId }) else { return }
        let previous = snapshot?.services[index].parentId
        guard previous != parentId else { return }
        snapshot?.services[index].parentId = parentId
        let url = hubURL
        Task { [weak self] in
            guard let self else { return }
            do {
                try await HubClient(baseURL: url).saveServiceParent(id: childId, parentId: parentId)
            } catch let error as HubError {
                if self.hubURL == url {
                    if let idx = self.snapshot?.services.firstIndex(where: { $0.id == childId }) {
                        self.snapshot?.services[idx].parentId = previous
                    }
                    self.show("Couldn't update grouping: \(error.message)", isError: true)
                }
            } catch {
                if self.hubURL == url, let idx = self.snapshot?.services.firstIndex(where: { $0.id == childId }) {
                    self.snapshot?.services[idx].parentId = previous
                }
            }
        }
    }

    private func flushLayoutDraft(for surface: MenuBarLayout.Surface) {
        guard !savingLayoutSurfaces.contains(surface) else { return }
        savingLayoutSurfaces.insert(surface)
        let url = hubURL
        Task { [weak self] in
            guard let self else { return }
            defer { self.savingLayoutSurfaces.remove(surface) }
            while let draft = self.layoutDrafts[surface] {
                guard self.hubURL == url else {
                    self.layoutDrafts.removeValue(forKey: surface)
                    return
                }
                do {
                    try await HubClient(baseURL: url).saveLayout(surface: surface.rawValue, list: draft)
                } catch let error as HubError {
                    if self.hubURL == url {
                        self.layoutDrafts.removeValue(forKey: surface)
                        self.show("Couldn't save layout: \(error.message)", isError: true)
                    }
                    return
                } catch {
                    self.layoutDrafts.removeValue(forKey: surface)
                    return
                }
                if self.layoutDrafts[surface] == draft {
                    self.layoutDrafts.removeValue(forKey: surface)
                }
            }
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
        cacheSaveTask?.cancel()
        cacheSaveTask = nil
        lastCacheSaveAt = nil
        if let cacheURL {
            Task.detached(priority: .utility) {
                SnapshotDiskCache.clear(at: cacheURL)
            }
        }
        fleetETag = nil
        fleetSSEUnsupported = false
        isShowingCachedData = false
        stagingGeneration += 1
        snapshot = nil
        dropSnapshot = nil
        machineArtwork = [:]
        layoutDrafts = [:]
        artworkCache.reset(for: url)
        rebuildFleetDerived()
        rebuildDropDerived()
        connection = .connecting
        onConnectionChanged?(connection)
        pending = [:]
        waking = [:]
        screenWake = [:]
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
        stagedFileSummary = ""
        stagedFileSubtitle = nil
        clearAllRevealedSecrets()
        confirming = nil
        timerOpenFor = nil
        clearNotice()
        dropNotifier.reset()
        stopFleetEvents()
        if isOpen {
            restartFleetEvents()
        } else {
            restartPolling(refreshNow: true)
        }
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
        rebuildDropDerived()
        normalizeSelectedDropTarget()
    }
    func setArtworkForTesting(_ image: NSImage, for machineId: String) {
        artworkCache.setForTesting(image, for: machineId)
        machineArtwork[machineId] = image
    }
}
