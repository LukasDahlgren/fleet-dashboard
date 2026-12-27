import SwiftUI
import AppKit
import ImageIO
import UniformTypeIdentifiers

/// What a drag carries, in the order we prefer it.
enum DropPayload {
    case files([URL])
    /// Files the source app writes on request, such as the floating screenshot thumbnail.
    case promises([NSFilePromiseReceiver])
    case image(Data)
    /// Raw TIFF data converted to PNG off the main thread before staging.
    case tiff(Data)
    case text(String)

    static let draggedTypes: [NSPasteboard.PasteboardType] =
        [.fileURL, .URL, .string, .png, .tiff]
        + NSFilePromiseReceiver.readableDraggedTypes.map { NSPasteboard.PasteboardType($0) }

    nonisolated static func convertTIFFToPNG(_ tiff: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(tiff as CFData, nil),
              let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { return nil }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }

    static func read(_ pb: NSPasteboard) -> DropPayload? {
        // A source may advertise the URL of a file it has not written yet, so skip missing ones.
        let urls = (pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? [])
            .filter { FileManager.default.fileExists(atPath: $0.path) }
        if !urls.isEmpty { return .files(urls) }

        if let receivers = pb.readObjects(forClasses: [NSFilePromiseReceiver.self]) as? [NSFilePromiseReceiver],
           !receivers.isEmpty {
            return .promises(receivers)
        }
        // Links before images: dragging a linked picture has always sent its address.
        if let text = pb.string(forType: .URL) ?? pb.string(forType: .string),
           !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           URL(string: text)?.isFileURL != true {
            return .text(text)
        }
        if let png = pb.data(forType: .png) { return .image(png) }
        if let tiff = pb.data(forType: .tiff) { return .tiff(tiff) }
        return nil
    }
}

/// Collects promised files, which arrive one at a time on a background queue.
private final class PromiseCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var remaining: Int
    private var urls: [URL] = []

    init(expected: Int) { remaining = expected }

    /// Returns every received file once the last one has arrived or failed.
    func add(_ url: URL?) -> [URL]? {
        lock.withLock {
            if let url { urls.append(url) }
            remaining -= 1
            return remaining == 0 ? urls : nil
        }
    }
}

/// Invisible drag destination. Clicks pass through to whatever is underneath.
@MainActor
final class DropReceiverView: NSView {
    var isEnabled = true
    var onTargeted: ((Bool) -> Void)?
    var onFiles: (([URL]) -> Void)?
    var onImage: ((Data) -> Void)?
    var onText: ((String) -> Void)?
    var onFailure: (() -> Void)?

    private static let promiseQueue = OperationQueue()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        registerForDraggedTypes(DropPayload.draggedTypes)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard isEnabled else { return [] }
        onTargeted?(true)
        return operation(for: sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        isEnabled ? operation(for: sender) : []
    }

    override func draggingExited(_ sender: NSDraggingInfo?) { onTargeted?(false) }

    override func draggingEnded(_ sender: NSDraggingInfo) { onTargeted?(false) }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard isEnabled, let payload = DropPayload.read(sender.draggingPasteboard) else { return false }
        switch payload {
        case .files(let urls): onFiles?(urls)
        case .image(let data): onImage?(data)
        case .tiff(let tiff):
            let deliver = onImage
            let fail = onFailure
            Task { @MainActor in
                let png = await Task.detached(priority: .userInitiated) {
                    DropPayload.convertTIFFToPNG(tiff)
                }.value
                if let png { deliver?(png) } else { fail?() }
            }
        case .text(let text): onText?(text)
        case .promises(let receivers): return receive(receivers)
        }
        return true
    }

    /// Copy when the source allows it, otherwise whatever it does allow.
    private func operation(for sender: NSDraggingInfo) -> NSDragOperation {
        let allowed = sender.draggingSourceOperationMask
        return [NSDragOperation.copy, .generic, .move].first { allowed.contains($0) } ?? []
    }

    private func receive(_ receivers: [NSFilePromiseReceiver]) -> Bool {
        let folder = FileManager.default.temporaryDirectory
            .appending(path: "FleetDrop-\(UUID().uuidString)", directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch {
            onFailure?()
            return false
        }
        let collector = PromiseCollector(expected: receivers.reduce(0) { $0 + max(1, $1.fileTypes.count) })
        // Captured now: SwiftUI may replace the view before the files arrive.
        let deliver = onFiles
        let fail = onFailure
        let finish: @MainActor @Sendable ([URL]) -> Void = { urls in
            if urls.isEmpty { fail?() } else { deliver?(urls) }
        }
        for receiver in receivers {
            // @Sendable keeps this off the main actor; AppKit calls it on `promiseQueue`.
            let reader: @Sendable (URL, (any Error)?) -> Void = { url, error in
                guard let urls = collector.add(error == nil ? url : nil) else { return }
                Task { @MainActor in finish(urls) }
            }
            receiver.receivePromisedFiles(atDestination: folder, options: [:], operationQueue: Self.promiseQueue, reader: reader)
        }
        return true
    }
}

/// `DropReceiverView` for SwiftUI; use as an overlay.
struct DropReceiver: NSViewRepresentable {
    @Binding var isTargeted: Bool
    var onFiles: ([URL]) -> Void
    var onImage: (Data) -> Void
    var onText: (String) -> Void
    var onFailure: () -> Void

    func makeNSView(context: Context) -> DropReceiverView { DropReceiverView() }

    func updateNSView(_ view: DropReceiverView, context: Context) {
        view.isEnabled = context.environment.isEnabled
        view.onTargeted = { isTargeted = $0 }
        view.onFiles = onFiles
        view.onImage = onImage
        view.onText = onText
        view.onFailure = onFailure
    }
}
