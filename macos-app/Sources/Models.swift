import Foundation

/// The parts of `GET /api/fleet` the menu bar shows. Everything except ids is optional, so a Hub
/// that adds, drops or nulls fields still decodes.
struct FleetSnapshot: Codable, Equatable, Sendable {
    var hubName: String?
    var machines: [Machine]
    var services: [FleetService]
    /// Left out by the Hub until the menu bar has been customized.
    var menuBar: MenuBarLayout?

    private enum CodingKeys: String, CodingKey {
        case hubName, machines, fleetServices, menuBar
    }

    init(hubName: String? = nil, machines: [Machine], services: [FleetService] = [], menuBar: MenuBarLayout? = nil) {
        self.hubName = hubName
        self.machines = machines
        self.services = services
        self.menuBar = menuBar
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        hubName = try c.decodeIfPresent(String.self, forKey: .hubName)
        machines = try c.decode(LossyArray<Machine>.self, forKey: .machines).elements
        services = try c.decodeIfPresent(LossyArray<FleetService>.self, forKey: .fleetServices)?.elements ?? []
        menuBar = try? c.decode(MenuBarLayout.self, forKey: .menuBar)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(hubName, forKey: .hubName)
        try c.encode(machines, forKey: .machines)
        try c.encode(services, forKey: .fleetServices)
        try c.encodeIfPresent(menuBar, forKey: .menuBar)
    }
}

/// The order and hidden ids of each list in the popover, set on the Hub's Customize page. Anything missing
/// or malformed counts as the default.
struct MenuBarLayout: Codable, Equatable, Sendable {
    struct List: Codable, Equatable, Sendable {
        var order: [String] = []
        var hidden: [String] = []

        init(order: [String] = [], hidden: [String] = []) {
            self.order = order
            self.hidden = hidden
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            order = (try? c.decode([String].self, forKey: .order)) ?? []
            hidden = (try? c.decode([String].self, forKey: .hidden)) ?? []
        }

        /// `items` in the saved order, without the hidden ones.
        func arranged<Item: Identifiable>(_ items: [Item]) -> [Item] where Item.ID == String {
            Self.arrange(items.map(\.id), order: order)
                .filter { !hidden.contains($0) }
                .compactMap { id in items.first { $0.id == id } }
        }

        /// The same as `arrangeIds` in the web UI: an id the layout doesn't know yet goes after the one it follows by default.
        static func arrange(_ ids: [String], order: [String] = []) -> [String] {
            var out = order.filter(ids.contains)
            for (i, id) in ids.enumerated() where !out.contains(id) {
                out.insert(id, at: i == 0 ? 0 : (out.firstIndex(of: ids[i - 1]) ?? -1) + 1)
            }
            return out
        }
    }

    var sections = List()
    var machines = List()
    var services = List()
    var network = List()

    init(sections: List = List(), machines: List = List(), services: List = List(), network: List = List()) {
        self.sections = sections
        self.machines = machines
        self.services = services
        self.network = network
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sections = (try? c.decode(List.self, forKey: .sections)) ?? List()
        machines = (try? c.decode(List.self, forKey: .machines)) ?? List()
        services = (try? c.decode(List.self, forKey: .services)) ?? List()
        network = (try? c.decode(List.self, forKey: .network)) ?? List()
    }
}

/// One part of the popover's list, with a separator above it.
enum PopoverBlock: Equatable, Identifiable {
    /// Machines that aren't shown but have a warning, which always is.
    case warnings([Machine])
    case machine(Machine)
    case services([FleetService])
    case network([FleetService])

    var id: String {
        switch self {
        case .warnings: "warnings"
        case .machine(let machine): "machine:\(machine.id)"
        case .services: "services"
        case .network: "network"
        }
    }
}

extension FleetSnapshot {
    /// What the popover lists. Everything else goes by `machines` and `services`, which stay complete.
    var popoverBlocks: [PopoverBlock] {
        let layout = menuBar ?? MenuBarLayout()
        let blocks = MenuBarLayout.List.arrange(["machines", "services", "network"], order: layout.sections.order)
            .filter { !layout.sections.hidden.contains($0) }
            .flatMap { section -> [PopoverBlock] in
                switch section {
                case "machines":
                    return layout.machines.arranged(machines).map(PopoverBlock.machine)
                case "services":
                    let shown = layout.services.arranged(services.filter { !$0.isNetwork })
                    return shown.isEmpty ? [] : [.services(shown)]
                default:
                    let shown = layout.network.arranged(services.filter(\.isNetwork))
                    return shown.isEmpty ? [] : [.network(shown)]
                }
            }
        let warnings = machines.filter { machine in
            machine.diskWarning != nil && !blocks.contains { $0.id == PopoverBlock.machine(machine).id }
        }
        return warnings.isEmpty ? blocks : [.warnings(warnings)] + blocks
    }
}

/// Skips elements that don't decode, so one odd entry can't blank the whole popover.
private struct LossyArray<Element: Decodable>: Decodable {
    private struct Skipped: Decodable {}
    var elements: [Element] = []

    init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        while !c.isAtEnd {
            if let element = try? c.decode(Element.self) {
                elements.append(element)
            } else {
                _ = try c.decode(Skipped.self)
            }
        }
    }
}

struct Machine: Codable, Equatable, Sendable, Identifiable {
    struct Sys: Codable, Equatable, Sendable {
        var cpuPct: Double?
        var ramUsedGb: Double?
        var ramTotalGb: Double?
        var diskFreeGb: Double?
        var diskTotalGb: Double?
    }

    struct GPU: Codable, Equatable, Sendable {
        var utilPct: Double?
    }

    struct AutoShutdown: Codable, Equatable, Sendable {
        var mode: String
        var minutes: Int?
        var remainingSec: Int?
        var pausedReason: String?
    }

    struct Terminal: Codable, Equatable, Sendable {
        struct Session: Codable, Equatable, Sendable {
            var label: String
            var url: String
            var fleet: Bool?
        }
        var ready: Bool
        var sessions: [Session]
    }

    struct Remote: Codable, Equatable, Sendable {
        var url: String?
        var appUrl: String?
    }

    var id: String
    var kind: String?
    var name: String?
    var online: Bool?
    var sshReachable: Bool?
    /// Left out by the Hub when Rex isn't set up for this machine.
    var terminal: Terminal?
    /// Left out by the Hub when remote screen isn't set up for this machine.
    var remote: Remote?

    // Windows: metrics sit in `sys` and `gpu`.
    var mode: String?
    var modeBusy: Bool?
    var modeTarget: String?
    var lumexTransition: String?
    var waking: Bool?
    var wakeStartPhase: String?
    var restarting: Bool?
    var autoShutdown: AutoShutdown?
    var sys: Sys?
    var gpu: GPU?

    // Mac: metrics sit on the machine itself.
    var cpuPct: Double?
    var ramUsedGb: Double?
    var ramTotalGb: Double?
    var diskFreeGb: Double?
    var diskTotalGb: Double?
    var keepAwake: Bool?
}

extension Machine {
    var isPC: Bool { kind == "windows" }
    var isOnline: Bool { online ?? false }
    var displayName: String { name ?? id }
    var showsSSHTag: Bool { isOnline && sshReachable == true }
    /// "Offline" means the Fleet agent doesn't answer; SSH may still get in.
    var offlineText: String { sshReachable == true ? "Offline · SSH reachable" : "Offline" }

    /// The Rex link of the session Fleet's Terminal button uses, once it exists.
    var terminalURL: URL? {
        terminal?.sessions.first { $0.fleet == true }.flatMap { RexLink.parse($0.url) }
    }

    /// The TailRemote page that streams the machine's screen.
    var screenURL: URL? {
        remote?.url.flatMap(URL.init(string:)).flatMap { $0.scheme?.lowercased() == "https" && $0.host != nil ? $0 : nil }
    }

    var energyMode: EnergyMode? { mode.flatMap(EnergyMode.init) }
    var targetEnergyMode: EnergyMode? { modeTarget.flatMap(EnergyMode.init) }

    var timerPreset: AutoShutdownPreset {
        guard let asInfo = autoShutdown, asInfo.mode != "off" else { return .off }
        if asInfo.mode == "idle" { return .idle }
        switch asInfo.minutes {
        case 30: return .m30
        case 60: return .h1
        case 120: return .h2
        default: return .off
        }
    }

    var timerBadgeText: String? {
        guard let asInfo = autoShutdown, asInfo.mode != "off" else { return nil }
        if asInfo.mode == "idle" {
            if asInfo.pausedReason != nil { return "Idle" }
            if let sec = asInfo.remainingSec { return "Idle \(Format.remaining(sec))" }
            return "Idle"
        }
        return asInfo.remainingSec.map(Format.remaining)
    }

    var timerStatusText: String? {
        guard let asInfo = autoShutdown, asInfo.mode != "off" else { return nil }
        if asInfo.mode == "idle" {
            if let reason = asInfo.pausedReason { return "Idle \(asInfo.minutes ?? 30)m · \(reason)" }
            if let sec = asInfo.remainingSec { return "Idle · \(Format.remaining(sec)) left" }
            return "Idle"
        }
        return asInfo.remainingSec.map { "Shut down in \(Format.remaining($0))" }
    }

    var cpuText: String { Format.percent(isPC ? sys?.cpuPct : cpuPct) }
    var gpuText: String { Format.percent(gpu?.utilPct) }
    var ramText: String {
        isPC ? Format.ram(sys?.ramUsedGb, sys?.ramTotalGb) : Format.ram(ramUsedGb, ramTotalGb)
    }

    /// Same thresholds as the web dashboard: warn under 10% free, critical under 5%.
    var diskWarning: DiskWarning? {
        guard isOnline,
              let free = isPC ? sys?.diskFreeGb : diskFreeGb,
              let total = isPC ? sys?.diskTotalGb : diskTotalGb,
              total > 0, free / total < 0.1
        else { return nil }
        return DiskWarning(text: "Low disk: \(Format.number(free)) GB free", critical: free / total < 0.05)
    }
}

struct DiskWarning: Equatable {
    var text: String
    var critical: Bool
}

enum AutoShutdownPreset: String, CaseIterable, Sendable {
    case off, m30, h1, h2, idle

    var label: String {
        switch self {
        case .off: "Off"
        case .m30: "30m"
        case .h1: "1h"
        case .h2: "2h"
        case .idle: "Idle"
        }
    }

    var menuLabel: String {
        switch self {
        case .off: "Off"
        case .m30: "30 minutes"
        case .h1: "1 hour"
        case .h2: "2 hours"
        case .idle: "Idle (30m)"
        }
    }

    var mode: String {
        switch self {
        case .off: "off"
        case .idle: "idle"
        case .m30, .h1, .h2: "countdown"
        }
    }

    var minutes: Int? {
        switch self {
        case .off: nil
        case .m30: 30
        case .h1: 60
        case .h2: 120
        case .idle: 30
        }
    }
}

enum EnergyMode: String, CaseIterable, Sendable {
    case low = "RemoteLow"
    case high = "RemoteHigh"
    case normal = "Normal"

    var shortLabel: String {
        switch self {
        case .low: "Low"
        case .high: "High"
        case .normal: "Normal"
        }
    }

    var fullLabel: String {
        switch self {
        case .low: "Remote Low"
        case .high: "Remote High"
        case .normal: "Normal"
        }
    }
}

struct FleetService: Codable, Equatable, Sendable, Identifiable {
    struct Action: Codable, Equatable, Sendable {
        var action: String
        var label: String?
        var confirm: Bool?
    }

    var id: String
    var name: String?
    var icon: String?
    var category: String?
    var machineId: String?
    var machineName: String?
    var running: Bool?
    var streaming: Bool?
    var degraded: Bool?
    var statusText: String?
    var transition: String?
    var url: String?
    var busy: Bool?
    var startAction: Action?
    var stopAction: Action?
}

extension FleetService {
    var isRunning: Bool { running ?? false }
    /// Listed under Network, apart from the other services.
    var isNetwork: Bool { category == "network" }
    var displayName: String { name ?? id }
    var statusLine: String { [statusText, machineName].compactMap { $0 }.joined(separator: " · ") }

    /// Set only while the service runs, and only for web links.
    var openURL: URL? {
        guard isRunning, let url = url.flatMap(URL.init(string:)),
              ["http", "https"].contains(url.scheme?.lowercased())
        else { return nil }
        return url
    }
}

enum Format {
    private static let numberStyle = FloatingPointFormatStyle<Double>.number
        .precision(.fractionLength(0...1))
        .locale(Locale(identifier: "en_US"))

    static func number(_ value: Double) -> String {
        value.formatted(numberStyle)
    }

    static func percent(_ value: Double?) -> String {
        value.map { "\(Int($0.rounded()))%" } ?? "–"
    }

    static func ram(_ used: Double?, _ total: Double?) -> String {
        guard let used, let total else { return "–" }
        return "\(number(used))/\(number(total)) GB"
    }

    static func remaining(_ sec: Int) -> String {
        if sec < 60 { return "<1m" }
        let m = Int(ceil(Double(sec) / 60.0))
        if m < 60 { return "\(m)m" }
        let h = m / 60, rem = m % 60
        return rem > 0 ? "\(h)h \(rem)m" : "\(h)h"
    }
}
