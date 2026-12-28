import SwiftUI
import AppKit

struct PopoverView: View {
    let store: FleetStore
    @ViewState var showsSettings = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HeaderView(store: store, showsSettings: $showsSettings)
            ZStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 0) {
                    if store.activeTab == .drop {
                        DropPopoverView(store: store)
                    } else if let snapshot = store.snapshot {
                        let blocks = snapshot.popoverBlocks
                        Group {
                            ForEach(blocks) { block in
                                Separator()
                                switch block {
                                case .warnings(let machines):
                                    WarningsView(store: store, machines: machines)
                                case .machine(let machine):
                                    MachineView(store: store, machine: machine, hue: Hue.machine(machine, in: snapshot.machines).color)
                                case .services(let services):
                                    ServicesView(store: store, title: "Services", services: services)
                                case .network(let services):
                                    ServicesView(store: store, title: "Network", services: services)
                                }
                            }
                            if blocks.isEmpty && !(snapshot.machines.isEmpty && snapshot.services.isEmpty) {
                                Separator()
                                Text("Everything here is hidden.")
                                    .font(Theme.body)
                                    .foregroundStyle(Theme.text2)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                            }
                        }
                        .disabled(!store.isConnected)
                        .opacity(store.isConnected ? 1 : 0.45)
                    } else if case .unreachable = store.connection {
                        Separator()
                        Text("Hub unreachable at \(store.hubURL.absoluteString)")
                            .font(Theme.body)
                            .foregroundStyle(Theme.text2)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                    }
                    Separator()
                    FooterView(store: store)
                }

                if showsSettings {
                    Color.black.opacity(0.5)
                        .contentShape(.rect)
                        .onTapGesture { showsSettings = false }
                    SettingsView(store: store, isShown: $showsSettings)
                        // Glass alone lets the text underneath show through.
                        .background(Theme.background.opacity(0.85), in: .rect(cornerRadius: 16))
                        .glassSurface(in: .rect(cornerRadius: 16), fallback: Theme.background)
                        .padding(.horizontal, 8)
                }
            }
        }
        .frame(width: 320)
        .popoverSurface()
        .foregroundStyle(Theme.text)
        .focusEffectDisabled()
        .environment(\.colorScheme, .dark)
    }
}

private struct HeaderView: View {
    let store: FleetStore
    @Binding var showsSettings: Bool
    @Namespace private var tabs
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: 2) {
                tabButton("Fleet", tab: .fleet, count: nil)
                tabButton("Drop", tab: .drop, count: store.dropCount > 0 ? store.dropCount : nil)
            }
            .animation(.liquid(reduceMotion: reduceMotion), value: store.activeTab)

            if let badge = store.connectionBadge {
                Text(badge)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(store.connection == .connecting ? Theme.text2 : Theme.red)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Theme.fillHover, in: .rect(cornerRadius: Theme.softRadius))
            }
            Spacer(minLength: 6)
            if store.activeTab == .fleet {
                Button { Task { await store.refresh(fresh: true) } } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .help("Refresh")
                .accessibilityLabel("Refresh")
            }
            Button { showsSettings.toggle() } label: {
                Image(systemName: "gearshape")
                    .foregroundStyle(showsSettings ? Theme.text : Theme.text2)
            }
            .background(showsSettings ? Theme.fillActive : .clear, in: .capsule)
            .help("Hub address")
            .accessibilityLabel("Settings")
            if store.isPinnedOpen {
                Button { store.onRequestClose?() } label: {
                    Image(systemName: "xmark")
                }
                .help("Close (⌘Ö or Esc)")
                .accessibilityLabel("Close")
            }
        }
        .buttonStyle(FleetButtonStyle(kind: .quiet))
        .padding(.horizontal, 8)
        .padding(.vertical, 8)
    }

    private func tabButton(_ label: String, tab: FleetStore.Tab, count: Int?) -> some View {
        let active = store.activeTab == tab
        return Button {
            store.activeTab = tab
            if tab == .fleet && store.isPinnedOpen {
                store.onPinChanged?(false)
            }
            if tab == .drop { Task { await store.refreshDropIfNeeded() } }
        } label: {
            HStack(spacing: 4) {
                Text(label)
                    .font(.system(size: 12.5, weight: .medium))
                if let count, !active {
                    Text("\(count)")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                }
            }
            .foregroundStyle(active ? Theme.text : Theme.muted)
            .padding(.horizontal, 11)
            .frame(height: 26)
            .background { if active { GlassThumb(namespace: tabs) } }
            .contentShape(.capsule)
        }
        .accessibilityAddTraits(active ? .isSelected : [])
        .buttonStyle(.plain)
    }
}

private struct SettingsView: View {
    let store: FleetStore
    @Binding var isShown: Bool
    @ViewState private var draft = ""
    @ViewState private var isInvalid = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                TextField("Hub address", text: $draft, prompt: Text(HubClient.defaultURL.absoluteString))
                    .textFieldStyle(.plain)
                    .font(Theme.mono)
                    .padding(.horizontal, 7)
                    .frame(height: 24)
                    .background(Theme.control, in: .rect(cornerRadius: Theme.radius))
                    .overlay {
                        RoundedRectangle(cornerRadius: Theme.radius)
                            .strokeBorder(isInvalid ? Theme.red : Theme.border)
                    }
                    .onSubmit { save(draft) }
                    .onChange(of: draft) { isInvalid = false }
                Button("Reset") { save(HubClient.defaultURL.absoluteString) }
                    .buttonStyle(FleetButtonStyle(kind: .quiet))
                Button("Save") { save(draft) }
                    .buttonStyle(FleetButtonStyle())
            }
            if isInvalid {
                Text("Invalid address").font(Theme.body).foregroundStyle(Theme.red)
            }
            Separator()
            HStack(spacing: 8) {
                Text("Require Touch ID to reveal secrets")
                    .font(Theme.body)
                    .foregroundStyle(Theme.text2)
                Spacer()
                Toggle("Require Touch ID to reveal secrets", isOn: Binding(
                    get: { store.requireTouchIDForSecrets },
                    set: { store.setRequireTouchID($0) }
                ))
                .toggleStyle(.switch)
                .controlSize(.mini)
                .labelsHidden()
                .tint(Theme.green)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .onAppear { draft = store.hubURL.absoluteString }
    }

    private func save(_ text: String) {
        if store.saveHubURL(text) {
            isShown = false
        } else {
            isInvalid = true
        }
    }
}

// MARK: - Machines

private struct MachineView: View {
    let store: FleetStore
    let machine: Machine
    let hue: Color

    private var wakePhase: FleetStore.WakePhase? { store.wakePhase(for: machine) }
    private var isRestarting: Bool {
        store.restarting[machine.id] != nil || store.pending[machine.id] == .restart || machine.restarting == true
    }
    private var isStopping: Bool {
        store.stopping[machine.id] != nil || store.pending[machine.id] == .shutdown
    }
    private var isBusy: Bool { store.pending[machine.id] != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 6) {
                StatusDot(color: machine.isOnline ? Theme.green : Theme.muted)
                Image(systemName: machine.isPC ? "desktopcomputer" : "laptopcomputer")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(hue)
                    .opacity(machine.isOnline ? 1 : 0.5)
                    .accessibilityHidden(true)
                Text(store.machineLabel(machine))
                    .font(.system(size: 13, weight: .medium))
                    .lineLimit(1)
                Spacer(minLength: 6)
                if machine.showsSSHTag {
                    Text("SSH")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, 7)
                        .frame(height: 20)
                        .background(Theme.fillActive, in: .rect(cornerRadius: Theme.softRadius))
                        .help("SSH reachable")
                        .accessibilityLabel("SSH reachable")
                }
                if machine.isOnline && machine.terminal != nil && !isRestarting && !isStopping {
                    HeaderIconButton(
                        symbol: "terminal",
                        label: "Open terminal in Rex",
                        isBusy: store.pending[machine.id] == .openTerminal
                    ) {
                        store.openTerminal(on: machine)
                    }
                    .disabled(isBusy)
                }
                if machine.screenURL != nil && !isRestarting && !isStopping {
                    HeaderIconButton(
                        symbol: "display",
                        label: machine.isOnline ? "Open screen" : "Wake and open screen",
                        isBusy: store.screenWake[machine.id] != nil
                    ) {
                        store.openScreen(on: machine)
                    }
                    .disabled(isBusy || store.screenWake[machine.id] != nil)
                }
                if machine.isPC {
                    // Only while a timer is set; start one from the PC page in the main window.
                    if machine.isOnline && !isRestarting && !isStopping && machine.timerBadgeText != nil {
                        TimerButton(
                            badge: machine.timerBadgeText,
                            statusText: machine.timerStatusText,
                            selected: machine.timerPreset,
                            onSelect: { preset in
                                store.run(.autoShutdown(mode: preset.mode, minutes: preset.minutes), on: machine)
                            }
                        )
                    }
                    PowerButton(
                        isOnline: machine.isOnline,
                        wakePhase: wakePhase,
                        isRestarting: isRestarting,
                        isStopping: isStopping,
                        isStreaming: store.isStreaming(on: machine.id),
                        onWake: { store.run(.wake, on: machine) },
                        onRestart: { store.run(.restart, on: machine) },
                        onShutdown: { store.run(.shutdown, on: machine) }
                    )
                } else if !machine.isOnline {
                    Text("Offline").font(Theme.mono).foregroundStyle(Theme.muted)
                }
            }

            if machine.isOnline {
                metrics
                if let warning = machine.diskWarning { DiskWarningLabel(warning: warning) }
                if machine.isPC {
                    let switching = store.pendingMode(for: machine)
                    let locked = isBusy || isStopping || isRestarting || switching != nil || machine.modeBusy == true
                    EnergyModeControl(
                        selected: machine.energyMode,
                        switchingTo: switching,
                        isLocked: locked,
                        onSelect: { store.run(.mode($0), on: machine) }
                    )
                } else if let keepAwake = machine.keepAwake {
                    keepAwakeToggle(keepAwake)
                }
            } else if wakePhase == nil && !isRestarting {
                Text(machine.offlineText)
                    .font(Theme.body)
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background {
            // Only while it's on, so a machine that's off looks off.
            if machine.isOnline {
                LinearGradient(colors: [hue.opacity(0.14), hue.opacity(0)], startPoint: .top, endPoint: .bottom)
                    .allowsHitTesting(false)
            }
        }
    }

    private var metrics: some View {
        HStack(alignment: .top, spacing: 0) {
            Metric(label: "CPU", value: machine.cpuText).frame(width: 60, alignment: .leading)
            if machine.isPC {
                Metric(label: "GPU", value: machine.gpuText).frame(width: 60, alignment: .leading)
            }
            Metric(label: "RAM", value: machine.ramText)
            Spacer(minLength: 0)
        }
    }

    private func keepAwakeToggle(_ isOn: Bool) -> some View {
        let shown = if case .keepAwake(let requested) = store.pending[machine.id] { requested } else { isOn }
        return HStack {
            Text("Keep awake").font(Theme.body).foregroundStyle(Theme.text2)
            Spacer()
            Toggle("Keep awake", isOn: Binding(get: { shown }, set: { store.run(.keepAwake($0), on: machine) }))
                .toggleStyle(.switch)
                .controlSize(.mini)
                .labelsHidden()
                .tint(Theme.green)
                .disabled(isBusy)
        }
    }
}

private struct DiskWarningLabel: View {
    let warning: DiskWarning
    var machineName: String?

    var body: some View {
        Label([machineName, warning.text].compactMap { $0 }.joined(separator: ": "), systemImage: "exclamationmark.triangle")
            .font(Theme.body)
            .foregroundStyle(warning.critical ? Theme.red : Theme.yellow)
    }
}

/// Warnings from machines that are hidden in the popover.
private struct WarningsView: View {
    let store: FleetStore
    let machines: [Machine]

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(machines) { machine in
                if let warning = machine.diskWarning {
                    DiskWarningLabel(warning: warning, machineName: store.machineLabel(machine))
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
    }
}

private struct HeaderIconButton: View {
    var symbol: String
    var label: String
    var isBusy: Bool
    var onOpen: () -> Void
    @ViewState private var isHovered = false

    var body: some View {
        Button(action: onOpen) {
            Group {
                if isBusy {
                    MiniSpinner()
                } else {
                    Image(systemName: symbol)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(isHovered ? Theme.text : Theme.text2)
                }
            }
            .frame(width: 24, height: 24)
            .background(isHovered ? Theme.fillHover : .clear, in: .rect(cornerRadius: Theme.softRadius))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(label)
        .accessibilityLabel(label)
    }
}

private struct PowerButton: View {
    var isOnline: Bool
    var wakePhase: FleetStore.WakePhase?
    var isRestarting: Bool
    var isStopping: Bool
    var isStreaming: Bool
    var onWake: () -> Void
    var onRestart: () -> Void
    var onShutdown: () -> Void
    @ViewState private var isHovered = false

    var body: some View {
        if wakePhase != nil || isRestarting || isStopping {
            HStack(spacing: 5) {
                MiniSpinner()
                Text(wakePhase == .waking ? "Waking…" : wakePhase == .starting ? "Starting…" : isRestarting ? "Restarting…" : "Shutting down…")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(Theme.text2)
            }
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(Theme.fillHover, in: .rect(cornerRadius: Theme.softRadius))
        } else if isOnline {
            Menu {
                if isStreaming {
                    Text("Streaming active")
                    Divider()
                }
                Button("Restart", action: onRestart)
                Button("Shut down", role: .destructive, action: onShutdown)
            } label: {
                Image(systemName: "power")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(Theme.green)
                    .frame(width: 24, height: 24)
                    .background(isHovered ? Theme.fillHover : .clear, in: .rect(cornerRadius: Theme.softRadius))
                    .contentShape(.rect)
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .fixedSize()
            .onHover { isHovered = $0 }
            .help("Restart or shut down")
            .accessibilityLabel("Power options")
        } else {
            Button(action: onWake) {
                Image(systemName: "power")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(isHovered ? Theme.text : Theme.text2)
                    .frame(width: 24, height: 24)
                    .background(isHovered ? Theme.fillHover : .clear, in: .rect(cornerRadius: Theme.softRadius))
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .onHover { isHovered = $0 }
            .help("Wake")
            .accessibilityLabel("Wake")
        }
    }
}

private struct TimerButton: View {
    var badge: String?
    var statusText: String?
    var selected: AutoShutdownPreset
    var onSelect: (AutoShutdownPreset) -> Void
    @ViewState private var isHovered = false

    var body: some View {
        let active = badge != nil
        Menu {
            if let statusText, !statusText.isEmpty, selected != .off {
                Text(statusText)
                Divider()
            }
            ForEach(AutoShutdownPreset.allCases, id: \.self) { preset in
                Button { onSelect(preset) } label: {
                    Text(preset == selected ? "✓ \(preset.menuLabel)" : preset.menuLabel)
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "clock")
                    .font(.system(size: 11, weight: .medium))
                if let badge {
                    Text(badge)
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                }
            }
            .foregroundStyle(active ? Theme.yellow : (isHovered ? Theme.text : Theme.text2))
            .padding(.horizontal, active ? 7 : 0)
            .frame(width: active ? nil : 24, height: 24)
            .background(active ? Theme.fillActive : (isHovered ? Theme.fillHover : .clear), in: .rect(cornerRadius: Theme.softRadius))
            .contentShape(.rect)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .onHover { isHovered = $0 }
        .help("Auto-shutdown timer")
        .accessibilityLabel("Auto-shutdown timer")
    }
}

private struct MiniSpinner: View {
    var tint: Color = Theme.text2

    var body: some View {
        ProgressView()
            .controlSize(.mini)
            .scaleEffect(0.72)
            .frame(width: 12, height: 12)
            .tint(tint)
    }
}

private struct Metric: View {
    var label: String
    var value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.system(size: 10.5)).foregroundStyle(Theme.muted)
            Text(value).font(Theme.mono).foregroundStyle(Theme.text).lineLimit(1).fixedSize()
        }
        .accessibilityElement(children: .combine)
    }
}

private struct EnergyModeControl: View {
    var selected: EnergyMode?
    var switchingTo: EnergyMode?
    var isLocked: Bool
    var onSelect: (EnergyMode) -> Void
    @Namespace private var segments
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 3) {
            ForEach(EnergyMode.allCases, id: \.self) { mode in
                let isLoading = switchingTo == mode
                let isSelected = switchingTo == nil && selected == mode
                Segment(mode: mode, namespace: segments, isSelected: isSelected, isLoading: isLoading, isDimmed: isLocked && !isLoading && !isSelected) {
                    if !isLocked && mode != selected { onSelect(mode) }
                }
            }
        }
        .padding(3)
        .background(.black.opacity(0.22), in: .capsule)
        .overlay { Capsule().strokeBorder(Theme.border) }
        .animation(.liquid(reduceMotion: reduceMotion), value: selected)
        .allowsHitTesting(!isLocked)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Energy mode")
    }

    private struct Segment: View {
        var mode: EnergyMode
        var namespace: Namespace.ID
        var isSelected: Bool
        var isLoading: Bool
        var isDimmed: Bool
        var action: () -> Void
        @ViewState private var isHovered = false

        var body: some View {
            Button(action: action) {
                HStack(spacing: 5) {
                    if isLoading {
                        MiniSpinner(tint: Theme.text)
                    }
                    Text(mode.shortLabel)
                        .font(.system(size: 11.5, weight: isSelected || isLoading ? .semibold : .medium))
                }
                .foregroundStyle(isSelected || isLoading || isHovered ? Theme.text : Theme.text2)
                .frame(maxWidth: .infinity)
                .frame(height: 22)
                .background { if isSelected { GlassThumb(namespace: namespace) } }
                .background(isLoading ? Theme.active : isHovered && !isSelected ? Theme.hover : .clear, in: .capsule)
                .opacity(isDimmed ? 0.45 : 1)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .onHover { isHovered = $0 }
            .help(mode.fullLabel)
            .accessibilityAddTraits(isSelected ? .isSelected : [])
        }
    }
}

// MARK: - Services

private struct ServicesView: View {
    let store: FleetStore
    let title: String
    let services: [FleetService]

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title).font(.system(size: 11, weight: .medium)).foregroundStyle(Theme.muted)
            ForEach(services) { ServiceRow(store: store, service: $0) }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
    }
}

/// Three by three dots, with the middle row and the bottom center solid.
private struct TailscaleLogo: View {
    var body: some View {
        Canvas { context, size in
            let dot = size.width / 4, step = dot * 1.5
            for row in 0..<3 {
                for column in 0..<3 {
                    let solid = row == 1 || (row == 2 && column == 1)
                    let rect = CGRect(x: Double(column) * step, y: Double(row) * step, width: dot, height: dot)
                    context.fill(Path(ellipseIn: rect), with: .color(.white.opacity(solid ? 1 : 0.25)))
                }
            }
        }
    }
}

private struct ServiceIcon: View {
    var iconKey: String?
    var hue: Color

    private static let lumexImage: NSImage? = {
        Bundle.main.url(forResource: "lumex-icon", withExtension: "png")
            .flatMap { NSImage(contentsOf: $0) }
    }()

    var body: some View {
        Group {
            if iconKey == "lumex", let img = Self.lumexImage {
                Image(nsImage: img)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fill)
            } else if iconKey == "tailscale" {
                TailscaleLogo().frame(width: 13, height: 13)
            } else {
                Image(systemName: symbolName)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(hue)
            }
        }
        .frame(width: 24, height: 24)
        .background(hue.opacity(0.18))
        .clipShape(.rect(cornerRadius: 6))
        .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(hue.opacity(0.3)) }
        .accessibilityHidden(true)
    }

    private var symbolName: String {
        switch iconKey {
        case "mac": "laptopcomputer"
        case "pc": "desktopcomputer"
        case "globe": "globe"
        case "terminal": "terminal"
        case "database": "cylinder.split.1x2"
        case "cpu": "cpu"
        case "sparkles": "sparkles"
        case "file": "doc.text"
        case "play": "play.circle"
        default: "server.rack"
        }
    }
}

private struct ServiceRow: View {
    let store: FleetStore
    let service: FleetService

    private var transition: String? { store.transitionKind(for: service) }
    private var isBusy: Bool { transition != nil || store.pending[service.id] != nil || service.busy == true }

    private var statusLabel: String {
        if transition == "waking" { return "Waking PC…" }
        if transition == "closing" { return "Closing…" }
        if transition == "starting" { return "Starting…" }
        if store.queuesBehindWake(service) { return "PC is waking…" }
        return store.statusLine(for: service)
    }

    private var dotColor: Color {
        if transition != nil { return Theme.yellow }
        if service.isRunning { return Theme.green }
        if service.degraded == true { return Theme.yellow }
        return Theme.muted
    }

    var body: some View {
        HStack(spacing: 9) {
            ServiceIcon(iconKey: service.icon, hue: Hue.service(service).color)
            VStack(alignment: .leading, spacing: 2) {
                Text(service.displayName)
                    .font(.system(size: 12, weight: .medium))
                    .lineLimit(1)
                HStack(spacing: 5) {
                    StatusDot(color: dotColor)
                    Text(statusLabel)
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.text2)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            if isBusy {
                MiniSpinner(tint: Theme.text)
                    .padding(.trailing, 4)
            } else if let stop = service.stopAction, store.confirming == .service(id: service.id) {
                HStack(spacing: 4) {
                    Button("Cancel") { store.confirming = nil }
                        .buttonStyle(FleetButtonStyle(kind: .quiet))
                    Button(stop.label ?? "Quit") { store.run(stop, on: service) }
                        .buttonStyle(FleetButtonStyle(kind: .destructive))
                }
                .fixedSize()
            } else {
                actions
            }
        }
        .frame(minHeight: 30)
    }

    private var actions: some View {
        HStack(spacing: 4) {
            if let stop = service.stopAction {
                Button(stop.label ?? "Quit") {
                    if stop.confirm == false {
                        store.run(stop, on: service)
                    } else {
                        store.confirming = .service(id: service.id)
                    }
                }
                .buttonStyle(FleetButtonStyle(kind: .quiet))
            }
            if let start = service.startAction {
                Button(store.queuesBehindWake(service) ? "Start when ready" : start.label ?? "Start") { store.run(start, on: service) }
                    .buttonStyle(FleetButtonStyle())
            }
            if let url = service.openURL {
                Button("Open") { NSWorkspace.shared.open(url) }
                    .buttonStyle(FleetButtonStyle())
            }
        }
        .fixedSize()
    }
}

// MARK: - Drop

private struct DropPopoverView: View {
    let store: FleetStore

    private var revealedList: [FleetStore.RevealedSecret] {
        store.revealedSecrets.values.sorted { $0.expiresAt > $1.expiresAt }
    }

    var body: some View {
        let items = store.visibleDropItems
        let sentItems = store.visibleSentItems
        VStack(alignment: .leading, spacing: 8) {
            if store.isDropAuthorized {
                DropZone(store: store, summary: store.stagedFileSummary, subtitle: store.stagedFileSubtitle, pickFiles: pickFiles)
                ForEach(revealedList) { revealed in
                    RevealedSecretCard(store: store, revealed: revealed)
                }
                if !items.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        if !sentItems.isEmpty {
                            Text("Received")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(Theme.muted)
                                .padding(.top, 2)
                        }
                        VStack(spacing: 0) {
                            ForEach(items) { DropItemRow(store: store, item: $0) }
                        }
                    }
                }
                if !sentItems.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        if !items.isEmpty {
                            Separator().padding(.bottom, 4)
                        }
                        Text("Sent")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Theme.muted)
                            .padding(.top, items.isEmpty ? 2 : 0)
                        VStack(spacing: 0) {
                            ForEach(sentItems) { DropItemRow(store: store, item: $0, isSent: true) }
                        }
                    }
                }
            } else {
                Text("This Mac isn’t authorized for Drop. Add it from an authorized device in Fleet → Drop.")
                    .font(Theme.body)
                    .foregroundStyle(Theme.text2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.vertical, 6)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 2)
        .padding(.bottom, 8)
        .disabled(!store.isConnected)
        .opacity(store.isConnected ? 1 : 0.45)
    }

    private func pickFiles() {
        let wasPinned = store.isPinnedOpen
        if !wasPinned { store.onPinChanged?(true) }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        // The popover opens without activating Fleet, but the file dialog needs focus.
        NSApplication.shared.activate(ignoringOtherApps: true)
        let result = panel.runModal()
        if result == .OK, !panel.urls.isEmpty {
            store.stageDrop(files: panel.urls)
        }
        if !wasPinned { store.onPinChanged?(false) }
    }
}

/// The one place to send from: type or paste text, drop on it, or choose files.
private struct DropZone: View {
    let store: FleetStore
    var summary: String
    var subtitle: String?
    var pickFiles: () -> Void
    @ViewState private var isTargeted = false
    @FocusState private var isFocused: Bool

    private var target: String { store.selectedDropTarget }

    var body: some View {
        VStack(spacing: 4) {
            if store.isUploadingDrop {
                HStack(spacing: 7) {
                    MiniSpinner(tint: Theme.text2)
                    Text("Sending…").font(.system(size: 13)).foregroundStyle(Theme.text2)
                }
            } else if store.hasStagedAttachment {
                staged
            } else {
                composer
            }
        }
        .padding(store.isUploadingDrop ? 0 : 8)
        .frame(maxWidth: .infinity, minHeight: 88)
        .background(isTargeted ? Theme.hover : .clear, in: .rect(cornerRadius: 14))
        .overlay {
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(isTargeted ? Theme.accent : isSecretText ? Theme.yellow.opacity(0.6) : Color.white.opacity(isFocused ? 0.38 : 0.22), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                .allowsHitTesting(false)
        }
        .contentShape(.rect)
        .onTapGesture { isFocused = true }
        .overlay {
            DropReceiver(
                isTargeted: $isTargeted,
                onFiles: {
                    store.stageDrop(files: $0)
                    NSApplication.shared.activate(ignoringOtherApps: true)
                },
                onImage: {
                    store.stageDrop(imageData: $0)
                    NSApplication.shared.activate(ignoringOtherApps: true)
                },
                onText: {
                    store.stageDrop(text: $0)
                    NSApplication.shared.activate(ignoringOtherApps: true)
                },
                onFailure: { store.dropFailed() }
            )
            .disabled(store.isUploadingDrop)
        }
    }

    private var isSecretText: Bool { store.stagedSecret && store.isStagedTextOnly }

    private var text: Binding<String> {
        Binding(get: { store.stagedText ?? "" }, set: { store.stagedText = $0 })
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            Group {
                if store.stagedSecret, text.wrappedValue.contains(where: \.isNewline) {
                    // A secure field holds one line, so a multi-line secret is shown but not edited.
                    HStack(spacing: 6) {
                        Text("•••••••• \(text.wrappedValue.split(whereSeparator: \.isNewline).count) lines")
                            .foregroundStyle(Theme.text2)
                        Spacer(minLength: 4)
                        Button("Clear") { store.stagedText = "" }
                            .buttonStyle(FleetButtonStyle(kind: .quiet))
                    }
                } else if store.stagedSecret {
                    SecureField("Secret to send", text: text, prompt: Text("Secret text (10m, one-time)"))
                        .focused($isFocused)
                        .padding(.horizontal, 5)
                } else {
                    editor
                }
            }
            .textFieldStyle(.plain)
            .font(.system(size: 13))
            .frame(maxWidth: .infinity, minHeight: 34, alignment: .topLeading)
            .onAppear { isFocused = true }
            .onChange(of: store.openCount) { isFocused = true }
            .onChange(of: isFocused) { store.isDropFieldFocused = isFocused }
            .onDisappear { store.isDropFieldFocused = false }
            HStack(spacing: 4) {
                Button(action: pickFiles) { Image(systemName: "plus") }
                    .buttonStyle(FleetButtonStyle(kind: .quiet))
                    .help("Choose files…")
                    .accessibilityLabel("Choose files")
                secretToggle
                Spacer(minLength: 4)
                targetMenu.padding(.trailing, 4)
                if store.hasStagedDrop {
                    // Return makes a new line, as on the Drop page.
                    sendButton(KeyboardShortcut(.return, modifiers: .command)).help("Send (⌘Return)")
                }
            }
        }
    }

    /// Grows with its text: the hidden copy sets the height, since TextEditor has none of its own.
    private var editor: some View {
        Text(text.wrappedValue + " ")
            .lineLimit(2...7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 5)
            .hidden()
            .accessibilityHidden(true)
            .overlay {
                TextEditor(text: text)
                    .scrollContentBackground(.hidden)
                    .focused($isFocused)
                    .accessibilityLabel("Text or link to send")
            }
            .overlay(alignment: .topLeading) {
                if text.wrappedValue.isEmpty {
                    Text(isTargeted ? "Drop here" : "Drop, paste or type")
                        .foregroundStyle(Theme.text2)
                        .padding(.horizontal, 5)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
    }

    private func sendButton(_ shortcut: KeyboardShortcut) -> some View {
        Button("Send") { store.sendStaged() }
            .buttonStyle(FleetButtonStyle(kind: .primary))
            .disabled(!store.canSendStaged)
            .keyboardShortcut(shortcut)
    }

    private var secretToggle: some View {
        Button {
            store.stagedText = store.stagedText ?? ""
            store.stagedSecret.toggle()
            // The field is swapped for another kind, so focus the new one once it exists.
            Task { isFocused = true }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: store.stagedSecret ? "lock.fill" : "lock")
                    .font(.system(size: 10.5, weight: .medium))
                Text("Secret")
                    .font(.system(size: 11, weight: store.stagedSecret ? .semibold : .medium))
            }
            .foregroundStyle(store.stagedSecret ? Theme.yellow : Theme.text2)
            .padding(.horizontal, 7)
            .frame(height: 22)
            .background(store.stagedSecret ? Theme.yellow.opacity(0.14) : Theme.fillHover, in: .rect(cornerRadius: Theme.softRadius))
        }
        .buttonStyle(.plain)
        .help("One-time secret (memory only, 10m expiry)")
        .accessibilityLabel("Secret mode")
        .accessibilityAddTraits(store.stagedSecret ? .isSelected : [])
    }

    private var staged: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                if let image = store.stagedThumbnail {
                    Image(nsImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: 30, height: 30)
                        .clipShape(.rect(cornerRadius: 4))
                        .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(Theme.border) }
                } else if !store.stagedFiles.isEmpty {
                    Image(systemName: store.stagedFiles.count > 1 ? "doc.on.doc" : "doc")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(Theme.text2)
                        .frame(width: 30, height: 30)
                        .background(Theme.control, in: .rect(cornerRadius: 4))
                        .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(Theme.border) }
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(summary)
                        .font(.system(size: 12, weight: .medium))
                        .lineLimit(2)
                    if let subtitle {
                        Text(subtitle)
                            .font(.system(size: 10.5))
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                Spacer(minLength: 0)
            }
            HStack(spacing: 6) {
                targetMenu
                Spacer(minLength: 4)
                Button("Cancel") { store.clearStagedDrop() }
                    .buttonStyle(FleetButtonStyle(kind: .quiet))
                sendButton(.defaultAction)
            }
        }
    }

    private func label(_ target: DropTarget) -> String { target.id == "all" ? "Everyone" : target.name }

    private var availableTargets: [DropTarget] {
        isSecretText ? store.secretDropTargets : store.dropTargets
    }

    private var currentTargetLabel: String {
        if isSecretText {
            guard let id = store.effectiveStagedTarget,
                  let found = availableTargets.first(where: { $0.id == id })
            else { return "Choose device" }
            return label(found)
        }
        return store.dropTargets.first { $0.id == target }.map(label) ?? "Everyone"
    }

    private var targetMenu: some View {
        Menu {
            ForEach(availableTargets) { option in
                Button { store.selectedDropTarget = option.id } label: {
                    Text(option.id == target ? "✓ \(label(option))" : label(option))
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text("To").foregroundStyle(Theme.muted)
                Text(currentTargetLabel)
                    .foregroundStyle(isSecretText && store.effectiveStagedTarget == nil ? Theme.yellow : Theme.text)
                    .lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 8.5)).foregroundStyle(Theme.muted)
            }
            .font(.system(size: 11.5))
            .contentShape(.rect)
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel("Send to")
    }
}

private struct RevealedSecretCard: View {
    let store: FleetStore
    let revealed: FleetStore.RevealedSecret

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Image(systemName: "lock.fill")
                    .font(.system(size: 10.5))
                    .foregroundStyle(Theme.yellow)
                Text("Secret from \(revealed.from)")
                    .font(.system(size: 11.5, weight: .semibold))
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button { store.dismissRevealedSecret(revealed.id) } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Theme.text2)
                }
                .buttonStyle(.plain)
                .help("Hide and clear")
                .accessibilityLabel("Hide and clear secret")
            }
            Group {
                if revealed.isVisible {
                    Text(revealed.text)
                        .font(Theme.mono)
                        .foregroundStyle(Theme.text)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    Text("••••••••••••")
                        .font(Theme.mono)
                        .foregroundStyle(Theme.text2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(.black.opacity(0.28), in: .rect(cornerRadius: Theme.radius))
            .overlay { RoundedRectangle(cornerRadius: Theme.radius).strokeBorder(Theme.border) }

            HStack(spacing: 5) {
                Button(revealed.isVisible ? "Hide" : "Show") {
                    store.toggleRevealedSecretVisibility(revealed.id)
                }
                .buttonStyle(FleetButtonStyle())
                Button("Copy") {
                    store.copyRevealedSecret(revealed.id)
                }
                .buttonStyle(FleetButtonStyle(kind: .primary))
                Spacer(minLength: 4)
                Text("Hides in 30s")
                    .font(.system(size: 10))
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(9)
        .background(Theme.yellow.opacity(0.06), in: .rect(cornerRadius: 14))
        .overlay {
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(Theme.yellow.opacity(0.35))
        }
    }
}

private struct DropItemRow: View {
    let store: FleetStore
    let item: DropItem
    var isSent = false
    @ViewState private var isHovered = false

    private var destinationName: String {
        guard let target = item.target, !target.isEmpty, target != "all" else { return "Everyone" }
        return store.dropTargetName(for: target)
    }

    private var info: String {
        var parts: [String] = []
        if isSent {
            parts.append("To \(destinationName)")
        } else {
            if let from = item.from, !from.isEmpty { parts.append("From \(from)") }
            if item.target == "all" { parts.append("to everyone") }
        }
        if !item.isTextLike && !item.isSecret, let size = item.size { parts.append(Format.bytes(size)) }
        if !item.isPinned, !item.ttlText().isEmpty { parts.append("\(item.ttlText()) left") }
        return parts.joined(separator: " · ")
    }

    private static func stripLinkPrefix(_ text: String) -> String {
        var s = Substring(text)
        if s.hasPrefix("https://") {
            s = s.dropFirst(8)
        } else if s.hasPrefix("http://") {
            s = s.dropFirst(7)
        } else {
            return text
        }
        if s.hasPrefix("www.") {
            s = s.dropFirst(4)
        }
        return String(s)
    }

    private var rowTitle: String {
        if item.isSecret {
            return isSent ? "Secret to \(destinationName)" : "Secret from \(item.from ?? "Device")"
        }
        return item.kind == "link" ? Self.stripLinkPrefix(item.displayTitle) : item.displayTitle
    }

    var body: some View {
        let secretBusy = item.isSecret && store.secretBusyIDs.contains(item.id)
        let showActions = isHovered || item.isSecret
        HStack(spacing: 10) {
            Image(systemName: item.symbolName)
                .font(.system(size: 12))
                .foregroundStyle(item.isSecret ? Theme.yellow : Theme.text2)
                .frame(width: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(rowTitle)
                    .font(.system(size: 12))
                    .lineLimit(1)
                    .truncationMode(.middle)
                if item.isSecret {
                    let ttl = item.ttlText()
                    if !ttl.isEmpty {
                        Text("\(ttl) left")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                } else if isSent {
                    Text("To \(destinationName)")
                        .font(.system(size: 10.5))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            // Mount interactive glass action buttons only on hover (or for secret rows) to avoid hidden glass layers.
            Group {
                if showActions {
                    HStack(spacing: 2) {
                        if item.isSecret {
                            if isSent {
                                Button("Delete") { store.deleteDrop(item) }
                            } else {
                                Button("Reveal") { store.revealSecret(item) }
                                    .disabled(secretBusy)
                                Button("Copy") { store.copySecret(item) }
                                    .disabled(secretBusy)
                            }
                        } else if item.isTextLike {
                            Button("Copy") { store.copyDrop(item) }
                        } else {
                            Button("Open") { store.openDrop(item) }
                        }
                        Menu { menuItems } label: {
                            Image(systemName: "ellipsis")
                                .font(.system(size: 12))
                                .foregroundStyle(Theme.text2)
                                .frame(width: 24, height: 24)
                                .contentShape(.rect)
                        }
                        .menuStyle(.button)
                        .buttonStyle(.plain)
                        .menuIndicator(.hidden)
                        .accessibilityLabel("More")
                    }
                    .buttonStyle(FleetButtonStyle())
                } else if !item.isSecret {
                    HStack(spacing: 5) {
                        if item.isPinned { Image(systemName: "pin").font(.system(size: 9.5)) }
                        Text(item.ageText())
                    }
                    .font(.system(size: 11))
                    .foregroundStyle(Theme.muted)
                }
            }
            .frame(height: 24, alignment: .trailing)
            .fixedSize()
        }
        .frame(height: (isSent || item.isSecret) ? 38 : 32)
        .contentShape(.rect)
        .onHover { isHovered = $0 }
        .contextMenu { menuItems }
    }

    @ViewBuilder private var menuItems: some View {
        if !info.isEmpty {
            Text(info)
            Divider()
        }
        if !item.isSecret {
            if item.kind == "link" { Button("Open Link") { store.openDrop(item) } }
            Button(item.isPinned ? "Unpin" : "Pin") { store.extendDrop(item, pinned: !item.isPinned) }
            if !item.isPinned { Button("Keep 24h Longer") { store.extendDrop(item, hours: 24) } }
            Divider()
        }
        Button("Delete", role: .destructive) { store.deleteDrop(item) }
    }
}

// MARK: - Footer

private struct FooterView: View {
    let store: FleetStore

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let notice = store.notice {
                Text(notice.text)
                    .font(Theme.body)
                    .foregroundStyle(notice.isError ? Theme.red : Theme.text2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 6)
            }
            HStack(spacing: 4) {
                if store.activeTab == .drop {
                    Button("Open Drop") {
                        store.onOpenMainWindow?("/drop")
                    }
                    Button {
                        if let url = URL(string: store.hubURL.absoluteString + "/#/drop") {
                            NSWorkspace.shared.open(url)
                        }
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 11))
                    }
                    .help("Open Drop in browser")
                    .accessibilityLabel("Open Drop in browser")
                } else {
                    Button("Open Fleet") {
                        store.onOpenMainWindow?("/")
                    }
                    Button {
                        NSWorkspace.shared.open(store.hubURL)
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 11))
                    }
                    .help("Open in browser")
                    .accessibilityLabel("Open in browser")
                }
                Spacer()
                Button("Quit") { NSApplication.shared.terminate(nil) }
                    .accessibilityLabel("Quit Fleet")
            }
            .buttonStyle(FleetButtonStyle(kind: .quiet))
        }
        .padding(8)
    }
}
