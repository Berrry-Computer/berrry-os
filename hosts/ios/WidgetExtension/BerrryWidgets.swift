// Home Screen widget surface: shows the pictures the Berrry app rendered into
// the app group (hosts/ios/WidgetSurface.h has the layout and the why) and
// puts a link on each hit zone. Runs no JS: a widget extension has ~30 MB.
import AppIntents
import SwiftUI
import WidgetKit

private let appGroup = "group.com.berrry.os"

private var surfacesDir: URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)?
        .appendingPathComponent("surfaces", isDirectory: true)
}

struct CatalogItem: Codable { let spec: String; let title: String?; let open: String? }

private func catalog() -> [CatalogItem] {
    if let dir = surfacesDir, let data = try? Data(contentsOf: dir.appendingPathComponent("catalog.json")),
       let items = try? JSONDecoder().decode([CatalogItem].self, from: data), !items.isEmpty { return items }
    return [CatalogItem(spec: "home.words@large", title: "Words (launcher)", open: "app.home.launcher@full")]
}

struct SurfaceEntity: AppEntity {
    let id: String
    let title: String
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Berrry widget"
    static var defaultQuery = SurfaceQuery()
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(title)") }
}

struct SurfaceQuery: EntityQuery {
    private func all() -> [SurfaceEntity] { catalog().map { SurfaceEntity(id: $0.spec, title: $0.title ?? $0.spec) } }
    func entities(for identifiers: [String]) async throws -> [SurfaceEntity] { all().filter { identifiers.contains($0.id) } }
    func suggestedEntities() async throws -> [SurfaceEntity] { all() }
    func defaultResult() async -> SurfaceEntity? { all().first }
}

struct SurfaceIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Berrry widget"
    static var description = IntentDescription("Which Berrry widget this shows.")
    @Parameter(title: "Widget") var surface: SurfaceEntity?
}

struct Zone: Codable { let id: String; let x: Double; let y: Double; let w: Double; let h: Double }
struct Meta: Codable { let w: Double; let h: Double; let zones: [Zone] }

struct SurfaceEntry: TimelineEntry {
    let date: Date
    let spec: String
    let open: String
    let image: UIImage?
    let meta: Meta?
}

private func familyName(_ family: WidgetFamily) -> String {
    switch family {
    case .systemSmall: return "small"
    case .systemMedium: return "medium"
    case .systemExtraLarge: return "extraLarge"
    default: return "large"
    }
}

private func safeName(_ spec: String) -> String {
    let allowed = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._@+-")
    return String(spec.map { allowed.contains($0) ? $0 : "_" })
}

// Tells the app what to draw: spec and family at this widget's point size.
private func recordWanted(spec: String, family: String, size: CGSize) {
    guard let dir = surfacesDir else { return }
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let url = dir.appendingPathComponent("wanted.json")
    var wanted = (try? JSONSerialization.jsonObject(with: Data(contentsOf: url))) as? [String: [Double]] ?? [:]
    let key = "\(spec)|\(family)"
    let value = [Double(size.width.rounded()), Double(size.height.rounded())]
    if wanted[key] == value { return }
    wanted[key] = value
    if let data = try? JSONSerialization.data(withJSONObject: wanted) { try? data.write(to: url, options: .atomic) }
}

private func entry(_ configuration: SurfaceIntent, _ context: TimelineProviderContext) -> SurfaceEntry {
    let items = catalog()
    let spec = configuration.surface?.id ?? items.first?.spec ?? "home.words@large"
    let open = items.first { $0.spec == spec }?.open ?? "app.home.launcher@full"
    let family = familyName(context.family)
    if !context.isPreview { recordWanted(spec: spec, family: family, size: context.displaySize) }
    var image: UIImage?
    var meta: Meta?
    if let dir = surfacesDir {
        let base = dir.appendingPathComponent("\(safeName(spec))-\(family)")
        // Data, not UIImage(contentsOfFile:): that one reads "@..." in a file
        // name as a scale suffix (home.words@large-large.png).
        let png = base.appendingPathExtension("png")
        if let data = try? Data(contentsOf: png) { image = UIImage(data: data, scale: 1) }
        // What the widget saw last, per family: debugging aid read off the device.
        let seen: [String: Any] = ["png": png.lastPathComponent, "exists": FileManager.default.fileExists(atPath: png.path),
                                   "image": image.map { "\(Int($0.size.width))x\(Int($0.size.height))" } ?? "nil",
                                   "preview": context.isPreview, "size": [context.displaySize.width, context.displaySize.height],
                                   "at": Date().timeIntervalSince1970]
        if let data = try? JSONSerialization.data(withJSONObject: seen) {
            try? data.write(to: dir.appendingPathComponent("seen-\(family).json"), options: .atomic)
        }
        if let data = try? Data(contentsOf: base.appendingPathExtension("json")) {
            meta = try? JSONDecoder().decode(Meta.self, from: data)
        }
    }
    return SurfaceEntry(date: Date(), spec: spec, open: open, image: image, meta: meta)
}

struct Provider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> SurfaceEntry {
        SurfaceEntry(date: Date(), spec: "", open: "app.home.launcher@full", image: nil, meta: nil)
    }
    func snapshot(for configuration: SurfaceIntent, in context: Context) async -> SurfaceEntry {
        entry(configuration, context)
    }
    func timeline(for configuration: SurfaceIntent, in context: Context) async -> Timeline<SurfaceEntry> {
        // The app reloads timelines after each render; this re-read is the
        // fallback for a picture it wrote while the reload budget was spent.
        Timeline(entries: [entry(configuration, context)], policy: .after(Date().addingTimeInterval(30 * 60)))
    }
}

private func link(_ spec: String) -> URL? { URL(string: "berrry://\(spec)") }

// The widget draws on Berrry's own theme; iOS's frame around it takes the
// picture's corner color, and text iOS draws (live times) takes the ink that
// contrasts with it. Berrry's paper palette is the default before a picture exists.
private let paperBg = Color(red: 0xF5 / 255.0, green: 0xF0 / 255.0, blue: 0xE6 / 255.0)
private let paperInk = Color(red: 0x2E / 255.0, green: 0x2A / 255.0, blue: 0x25 / 255.0)

private func cornerColor(_ image: UIImage?) -> (bg: Color, ink: Color) {
    guard let cg = image?.cgImage, cg.width > 4, cg.height > 4,
          let crop = cg.cropping(to: CGRect(x: 2, y: 2, width: 1, height: 1)) else { return (paperBg, paperInk) }
    var px = [UInt8](repeating: 0, count: 4)
    let space = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(data: &px, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                              space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return (paperBg, paperInk) }
    ctx.draw(crop, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    let r = Double(px[0]) / 255, g = Double(px[1]) / 255, b = Double(px[2]) / 255
    let light = 0.299 * r + 0.587 * g + 0.114 * b > 0.5
    return (Color(red: r, green: g, blue: b), light ? paperInk : paperBg)
}

struct SurfaceView: View {
    @Environment(\.widgetFamily) var family
    let entry: SurfaceEntry

    var body: some View {
        let colors = cornerColor(entry.image)
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                if let image = entry.image {
                    // A tinted or clear Home Screen would recolor the picture; keep Berrry's colors.
                    if #available(iOSApplicationExtension 18.0, *) {
                        Image(uiImage: image).widgetAccentedRenderingMode(.fullColor).resizable()
                            .frame(width: geo.size.width, height: geo.size.height)
                    } else {
                        Image(uiImage: image).resizable().frame(width: geo.size.width, height: geo.size.height)
                    }
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Berrry").font(.headline)
                        Text("Open Berrry once to draw this widget.").font(.caption)
                    }
                    .foregroundColor(colors.ink).padding()
                }
                if let meta = entry.meta, meta.w > 0, meta.h > 0 {
                    let sx = geo.size.width / meta.w, sy = geo.size.height / meta.h
                    ForEach(Array(meta.zones.enumerated()), id: \.offset) { _, zone in
                        if zone.id.hasPrefix("time:"), let ms = Double(zone.id.dropFirst(5)) {
                            // iOS keeps this current ("2 min ago") between redraws.
                            Text(Date(timeIntervalSince1970: ms / 1000), style: .relative)
                                .font(.system(size: max(9, zone.h * sy * 0.4)))
                                .foregroundColor(colors.ink)
                                .lineLimit(1).minimumScaleFactor(0.6)
                                .multilineTextAlignment(.trailing)
                                .frame(width: zone.w * sx, height: zone.h * sy, alignment: .trailing)
                                .offset(x: zone.x * sx, y: zone.y * sy)
                        }
                    }
                }
                // A small widget takes one link for the whole face (WidgetKit rule).
                if family != .systemSmall, let meta = entry.meta, meta.w > 0, meta.h > 0 {
                    let sx = geo.size.width / meta.w, sy = geo.size.height / meta.h
                    ForEach(Array(meta.zones.enumerated()), id: \.offset) { _, zone in
                        if zone.id.hasPrefix("app."), zone.id.contains("@"), let url = link(zone.id) {
                            Link(destination: url) { Color.clear.contentShape(Rectangle()) }
                                .frame(width: zone.w * sx, height: zone.h * sy)
                                .offset(x: zone.x * sx, y: zone.y * sy)
                        }
                    }
                }
            }
        }
        .widgetURL(link(entry.open))
        .containerBackground(colors.bg, for: .widget)
    }
}

struct SurfaceWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "BerrrySurface", intent: SurfaceIntent.self, provider: Provider()) { entry in
            SurfaceView(entry: entry)
        }
        .configurationDisplayName("Berrry")
        .description("A Berrry widget on the Home Screen.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .systemExtraLarge])
        .contentMarginsDisabled()
    }
}

@main
struct BerrryWidgets: WidgetBundle {
    var body: some Widget { SurfaceWidget() }
}
