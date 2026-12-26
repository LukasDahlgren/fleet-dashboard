#!/usr/bin/env swift
import Foundation
import AppKit
import CoreGraphics

// Generates a crisp macOS squircle AppIcon.icns from the Home Fleet glyph.
// Usage: swift generate-icon.swift <output.icns> [preview.png]

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: generate-icon.swift <output.icns> [preview.png]\n", stderr)
    exit(2)
}

let outputICNS = URL(fileURLWithPath: CommandLine.arguments[1])
let previewPNG = CommandLine.arguments.count >= 3 ? URL(fileURLWithPath: CommandLine.arguments[2]) : nil

func renderIcon(size: Int) -> Data? {
    let s = CGFloat(size)
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    NSGraphicsContext.saveGraphicsState()
    guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
    NSGraphicsContext.current = nsCtx
    let ctx = nsCtx.cgContext
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high

    // Flip to top-down SVG coordinate space (0,0 top-left)
    ctx.translateBy(x: 0, y: s)
    ctx.scaleBy(x: 1, y: -1)

    let cs = CGColorSpaceCreateDeviceRGB()

    // Standard macOS icon tile inset (824/1024 = 0.8047, padding ~100/1024 = 0.09765)
    let pad = s * (100.0 / 1024.0)
    let tileSize = s - pad * 2
    let tileRect = CGRect(x: pad, y: pad, width: tileSize, height: tileSize)
    let cornerRadius = tileSize * 0.2237
    let tilePath = CGPath(roundedRect: tileRect, cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)

    func rgba(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor {
        CGColor(srgbRed: r, green: g, blue: b, alpha: a)
    }

    // Subtle macOS Dock drop shadow
    ctx.saveGState()
    ctx.setShadow(
        offset: CGSize(width: 0, height: -s * 0.014),
        blur: s * 0.028,
        color: rgba(0, 0, 0, 0.48)
    )
    ctx.addPath(tilePath)
    ctx.setFillColor(rgba(0.055, 0.055, 0.058))
    ctx.fillPath()
    ctx.restoreGState()

    // Clip to rounded tile for background gradient & subtle Lumex glow
    ctx.saveGState()
    ctx.addPath(tilePath)
    ctx.clip()

    // Base vertical dark gradient (#161618 top -> #0b0b0c bottom)
    if let grad = CGGradient(
        colorsSpace: cs,
        colors: [
            rgba(0.095, 0.095, 0.102),
            rgba(0.043, 0.043, 0.047),
        ] as CFArray,
        locations: [0, 1]
    ) {
        ctx.drawLinearGradient(
            grad,
            start: CGPoint(x: tileRect.midX, y: tileRect.minY),
            end: CGPoint(x: tileRect.midX, y: tileRect.maxY),
            options: []
        )
    }

    // Very subtle Lumex ambient glow (top-left cool blue, bottom-right faint emerald)
    if let topGlow = CGGradient(
        colorsSpace: cs,
        colors: [
            rgba(0.27, 0.43, 1.0, 0.10),
            rgba(0.27, 0.43, 1.0, 0.0),
        ] as CFArray,
        locations: [0, 1]
    ) {
        ctx.drawRadialGradient(
            topGlow,
            startCenter: CGPoint(x: tileRect.minX + tileSize * 0.22, y: tileRect.minY + tileSize * 0.16),
            startRadius: 0,
            endCenter: CGPoint(x: tileRect.minX + tileSize * 0.22, y: tileRect.minY + tileSize * 0.16),
            endRadius: tileSize * 0.65,
            options: []
        )
    }
    if let ledAmbient = CGGradient(
        colorsSpace: cs,
        colors: [
            rgba(0.204, 0.827, 0.6, 0.16),
            rgba(0.204, 0.827, 0.6, 0.0),
        ] as CFArray,
        locations: [0, 1]
    ) {
        let ledCenter = CGPoint(
            x: tileRect.minX + tileSize * (348.0 / 512.0),
            y: tileRect.minY + tileSize * (326.0 / 512.0)
        )
        ctx.drawRadialGradient(
            ledAmbient,
            startCenter: ledCenter,
            startRadius: 0,
            endCenter: ledCenter,
            endRadius: tileSize * 0.24,
            options: []
        )
    }

    // Glyph mapped from 512x512 SVG into tileRect
    let scale = tileSize / 512.0
    ctx.saveGState()
    ctx.translateBy(x: tileRect.minX, y: tileRect.minY)
    ctx.scaleBy(x: scale, y: scale)

    ctx.setStrokeColor(rgba(0.93, 0.93, 0.93))
    ctx.setLineWidth(24)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)

    // PC tower: <rect x="292" y="136" width="112" height="240" rx="16"/>
    let towerRect = CGRect(x: 292, y: 136, width: 112, height: 240)
    ctx.addPath(CGPath(roundedRect: towerRect, cornerWidth: 18, cornerHeight: 18, transform: nil))
    ctx.strokePath()

    // PC drive slot: <path d="M330 184h36"/>
    ctx.move(to: CGPoint(x: 330, y: 184))
    ctx.addLine(to: CGPoint(x: 366, y: 184))
    ctx.strokePath()

    // Laptop screen: <path d="M244 214H148a16 16 0 0 0-16 16v98h112"/>
    let screen = CGMutablePath()
    screen.move(to: CGPoint(x: 244, y: 214))
    screen.addLine(to: CGPoint(x: 148, y: 214))
    screen.addArc(tangent1End: CGPoint(x: 132, y: 214), tangent2End: CGPoint(x: 132, y: 230), radius: 16)
    screen.addLine(to: CGPoint(x: 132, y: 328))
    screen.addLine(to: CGPoint(x: 244, y: 328))
    ctx.addPath(screen)
    ctx.strokePath()

    // Laptop base: <path d="M100 376h144"/>
    ctx.move(to: CGPoint(x: 100, y: 376))
    ctx.addLine(to: CGPoint(x: 244, y: 376))
    ctx.strokePath()

    // Status LED: <circle cx="348" cy="326" r="14" fill="#34d399"/>
    ctx.setFillColor(rgba(0.204, 0.827, 0.6))
    ctx.fillEllipse(in: CGRect(x: 348 - 14.5, y: 326 - 14.5, width: 29, height: 29))

    ctx.restoreGState()

    // Subtle glass inner border rim (top brighter, matching Lumex card rim)
    ctx.addPath(tilePath)
    ctx.setStrokeColor(rgba(1, 1, 1, 0.14))
    ctx.setLineWidth(max(1.0, s * (2.5 / 1024.0)))
    ctx.strokePath()

    ctx.restoreGState()
    NSGraphicsContext.restoreGraphicsState()

    return rep.representation(using: .png, properties: [:])
}

let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("FleetIcon-\(UUID().uuidString).iconset")
try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmpDir) }

let entries: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, px) in entries {
    guard let data = renderIcon(size: px) else {
        fputs("Failed to render \(name)\n", stderr)
        exit(1)
    }
    try data.write(to: tmpDir.appendingPathComponent(name))
    if px == 512, let previewPNG {
        try data.write(to: previewPNG)
    }
}

let proc = Process()
proc.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
proc.arguments = ["-c", "icns", tmpDir.path, "-o", outputICNS.path]
try proc.run()
proc.waitUntilExit()
if proc.terminationStatus != 0 {
    fputs("iconutil failed with status \(proc.terminationStatus)\n", stderr)
    exit(proc.terminationStatus)
}
