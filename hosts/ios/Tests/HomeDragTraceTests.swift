import XCTest

// Slow page drags on the home launcher (dashboard, grid pages, the agent/search
// page) with BERRRY_SWIPE_TRACE=1, so the app logs every touch, JS job,
// publish, presented scene and drawRect to Documents/swipe-trace.log
// (Runtime.m). Pull it afterwards:
//   xcrun devicectl device copy from --device <id> --domain-type appDataContainer \
//     --domain-identifier com.berrry.os --source Documents/swipe-trace.log --destination out.log
// The test only drives; the analysis reads the log (the first ~200 ms of each
// drag: which offset each vsync presented, frames the view drew under it).
final class HomeDragTraceTests: XCTestCase {
    private func attach(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name; shot.lifetime = .keepAlways; add(shot)
    }

    func testSlowHomePageDrags() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        app.launchEnvironment["BERRRY_SWIPE_TRACE"] = "1"
        app.launch()
        sleep(6)   // boot, first frames, icon textures
        attach("start")
        let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5))
        let left = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.5))
        // (from, to, velocity pt/s, press before moving s, name)
        let drags: [(XCUICoordinate, XCUICoordinate, CGFloat, TimeInterval, String)] = [
            (right, left, 300, 0.05, "dash->grid1"),
            (right, left, 300, 0.05, "grid1->grid2"),
            (left, right, 300, 0.05, "grid2->grid1"),
            (left, right, 150, 0.30, "grid1->dash slow"),
            (left, right, 300, 0.05, "dash->search"),
            (right, left, 300, 0.05, "search->dash"),
            (right, left, 150, 0.30, "dash->grid1 slow"),
            (right, left, 600, 0.05, "grid1->grid2 med"),
        ]
        for (from, to, v, hold, name) in drags {
            from.press(forDuration: hold, thenDragTo: to, withVelocity: XCUIGestureVelocity(v), thenHoldForDuration: 0.2)
            sleep(2)
            attach(name)
        }
    }
}
