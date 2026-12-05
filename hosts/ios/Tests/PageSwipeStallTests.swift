import XCTest

// Page swipes while JS is seconds behind (dev/inputstall@full: every onInput
// spins 2500 ms). Two regressions:
// - every touch move was its own JS job, so a drag replayed one sample per
//   2.5 s and the page took minutes to turn (Runtime.m berrry_touch now
//   merges moves still waiting for JS);
// - a swipe the engine started natively and the finger left far must hold
//   until JS has handled the UP, then settle on the next page (b099d01a).
// The fixture names its page in a zone, stall_page_<n>.
final class PageSwipeStallTests: XCTestCase {
    private func attach(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name; shot.lifetime = .keepAlways; add(shot)
    }

    private func waitPage(_ app: XCUIApplication, _ page: Int, _ timeout: TimeInterval, _ what: String) {
        let ok = app.buttons["stall_page_\(page)"].firstMatch.waitForExistence(timeout: timeout)
        attach(what)
        XCTAssertTrue(ok, "\(what): page \(page + 1) not showing after \(Int(timeout)) s")
    }

    func testSwipesWhileJsStalls() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_SPEC"] = "app.inputstall@full()"
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        app.launch()
        waitPage(app, 0, 20, "start")
        let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.6))
        let left = app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.6))
        // First swipe: JS drives it (the band is declared after the pager's
        // first input pass). A few 2.5 s batches, not one per move.
        right.press(forDuration: 0.1, thenDragTo: left, withVelocity: 1500, thenHoldForDuration: 0)
        waitPage(app, 1, 15, "first swipe")
        // Second: the engine starts it on the band, the finger lifts far
        // while JS is stuck; the page holds, then settles once JS answers.
        right.press(forDuration: 0.1, thenDragTo: left, withVelocity: 600, thenHoldForDuration: 0.3)
        waitPage(app, 2, 15, "second swipe")
    }
}
