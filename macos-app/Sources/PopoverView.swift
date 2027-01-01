import SwiftUI
import AppKit

private struct PopoverHeaderHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

private struct PopoverBodyHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

private struct PopoverFooterHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

private struct MeasureHeight<Key: PreferenceKey>: View where Key.Value == CGFloat {
    var body: some View {
        GeometryReader { proxy in
            Color.clear.preference(key: Key.self, value: proxy.size.height)
        }
    }
}

struct PopoverView: View {
    static let width: CGFloat = 320

    private enum ActivePane: Equatable {
        case fleet
        case customize
        case drop
    }

    let store: FleetStore
    @ViewState var showsSettings = false
    @ViewState var showsCustomize = false
    var onPreferredHeightChange: ((CGFloat) -> Void)? = nil

    @ViewState private var headerHeight: CGFloat = 0
    @ViewState private var bodyHeight: CGFloat = 0
    @ViewState private var footerHeight: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var activePane: ActivePane {
        if store.activeTab == .drop { return .drop }
        if showsCustomize, store.snapshot != nil { return .customize }
        return .fleet
    }

    private var isLiveContainer: Bool { onPreferredHeightChange != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HeaderView(store: store, showsSettings: $showsSettings, showsCustomize: $showsCustomize)
                .background(MeasureHeight<PopoverHeaderHeightKey>())
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)

            ZStack(alignment: .top) {
                paneContent
                    .frame(width: Self.width, alignment: .topLeading)
                    .fixedSize(horizontal: false, vertical: true)
                    .background(MeasureHeight<PopoverBodyHeightKey>())
                    .frame(
                        maxWidth: .infinity,
                        minHeight: isLiveContainer ? 0 : nil,
                        maxHeight: isLiveContainer ? .infinity : nil,
                        alignment: .top
                    )
                    .clipped()

                if showsSettings {
                    Color.black.opacity(0.5)
                        .contentShape(.rect)
                        .onTapGesture {
                            withAnimation(.tabSwitch(reduceMotion: reduceMotion)) { showsSettings = false }
                        }
                        .transition(.opacity)
                    SettingsView(store: store, isShown: $showsSettings)
                        // Glass alone lets the text underneath show through.
                        .background(Theme.background.opacity(0.88), in: .rect(cornerRadius: 16))
                        .glassSurface(in: .rect(cornerRadius: 16), fallback: Theme.background)
                        .padding(.horizontal, 8)
                        .padding(.top, 2)
                        .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
                }
            }
            .animation(.tabSwitch(reduceMotion: reduceMotion), value: activePane)
            .animation(.tabSwitch(reduceMotion: reduceMotion), value: showsSettings)

            VStack(alignment: .leading, spacing: 0) {
                Separator()
                FooterView(store: store)
            }
            .background(MeasureHeight<PopoverFooterHeightKey>())
            .fixedSize(horizontal: false, vertical: true)
            .layoutPriority(1)
        }
        .frame(width: Self.width)
        .frame(maxHeight: isLiveContainer ? .infinity : nil, alignment: .top)
        .popoverSurface()
        .foregroundStyle(Theme.text)
        .focusEffectDisabled()
        .environment(\.colorScheme, .dark)
        .onChange(of: store.activeTab) { _, tab in
            if tab == .drop {
                showsCustomize = false
                showsSettings = false
            }
        }
        .onPreferenceChange(PopoverHeaderHeightKey.self) { h in
            if abs(h - headerHeight) >= 0.5 { headerHeight = h; reportPreferredHeight() }
        }
        .onPreferenceChange(PopoverBodyHeightKey.self) { h in
            if abs(h - bodyHeight) >= 0.5 { bodyHeight = h; reportPreferredHeight() }
        }
        .onPreferenceChange(PopoverFooterHeightKey.self) { h in
            if abs(h - footerHeight) >= 0.5 { footerHeight = h; reportPreferredHeight() }
        }
        .onChange(of: showsSettings) { reportPreferredHeight() }
    }

    private func reportPreferredHeight() {
        guard let onPreferredHeightChange, headerHeight > 0, footerHeight > 0 else { return }
        let minBody: CGFloat = showsSettings ? 128 : 0
        onPreferredHeightChange(headerHeight + max(bodyHeight, minBody) + footerHeight)
    }

    @ViewBuilder
    private var paneContent: some View {
        switch activePane {
        case .drop:
            DropPopoverView(store: store)
                .transition(reduceMotion ? .identity : .asymmetric(
                    insertion: .opacity.combined(with: .offset(x: 14)),
                    removal: .opacity.combined(with: .offset(x: 14))
                ))
        case .customize:
            if let snapshot = store.snapshot {
                CustomizeView(store: store, snapshot: snapshot, isShown: $showsCustomize)
                    .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.985, anchor: .top)))
            }
        case .fleet:
            fleetBody
                .transition(reduceMotion ? .identity : .asymmetric(
                    insertion: .opacity.combined(with: .offset(x: -14)),
                    removal: .opacity.combined(with: .offset(x: -14))
                ))
        }
    }

    @ViewBuilder
    private var fleetBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let snapshot = store.snapshot {
                let blocks = snapshot.popoverBlocks(activeTransitions: store.activeServiceTransitionIDs)
                let layout = store.menuBarLayout
                Group {
                    ForEach(blocks) { block in
                        Separator()
                        switch block {
                        case .warnings(let machines):
                            WarningsView(store: store, machines: machines)
                        case .machine(let machine):
                            MachineView(
                                store: store,
                                machine: machine,
                                hue: Hue.machine(machine, in: snapshot.machines).color,
                                layout: layout
                            )
                        case .services(let services):
                            ServicesView(store: store, title: "Services", services: services)
                        case .network(let services):
                            ServicesView(store: store, title: "Network", services: services)
                        }
                    }
                    if blocks.isEmpty && !(snapshot.machines.isEmpty && snapshot.services.isEmpty) {
                        Separator()
                        HStack(spacing: 8) {
                            Text("Everything here is hidden.")
                                .font(Theme.body)
                                .foregroundStyle(Theme.text2)
                            Spacer(minLength: 4)
                            Button("Customize") {
                                withAnimation(.tabSwitch(reduceMotion: reduceMotion)) { showsCustomize = true }
                            }
                            .buttonStyle(FleetButtonStyle())
                        }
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
        }
    }
}

private struct HeaderView: View {
    let store: FleetStore
    @Binding var showsSettings: Bool
    @Binding var showsCustomize: Bool
    @Namespace private var tabs
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 4) {
            HStack(spacing: 2) {
                tabButton("Fleet", tab: .fleet, count: nil)
                tabButton("Drop", tab: .drop, count: store.dropCount > 0 ? store.dropCount : nil)
            }
            .animation(.tabSwitch(reduceMotion: reduceMotion), value: store.activeTab)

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
                HStack(spacing: 2) {
                    if store.snapshot != nil {
                        Button {
                            withAnimation(.tabSwitch(reduceMotion: reduceMotion)) {
                                showsSettings = false
                                showsCustomize.toggle()
                            }
                        } label: {
                            Image(systemName: "slider.horizontal.3")
                                .foregroundStyle(showsCustomize ? Theme.text : Theme.text2)
                        }
                        .background(showsCustomize ? Theme.fillActive : .clear, in: .capsule)
                        .help("Customize menu bar")
                        .accessibilityLabel("Customize")
                    }
                    Button { Task { await store.refresh(fresh: true) } } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .help("Refresh")
                    .accessibilityLabel("Refresh")
                }
                .transition(.opacity.combined(with: .scale(scale: 0.88)))
            }
            Button {
                withAnimation(.tabSwitch(reduceMotion: reduceMotion)) {
                    if !showsSettings { showsCustomize = false }
                    showsSettings.toggle()
                }
            } label: {
                Image(systemName: "gearshape")
                    .foregroundStyle(showsSettings ? Theme.text : Theme.text2)
            }
            .background(showsSettings ? Theme.fillActive : .clear, in: .capsule)
            .help("Settings")
            .accessibilityLabel("Settings")
            if store.isPinnedOpen {
                Button { store.onRequestClose?() } label: {
                    Image(systemName: "xmark")
                }
                .help("Close (⌘Ö or Esc)")
                .accessibilityLabel("Close")
            }
        }
        .animation(.tabSwitch(reduceMotion: reduceMotion), value: store.activeTab)
        .buttonStyle(FleetButtonStyle(kind: .quiet))
        .padding(.horizontal, 8)
        .padding(.vertical, 8)
    }

    private func tabButton(_ label: String, tab: FleetStore.Tab, count: Int?) -> some View {
        let active = store.activeTab == tab
        return Button {
            guard store.activeTab != tab || showsCustomize || showsSettings else { return }
            withAnimation(.tabSwitch(reduceMotion: reduceMotion)) {
                showsCustomize = false
                showsSettings = false
                store.activeTab = tab
            }
            if tab == .fleet && store.isPinnedOpen {
                store.onPinChanged?(false)
            }
            if tab == .drop { Task { await store.refreshDropIfNeeded() } }
        } label: {
            HStack(spacing: 4) {
                Text(label)
                    .font(.system(size: 12.5, weight: .medium))
                if let count {
                    Text("\(count)")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(active ? Theme.text2 : Theme.muted)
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

// MARK: - Customize

private struct CustomizeView: View {
    let store: FleetStore
    let snapshot: FleetSnapshot
    @Binding var isShown: Bool
    @Namespace private var pictureNamespace
    @ViewState private var contentHeight: CGFloat = 340
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private struct SectionItem: Identifiable {
        let id: String
        let label: String
        let symbol: String
    }

    private static let allSections: [SectionItem] = [
        SectionItem(id: "machines", label: "Machines", symbol: "laptopcomputer"),
        SectionItem(id: "services", label: "Services", symbol: "square.grid.2x2"),
        SectionItem(id: "network", label: "Network", symbol: "globe"),
    ]

    private var layout: MenuBarLayout { store.menuBarLayout }
    private func serviceSubtitle(for svc: FleetService) -> String? {
        let parent = svc.parentId.flatMap { pid in snapshot.services.first { $0.id == pid } }
        let parts = [parent.map { "Under \($0.displayName)" }, svc.machineName].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var nonNetworkServices: [FleetService] { snapshot.services.filter { !$0.isNetwork } }
    private var networkServices: [FleetService] { snapshot.services.filter(\.isNetwork) }

    private struct ContentHeightKey: PreferenceKey {
        static let defaultValue: CGFloat = 0
        static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
    }

    var body: some View {
        let hasPC = snapshot.machines.contains(where: \.isPC)
        let hasEnergyModes = snapshot.machines.contains(where: \.supportsEnergyModes)
        let hasMac = snapshot.machines.contains { !$0.isPC }
        let hasChat = snapshot.machines.contains { $0.t3ChatURL != nil }
        let sectionOrder = Self.allSections.map(\.id)
        let machineOrder = snapshot.machines.map(\.id)
        let serviceOrder = nonNetworkServices.map(\.id)
        let networkOrder = networkServices.map(\.id)

        VStack(alignment: .leading, spacing: 0) {
            Separator()
            HStack(spacing: 6) {
                Text("Customize")
                    .font(.system(size: 12.5, weight: .semibold))
                Spacer()
                if !layout.isDefault {
                    Button("Reset") { store.resetMenuBarLayout() }
                        .buttonStyle(FleetButtonStyle(kind: .quiet))
                }
                Button("Done") {
                    withAnimation(.tabSwitch(reduceMotion: reduceMotion)) { isShown = false }
                }
                .buttonStyle(FleetButtonStyle())
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)

            Separator()

            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 14) {
                    // Sections
                    group("Sections") {
                        let ordered = layout.sections.arrangedAll(Self.allSections)
                        ForEach(Array(ordered.enumerated()), id: \.element.id) { index, item in
                            customizeRow(
                                label: item.label,
                                isShown: !layout.sections.hidden.contains(item.id),
                                canMoveUp: index > 0,
                                canMoveDown: index < ordered.count - 1,
                                onMove: { delta in store.moveMenuBarItem(item.id, in: .sections, defaultOrder: sectionOrder, delta: delta) },
                                onToggle: { store.toggleMenuBarItem(item.id, in: .sections) }
                            ) {
                                Image(systemName: item.symbol)
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(Theme.text2)
                                    .frame(width: 18, height: 18)
                            }
                        }
                        optionSwitchRow(
                            "Hide services that are off",
                            isOn: layout.hideOffServices,
                            defaultValue: false,
                            key: "hideOff",
                            surface: .sections
                        )
                    }

                    // Machines
                    if !snapshot.machines.isEmpty {
                        group("Machines") {
                            let ordered = layout.machines.arrangedAll(snapshot.machines)
                            ForEach(Array(ordered.enumerated()), id: \.element.id) { index, machine in
                                customizeRow(
                                    label: store.machineLabel(machine),
                                    isShown: !layout.machines.hidden.contains(machine.id),
                                    canMoveUp: index > 0,
                                    canMoveDown: index < ordered.count - 1,
                                    onMove: { delta in store.moveMenuBarItem(machine.id, in: .machines, defaultOrder: machineOrder, delta: delta) },
                                    onToggle: { store.toggleMenuBarItem(machine.id, in: .machines) }
                                ) {
                                    MachineArtworkView(
                                        image: store.artwork(for: machine),
                                        fallbackSymbol: machine.fallbackSymbol,
                                        hue: Hue.machine(machine, in: snapshot.machines).color,
                                        isOnline: machine.isOnline,
                                        size: 18
                                    )
                                }
                            }
                        }

                        // Machine details
                        group("Machine details") {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("Machine logo")
                                    .font(Theme.body)
                                    .foregroundStyle(Theme.text2)
                                pictureStyleControl
                            }
                            .padding(.vertical, 2)

                            optionSwitchRow("CPU, GPU and RAM", isOn: layout.showsMetrics, defaultValue: true, key: "metrics", surface: .cards)
                            if hasEnergyModes {
                                optionSwitchRow("Energy mode", isOn: layout.showsEnergyMode, defaultValue: true, key: "mode", surface: .cards)
                            }
                            if hasMac {
                                optionSwitchRow("Keep awake", isOn: layout.showsKeepAwake, defaultValue: true, key: "keepAwake", surface: .cards)
                            }
                            if hasPC {
                                optionSwitchRow("Shutdown timer", sub: "While one is running", isOn: layout.showsTimer, defaultValue: true, key: "timer", surface: .cards)
                            }
                            optionSwitchRow("SSH badge", isOn: layout.showsSSH, defaultValue: true, key: "ssh", surface: .cards)
                            optionSwitchRow("Terminal", isOn: layout.showsTerminal, defaultValue: true, key: "terminal", surface: .cards)
                            optionSwitchRow("Screen", isOn: layout.showsScreen, defaultValue: true, key: "screen", surface: .cards)
                            if hasChat {
                                optionSwitchRow("Ask in T3 Code", isOn: layout.showsChat, defaultValue: false, key: "chat", surface: .cards)
                            }
                            if hasPC {
                                optionSwitchRow("Power", isOn: layout.showsPower, defaultValue: true, key: "power", surface: .cards)
                            }
                        }
                    }

                    // Services
                    if !nonNetworkServices.isEmpty {
                        group("Services") {
                            let ordered = layout.services.arrangedAll(nonNetworkServices)
                            ForEach(Array(ordered.enumerated()), id: \.element.id) { index, svc in
                                customizeRow(
                                    label: svc.displayName,
                                    sub: serviceSubtitle(for: svc),
                                    isShown: !layout.services.hidden.contains(svc.id),
                                    canMoveUp: index > 0,
                                    canMoveDown: index < ordered.count - 1,
                                    onMove: { delta in store.moveMenuBarItem(svc.id, in: .services, defaultOrder: serviceOrder, delta: delta) },
                                    onToggle: { store.toggleMenuBarItem(svc.id, in: .services) }
                                ) {
                                    ServiceIcon(iconKey: svc.icon, hue: Hue.service(svc).color, size: 18)
                                }
                            }
                        }
                    }

                    // Network
                    if !networkServices.isEmpty {
                        group("Network") {
                            let ordered = layout.network.arrangedAll(networkServices)
                            ForEach(Array(ordered.enumerated()), id: \.element.id) { index, svc in
                                customizeRow(
                                    label: svc.displayName,
                                    sub: serviceSubtitle(for: svc),
                                    isShown: !layout.network.hidden.contains(svc.id),
                                    canMoveUp: index > 0,
                                    canMoveDown: index < ordered.count - 1,
                                    onMove: { delta in store.moveMenuBarItem(svc.id, in: .network, defaultOrder: networkOrder, delta: delta) },
                                    onToggle: { store.toggleMenuBarItem(svc.id, in: .network) }
                                ) {
                                    ServiceIcon(iconKey: svc.icon, hue: Hue.service(svc).color, size: 18)
                                }
                            }
                        }
                    }

                    Button {
                        isShown = false
                        store.onOpenMainWindow?("/customize")
                    } label: {
                        HStack(spacing: 6) {
                            Text("Sidebar & app settings")
                                .font(Theme.body)
                                .foregroundStyle(Theme.text2)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(Theme.muted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(Theme.control, in: .rect(cornerRadius: Theme.radius))
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    GeometryReader { proxy in
                        Color.clear.preference(key: ContentHeightKey.self, value: proxy.size.height)
                    }
                )
            }
            .frame(height: min(max(contentHeight, 140), 400))
            .onPreferenceChange(ContentHeightKey.self) { h in
                if h > 0, abs(h - contentHeight) >= 1 { contentHeight = h }
            }
        }
    }

    private var pictureStyleControl: some View {
        let selected = layout.pictureStyle
        return HStack(spacing: 3) {
            ForEach(MenuBarLayout.PictureStyle.allCases, id: \.self) { style in
                let isSelected = style == selected
                Button {
                    let value: LayoutOptionValue? = style == .small ? nil : .string(style.rawValue)
                    store.setMenuBarOption("picture", value: value, in: .cards)
                } label: {
                    Text(style.label)
                        .font(.system(size: 11.5, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(isSelected ? Theme.text : Theme.text2)
                        .frame(maxWidth: .infinity)
                        .frame(height: 22)
                        .background { if isSelected { GlassThumb(namespace: pictureNamespace) } }
                        .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .padding(3)
        .background(.black.opacity(0.22), in: .capsule)
        .overlay { Capsule().strokeBorder(Theme.border) }
        .animation(.tabSwitch(reduceMotion: reduceMotion), value: selected)
    }

    private func group<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Theme.muted)
            VStack(alignment: .leading, spacing: 5) {
                content()
            }
        }
    }

    private func optionSwitchRow(
        _ label: String,
        sub: String? = nil,
        isOn: Bool,
        defaultValue: Bool,
        key: String,
        surface: MenuBarLayout.Surface
    ) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(label)
                    .font(Theme.body)
                    .foregroundStyle(Theme.text)
                if let sub {
                    Text(sub)
                        .font(.system(size: 10.5))
                        .foregroundStyle(Theme.muted)
                }
            }
            Spacer(minLength: 6)
            Toggle(label, isOn: Binding(
                get: { isOn },
                set: { next in
                    store.setMenuBarOption(key, value: next == defaultValue ? nil : .bool(next), in: surface)
                }
            ))
            .toggleStyle(.switch)
            .controlSize(.mini)
            .labelsHidden()
            .tint(Theme.green)
        }
        .frame(minHeight: 22)
    }

    private func customizeRow<Icon: View>(
        label: String,
        sub: String? = nil,
        isShown: Bool,
        canMoveUp: Bool,
        canMoveDown: Bool,
        onMove: @escaping (Int) -> Void,
        onToggle: @escaping () -> Void,
        @ViewBuilder icon: () -> Icon
    ) -> some View {
        HStack(spacing: 7) {
            icon()
                .opacity(isShown ? 1 : 0.45)
            VStack(alignment: .leading, spacing: 0.5) {
                Text(label)
                    .font(Theme.body)
                    .foregroundStyle(isShown ? Theme.text : Theme.muted)
                    .lineLimit(1)
                if let sub, !sub.isEmpty {
                    Text(sub)
                        .font(.system(size: 10))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            if canMoveUp || canMoveDown {
                HStack(spacing: 1) {
                    Button { onMove(-1) } label: {
                        Image(systemName: "chevron.up")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(canMoveUp ? Theme.text2 : Theme.muted.opacity(0.35))
                            .frame(width: 18, height: 18)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canMoveUp)
                    .accessibilityLabel("Move \(label) up")

                    Button { onMove(1) } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(canMoveDown ? Theme.text2 : Theme.muted.opacity(0.35))
                            .frame(width: 18, height: 18)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canMoveDown)
                    .accessibilityLabel("Move \(label) down")
                }
            }
            Toggle("Show \(label)", isOn: Binding(get: { isShown }, set: { _ in onToggle() }))
                .toggleStyle(.switch)
                .controlSize(.mini)
                .labelsHidden()
                .tint(Theme.green)
        }
        .frame(minHeight: 24)
    }
}

// MARK: - Machines

private struct MachineArtworkView: View {
    var image: NSImage?
    var fallbackSymbol: String
    var hue: Color
    var isOnline: Bool
    var size: CGFloat

    var body: some View {
        Group {
            if let image {
                Image(nsImage: image)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .saturation(isOnline ? 1 : 0.25)
                    .opacity(isOnline ? 1 : 0.45)
                    .shadow(color: isOnline ? .black.opacity(0.35) : .clear, radius: size > 36 ? 5 : 2.5, y: size > 36 ? 3 : 1.5)
            } else {
                Image(systemName: fallbackSymbol)
                    .font(.system(size: size * 0.56, weight: .medium))
                    .foregroundStyle(hue)
                    .opacity(isOnline ? 1 : 0.45)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private struct MachineView: View {
    let store: FleetStore
    let machine: Machine
    let hue: Color
    let layout: MenuBarLayout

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
                if layout.pictureStyle == .small {
                    MachineArtworkView(
                        image: store.artwork(for: machine),
                        fallbackSymbol: machine.fallbackSymbol,
                        hue: hue,
                        isOnline: machine.isOnline,
                        size: 28
                    )
                    .padding(.vertical, -2)
                }
                StatusDot(color: machine.isOnline ? Theme.green : Theme.muted)
                Text(store.machineLabel(machine))
                    .font(.system(size: 13, weight: .medium))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if layout.showsSSH && machine.showsSSHTag {
                    Text("SSH")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(Theme.text)
                        .padding(.horizontal, 7)
                        .frame(height: 20)
                        .background(Theme.fillActive, in: .rect(cornerRadius: Theme.softRadius))
                        .help("SSH reachable")
                        .accessibilityLabel("SSH reachable")
                }
                if layout.showsChat, machine.t3ChatURL != nil, !isRestarting && !isStopping {
                    HeaderIconButton(
                        symbol: "bubble.left",
                        label: "Ask in T3 Code",
                        isBusy: false
                    ) {
                        store.openT3Chat(on: machine)
                    }
                    .disabled(isBusy)
                }
                if layout.showsTerminal && machine.isOnline && machine.terminal != nil && !isRestarting && !isStopping {
                    HeaderIconButton(
                        symbol: "terminal",
                        label: "Open terminal in Rex",
                        isBusy: store.pending[machine.id] == .openTerminal
                    ) {
                        store.openTerminal(on: machine)
                    }
                    .disabled(isBusy)
                }
                if layout.showsScreen && machine.screenURL != nil && !isRestarting && !isStopping {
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
                    if layout.showsTimer && machine.isOnline && !isRestarting && !isStopping && machine.timerBadgeText != nil {
                        TimerButton(
                            badge: machine.timerBadgeText,
                            statusText: machine.timerStatusText,
                            selected: machine.timerPreset,
                            onSelect: { preset in
                                store.run(.autoShutdown(mode: preset.mode, minutes: preset.minutes), on: machine)
                            }
                        )
                    }
                    if layout.showsPower {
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
                    }
                } else if !machine.isOnline {
                    Text("Offline").font(Theme.mono).foregroundStyle(Theme.muted)
                }
            }

            if layout.pictureStyle == .large {
                HStack {
                    Spacer(minLength: 0)
                    MachineArtworkView(
                        image: store.artwork(for: machine),
                        fallbackSymbol: machine.fallbackSymbol,
                        hue: hue,
                        isOnline: machine.isOnline,
                        size: 68
                    )
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 2)
            }

            if machine.isOnline {
                if layout.showsMetrics {
                    metrics
                }
                if let warning = machine.diskWarning { DiskWarningLabel(warning: warning) }
                if machine.supportsEnergyModes && layout.showsEnergyMode {
                    let switching = store.pendingMode(for: machine)
                    let locked = isBusy || isStopping || isRestarting || switching != nil || machine.modeBusy == true
                    EnergyModeControl(
                        selected: machine.energyMode,
                        switchingTo: switching,
                        isLocked: locked,
                        onSelect: { store.run(.mode($0), on: machine) }
                    )
                } else if !machine.isPC && layout.showsKeepAwake, let keepAwake = machine.keepAwake {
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
        let rows = FleetService.grouped(services)
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Theme.muted)
                .padding(.bottom, 9)
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                ServiceRow(store: store, service: row.service, isChild: row.isChild, isLastChild: row.isLastChild)
                    .padding(.top, index == 0 ? 0 : (row.isChild ? 5 : 9))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
    }
}

private struct ServiceTreeConnector: View {
    let isLast: Bool

    var body: some View {
        Path { path in
            let x: CGFloat = 12
            let midY: CGFloat = 14
            let r: CGFloat = 5
            path.move(to: CGPoint(x: x, y: -5))
            path.addLine(to: CGPoint(x: x, y: midY - r))
            path.addQuadCurve(to: CGPoint(x: x + r, y: midY), control: CGPoint(x: x, y: midY))
            path.addLine(to: CGPoint(x: 21, y: midY))
            if !isLast {
                path.move(to: CGPoint(x: x, y: midY - r))
                path.addLine(to: CGPoint(x: x, y: 34))
            }
        }
        .stroke(Theme.border, style: StrokeStyle(lineWidth: 1.25, lineCap: .round))
        .frame(width: 22, height: 28)
        .accessibilityHidden(true)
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
    var size: CGFloat = 24

    private static let lumexImage: NSImage? = {
        Bundle.main.url(forResource: "lumex-icon", withExtension: "png")
            .flatMap { NSImage(contentsOf: $0) }
    }()

    var body: some View {
        let radius = size * 0.25
        Group {
            if iconKey == "lumex", let img = Self.lumexImage {
                Image(nsImage: img)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fill)
            } else if iconKey == "tailscale" {
                TailscaleLogo().frame(width: size * 0.54, height: size * 0.54)
            } else {
                Image(systemName: symbolName)
                    .font(.system(size: size * 0.48, weight: .medium))
                    .foregroundStyle(hue)
            }
        }
        .frame(width: size, height: size)
        .background(hue.opacity(0.18))
        .clipShape(.rect(cornerRadius: radius))
        .overlay { RoundedRectangle(cornerRadius: radius).strokeBorder(hue.opacity(0.3)) }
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
    var isChild: Bool = false
    var isLastChild: Bool = false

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
        HStack(spacing: isChild ? 6 : 9) {
            if isChild {
                ServiceTreeConnector(isLast: isLastChild)
            }
            ServiceIcon(iconKey: service.icon, hue: Hue.service(service).color, size: isChild ? 20 : 24)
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
        .contentShape(.rect)
        .contextMenu { serviceContextMenu }
    }

    @ViewBuilder
    private var serviceContextMenu: some View {
        let all = store.snapshot?.services ?? []
        let parent = service.parentId.flatMap { pid in all.first { $0.id == pid } }
        let children = all.filter { $0.parentId == service.id }
        let hasChildren = !children.isEmpty
        let addable = service.parentId == nil
            ? all.filter { cand in
                cand.id != service.id
                    && cand.parentId != service.id
                    && !all.contains { $0.parentId == cand.id }
            }
            : []
        let parents = hasChildren
            ? []
            : all.filter { $0.id != service.id && $0.parentId == nil && $0.id != service.parentId }

        if let parent {
            Button("Remove from \(parent.displayName)") {
                store.setServiceParent(childId: service.id, parentId: nil)
            }
            if !parents.isEmpty {
                Menu("Move Under") {
                    ForEach(parents) { target in
                        Button(target.displayName) {
                            store.setServiceParent(childId: service.id, parentId: target.id)
                        }
                    }
                }
            }
        } else {
            if !addable.isEmpty {
                Menu("Add Sub-service") {
                    ForEach(addable) { candidate in
                        Button(candidate.displayName) {
                            store.setServiceParent(childId: candidate.id, parentId: service.id)
                        }
                    }
                }
            }
            if !hasChildren && !parents.isEmpty {
                Menu("Put Under") {
                    ForEach(parents) { target in
                        Button(target.displayName) {
                            store.setServiceParent(childId: service.id, parentId: target.id)
                        }
                    }
                }
            }
            if !children.isEmpty {
                Divider()
                ForEach(children) { child in
                    Button("Remove \(child.displayName)") {
                        store.setServiceParent(childId: child.id, parentId: nil)
                    }
                }
            }
        }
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
                    store.onActivatePopover?()
                },
                onImage: {
                    store.stageDrop(imageData: $0)
                    store.onActivatePopover?()
                },
                onText: {
                    store.stageDrop(text: $0)
                    store.onActivatePopover?()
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
            .onAppear {
                Task { @MainActor in
                    await Task.yield()
                    isFocused = true
                }
            }
            .onChange(of: store.openCount) {
                Task { @MainActor in
                    await Task.yield()
                    isFocused = true
                }
            }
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
                Group {
                    if store.activeTab == .drop {
                        HStack(spacing: 4) {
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
                        }
                        .transition(.opacity)
                    } else {
                        HStack(spacing: 4) {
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
                        .transition(.opacity)
                    }
                }
                .animation(.easeInOut(duration: 0.16), value: store.activeTab)
                Spacer()
                Button("Quit") { NSApplication.shared.terminate(nil) }
                    .accessibilityLabel("Quit Fleet")
            }
            .buttonStyle(FleetButtonStyle(kind: .quiet))
        }
        .padding(8)
    }
}
