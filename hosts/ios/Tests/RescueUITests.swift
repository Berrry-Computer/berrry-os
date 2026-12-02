import XCTest

// The boot guard's crash-loop path, end to end, without crashing anything:
// BERRRY_BOOT_GUARD_TEST makes launches under test count, against a separate
// guard file (Library/Application Support/berrry/guard-test/), and a long
// healthy window keeps every run "unhealthy". XCUIApplication.terminate()
// kills the app without a clean background, like a crash would.
final class RescueUITests: XCTestCase {
    private func launch(_ guardTest: String = "1") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "rescue-ui"
        app.launchEnvironment["BERRRY_BOOT_GUARD_TEST"] = guardTest
        app.launchEnvironment["BERRRY_BOOT_HEALTHY_MS"] = "600000"
        app.launch()
        return app
    }
    private func start(_ app: XCUIApplication) {
        app.buttons["r:restart"].tap()   // Start changes nothing on disk: one tap
    }

    func testCrashLoopOpensRescueAndStartReturns() {
        // "reset" empties the test guard, then counts this start (1).
        var app = launch("reset")
        XCTAssertFalse(app.buttons["r:restart"].waitForExistence(timeout: 4))
        app.terminate()
        for i in 2...3 {
            app = launch()
            XCTAssertFalse(app.buttons["r:restart"].waitForExistence(timeout: 4), "rescue at start \(i)")
            app.terminate()
        }
        app = launch()
        XCTAssertTrue(app.buttons["r:restart"].waitForExistence(timeout: 10), "no rescue after 4 quick starts")
        XCTAssertFalse(app.buttons["r:mode"].exists)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Rescue after crash loop"; shot.lifetime = .keepAlways; add(shot)
        start(app)
        XCTAssertTrue(app.buttons["r:restart"].waitForNonExistence(timeout: 15))
        let back = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        back.name = "After Start"; back.lifetime = .keepAlways; add(back)
        app.terminate()
        // Start cleared the guard: the next launch is a normal one.
        app = launch()
        XCTAssertFalse(app.buttons["r:restart"].waitForExistence(timeout: 4))
        app.terminate()
    }
}
