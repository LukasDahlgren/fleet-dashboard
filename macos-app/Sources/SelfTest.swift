import SwiftUI
import WebKit

enum Fixture {
    static func load(_ name: String) throws -> FleetSnapshot {
        guard let url = Bundle.main.url(forResource: name, withExtension: "json") else {
            throw HubError(message: "Missing fixture \(name).json. Run the binary inside Fleet.app.")
        }
        return try JSONDecoder().decode(FleetSnapshot.self, from: Data(contentsOf: url))
    }
}

/// `Fleet --self-test [hub address]`: checks decoding, state logic and request building without
/// any UI. Only ever sends GET requests.
@MainActor
enum SelfTest {
    private static var failures = 0

    static func run(hub: URL) async -> Bool {
        do {
            try online()
            hues()
            try menuBarLayout()
            try offline()
            try transitions()
            try dropIdentity()
            dropComposer()
            try dropNotifications()
            try dropPayloads()
            try await dropSecretsAndSecurity()
            try requests()
            try cachingAndThumbnails()
            addresses()
            mainWindowAndRouting()
            screenWebKitTuning()
            await screenShortcuts()
            await screenTitleBar()
            await artworkRasterization()
            try await live(hub)
        } catch {
            check("\(error)", false)
        }
        print(failures == 0 ? "All checks passed" : "\(failures) failed")
        return failures == 0
    }

    private static func check(_ name: String, _ passed: Bool) {
        print("\(passed ? "ok  " : "FAIL") \(name)")
        if !passed { failures += 1 }
    }

    private static func online() throws {
        let store = FleetStore(defaults: nil)
        check("starts as Connecting", store.connectionBadge == "Connecting…")
        let fleet = try Fixture.load("fleet-online")
        store.apply(.success(fleet))
        check("online: clean title", store.title == "Fleet" && store.connectionBadge == nil)
        let mac = fleet.machines[0], pc = fleet.machines[1]
        check("online: Mac metrics", mac.cpuText == "39%" && mac.ramText == "10.8/16 GB" && mac.keepAwake == false)
        check("online: PC metrics", pc.cpuText == "1%" && pc.gpuText == "0%" && pc.ramText == "9.6/31.9 GB")
        check("online: PC mode", pc.energyMode == .low)
        check("online: SSH tag only where reachable", !mac.showsSSHTag && pc.showsSSHTag)
        check("online: no disk warning", mac.diskWarning == nil && pc.diskWarning == nil)
        let lumex = fleet.services.first { $0.id == "pc:lumex-browser" }
        check("online: Lumex icon and actions",
              lumex?.icon == "lumex" && lumex?.openURL != nil && lumex?.stopAction?.action == "lumex-stop" && lumex?.startAction == nil)
        check("online: only Lumex in services", fleet.services.map(\.displayName) == ["Lumex"] && lumex?.statusLine == "Browser on · Windows PC")
        check("online: Lumex icon bundled", Bundle.main.url(forResource: "lumex-icon", withExtension: "png") != nil)

        var full = pc
        full.sys?.diskFreeGb = 40
        check("disk warning under 10%", full.diskWarning == DiskWarning(text: "Low disk: 40 GB free", critical: false))
        full.sys?.diskFreeGb = 10
        check("disk critical under 5%", full.diskWarning?.critical == true)

        store.apply(.failure(HubError(message: "down")))
        check("unreachable: badge + last state kept", store.connectionBadge == "Offline" && store.snapshot == fleet)
        store.apply(.success(fleet))
        check("recovers", store.connectionBadge == nil)
    }

    /// The same cases as "each machine and service gets its own steady color" in `tests/fleet.test.mjs`.
    private static func hues() {
        func machine(_ id: String, _ kind: String) -> Machine? {
            try? JSONDecoder().decode(Machine.self, from: Data(#"{"id":"\#(id)","kind":"\#(kind)"}"#.utf8))
        }
        let list = [machine("air", "mac"), machine("pc", "windows"), machine("studio", "mac")].compactMap { $0 }
        check("colors: one per machine", list.map { Hue.machine($0, in: list) } == [.sky, .violet, .pink])
        let services = [("pc:lumex-browser", "lumex"), ("railway-shop", "railway"), ("railway-api", "railway"), ("cloudflare-site", "cloudflare")]
        check("colors: services match the web UI",
              services.map { Hue.service(FleetService(id: $0.0, icon: $0.1)) } == [.pink, .pink, .blue, .sky])
    }

    private static func menuBarLayout() throws {
        func fleet(_ menuBar: String?) throws -> FleetSnapshot {
            let layout = menuBar.map { #","menuBar":\#($0)"# } ?? ""
            let json = #"{"machines":[{"id":"air"},{"id":"pc"},{"id":"studio"}],"fleetServices":[{"id":"a"},{"id":"vpn","category":"network"},{"id":"b"},{"id":"dns","category":"network"}]\#(layout)}"#
            return try JSONDecoder().decode(FleetSnapshot.self, from: Data(json.utf8))
        }
        func shown(_ fleet: FleetSnapshot) -> [String] {
            fleet.popoverBlocks.map { block in
                switch block {
                case .warnings(let machines): "warnings " + machines.map(\.id).joined(separator: " ")
                case .machine(let machine): machine.id
                case .services(let list): "services " + list.map(\.id).joined(separator: " ")
                case .network(let list): "network " + list.map(\.id).joined(separator: " ")
                }
            }
        }
        let standard = ["air", "pc", "studio", "services a b", "network vpn dns"]
        let plain = try fleet(nil)
        check("menu bar: everything is shown when nothing is saved", plain.menuBar == nil && shown(plain) == standard)

        let custom = try fleet(#"{"sections":{"order":["network","machines","services"],"hidden":[]},"machines":{"order":["studio","gone","air","pc"],"hidden":["pc"]},"services":{"order":["b","a"],"hidden":[]},"network":{"order":[],"hidden":["dns"]}}"#)
        check("menu bar: layout decoded", custom.menuBar == MenuBarLayout(
            sections: .init(order: ["network", "machines", "services"]),
            machines: .init(order: ["studio", "gone", "air", "pc"], hidden: ["pc"]),
            services: .init(order: ["b", "a"]), network: .init(hidden: ["dns"])))
        check("menu bar: saved order, without the hidden ones", shown(custom) == ["network vpn", "studio", "air", "services b a"])
        check("menu bar: the app still knows every machine and service in the usual order",
              custom.machines == plain.machines && custom.services == plain.services)
        check("menu bar: layout is kept in the cache",
              try JSONDecoder().decode(FleetSnapshot.self, from: JSONEncoder().encode(custom)) == custom)

        // The same cases as "layout order" in `tests/layouts.test.mjs`.
        let arrange = MenuBarLayout.List.arrange
        check("menu bar: something new shows up where it is by default",
              arrange(["a", "b", "c"], []) == ["a", "b", "c"]
                  && arrange(["a", "b", "c"], ["c", "a", "b"]) == ["c", "a", "b"]
                  && arrange(["a", "b", "c"], ["c", "gone", "a"]) == ["c", "a", "b"]
                  && arrange(["new", "a", "b"], ["b", "a"]) == ["new", "b", "a"]
                  && arrange(["a", "new", "newer", "b"], ["b", "a"]) == ["b", "a", "new", "newer"]
                  && arrange([], ["a"]) == [])

        check("menu bar: hidden sections are left out",
              shown(try fleet(#"{"sections":{"order":[],"hidden":["machines","network"]}}"#)) == ["services a b"])
        check("menu bar: a section with everything hidden is left out",
              shown(try fleet(#"{"services":{"hidden":["a","b"]}}"#)) == ["air", "pc", "studio", "network vpn dns"])
        check("menu bar: everything can be hidden",
              try fleet(#"{"sections":{"hidden":["machines","services","network"]}}"#).popoverBlocks.isEmpty)
        for malformed in ["null", "7", #""x""#, "[]", "{}", #"{"sections":[],"machines":null,"services":{"order":"b","hidden":7},"network":{"hidden":[1]}}"#] {
            check("menu bar: malformed layout is ignored: \(malformed)", shown(try fleet(malformed)) == standard)
        }
        check("menu bar: one malformed list leaves the others",
              shown(try fleet(#"{"machines":{"order":5,"hidden":["air"]},"services":"x"}"#)) == ["pc", "studio", "services a b", "network vpn dns"])

        var full = try Fixture.load("fleet-online")
        full.machines[1].sys?.diskFreeGb = 40
        let id = full.machines[1].id
        let visible = shown(full)
        full.menuBar = MenuBarLayout(machines: .init(hidden: [id]))
        check("menu bar: a hidden machine's warning stays",
              !visible.contains("warnings \(id)") && shown(full).first == "warnings \(id)" && !shown(full).contains(id))

        let withOptions = try fleet(#"{"sections":{"order":[],"hidden":[],"options":{"hideOff":true}},"cards":{"options":{"picture":"large","metrics":false,"chat":true,"bad":{"nested":1}}}}"#)
        check("menu bar: card and section options decoded lossily",
              withOptions.menuBar?.hideOffServices == true
                  && withOptions.menuBar?.pictureStyle == .large
                  && withOptions.menuBar?.showsMetrics == false
                  && withOptions.menuBar?.showsChat == true
                  && withOptions.menuBar?.showsPower == true)

        var offServices = try fleet(#"{"sections":{"options":{"hideOff":true}}}"#)
        offServices.services[0].running = true
        offServices.services[1].running = false
        offServices.services[2].running = false
        offServices.services[2].degraded = true
        offServices.services[3].running = false
        check("menu bar: hideOff keeps running, degraded and transitioning services",
              offServices.popoverBlocks(activeTransitions: ["dns"]).map { block in
                  switch block {
                  case .services(let list): "services " + list.map(\.id).joined(separator: " ")
                  case .network(let list): "network " + list.map(\.id).joined(separator: " ")
                  default: block.id
                  }
              }.filter { $0.hasPrefix("services") || $0.hasPrefix("network") } == ["services a b", "network dns"])

        let editStore = FleetStore(defaults: nil)
        editStore.apply(.success(plain))
        editStore.moveMenuBarItem("studio", in: .machines, defaultOrder: ["air", "pc", "studio"], delta: -1)
        editStore.toggleMenuBarItem("pc", in: .machines)
        editStore.setMenuBarOption("picture", value: .string("large"), in: .cards)
        check("menu bar: store edits update layout optimistically",
              editStore.menuBarLayout.machines.order == ["air", "studio", "pc"]
                  && editStore.menuBarLayout.machines.hidden == ["pc"]
                  && editStore.menuBarLayout.pictureStyle == .large
                  && !editStore.menuBarLayout.isDefault)
        editStore.resetMenuBarLayout()
        check("menu bar: reset restores default layout", editStore.menuBarLayout.isDefault && editStore.snapshot?.menuBar == nil)

        let grouped = FleetService.grouped([
            FleetService(id: "other"),
            FleetService(id: "child-2", parentId: "parent"),
            FleetService(id: "parent"),
            FleetService(id: "child-1", parentId: "parent"),
            FleetService(id: "orphan", parentId: "missing"),
            FleetService(id: "cyc-a", parentId: "cyc-b"),
            FleetService(id: "cyc-b", parentId: "cyc-a"),
        ])
        check("menu bar: child services group right under their parent, safely ignoring cycles and missing parents",
              grouped.map(\.id) == ["other", "parent", "child-2", "child-1", "orphan", "cyc-a", "cyc-b"]
                  && grouped.map(\.isChild) == [false, false, true, true, false, false, false]
                  && grouped.map(\.isLastChild) == [false, false, false, true, false, false, false])

        let hubBase = URL(string: "http://127.0.0.1:8788")!
        check("artwork: resolves Hub-relative artwork paths only",
              MachineArtworkCache.resolveURL(path: "/api/machines/pc/artwork", relativeTo: hubBase)?.absoluteString == "http://127.0.0.1:8788/api/machines/pc/artwork"
                  && MachineArtworkCache.resolveURL(path: "https://evil.example/a.png", relativeTo: hubBase) == nil
                  && MachineArtworkCache.resolveURL(path: "/api/../secret", relativeTo: hubBase) == nil)
    }

    private static func offline() throws {
        let store = FleetStore(defaults: nil)
        let fleet = try Fixture.load("fleet-pc-offline")
        store.apply(.success(fleet))
        check("offline: clean title", store.title == "Fleet" && store.connectionBadge == nil)
        let pc = fleet.machines[1]
        check("offline: PC state", !pc.isOnline && pc.energyMode == nil)
        var agentDown = pc
        agentDown.sshReachable = true
        check("offline: says when SSH still answers",
              pc.offlineText == "Offline" && agentDown.offlineText == "Offline · SSH reachable" && !agentDown.showsSSHTag)
        check("offline: missing metrics are dashes", pc.cpuText == "–" && pc.gpuText == "–" && pc.ramText == "–")
        let lumex = fleet.services.first { $0.id == "pc:lumex-browser" }
        check("offline: Lumex exposes Wake & Start",
              lumex != nil && lumex?.openURL == nil && lumex?.startAction?.action == "lumex-wake-start" && lumex?.stopAction == nil)

        let odd = #"{"machines":[{"id":"a","online":true},{"name":"no id"}],"fleetServices":[{"id":"x","running":true,"url":"file:///etc"}]}"#
        let decoded = try JSONDecoder().decode(FleetSnapshot.self, from: Data(odd.utf8))
        check("skips malformed entries", decoded.machines.map(\.id) == ["a"])
        check("only opens web links", decoded.services[0].openURL == nil)
        let error = Data(#"{"error":"boom"}"#.utf8)
        check("rejects non-fleet JSON", (try? JSONDecoder().decode(FleetSnapshot.self, from: error)) == nil)
    }

    private static func transitions() throws {
        let on = try Fixture.load("fleet-online"), off = try Fixture.load("fleet-pc-offline")
        let start = Date()

        let waking = FleetStore(defaults: nil)
        waking.markForTesting(waking: "pc", at: start)
        waking.apply(.success(off), now: start.addingTimeInterval(20))
        check("wake: still waiting", waking.waking["pc"] != nil)
        check("wake: service start is queued at once", waking.queuesBehindWake(off.services[0]))
        waking.apply(.success(on), now: start.addingTimeInterval(40))
        check("wake: done when online", waking.waking["pc"] == nil && waking.notice?.isError == false)
        waking.markForTesting(waking: "pc", at: start)
        waking.apply(.success(off), now: start.addingTimeInterval(200))
        check("wake: gives up", waking.waking["pc"] == nil && waking.notice?.isError == true)

        let wakeStart = FleetStore(defaults: nil)
        wakeStart.apply(.success(off), now: start)
        check("power: free when idle", wakeStart.wakePhase(for: off.machines[1]) == nil)
        wakeStart.markForTesting(serviceTransition: "pc:lumex-browser", kind: "waking", at: start)
        check("power: locked as soon as Wake & Start is pressed", wakeStart.wakePhase(for: off.machines[1]) == .waking)
        var bootedPC = on.machines[1]
        bootedPC.wakeStartPhase = "starting"
        let otherClient = FleetStore(defaults: nil)
        check("power: locked until the service is up", otherClient.wakePhase(for: bootedPC) == .starting)
        var wakingPC = off.machines[1]
        wakingPC.waking = true
        check("power: locked when another device woke the PC", otherClient.wakePhase(for: wakingPC) == .waking)

        let stopping = FleetStore(defaults: nil)
        stopping.markForTesting(stopping: "pc", at: start)
        stopping.apply(.success(on), now: start.addingTimeInterval(5))
        check("shutdown: still on", stopping.stopping["pc"] != nil)
        stopping.confirming = .service(id: "pc:lumex-browser")
        stopping.apply(.success(on), now: start.addingTimeInterval(6))
        check("confirm survives a poll", stopping.confirming != nil)
        stopping.apply(.success(off), now: start.addingTimeInterval(15))
        check("shutdown: done when offline", stopping.stopping["pc"] == nil)
        check("confirm dropped with its target", stopping.confirming == nil)

        let switching = FleetStore(defaults: nil)
        switching.markForTesting(modeSwitching: "pc", to: .high, at: start)
        switching.apply(.success(on), now: start.addingTimeInterval(3))
        check("mode switch: holds until PC reports new mode", switching.pendingMode(for: on.machines[1]) == .high)
        var switched = on
        switched.machines[1].mode = "RemoteHigh"
        switching.apply(.success(switched), now: start.addingTimeInterval(8))
        check("mode switch: clears once PC matches", switching.pendingMode(for: switched.machines[1]) == nil)

        let closing = FleetStore(defaults: nil)
        closing.markForTesting(serviceTransition: "pc:lumex-browser", kind: "closing", at: start)
        closing.apply(.success(on), now: start.addingTimeInterval(3))
        check("lumex close: stays closing while still running", closing.transitionKind(for: on.services[0]) == "closing")
        var closed = on
        closed.services[0].running = false
        closed.services[0].stopAction = nil
        closed.services[0].statusText = "Off"
        closing.apply(.success(closed), now: start.addingTimeInterval(8))
        check("lumex close: clears once stopped", closing.transitionKind(for: closed.services[0]) == nil)
    }

    private static func dropIdentity() throws {
        let json = """
        {
          "detectedDeviceId": "mac",
          "targets": [
            {"id": "all", "name": "All", "kind": "all"},
            {"id": "iphone", "name": "Alex's iPhone", "kind": "phone"},
            {"id": "work-phone", "name": "Work Phone", "kind": "phone"},
            {"id": "mac", "name": "MacBook Air", "kind": "mac"},
            {"id": "studio", "name": "Studio Mac", "kind": "mac"},
            {"id": "pc", "name": "Windows PC", "kind": "pc"}
          ],
          "items": [],
          "sent": [
            {"id": "drp_9_sent", "kind": "text", "target": "iphone", "from": "MacBook Air", "fromDeviceId": "mac", "text": "hello phone", "size": 11}
          ],
          "stats": {"count": 0, "sentCount": 1, "totalBytes": 11}
        }
        """
        let snap = try JSONDecoder().decode(DropSnapshot.self, from: Data(json.utf8))
        let store = FleetStore(defaults: nil)
        store.selectedDropTarget = "mac"
        store.applyDropForTesting(snap)
        check("drop: detectedDeviceId decoded", snap.detectedDeviceId == "mac")
        check("drop: sent items decoded without affecting inbox badge count",
              snap.sentItems.map(\.id) == ["drp_9_sent"] && store.dropCount == 0 && snap.stats?.sentCount == 1)
        check("drop: current Mac excluded from send targets",
              !store.dropTargets.contains(where: { $0.id == "mac" })
                  && store.dropTargets.map(\.id) == ["all", "iphone", "work-phone", "studio", "pc"])
        check("drop: selectedDropTarget resets from self to all", store.selectedDropTarget == "all")
        check("drop: thisDeviceName uses matched target", store.thisDeviceName == "MacBook Air")
        let fleet = try JSONDecoder().decode(FleetSnapshot.self, from: Data("""
        {"machines": [{"id": "mac", "name": "MacBook Air"}, {"id": "pc", "name": "Windows PC"}],
         "fleetServices": []}
        """.utf8))
        check("machines: current one is labelled This machine",
              fleet.machines.map(store.machineLabel) == ["This machine", "Windows PC"])
        check("drop: targetName still resolves hidden self", store.dropTargetName(for: "mac") == "MacBook Air")

        // Unauthorized peer receives empty targets/items and authorized=false
        let unauthJson = """
        {"authorized":false,"detectedDeviceId":null,"targets":[],"items":[],"stats":{"count":0,"totalBytes":0}}
        """
        let unauthSnap = try JSONDecoder().decode(DropSnapshot.self, from: Data(unauthJson.utf8))
        let unauthStore = FleetStore(defaults: nil)
        unauthStore.applyDropForTesting(unauthSnap)
        check("drop: unauthorized snapshot sets isDropAuthorized=false",
              !unauthStore.isDropAuthorized && unauthStore.dropTargets.isEmpty)

        // Staged confirmation state (clipboard text / image / files / receiver switch / cancel)
        store.stageDrop(text: "https://example.com/check")
        check("drop: stage text sets hasStagedDrop",
              store.hasStagedDrop && store.stagedText == "https://example.com/check" && store.stagedImage == nil)
        store.stageDrop(imageData: Data([0x89, 0x50, 0x4E, 0x47]), fileName: "shot.png")
        check("drop: stage image replaces staged text",
              store.hasStagedDrop && store.stagedImage?.fileName == "shot.png" && store.stagedText == nil && store.stagedFiles.isEmpty)
        let sampleFile = Bundle.main.url(forResource: "lumex-icon", withExtension: "png")!
        let sampleDir = Bundle.main.bundleURL
        store.stageDrop(files: [sampleDir, sampleFile])
        check("drop: stage files skips folders and creates thumbnail for image file",
              store.hasStagedDrop && store.stagedFiles == [sampleFile] && store.stagedImage == nil && store.stagedThumbnail != nil)
        store.selectedDropTarget = "iphone"
        check("drop: receiver can be changed while files are staged",
              store.hasStagedDrop && store.selectedDropTarget == "iphone" && store.stagedFiles == [sampleFile])
        store.clearStagedDrop()
        check("drop: removing files brings back the typed text",
              store.stagedText == "https://example.com/check" && !store.hasStagedAttachment)
        store.clearStagedDrop()
        check("drop: clearStagedDrop resets staged state",
              !store.hasStagedDrop && store.stagedImage == nil && store.stagedText == nil && store.stagedFiles.isEmpty && store.stagedThumbnail == nil)
    }

    private static func dropComposer() {
        let store = FleetStore(defaults: nil)
        let pb = NSPasteboard.withUniqueName()
        defer { pb.releaseGlobally() }

        store.stagedText = "  \n"
        check("compose: blank text cannot be sent", !store.canSendStaged)
        store.stagedText = "hello"
        check("compose: typed text can be sent", store.canSendStaged)

        pb.clearContents()
        pb.setString("from clipboard", forType: .string)
        check("compose: ordinary text paste is left to the field",
              !store.pasteIntoDrop(from: pb, fieldFocused: true) && store.stagedText == "hello")
        check("compose: text paste outside the field fills it",
              store.pasteIntoDrop(from: pb, fieldFocused: false) && store.stagedText == "from clipboard")
        store.stagedSecret = true
        pb.clearContents()
        pb.setString("line1\nline2 ", forType: .string)
        check("compose: secret paste keeps every line",
              store.pasteIntoDrop(from: pb, fieldFocused: true) && store.stagedText == "line1\nline2 " && store.stagedSecret)
        store.clearStagedDrop()
        pb.clearContents()
        pb.setData(Data([0x89, 0x50, 0x4E, 0x47]), forType: .png)
        check("compose: image paste is staged", store.pasteIntoDrop(from: pb, fieldFocused: true) && store.stagedImage != nil)
    }

    private static func dropNotifications() throws {
        let targets = [
            DropTarget(id: "all", name: "All", kind: "all"),
            DropTarget(id: "iphone", name: "iPhone", kind: "phone"),
            DropTarget(id: "mac", name: "MacBook Air", kind: "mac"),
        ]
        let existing = DropItem(
            id: "drp_1_old", kind: "text", target: "all", from: "iPhone", fromDeviceId: "iphone",
            createdAt: 1000, expiresAt: 9000, pinned: false, text: "already there", fileName: nil, mimeType: nil, size: 13
        )
        let fromSelf = DropItem(
            id: "drp_2_self", kind: "text", target: "all", from: "MacBook Air", fromDeviceId: "mac",
            createdAt: 2000, expiresAt: 9000, pinned: false, text: "sent by me", fileName: nil, mimeType: nil, size: 10
        )
        let incomingImg = DropItem(
            id: "drp_3_img", kind: "image", target: "mac", from: "iPhone", fromDeviceId: "iphone",
            createdAt: 3000, expiresAt: 9000, pinned: false, text: nil, fileName: "photo.png", mimeType: "image/png", size: 2048
        )
        let incomingLink = DropItem(
            id: "drp_4_lnk", kind: "link", target: "all", from: "iPhone", fromDeviceId: "iphone",
            createdAt: 4000, expiresAt: 9000, pinned: false, text: "https://www.example.com/demo", fileName: nil, mimeType: nil, size: 28
        )

        var tracker = DropNotificationTracker()
        let first = tracker.process(DropSnapshot(authorized: true, targets: targets, items: [existing], stats: nil, detectedDeviceId: "mac"))
        check("notify: initial snapshot does not spam existing items", first.isEmpty)

        let second = tracker.process(DropSnapshot(
            authorized: true, targets: targets,
            items: [incomingLink, incomingImg, fromSelf, existing],
            stats: nil, detectedDeviceId: "mac"
        ))
        check("notify: fires only for new items from other devices in order",
              second.map(\.id) == ["drp_3_img", "drp_4_lnk"])

        let third = tracker.process(DropSnapshot(
            authorized: true, targets: targets,
            items: [incomingLink, incomingImg, fromSelf, existing],
            stats: nil, detectedDeviceId: "mac"
        ))
        check("notify: duplicate snapshot does not re-notify", third.isEmpty)

        let imgMsg = DropNotificationContent.make(for: incomingImg)
        check("notify: image notification shows type only",
              imgMsg.title == "Drop from iPhone" && imgMsg.body == "New image")
        let linkMsg = DropNotificationContent.make(for: incomingLink)
        check("notify: link notification shows type only",
              linkMsg.title == "Drop from iPhone" && linkMsg.body == "New link")
        let textMsg = DropNotificationContent.make(for: existing)
        check("notify: text notification shows type only",
              textMsg.title == "Drop from iPhone" && textMsg.body == "New text")
        let incomingSecret = DropItem(
            id: "drp_5_sec", kind: "secret", target: "mac", from: "iPhone", fromDeviceId: "iphone",
            createdAt: 5000, expiresAt: 9000, pinned: false, text: nil, fileName: nil, mimeType: nil, size: nil
        )
        let secretMsg = DropNotificationContent.make(for: incomingSecret)
        check("notify: secret notification says New secret only",
              secretMsg.title == "Drop from iPhone" && secretMsg.body == "New secret")
    }

    private static func dropSecretsAndSecurity() async throws {
        // 1. Decoding: secret metadata + older Hub snapshot (no webauthn/sent) + newer Hub snapshot
        let oldHubJson = """
        {
          "targets": [{"id": "all", "name": "All", "kind": "all"}, {"id": "iphone", "name": "iPhone", "kind": "phone"}, {"id": "mac", "name": "Mac", "kind": "mac"}],
          "items": [{"id": "drp_1_a", "kind": "text", "target": "mac", "from": "iPhone", "text": "hi", "size": 2}],
          "stats": {"count": 1, "totalBytes": 2},
          "detectedDeviceId": "mac"
        }
        """
        let oldSnap = try JSONDecoder().decode(DropSnapshot.self, from: Data(oldHubJson.utf8))
        check("secret: older Hub snapshot decodes without webauthn or sent",
              oldSnap.webauthn == nil && !oldSnap.isWebAuthnEnrolled && oldSnap.sentItems.isEmpty)

        let secretSnapJson = """
        {
          "authorized": true,
          "detectedDeviceId": "mac",
          "webauthn": {"enrolled": true, "eligible": false},
          "targets": [
            {"id": "all", "name": "All", "kind": "all"},
            {"id": "iphone", "name": "iPhone", "kind": "phone"},
            {"id": "mac", "name": "MacBook Air", "kind": "mac"},
            {"id": "pc", "name": "Windows PC", "kind": "pc"}
          ],
          "items": [
            {"id": "drp_9_sec", "kind": "secret", "target": "mac", "from": "iPhone", "fromDeviceId": "iphone", "createdAt": 1000, "expiresAt": 601000, "pinned": false, "text": null, "fileName": null, "mimeType": null, "size": null}
          ],
          "sent": [],
          "stats": {"count": 1, "sentCount": 0, "totalBytes": 0}
        }
        """
        let secretSnap = try JSONDecoder().decode(DropSnapshot.self, from: Data(secretSnapJson.utf8))
        check("secret: secret item and webauthn status decode cleanly",
              secretSnap.isWebAuthnEnrolled
                  && secretSnap.items.count == 1
                  && secretSnap.items[0].isSecret
                  && secretSnap.items[0].text == nil
                  && secretSnap.items[0].size == nil
                  && secretSnap.items[0].symbolName == "lock"
                  && secretSnap.items[0].displayTitle == "Secret")

        let revealJson = #"{"ok":true,"id":"drp_9_sec","text":"  keep-spaces\nline2  ","expiresAt":601000}"#
        let reveal = try JSONDecoder().decode(DropSecretReveal.self, from: Data(revealJson.utf8))
        check("secret: reveal response decodes exact text", reveal.id == "drp_9_sec" && reveal.text == "  keep-spaces\nline2  ")

        // 2. Target rules & staged secret text
        let unavailableAuth = SecretAuthenticator { _ in .unavailable("No biometrics") }
        let store = FleetStore(defaults: nil, authenticator: unavailableAuth)
        store.applyDropForTesting(secretSnap)
        check("secret: Touch ID setting defaults to true", store.requireTouchIDForSecrets == true)
        check("secret: secretDropTargets excludes all and self",
              store.secretDropTargets.map(\.id) == ["iphone", "pc"])
        store.selectedDropTarget = "all"
        store.stageDrop(text: "  my secret  ")
        check("secret: stagedText preserves exact whitespace", store.stagedText == "  my secret  ")
        store.stagedSecret = true
        check("secret: Send disabled when target is Everyone/all",
              store.effectiveStagedTarget == nil && !store.canSendStaged)
        store.selectedDropTarget = "iphone"
        check("secret: Send enabled once specific recipient selected",
              store.effectiveStagedTarget == "iphone" && store.canSendStaged)
        store.stageDrop(imageData: Data([0x89, 0x50, 0x4E, 0x47]))
        check("secret: staging non-text resets stagedSecret", !store.stagedSecret)

        // 3. Touch ID requirement refuses to silently skip when unavailable, unless turned off
        let deniedRes = await store.authenticateForSecret(reason: "test")
        if case .unavailable = deniedRes {
            check("secret: unavailable Touch ID returns error rather than skipping", true)
        } else {
            check("secret: unavailable Touch ID returns error rather than skipping", false)
        }
        store.requireTouchIDForSecrets = false
        check("secret: turning off Touch ID setting allows reveal without biometrics",
              await store.authenticateForSecret(reason: "test") == .authenticated)

        // 4. WKWebView bridge origin & main-frame enforcement
        let hub = URL(string: "http://127.0.0.1:8788")!
        check("bridge: allows main frame on Hub origin",
              MainWindowPolicy.isTrustedBridgeMessage(isMainFrame: true, frameURL: URL(string: "http://127.0.0.1:8788/#/drop"), hubURL: hub))
        check("bridge: rejects subframe on Hub origin",
              !MainWindowPolicy.isTrustedBridgeMessage(isMainFrame: false, frameURL: URL(string: "http://127.0.0.1:8788/#/drop"), hubURL: hub))
        check("bridge: rejects cross-origin frame",
              !MainWindowPolicy.isTrustedBridgeMessage(isMainFrame: true, frameURL: URL(string: "https://evil.example"), hubURL: hub))
        check("bridge: rejects nil frameURL",
              !MainWindowPolicy.isTrustedBridgeMessage(isMainFrame: true, frameURL: nil, hubURL: hub))

        // 5. Concealed pasteboard behaviour using a private NSPasteboard (never touching general)
        let privatePB = NSPasteboard.withUniqueName()
        defer { privatePB.releaseGlobally() }
        let concealed = ConcealedPasteboard(pasteboard: privatePB, clearDelay: .milliseconds(120))
        concealed.copySecret("pw-12345")
        let types = Set(privatePB.types ?? [])
        check("pasteboard: sets string, ConcealedType, and TransientType",
              privatePB.string(forType: .string) == "pw-12345"
                  && types.contains(ConcealedPasteboard.concealedType)
                  && types.contains(ConcealedPasteboard.transientType))
        // Auto-clears after delay when changeCount is unchanged
        try await Task.sleep(for: .milliseconds(220))
        check("pasteboard: auto-clears after timer when unchanged",
              privatePB.string(forType: .string) == nil)

        // Does NOT clear when user copied something else (changeCount changed)
        concealed.copySecret("pw-overwrite")
        privatePB.clearContents()
        privatePB.setString("user-text", forType: .string)
        let clearedChanged = concealed.clearIfUnchanged()
        check("pasteboard: preserves newer clipboard content when changeCount changed",
              !clearedChanged && privatePB.string(forType: .string) == "user-text")

        // Clears on quit/manual call when unchanged
        concealed.copySecret("pw-quit")
        let clearedQuit = concealed.clearIfUnchanged()
        check("pasteboard: clearIfUnchanged clears secret on quit",
              clearedQuit && privatePB.string(forType: .string) == nil)
    }

    private static func dropPayloads() throws {
        let pb = NSPasteboard.withUniqueName()
        defer { pb.releaseGlobally() }
        func payload(_ objects: [any NSPasteboardWriting]) -> DropPayload? {
            pb.clearContents()
            pb.writeObjects(objects)
            return DropPayload.read(pb)
        }

        let promise = NSFilePromiseProvider(fileType: "public.png", delegate: PromiseStub.shared)
        if case .promises(let receivers)? = payload([promise]) {
            check("drop: promised screenshot is accepted", receivers.count == 1)
        } else {
            check("drop: promised screenshot is accepted", false)
        }
        let accepted = Set(DropPayload.draggedTypes)
        check("drop: promise types are registered", promise.writableTypes(for: pb).contains(where: accepted.contains))

        let file = Bundle.main.bundleURL
        if case .files(let urls)? = payload([file as NSURL]) {
            check("drop: existing file is read as a file", urls.map(\.path) == [file.path])
        } else {
            check("drop: existing file is read as a file", false)
        }
        check("drop: missing file is ignored", payload([URL(fileURLWithPath: "/nonexistent/shot.png") as NSURL]) == nil)

        let image = NSPasteboardItem()
        image.setData(Data([0x89, 0x50, 0x4E, 0x47]), forType: .png)
        if case .image(let data)? = payload([image]) {
            check("drop: raw image data is accepted", data.count == 4)
        } else {
            check("drop: raw image data is accepted", false)
        }
        if case .text(let text)? = payload(["hello" as NSString]) {
            check("drop: text still works", text == "hello")
        } else {
            check("drop: text still works", false)
        }
    }

    private static func requests() throws {
        let client = HubClient(baseURL: URL(string: "http://studio:8788")!)
        let cases: [(FleetAction, String)] = [
            (.wake, #"{"action":"wol"}"#),
            (.mode(.low), #"{"action":"mode","mode":"RemoteLow"}"#),
            (.mode(.high), #"{"action":"mode","mode":"RemoteHigh"}"#),
            (.mode(.normal), #"{"action":"mode","mode":"Normal"}"#),
            (.shutdown, #"{"action":"shutdown"}"#),
            (.restart, #"{"action":"restart"}"#),
            (.autoShutdown(mode: "countdown", minutes: 60), #"{"action":"auto-shutdown","mode":"countdown","minutes":60}"#),
            (.autoShutdown(mode: "idle", minutes: 30), #"{"action":"auto-shutdown","mode":"idle","minutes":30}"#),
            (.keepAwake(true), #"{"action":"keep-awake","enabled":true}"#),
            (.keepAwake(false), #"{"action":"keep-awake","enabled":false}"#),
            (.service("lumex-start"), #"{"action":"lumex-start"}"#),
            (.service("lumex-wake-start"), #"{"action":"lumex-wake-start"}"#),
        ]
        for (action, expected) in cases {
            let request = try client.actionRequest(action, machineId: "pc")
            let sent = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? NSDictionary
            let wanted = try JSONSerialization.jsonObject(with: Data(expected.utf8)) as? NSDictionary
            check("request \(expected)",
                  request.httpMethod == "POST"
                      && request.url?.absoluteString == "http://studio:8788/api/machines/pc/action"
                      && request.value(forHTTPHeaderField: "X-Fleet-Action") == "1"
                      && sent != nil && sent == wanted)
        }
        check("fleet URLs",
              client.fleetRequest(fresh: false).url?.absoluteString == "http://studio:8788/api/fleet"
                  && client.fleetRequest(fresh: true).url?.absoluteString == "http://studio:8788/api/fleet?fresh=1")
        let compactReq = client.fleetRequest(fresh: false, compact: true, ifNoneMatch: "\"abc\"")
        check("fleet compact + ETag request",
              compactReq.url?.absoluteString == "http://studio:8788/api/fleet?view=compact"
                  && compactReq.value(forHTTPHeaderField: "If-None-Match") == "\"abc\"")
        let fleetEvReq = client.fleetEventsRequest(compact: true)
        check("fleet events request",
              fleetEvReq.url?.absoluteString == "http://studio:8788/api/fleet/events?view=compact"
                  && fleetEvReq.value(forHTTPHeaderField: "Accept") == "text/event-stream")
        let dtReq = try client.dropTextRequest(text: "hello", target: "iphone", from: "Mac")
        let dtBody = try JSONSerialization.jsonObject(with: dtReq.httpBody ?? Data()) as? NSDictionary
        check("drop text request", dtReq.httpMethod == "POST"
            && dtReq.url?.absoluteString == "http://studio:8788/api/drop/text"
            && dtReq.value(forHTTPHeaderField: "X-Fleet-Action") == "1"
            && dtBody?["secret"] == nil)
        let dsReq = try client.dropTextRequest(text: "  pw  ", target: "iphone", from: "Mac", secret: true)
        let dsBody = try JSONSerialization.jsonObject(with: dsReq.httpBody ?? Data()) as? NSDictionary
        check("drop secret text request", dsReq.httpMethod == "POST"
            && dsReq.url?.absoluteString == "http://studio:8788/api/drop/secret"
            && dsReq.value(forHTTPHeaderField: "X-Fleet-Action") == "1"
            && dsBody?["secret"] as? Bool == true
            && dsBody?["text"] as? String == "  pw  "
            && dsBody?["target"] as? String == "iphone")
        let revReq = client.dropRevealRequest(id: "drp_1_aaaa")
        check("drop reveal request", revReq.httpMethod == "POST"
            && revReq.url?.absoluteString == "http://studio:8788/api/drop/drp_1_aaaa/reveal"
            && revReq.value(forHTTPHeaderField: "X-Fleet-Action") == "1")
        let ackReq = client.dropAckRequest(id: "drp_1_aaaa")
        check("drop ack request", ackReq.httpMethod == "POST"
            && ackReq.url?.absoluteString == "http://studio:8788/api/drop/drp_1_aaaa/ack"
            && ackReq.value(forHTTPHeaderField: "X-Fleet-Action") == "1")
        let dfReq = client.dropFileRequest(fileName: "shot 1.png", mimeType: "image/png", target: "pc", from: "Mac")
        check("drop file request", dfReq.httpMethod == "POST"
            && dfReq.url?.absoluteString == "http://studio:8788/api/drop/file"
            && dfReq.value(forHTTPHeaderField: "X-Drop-Target") == "pc"
            && dfReq.value(forHTTPHeaderField: "X-Drop-Name") == "shot%201.png")
        let evReq = client.dropEventsRequest()
        check("drop events request", evReq.url?.absoluteString == "http://studio:8788/api/drop/events"
            && evReq.value(forHTTPHeaderField: "Accept") == "text/event-stream")
        let layoutReq = try client.layoutRequest(
            surface: "menubar-cards",
            list: MenuBarLayout.List(options: ["picture": .string("large"), "metrics": .bool(false)])
        )
        let layoutBody = try JSONSerialization.jsonObject(with: layoutReq.httpBody ?? Data()) as? NSDictionary
        let layoutOpts = layoutBody?["options"] as? NSDictionary
        check("layout save request", layoutReq.httpMethod == "POST"
            && layoutReq.url?.absoluteString == "http://studio:8788/api/layout"
            && layoutReq.value(forHTTPHeaderField: "X-Fleet-Action") == "1"
            && layoutBody?["surface"] as? String == "menubar-cards"
            && layoutOpts?["picture"] as? String == "large"
            && layoutOpts?["metrics"] as? Bool == false)
    }

    private static func cachingAndThumbnails() throws {
        let fleet = try Fixture.load("fleet-online")
        let hubA = URL(string: "http://127.0.0.1:8788")!
        let hubB = URL(string: "http://studio:8788")!
        let tempCache = FileManager.default.temporaryDirectory
            .appending(path: "fleet-cache-test-\(UUID().uuidString).json")
        defer { SnapshotDiskCache.clear(at: tempCache) }

        let secretItem = DropItem(
            id: "drp_sec", kind: "secret", target: "mac", from: "iPhone", fromDeviceId: "iphone",
            createdAt: 1000, expiresAt: 2000, pinned: false, text: "do-not-cache", fileName: nil, mimeType: nil, size: nil
        )
        let normalItem = DropItem(
            id: "drp_txt", kind: "text", target: "all", from: "iPhone", fromDeviceId: "iphone",
            createdAt: 1000, expiresAt: 9000, pinned: false, text: "hello", fileName: nil, mimeType: nil, size: 5
        )
        let drop = DropSnapshot(
            authorized: true,
            targets: [DropTarget(id: "all", name: "All", kind: "all")],
            items: [secretItem, normalItem],
            sent: [secretItem],
            stats: DropStats(count: 2, sentCount: 1, totalBytes: 5, maxTotalBytes: nil),
            detectedDeviceId: "mac",
            webauthn: nil
        )
        SnapshotDiskCache.save(SnapshotCachePayload(hubURL: hubA.absoluteString, savedAt: Date(), fleet: fleet, drop: drop), to: tempCache)

        let rawOnDisk = try String(contentsOf: tempCache, encoding: .utf8)
        check("cache: strips secret items before writing to disk",
              !rawOnDisk.contains("do-not-cache") && !rawOnDisk.contains("drp_sec") && rawOnDisk.contains("drp_txt"))

        let loaded = SnapshotDiskCache.load(for: hubA, from: tempCache)
        check("cache: round-trips FleetSnapshot and sanitized DropSnapshot",
              loaded?.fleet == fleet && loaded?.drop?.items.map(\.id) == ["drp_txt"] && loaded?.drop?.sentItems.isEmpty == true)
        check("cache: ignores cache for a different Hub URL",
              SnapshotDiskCache.load(for: hubB, from: tempCache) == nil)

        if let iconURL = Bundle.main.url(forResource: "lumex-icon", withExtension: "png"),
           let thumb = FleetStore.makeThumbnail(for: iconURL) {
            check("thumbnail: CGImageSource downsamples to <= 96px",
                  max(thumb.size.width, thumb.size.height) <= 96 && min(thumb.size.width, thumb.size.height) > 0)
        } else {
            check("thumbnail: CGImageSource downsamples to <= 96px", false)
        }
    }

    private static func addresses() {
        let cases: [(String, String?)] = [
            ("http://127.0.0.1:8788", "http://127.0.0.1:8788"),
            (" http://studio:8788/ ", "http://studio:8788"),
            ("studio", "http://studio:8788"),
            ("studio:9000", "http://studio:9000"),
            ("https://studio.example.ts.net", "https://studio.example.ts.net"),
            ("", nil), ("ftp://studio", nil), ("http://", nil), ("not a url", nil),
        ]
        for (input, expected) in cases {
            check("address '\(input)'", HubClient.parseURL(input)?.absoluteString == expected)
        }
    }

    private static func mainWindowAndRouting() {
        check("bundle: AppIcon.icns bundled", Bundle.main.url(forResource: "AppIcon", withExtension: "icns") != nil)

        let hub = URL(string: "http://127.0.0.1:8788")!
        let glass = GlassLayout(message: [
            "viewport": 800, "animated": true,
            "pane": ["x": 220, "y": 10, "width": 570, "height": 500],
            "pill": ["x": 10, "y": 90, "width": 200, "height": 36],
        ], viewWidth: 1200)
        check("glass: page zoom scales the frames",
              glass?.pane == CGRect(x: 330, y: 15, width: 855, height: 750)
                  && glass?.pill == CGRect(x: 15, y: 135, width: 300, height: 54) && glass?.animated == true)
        check("glass: bad frames are ignored",
              GlassLayout(message: ["viewport": 0], viewWidth: 1200) == nil
                  && GlassLayout(message: ["viewport": 800, "pane": ["x": 1], "pill": NSNull()], viewWidth: 1200)
                      .map { $0.pane == nil && $0.pill == nil } == true)
        if #available(macOS 26.0, *), let glass {
            let underlay = GlassUnderlay(frame: NSRect(x: 0, y: 0, width: 1200, height: 800))
            underlay.apply(glass)
            check("glass: shows native glass when window is active",
                  underlay.debugLayerVisibility == (true, false, true, false))
            underlay.setWindowActive(false)
            check("glass: swaps to dark fallback when window is unfocused",
                  underlay.debugLayerVisibility == (false, true, false, true))
            underlay.setWindowActive(true)
            check("glass: restores native glass when window regains focus",
                  underlay.debugLayerVisibility == (true, false, true, false))
            underlay.reset()
            check("glass: reset hides both glass and fallback layers",
                  underlay.debugLayerVisibility == (false, false, false, false))
        }
        check("route: overview", MainWindowPolicy.targetURL(base: hub, route: "/").absoluteString == "http://127.0.0.1:8788")
        check("route: drop", MainWindowPolicy.targetURL(base: hub, route: "/drop").absoluteString == "http://127.0.0.1:8788#/drop")
        check("route: machine", MainWindowPolicy.targetURL(base: hub, route: "machine/pc").absoluteString == "http://127.0.0.1:8788#/machine/pc")

        check("link: same origin allowed",
              MainWindowPolicy.classify(url: URL(string: "http://127.0.0.1:8788/#/drop")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .allow)
        check("link: target=_blank opens externally",
              MainWindowPolicy.classify(url: URL(string: "https://media.example.com")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: true) == .openExternal)
        check("link: external domain opens externally",
              MainWindowPolicy.classify(url: URL(string: "https://example.com")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .openExternal)
        check("link: same-origin download downloads",
              MainWindowPolicy.classify(url: URL(string: "http://127.0.0.1:8788/api/drop/1/file")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false, shouldPerformDownload: true) == .download)
        let rex = "rex://session/session:01a2b40d-33e4-7249-b439-83fe27fc9b94"
        check("link: Rex session opens the Rex app",
              MainWindowPolicy.classify(url: URL(string: rex)!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .openExternal)
        check("link: other Rex links and frames cancelled",
              MainWindowPolicy.classify(url: URL(string: "rex://pair?a=x")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .cancel
                  && MainWindowPolicy.classify(url: URL(string: rex)!, hubURL: hub, isMainFrame: false, targetFrameIsNil: false) == .cancel)
        let rdp = "rdp://full%20address=s%3Apc.example.ts.net%3A3389"
        check("link: Hub's Windows App link opens the app",
              URL(string: rdp).map { MainWindowPolicy.classify(url: $0, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) } == .openExternal)
        check("link: other rdp links and frames cancelled",
              RemoteLink.parse(rdp + "&drivestoredirect=s%3A*") == nil
                  && MainWindowPolicy.classify(url: URL(string: "rdp://example.com")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .cancel
                  && MainWindowPolicy.classify(url: URL(string: rdp)!, hubURL: hub, isMainFrame: false, targetFrameIsNil: false) == .cancel)
        let screens = (try? JSONDecoder().decode(FleetSnapshot.self, from: Data(#"{"machines":[{"id":"pc","remote":{"url":"https://pc.example.ts.net:7443"}},{"id":"mac"},{"id":"bad","remote":{"url":"http://bad.example"}}]}"#.utf8)))?.machines ?? []
        check("screen: only the Hub's own addresses open in the window",
              MainWindowPolicy.screenMachine(for: URL(string: "https://pc.example.ts.net:7443/")!, in: screens)?.id == "pc"
                  && MainWindowPolicy.screenMachine(for: URL(string: "https://pc.example.ts.net:7443/api/status")!, in: screens) == nil
                  && MainWindowPolicy.screenMachine(for: URL(string: "https://pc.example.ts.net")!, in: screens) == nil
                  && MainWindowPolicy.screenMachine(for: URL(string: "http://bad.example")!, in: screens) == nil)
        let draft = "t3code://new?repo=owner%2Froot&prompt=About%20Windows%20PC%3A%20"
        check("link: Hub's T3 Code draft opens the app",
              MainWindowPolicy.classify(url: URL(string: draft)!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .openExternal)
        check("link: other T3 Code links and frames cancelled",
              T3Link.parse(draft + "&model=x") == nil
                  && MainWindowPolicy.classify(url: URL(string: "t3code://pair?pairingUrl=x")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .cancel
                  && MainWindowPolicy.classify(url: URL(string: draft)!, hubURL: hub, isMainFrame: false, targetFrameIsNil: false) == .cancel)
        check("link: bare Bitwarden link opens the app",
              MainWindowPolicy.classify(url: URL(string: "bitwarden://")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .openExternal)
        check("link: other Bitwarden links and frames cancelled",
              MainWindowPolicy.classify(url: URL(string: "bitwarden://sso-callback?code=x")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .cancel
                  && MainWindowPolicy.classify(url: URL(string: "bitwarden://")!, hubURL: hub, isMainFrame: false, targetFrameIsNil: false) == .cancel)
        check("link: file:// cancelled",
              MainWindowPolicy.classify(url: URL(string: "file:///etc/passwd")!, hubURL: hub, isMainFrame: true, targetFrameIsNil: false) == .cancel)

        check("url scheme: fleet:// opens window", AppURLRouter.parse(URL(string: "fleet://")!) == .window(route: "/"))
        check("url scheme: fleet://drop opens Drop in window", AppURLRouter.parse(URL(string: "fleet://drop")!) == .window(route: "/drop"))
        check("url scheme: fleet://machine/pc opens PC in window", AppURLRouter.parse(URL(string: "fleet://machine/pc")!) == .window(route: "/machine/pc"))
        check("url scheme: fleet://popover/drop opens Drop popover", AppURLRouter.parse(URL(string: "fleet://popover/drop")!) == .popover(tab: .drop, pinned: true))
        check("url scheme: fleetbar://drop stays compatible", AppURLRouter.parse(URL(string: "fleetbar://drop")!) == .popover(tab: .drop, pinned: true))

        let win = FleetWindow(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 120),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        check("window: accepts key by default", win.canBecomeKey)
        win.suppressActivationRaise = true
        win.orderFront(nil)
        check("window: refuses main/key/front while popover activates",
              !win.canBecomeMain && !win.canBecomeKey && !win.isVisible)
        win.suppressActivationRaise = false
        check("window: accepts key again once cleared", win.canBecomeKey)
    }

    private static func screenWebKitTuning() {
        let config = WKWebViewConfiguration()
        ScreenWebKitTuning.apply(to: config)
        check("screen: disables AirPlay for media playback", !config.allowsAirPlayForMediaPlayback)
        check("screen: disables PreferPageRenderingUpdatesNear60FPSEnabled",
              ScreenWebKitTuning.isFeatureEnabled(ScreenWebKitTuning.prefer60FPSKey, on: config.preferences) == false)
        check("screen: disables LowPowerVideoAudioBufferSizeEnabled",
              ScreenWebKitTuning.isFeatureEnabled(ScreenWebKitTuning.lowPowerAudioBufferKey, on: config.preferences) == false)
        check("screen: nonexistent WebKit feature key fails cleanly",
              ScreenWebKitTuning.isFeatureEnabled("NonExistentFleetFeatureKey", on: config.preferences) == nil
                  && !ScreenWebKitTuning.setFeature("NonExistentFleetFeatureKey", enabled: false, on: config.preferences))
        let base = URL(string: "https://pc.example.ts.net:7443")!
        check("screen: codec query builds expected URLs",
              ScreenCodec.auto.url(for: base) == base
                  && ScreenCodec.h264.url(for: base).absoluteString == "https://pc.example.ts.net:7443?codec=h264"
                  && ScreenCodec.h265.url(for: base).absoluteString == "https://pc.example.ts.net:7443?codec=h265"
                  && MainWindowPolicy.isSameOrigin(ScreenCodec.h264.url(for: base), as: base))
        check("screen: connecting screen's files are bundled", ScreenConnect.script(machine: "PC") != nil)
        check("unlock: the typing script is bundled and has no exports left", ScreenPage.unlockScript.map { $0.contains("function typePin") && !$0.contains("export ") } == true)
        check("unlock: a PIN is read without its line break", ScreenUnlock.parsePIN(Data("1234\n".utf8)) == "1234")
        check("unlock: a PIN that can't be typed is refused", ["", "123\n", "pässword\n", "12\t34\n"].allSatisfy { ScreenUnlock.parsePIN(Data($0.utf8)) == nil })
        let holdRequest = HubClient(baseURL: HubClient.defaultURL).lockRequest(machineId: "pc", hold: true)
        check("unlock: the hold is a guarded POST", holdRequest.httpMethod == "POST" && holdRequest.url?.path == "/api/machines/pc/hold" && holdRequest.value(forHTTPHeaderField: "X-Fleet-Action") == "1")
        let visible = NSRect(x: 0, y: 0, width: 1440, height: 870)
        let wide = CGSize(width: 3840, height: 2160)
        check("screen: window takes the picture's shape and stays on screen",
              ScreenWindowController.frame(NSRect(x: 10, y: 20, width: 1200, height: 800), fitting: wide, within: visible)
                  == NSRect(x: 10, y: 145, width: 1200, height: 675)
                  && ScreenWindowController.frame(visible, fitting: CGSize(width: 1000, height: 1000), within: visible)
                  == NSRect(x: 0, y: 0, width: 870, height: 870))
    }

    /// Uses a window that is never shown.
    private static func screenTitleBar() async {
        let rect = NSRect(x: 0, y: 0, width: 1000, height: 600)
        let window = ScreenNSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        let content = ScreenContentView(frame: rect)
        window.contentView = content
        let bar = ScreenTitleBar(window: window, content: content)
        let onBar = NSPoint(x: 500, y: 590)
        check("screen: title bar moves the window, but its buttons and the picture don't",
              bar.canDrag(from: onBar) && !bar.canDrag(from: NSPoint(x: 20, y: 590)) && !bar.canDrag(from: NSPoint(x: 500, y: 300)))
        bar.staysVisible = false
        check("screen: hidden title bar leaves clicks to the machine", !bar.isVisible && !bar.canDrag(from: onBar))
        bar.pointerMoved(to: NSPoint(x: 500, y: 596), in: rect.size)
        try? await Task.sleep(for: .milliseconds(600))
        check("screen: resting anywhere at the top edge brings the title bar back", bar.isVisible && bar.canDrag(from: onBar))
    }

    /// Runs the screen's scripts in a page that is never shown, and leaves the clipboard alone.
    private static func screenShortcuts() async {
        func page(tuned: Bool, stored: String? = nil) async -> WKWebView {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            if tuned { ScreenWebKitTuning.apply(to: config) }
            if let stored {
                config.userContentController.addUserScript(WKUserScript(
                    source: "localStorage.setItem('tailremote.swapCtrlCmd', '\(stored)')",
                    injectionTime: .atDocumentStart, forMainFrameOnly: true
                ))
            }
            config.userContentController.addUserScript(ScreenPage.commandIsCtrl)
            let web = WKWebView(frame: .zero, configuration: config)
            // The page tries this itself, since WebKit counts a script run by the app as a click.
            // The item never gets its text, so nothing is written: a refusal comes at once, and an allowed write waits.
            web.loadHTMLString("""
            <script>
            Promise.race([
              navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Promise(() => {}) })]).then(() => 'written', () => 'refused'),
              new Promise((resolve) => setTimeout(resolve, 500, 'allowed')),
            ]).then((result) => { document.title = result; });
            </script>
            """, baseURL: URL(string: "https://pc.example.ts.net:7443/"))
            for _ in 0..<100 where web.isLoading { try? await Task.sleep(for: .milliseconds(50)) }
            return web
        }
        func clipboard(_ web: WKWebView) async -> String? {
            for _ in 0..<40 {
                if let title = web.title, !title.isEmpty { return title }
                try? await Task.sleep(for: .milliseconds(50))
            }
            return nil
        }
        let tuned = await page(tuned: true)
        let first = await ScreenPage.state(of: tuned)?.commandIsCtrl
        check("screen: ⌘ is Ctrl on a PC from the start", first == true)
        let turnedOff = await page(tuned: false, stored: "0")
        let kept = await ScreenPage.state(of: turnedOff)?.commandIsCtrl
        check("screen: ⌘ as Ctrl stays off once turned off", kept == false)
        let allowed = await clipboard(tuned), plain = await clipboard(turnedOff)
        check("screen: the machine's copied text may reach the clipboard", allowed == "allowed" && plain == "refused")
        if allowed != "allowed" || plain != "refused" { print("     tuned: \(allowed ?? "-"), plain: \(plain ?? "-")") }
    }

    private static func artworkRasterization() async {
        let sampleSVG = Data(##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="24" fill="#5a8cff"/></svg>"##.utf8)
        let decoded = await MachineArtworkCache.decodeArtwork(data: sampleSVG, contentType: "image/svg+xml")
        check("artwork: SVG rasterizes to PNG",
              decoded != nil && (decoded?.pngData.prefix(8) == Data([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    }

    private static func live(_ hub: URL) async throws {
        do {
            let fleet = try await HubClient(baseURL: hub).fetchFleet()
            let store = FleetStore(defaults: nil)
            store.apply(.success(fleet))
            check("live \(hub.absoluteString): \(store.title)", !fleet.machines.isEmpty)
            for m in fleet.machines {
                print("     \(m.displayName): online=\(m.isOnline), CPU \(m.cpuText), GPU \(m.gpuText), RAM \(m.ramText)")
                if let artURL = MachineArtworkCache.resolveURL(path: m.artworkUrl, relativeTo: hub) {
                    let (data, resp) = try await URLSession.shared.data(from: artURL)
                    let ct = (resp as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
                    let decoded = await MachineArtworkCache.decodeArtwork(data: data, contentType: ct)
                    check("live artwork \(m.id) (\(ct))", decoded != nil)
                }
            }
            for s in fleet.services { print("     \(s.displayName) [\(s.icon ?? "-")]: \(s.statusText ?? "")") }
        } catch let error as HubError {
            check("live \(hub.absoluteString): \(error.message)", false)
        }
    }
}

/// `Fleet --render <folder>`: draws the popover and main-window offline state to PNGs from the
/// fixtures, in a window that is never shown, so layout can be checked headlessly.
@MainActor
enum Render {
    static func run(folder: String) -> Bool {
        NSApplication.shared.setActivationPolicy(.prohibited)
        do {
            let on = try Fixture.load("fleet-online"), off = try Fixture.load("fleet-pc-offline")
            var streaming = on
            streaming.services[0].statusText = "Streaming"
            var results = [draw("online", folder) { $0.apply(.success(on)) }]
            results.append(draw("menu-bar-arranged", folder) {
                var arranged = on
                arranged.machines[0].diskFreeGb = 10
                arranged.menuBar = MenuBarLayout(sections: .init(order: ["services", "machines"]), machines: .init(hidden: [on.machines[0].id]))
                $0.apply(.success(arranged))
            })
            results.append(draw("menu-bar-hidden", folder) {
                var hidden = on
                hidden.menuBar = MenuBarLayout(sections: .init(hidden: ["machines", "services", "network"]))
                $0.apply(.success(hidden))
            })
            results.append(draw("switching-closing", folder) {
                $0.apply(.success(on))
                $0.markForTesting(modeSwitching: "pc", to: .high, at: Date())
                $0.markForTesting(serviceTransition: "pc:lumex-browser", kind: "closing", at: Date())
            })
            results.append(draw("confirm-service", folder) {
                $0.apply(.success(streaming))
                $0.confirming = .service(id: "pc:lumex-browser")
            })
            results.append(draw("settings-overlay", folder, settings: true) {
                $0.apply(.success(on))
            })
            results.append(draw("customize-panel", folder, customize: true) {
                $0.apply(.success(on))
            })
            results.append(draw("large-logos", folder) {
                var large = on
                large.menuBar = MenuBarLayout(cards: .init(options: ["picture": .string("large")]))
                $0.apply(.success(large))
            })
            results.append(draw("timer-active", folder) {
                var withTimer = on
                withTimer.machines[1].autoShutdown = Machine.AutoShutdown(mode: "countdown", minutes: 60, remainingSec: 3480, pausedReason: nil)
                $0.apply(.success(withTimer))
            })
            results.append(draw("pc-offline", folder) { $0.apply(.success(off)) })
            results.append(draw("waking", folder) {
                $0.markForTesting(waking: "pc", at: Date())
                $0.apply(.success(off))
            })
            results.append(draw("drop-panel", folder) {
                $0.apply(.success(on))
                $0.activeTab = .drop
                let nowMs = Date().timeIntervalSince1970 * 1000
                $0.applyDropForTesting(DropSnapshot(
                    authorized: true,
                    targets: [
                        DropTarget(id: "all", name: "All", kind: "all"),
                        DropTarget(id: "iphone", name: "iPhone", kind: "phone"),
                        DropTarget(id: "mac", name: "MacBook Air", kind: "mac"),
                        DropTarget(id: "studio", name: "Studio Mac", kind: "mac"),
                        DropTarget(id: "pc", name: "Windows PC", kind: "pc"),
                    ],
                    items: [
                        DropItem(id: "drp_1_aaaa", kind: "image", target: "mac", from: "iPhone", createdAt: nowMs, expiresAt: nowMs + 86_400_000, pinned: false, text: nil, fileName: "screenshot.png", mimeType: "image/png", size: 412_000),
                        DropItem(id: "drp_2_bbbb", kind: "link", target: "all", from: "Windows PC", createdAt: nowMs, expiresAt: nil, pinned: true, text: "https://media.example.com", fileName: nil, mimeType: nil, size: 31),
                    ],
                    sent: [
                        DropItem(id: "drp_3_cccc", kind: "text", target: "iphone", from: "MacBook Air", fromDeviceId: "mac", createdAt: nowMs - 120_000, expiresAt: nowMs + 86_400_000, pinned: false, text: "hejsan svejsan", fileName: nil, mimeType: nil, size: 14),
                    ],
                    stats: DropStats(count: 2, sentCount: 1, totalBytes: 412_045, maxTotalBytes: nil),
                    detectedDeviceId: "mac"
                ))
            })
            results.append(draw("drop-staged", folder) {
                $0.apply(.success(on))
                $0.isPinnedOpen = true
                $0.applyDropForTesting(DropSnapshot(
                    targets: [
                        DropTarget(id: "all", name: "All", kind: "all"),
                        DropTarget(id: "iphone", name: "iPhone", kind: "phone"),
                        DropTarget(id: "mac", name: "MacBook Air", kind: "mac"),
                        DropTarget(id: "studio", name: "Studio Mac", kind: "mac"),
                        DropTarget(id: "pc", name: "Windows PC", kind: "pc"),
                    ],
                    items: [],
                    stats: DropStats(count: 0, totalBytes: 0, maxTotalBytes: nil),
                    detectedDeviceId: "mac"
                ))
                $0.selectedDropTarget = "iphone"
                $0.stageDrop(text: "https://media.example.com/watch/demo")
            })
            results.append(draw("drop-staged-files", folder) {
                $0.apply(.success(on))
                $0.isPinnedOpen = true
                $0.applyDropForTesting(DropSnapshot(
                    targets: [
                        DropTarget(id: "all", name: "All", kind: "all"),
                        DropTarget(id: "iphone", name: "iPhone", kind: "phone"),
                        DropTarget(id: "mac", name: "MacBook Air", kind: "mac"),
                        DropTarget(id: "studio", name: "Studio Mac", kind: "mac"),
                        DropTarget(id: "pc", name: "Windows PC", kind: "pc"),
                    ],
                    items: [],
                    stats: DropStats(count: 0, totalBytes: 0, maxTotalBytes: nil),
                    detectedDeviceId: "mac"
                ))
                $0.selectedDropTarget = "pc"
                if let iconURL = Bundle.main.url(forResource: "lumex-icon", withExtension: "png") {
                    $0.stageDrop(files: [iconURL])
                }
            })
            results.append(draw("drop-secret", folder) {
                $0.apply(.success(on))
                $0.isPinnedOpen = true
                let nowMs = Date().timeIntervalSince1970 * 1000
                $0.applyDropForTesting(DropSnapshot(
                    authorized: true,
                    targets: [
                        DropTarget(id: "all", name: "All", kind: "all"),
                        DropTarget(id: "iphone", name: "iPhone", kind: "phone"),
                        DropTarget(id: "mac", name: "MacBook Air", kind: "mac"),
                        DropTarget(id: "pc", name: "Windows PC", kind: "pc"),
                    ],
                    items: [
                        DropItem(id: "drp_9_sec1", kind: "secret", target: "mac", from: "iPhone", fromDeviceId: "iphone", createdAt: nowMs, expiresAt: nowMs + 600_000, pinned: false, text: nil, fileName: nil, mimeType: nil, size: nil),
                    ],
                    sent: [
                        DropItem(id: "drp_9_sec2", kind: "secret", target: "pc", from: "MacBook Air", fromDeviceId: "mac", createdAt: nowMs - 60_000, expiresAt: nowMs + 540_000, pinned: false, text: nil, fileName: nil, mimeType: nil, size: nil),
                    ],
                    stats: DropStats(count: 1, sentCount: 1, totalBytes: 0, maxTotalBytes: nil),
                    detectedDeviceId: "mac"
                ))
                $0.selectedDropTarget = "all"
                $0.stageDrop(text: "super-secret-value")
                $0.stagedSecret = true
            })
            results.append(drawOfflineWindow("window-offline", folder))
            return results.allSatisfy { $0 }
        } catch {
            print("\(error)")
            return false
        }
    }

    private static func draw(
        _ name: String, _ folder: String, settings: Bool = false, customize: Bool = false, setUp: (FleetStore) -> Void
    ) -> Bool {
        let store = FleetStore(defaults: nil)
        setUp(store)
        let view = NSHostingView(rootView: PopoverView(store: store, showsSettings: settings, showsCustomize: customize)
            // Native glass is drawn by the window server and never reaches these PNGs, so stand in a dark one.
            .background(Color(white: 0.16)))
        let window = NSWindow(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = view
        window.setContentSize(view.fittingSize)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        view.layoutSubtreeIfNeeded()
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return false }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let file = URL(filePath: folder).appending(path: "\(name).png")
        guard (try? bitmap.representation(using: .png, properties: [:])?.write(to: file)) != nil else { return false }
        print("\(file.path) \(Int(view.bounds.width))x\(Int(view.bounds.height))")
        return true
    }

    private static func drawOfflineWindow(_ name: String, _ folder: String) -> Bool {
        let store = FleetStore(defaults: nil)
        let view = NSHostingView(rootView: MainWindowOfflineView(
            store: store,
            message: "Could not connect to the server.",
            onRetry: {},
            onOpenBrowser: {}
        ))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 600),
            styleMask: .borderless,
            backing: .buffered,
            defer: false
        )
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = view
        window.setContentSize(NSSize(width: 900, height: 600))
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        view.layoutSubtreeIfNeeded()
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return false }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let file = URL(filePath: folder).appending(path: "\(name).png")
        guard (try? bitmap.representation(using: .png, properties: [:])?.write(to: file)) != nil else { return false }
        print("\(file.path) \(Int(view.bounds.width))x\(Int(view.bounds.height))")
        return true
    }
}

private final class PromiseStub: NSObject, NSFilePromiseProviderDelegate {
    @MainActor static let shared = PromiseStub()
    func filePromiseProvider(_ provider: NSFilePromiseProvider, fileNameForType fileType: String) -> String { "shot.png" }
    func filePromiseProvider(_ provider: NSFilePromiseProvider, writePromiseTo url: URL) async throws {}
}
