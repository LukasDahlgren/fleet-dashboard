import AppKit
import CryptoKit
import ImageIO
import WebKit

/// Fetches, rasterizes (for SVG drawings like the PC tower), and disk-caches each machine's hardware picture.
@MainActor
final class MachineArtworkCache {
    static var defaultDirectory: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base
            .appending(path: "com.lukasdahlgren.fleet", directoryHint: .isDirectory)
            .appending(path: "artwork", directoryHint: .isDirectory)
    }

    private nonisolated static let maxPixelSize = 160
    private static let revalidateInterval: TimeInterval = 300

    private let cacheDir: URL?
    private let session: URLSession
    private var images: [String: NSImage] = [:]
    private var lastChecked: [String: Date] = [:]
    private var inFlight: Set<String> = []
    private var hubURL: URL?

    init(cacheDir: URL? = defaultDirectory) {
        self.cacheDir = cacheDir
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config)
    }

    /// Resolves the Hub's relative artwork path (`/api/machines/:id/artwork`), rejecting off-origin URLs.
    nonisolated static func resolveURL(path: String?, relativeTo hubURL: URL) -> URL? {
        guard let raw = path?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.hasPrefix("/api/"),
              !raw.contains(".."),
              !raw.contains("://")
        else { return nil }
        guard var comps = URLComponents(url: hubURL, resolvingAgainstBaseURL: false) else { return nil }
        comps.percentEncodedPath = raw
        comps.query = nil
        comps.fragment = nil
        return comps.url
    }

    nonisolated private static func cacheKey(hubURL: URL, machineId: String, path: String) -> String {
        let digest = SHA256.hash(data: Data("\(hubURL.absoluteString)|\(machineId)|\(path)".utf8))
        return digest.prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    func image(for machineId: String) -> NSImage? {
        images[machineId]
    }

    func setForTesting(_ image: NSImage, for machineId: String) {
        images[machineId] = image
    }

    func reset(for newHubURL: URL) {
        guard hubURL != newHubURL else { return }
        hubURL = newHubURL
        images.removeAll()
        lastChecked.removeAll()
        inFlight.removeAll()
    }

    /// Loads any disk-cached PNGs synchronously, then validates/fetches missing or stale ones in the background.
    func sync(
        machines: [Machine],
        hubURL: URL,
        onUpdate: @escaping @MainActor (String, NSImage) -> Void
    ) {
        reset(for: hubURL)
        let now = Date()
        for machine in machines {
            let path = machine.artworkUrl ?? "/api/machines/\(machine.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? machine.id)/artwork"
            guard let url = Self.resolveURL(path: path, relativeTo: hubURL) else { continue }
            let key = Self.cacheKey(hubURL: hubURL, machineId: machine.id, path: path)

            if images[machine.id] == nil, let cached = readDiskImage(key: key) {
                images[machine.id] = cached
                onUpdate(machine.id, cached)
            }

            if inFlight.contains(machine.id) { continue }
            if let checked = lastChecked[machine.id], now.timeIntervalSince(checked) < Self.revalidateInterval {
                continue
            }

            inFlight.insert(machine.id)
            let existingETag = readDiskETag(key: key)
            let machineId = machine.id
            let targetHub = hubURL
            let dir = cacheDir

            Task { [weak self] in
                guard let self else { return }
                defer {
                    if self.hubURL == targetHub {
                        self.inFlight.remove(machineId)
                    }
                }
                let result = await self.fetchArtwork(url: url, etag: existingETag)
                guard self.hubURL == targetHub else { return }
                switch result {
                case .notModified:
                    self.lastChecked[machineId] = Date()
                case .fetched(let data, let contentType, let newETag):
                    self.lastChecked[machineId] = Date()
                    if let decoded = await Self.decodeArtwork(data: data, contentType: contentType) {
                        guard self.hubURL == targetHub else { return }
                        self.images[machineId] = decoded.image
                        onUpdate(machineId, decoded.image)
                        if let dir {
                            let pngData = decoded.pngData
                            Task.detached(priority: .utility) {
                                Self.writeDiskCache(dir: dir, key: key, pngData: pngData, etag: newETag)
                            }
                        }
                    }
                case .failed:
                    break
                }
            }
        }
    }

    private enum FetchOutcome {
        case notModified
        case fetched(Data, contentType: String, etag: String?)
        case failed
    }

    private func fetchArtwork(url: URL, etag: String?) async -> FetchOutcome {
        var req = URLRequest(url: url, timeoutInterval: 8)
        if let etag, !etag.isEmpty {
            req.setValue(etag, forHTTPHeaderField: "If-None-Match")
        }
        do {
            let (data, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse else { return .failed }
            if http.statusCode == 304 { return .notModified }
            guard (200..<300).contains(http.statusCode), !data.isEmpty else { return .failed }
            let ct = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
            let newETag = http.value(forHTTPHeaderField: "ETag")
            return .fetched(data, contentType: ct, etag: newETag)
        } catch {
            return .failed
        }
    }

    static func decodeArtwork(data: Data, contentType: String) async -> (image: NSImage, pngData: Data)? {
        let isSVG = contentType.contains("image/svg")
            || (!contentType.contains("image/png") && data.prefix(256).range(of: Data("<svg".utf8)) != nil)
        if isSVG {
            return await SVGRasterizer.shared.rasterize(svgData: data, pixelSize: maxPixelSize)
        }
        return await Task.detached(priority: .utility) {
            Self.downsampleRaster(data: data, maxPixelSize: maxPixelSize)
        }.value
    }

    nonisolated static func downsampleRaster(data: Data, maxPixelSize: Int) -> (image: NSImage, pngData: Data)? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary) else { return nil }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let png = rep.representation(using: .png, properties: [:]) else { return nil }
        let pointSize = NSSize(width: Double(cg.width) / 2.0, height: Double(cg.height) / 2.0)
        let image = NSImage(cgImage: cg, size: pointSize)
        return (image, png)
    }

    private func readDiskImage(key: String) -> NSImage? {
        guard let cacheDir else { return nil }
        let file = cacheDir.appending(path: "\(key).png")
        guard let data = try? Data(contentsOf: file),
              let rep = NSBitmapImageRep(data: data),
              let cg = rep.cgImage
        else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: Double(cg.width) / 2.0, height: Double(cg.height) / 2.0))
    }

    private func readDiskETag(key: String) -> String? {
        guard let cacheDir else { return nil }
        let file = cacheDir.appending(path: "\(key).etag")
        return try? String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    nonisolated private static func writeDiskCache(dir: URL, key: String, pngData: Data, etag: String?) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? pngData.write(to: dir.appending(path: "\(key).png"), options: .atomic)
        let etagFile = dir.appending(path: "\(key).etag")
        if let etag, !etag.isEmpty {
            try? Data(etag.utf8).write(to: etagFile, options: .atomic)
        } else {
            try? FileManager.default.removeItem(at: etagFile)
        }
    }
}

/// Renders SVG artwork to a transparent Retina PNG using a short-lived offscreen WebView.
/// Embedding the SVG via a data-URI `<img>` keeps scripts disabled by browser spec.
@MainActor
final class SVGRasterizer: NSObject, WKNavigationDelegate {
    static let shared = SVGRasterizer()

    private var activeTask: Task<(image: NSImage, pngData: Data)?, Never>?
    private var navContinuation: CheckedContinuation<Bool, Never>?

    func rasterize(svgData: Data, pixelSize: Int) async -> (image: NSImage, pngData: Data)? {
        // Serialize rasterizations so only one transient WebView exists at a time.
        let previous = activeTask
        let task = Task<(image: NSImage, pngData: Data)?, Never> { @MainActor in
            _ = await previous?.value
            return await self.renderOnce(svgData: svgData, pixelSize: pixelSize)
        }
        activeTask = task
        return await task.value
    }

    private func renderOnce(svgData: Data, pixelSize: Int) async -> (image: NSImage, pngData: Data)? {
        let points = CGFloat(pixelSize) / 2.0
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: points, height: points), configuration: config)
        webView.setValue(false, forKey: "drawsBackground")
        webView.navigationDelegate = self

        let b64 = svgData.base64EncodedString()
        let html = """
        <!doctype html>
        <html><head><meta charset="utf-8"><style>
        html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;display:grid;place-items:center}
        img{width:100%;height:100%;object-fit:contain;display:block}
        </style></head><body><img src="data:image/svg+xml;base64,\(b64)"></body></html>
        """

        let loaded = await loadHTML(html, in: webView)
        guard loaded else {
            webView.navigationDelegate = nil
            return nil
        }

        // Wait a single frame so the data-URI <img> decodes and paints before taking the snapshot.
        try? await Task.sleep(for: .milliseconds(40))

        let snapConfig = WKSnapshotConfiguration()
        snapConfig.rect = CGRect(x: 0, y: 0, width: points, height: points)
        snapConfig.snapshotWidth = NSNumber(value: Double(points))
        snapConfig.afterScreenUpdates = true

        let image: NSImage? = await withCheckedContinuation { cont in
            webView.takeSnapshot(with: snapConfig) { img, _ in
                cont.resume(returning: img)
            }
        }
        webView.navigationDelegate = nil
        guard let image,
              let tiff = image.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:])
        else { return nil }
        return (image, png)
    }

    private func loadHTML(_ html: String, in webView: WKWebView) async -> Bool {
        await withCheckedContinuation { cont in
            navContinuation = cont
            webView.loadHTMLString(html, baseURL: nil)
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(5))
                if let pending = self?.navContinuation {
                    self?.navContinuation = nil
                    pending.resume(returning: false)
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let pending = navContinuation {
            navContinuation = nil
            pending.resume(returning: true)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if let pending = navContinuation {
            navContinuation = nil
            pending.resume(returning: false)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if let pending = navContinuation {
            navContinuation = nil
            pending.resume(returning: false)
        }
    }
}
