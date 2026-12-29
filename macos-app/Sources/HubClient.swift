import Foundation

/// Everything Fleet can ask the Hub to do to a machine.
enum FleetAction: Equatable, Sendable {
    case wake
    case mode(EnergyMode)
    case shutdown
    case restart
    case autoShutdown(mode: String, minutes: Int?)
    case keepAwake(Bool)
    case openTerminal
    /// A start or stop action the Hub named in `fleetServices`.
    case service(String)

    struct Body: Codable, Equatable {
        var action: String
        var mode: String?
        var minutes: Int?
        var enabled: Bool?
    }

    var body: Body {
        switch self {
        case .wake: Body(action: "wol")
        case .mode(let mode): Body(action: "mode", mode: mode.rawValue)
        case .shutdown: Body(action: "shutdown")
        case .restart: Body(action: "restart")
        case .autoShutdown(let mode, let minutes): Body(action: "auto-shutdown", mode: mode, minutes: minutes)
        case .keepAwake(let enabled): Body(action: "keep-awake", enabled: enabled)
        case .openTerminal: Body(action: "terminal-open")
        case .service(let name): Body(action: name)
        }
    }
}

struct HubError: Error, Equatable {
    var message: String
    var code: String? = nil
}

enum FetchResult<T: Sendable>: Sendable {
    case updated(T, etag: String?)
    case notModified
}

struct HubClient: Sendable {
    static let defaultURL = URL(string: "http://127.0.0.1:8788")!

    let baseURL: URL

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    private static let sseSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 90
        config.timeoutIntervalForResource = 0
        return URLSession(configuration: config)
    }()

    /// Accepts what people type: `m1pro` and `m1pro:8788` become `http://m1pro:8788`.
    static func parseURL(_ input: String) -> URL? {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasScheme = text.contains("://")
        guard !text.isEmpty,
              var parts = URLComponents(string: hasScheme ? text : "http://\(text)"),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil
        else { return nil }
        if !hasScheme, parts.port == nil { parts.port = 8788 }
        while parts.path.hasSuffix("/") { parts.path.removeLast() }
        return parts.url
    }

    func fleetRequest(fresh: Bool, compact: Bool = false, ifNoneMatch: String? = nil) -> URLRequest {
        var url = baseURL.appending(path: "api/fleet")
        var query: [URLQueryItem] = []
        if compact { query.append(URLQueryItem(name: "view", value: "compact")) }
        if fresh { query.append(URLQueryItem(name: "fresh", value: "1")) }
        if !query.isEmpty { url.append(queryItems: query) }
        var req = URLRequest(url: url, timeoutInterval: 8)
        if let ifNoneMatch, !ifNoneMatch.isEmpty {
            req.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match")
        }
        return req
    }

    func fleetEventsRequest(compact: Bool = true) -> URLRequest {
        var url = baseURL.appending(path: "api/fleet/events")
        if compact { url.append(queryItems: [URLQueryItem(name: "view", value: "compact")]) }
        var req = URLRequest(url: url, timeoutInterval: 90)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        return req
    }

    func actionRequest(_ action: FleetAction, machineId: String) throws -> URLRequest {
        // The Hub waits up to 32 s for the PC on a mode change, so outlast it.
        var request = URLRequest(
            url: baseURL.appending(path: "api/machines").appending(component: machineId).appending(component: "action"),
            timeoutInterval: 40
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        request.httpBody = try JSONEncoder().encode(action.body)
        return request
    }

    func fetchFleet(fresh: Bool = false) async throws -> FleetSnapshot {
        let data = try await send(fleetRequest(fresh: fresh))
        do {
            return try JSONDecoder().decode(FleetSnapshot.self, from: data)
        } catch {
            throw HubError(message: "This address answered, but not with fleet data.")
        }
    }

    func fetchFleetConditional(
        fresh: Bool = false,
        compact: Bool = true,
        ifNoneMatch: String? = nil
    ) async throws -> FetchResult<FleetSnapshot> {
        let request = fleetRequest(fresh: fresh, compact: compact, ifNoneMatch: ifNoneMatch)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await Self.session.data(for: request)
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch let error as URLError where error.code == .timedOut {
            throw HubError(message: "The Hub didn't answer in time.")
        } catch let error as URLError {
            throw HubError(message: error.localizedDescription)
        }
        let http = response as? HTTPURLResponse
        if http?.statusCode == 304 {
            return .notModified
        }
        try checkStatus(response: response, data: data)
        let etag = http?.value(forHTTPHeaderField: "ETag")
        do {
            let snap = try JSONDecoder().decode(FleetSnapshot.self, from: data)
            return .updated(snap, etag: etag)
        } catch {
            throw HubError(message: "This address answered, but not with fleet data.")
        }
    }

    func observeFleetEvents(
        compact: Bool = true,
        onConnected: (@Sendable () async -> Void)? = nil,
        onPing: (@Sendable () async -> Void)? = nil,
        onSnapshot: @escaping @Sendable (FleetSnapshot, String?) async -> Void
    ) async throws {
        let (bytes, response) = try await Self.sseSession.bytes(for: fleetEventsRequest(compact: compact))
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw HubError(
                message: "Fleet events returned HTTP \(status).",
                code: status == 404 ? "NOT_FOUND" : nil
            )
        }
        await onConnected?()
        var currentEvent = ""
        var currentId: String? = nil
        let decoder = JSONDecoder()
        for try await line in bytes.lines {
            if Task.isCancelled { return }
            if line.isEmpty {
                currentEvent = ""
                currentId = nil
                continue
            }
            if line.hasPrefix(":") {
                await onPing?()
                continue
            }
            if line.hasPrefix("event:") {
                currentEvent = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("id:") {
                let rawId = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                currentId = rawId.isEmpty ? nil : rawId
            } else if line.hasPrefix("data:") {
                if currentEvent.isEmpty || currentEvent == "fleet" {
                    let raw = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
                    if let data = raw.data(using: .utf8),
                       let snap = try? decoder.decode(FleetSnapshot.self, from: data) {
                        await onSnapshot(snap, currentId)
                    }
                }
                currentEvent = ""
                currentId = nil
            }
        }
    }

    func perform(_ action: FleetAction, machineId: String) async throws {
        _ = try await send(actionRequest(action, machineId: machineId))
    }

    struct LockState: Decodable, Equatable, Sendable {
        var locked: Bool
        /// Whether the PC locks itself again once nobody renews the hold.
        var held: Bool
    }

    func lockRequest(machineId: String, hold: Bool) -> URLRequest {
        var request = URLRequest(
            url: baseURL.appending(path: "api/machines").appending(component: machineId).appending(component: hold ? "hold" : "lock"),
            timeoutInterval: 8
        )
        if hold {
            request.httpMethod = "POST"
            request.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        }
        return request
    }

    func lockState(machineId: String) async throws -> LockState {
        try JSONDecoder().decode(LockState.self, from: await send(lockRequest(machineId: machineId, hold: false)))
    }

    func holdUnlocked(machineId: String) async throws {
        _ = try await send(lockRequest(machineId: machineId, hold: true))
    }

    func layoutRequest(surface: String, list: MenuBarLayout.List) throws -> URLRequest {
        struct Payload: Encodable {
            var surface: String
            var order: [String]
            var hidden: [String]
            var options: [String: LayoutOptionValue]
        }
        var request = URLRequest(url: baseURL.appending(path: "api/layout"), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        request.httpBody = try JSONEncoder().encode(
            Payload(surface: surface, order: list.order, hidden: list.hidden, options: list.options)
        )
        return request
    }

    func saveLayout(surface: String, list: MenuBarLayout.List) async throws {
        _ = try await send(layoutRequest(surface: surface, list: list))
    }

    func serviceParentRequest(id: String, parentId: String?) throws -> URLRequest {
        struct Payload: Encodable {
            var id: String
            var parentId: String?
            enum CodingKeys: String, CodingKey { case id, parentId }
            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(id, forKey: .id)
                try c.encode(parentId, forKey: .parentId)
            }
        }
        var request = URLRequest(url: baseURL.appending(path: "api/service-parent"), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        request.httpBody = try JSONEncoder().encode(Payload(id: id, parentId: parentId))
        return request
    }

    func saveServiceParent(id: String, parentId: String?) async throws {
        _ = try await send(serviceParentRequest(id: id, parentId: parentId))
    }

    /// Finds or creates the machine's Fleet session and returns its Rex link.
    func openTerminal(machineId: String) async throws -> URL {
        struct Reply: Decodable { var url: String }
        let data = try await send(actionRequest(.openTerminal, machineId: machineId))
        guard let reply = try? JSONDecoder().decode(Reply.self, from: data), let url = RexLink.parse(reply.url) else {
            throw HubError(message: "The Hub returned an unknown terminal link.")
        }
        return url
    }

    // MARK: Drop API

    func dropListRequest() -> URLRequest {
        URLRequest(url: baseURL.appending(path: "api/drop"), timeoutInterval: 8)
    }

    func dropEventsRequest() -> URLRequest {
        var req = URLRequest(url: baseURL.appending(path: "api/drop/events"), timeoutInterval: 90)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        return req
    }

    func observeDropEvents(
        onConnected: (@Sendable () async -> Void)? = nil,
        onSnapshot: @escaping @Sendable (DropSnapshot) async -> Void
    ) async throws {
        let (bytes, response) = try await Self.sseSession.bytes(for: dropEventsRequest())
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw HubError(message: "Drop events returned HTTP \(status).")
        }
        await onConnected?()
        var currentEvent = ""
        let decoder = JSONDecoder()
        for try await line in bytes.lines {
            if Task.isCancelled { return }
            if line.isEmpty {
                currentEvent = ""
                continue
            }
            if line.hasPrefix(":") { continue }
            if line.hasPrefix("event:") {
                currentEvent = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            } else if line.hasPrefix("data:") {
                if currentEvent.isEmpty || currentEvent == "drop" {
                    let raw = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
                    if let data = raw.data(using: .utf8),
                       let snap = try? decoder.decode(DropSnapshot.self, from: data) {
                        await onSnapshot(snap)
                    }
                }
                currentEvent = ""
            }
        }
    }

    func dropTextRequest(text: String, target: String, from: String, secret: Bool = false) throws -> URLRequest {
        struct Payload: Encodable { var text: String; var target: String; var from: String; var secret: Bool? }
        // An older Hub answers 404 here instead of storing the secret as a normal item.
        var req = URLRequest(url: baseURL.appending(path: secret ? "api/drop/secret" : "api/drop/text"), timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        req.httpBody = try JSONEncoder().encode(Payload(text: text, target: target, from: from, secret: secret ? true : nil))
        return req
    }

    func dropRevealRequest(id: String) -> URLRequest {
        var req = URLRequest(
            url: baseURL.appending(path: "api/drop").appending(component: id).appending(component: "reveal"),
            timeoutInterval: 10
        )
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        req.httpBody = Data("{}".utf8)
        return req
    }

    func dropAckRequest(id: String) -> URLRequest {
        var req = URLRequest(
            url: baseURL.appending(path: "api/drop").appending(component: id).appending(component: "ack"),
            timeoutInterval: 10
        )
        req.httpMethod = "POST"
        req.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        return req
    }

    func dropFileRequest(fileName: String, mimeType: String, target: String, from: String) -> URLRequest {
        var req = URLRequest(url: baseURL.appending(path: "api/drop/file"), timeoutInterval: 300)
        req.httpMethod = "POST"
        req.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        req.setValue(fileName.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? "file.bin", forHTTPHeaderField: "X-Drop-Name")
        req.setValue(target, forHTTPHeaderField: "X-Drop-Target")
        req.setValue(from.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? "Mac", forHTTPHeaderField: "X-Drop-From")
        req.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        return req
    }

    func dropFileURL(id: String, inline: Bool = false) -> URL {
        var url = baseURL.appending(path: "api/drop").appending(component: id).appending(component: "file")
        if inline { url.append(queryItems: [URLQueryItem(name: "inline", value: "1")]) }
        return url
    }

    func fetchDrop() async throws -> DropSnapshot {
        let data = try await send(dropListRequest())
        do {
            return try JSONDecoder().decode(DropSnapshot.self, from: data)
        } catch {
            throw HubError(message: "Invalid Drop response from Hub.")
        }
    }

    func uploadDropText(_ text: String, target: String, from: String = "Mac", secret: Bool = false) async throws {
        _ = try await send(dropTextRequest(text: text, target: target, from: from, secret: secret))
    }

    func revealDropSecret(id: String) async throws -> DropSecretReveal {
        let data = try await send(dropRevealRequest(id: id))
        do {
            return try JSONDecoder().decode(DropSecretReveal.self, from: data)
        } catch {
            throw HubError(message: "Invalid secret response from Hub.")
        }
    }

    func ackDropSecret(id: String) async throws {
        _ = try await send(dropAckRequest(id: id))
    }

    func uploadDropFile(url: URL, target: String, from: String = "Mac") async throws {
        let req = dropFileRequest(fileName: url.lastPathComponent, mimeType: "application/octet-stream", target: target, from: from)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await Self.session.upload(for: req, fromFile: url)
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch let error as URLError {
            throw HubError(message: error.localizedDescription)
        }
        try checkStatus(response: response, data: data)
    }

    func uploadDropData(_ body: Data, fileName: String, mimeType: String, target: String, from: String = "Mac") async throws {
        var req = dropFileRequest(fileName: fileName, mimeType: mimeType, target: target, from: from)
        req.httpBody = body
        _ = try await send(req)
    }

    func extendDrop(id: String, hours: Int? = nil, pinned: Bool? = nil) async throws {
        struct Payload: Encodable { var hours: Int?; var pinned: Bool? }
        var req = URLRequest(
            url: baseURL.appending(path: "api/drop").appending(component: id).appending(component: "extend"),
            timeoutInterval: 10
        )
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        req.httpBody = try JSONEncoder().encode(Payload(hours: hours, pinned: pinned))
        _ = try await send(req)
    }

    func deleteDrop(id: String) async throws {
        var req = URLRequest(
            url: baseURL.appending(path: "api/drop").appending(component: id),
            timeoutInterval: 10
        )
        req.httpMethod = "DELETE"
        req.setValue("1", forHTTPHeaderField: "X-Fleet-Action")
        _ = try await send(req)
    }

    private func checkStatus(response: URLResponse, data: Data) throws {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            struct Failure: Decodable { var error: String?; var code: String? }
            let failure = try? JSONDecoder().decode(Failure.self, from: data)
            throw HubError(message: failure?.error ?? "The Hub returned HTTP \(status).", code: failure?.code)
        }
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await Self.session.data(for: request)
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch let error as URLError where error.code == .timedOut {
            throw HubError(message: "The Hub didn't answer in time.")
        } catch let error as URLError {
            throw HubError(message: error.localizedDescription)
        }
        try checkStatus(response: response, data: data)
        return data
    }
}
