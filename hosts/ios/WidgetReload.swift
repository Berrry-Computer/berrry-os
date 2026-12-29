// WidgetKit's reload is Swift-only; WidgetSurface.m calls this by name after
// it rendered the Home Screen widget pictures.
import Foundation
import WidgetKit

@objc(BerrryWidgetReload)
public final class BerrryWidgetReload: NSObject {
    @objc public static func reloadAll() { WidgetCenter.shared.reloadAllTimelines() }
}
