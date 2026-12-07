import XCTest

// Page swipes while JS is seconds behind (dev/inputstall@full: every onInput
// spins 2500 ms). Three regressions:
// - every touch move was its own JS job, so a drag replayed one sample per
//   2.5 s and the page took minutes to turn (Runtime.m berrry_touch now
//   merges moves still waiting for JS);
// - a swipe the engine started natively and the finger left far must hold
//   until JS has handled the UP, then settle on the next page (b099d01a).
// - a slow drag that stops short of half the page and lifts must go back,
//   not turn (the live-page commit distance was the e-ink 16%).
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

    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_SPEC"] = "app.inputstall@full()"
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        app.launch()
        waitPage(app, 0, 20, "start")
        return app
    }

    func testSwipesWhileJsStalls() {
        let app = launch()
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

    func testShortSlowDragGoesBack() {
        let app = launch()
        let right = app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.6))
        // 30% of the width, a stop, then the lift: no fling, short of half.
        let short = app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.6))
        right.press(forDuration: 0.1, thenDragTo: short, withVelocity: 300, thenHoldForDuration: 0.4)
        // Long enough for every 2.5 s batch the drag queued to run.
        sleep(10)
        waitPage(app, 0, 5, "short drag")
        XCTAssertFalse(app.buttons["stall_page_1"].exists, "short drag: turned to page 2")
        // Past half, a stop, the lift: turns.
        let far = app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.6))
        right.press(forDuration: 0.1, thenDragTo: far, withVelocity: 300, thenHoldForDuration: 0.4)
        waitPage(app, 1, 15, "far drag")
    }
}
