import XCTest

// Every full-screen app has a way out on a touch screen with no hardware
// Back: its own Back zone (Neon Vice's BACK is back_btn), or the runtime's
// fallback key (_nav_back, lib/_stdlib.js __berrryBackFallback) when it draws
// none. Berrry hit zones are accessibility buttons named by their id. A fresh
// BERRRY_TEST_RUN, so the installed app's data is not touched.
final class BackKeyTests: XCTestCase {
    private func open(_ spec: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_SPEC"] = spec
        app.launch()
        return app
    }

    private func attach(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name; shot.lifetime = .keepAlways; add(shot)
    }

    // Tap the zone `id`, then it must be gone: the screen popped.
    private func leave(_ app: XCUIApplication, _ id: String, _ name: String) {
        let key = app.buttons[id].firstMatch
        XCTAssertTrue(key.waitForExistence(timeout: 15), "\(name): no \(id) zone")
        attach(name + " before")
        key.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        let gone = NSPredicate(format: "exists == false")
        expectation(for: gone, evaluatedWith: app.buttons[id].firstMatch)
        waitForExpectations(timeout: 10)
        attach(name + " after")
    }

    // The pixels of `rect` (points) in a fresh screenshot.
    private func pixels(_ rect: CGRect) -> Data {
        let image = XCUIScreen.main.screenshot().image
        guard let full = image.cgImage else { return Data() }
        let s = image.scale
        let px = CGRect(x: rect.minX * s, y: rect.minY * s, width: rect.width * s, height: rect.height * s).integral
        guard let cg = full.cropping(to: px), let data = cg.dataProvider?.data as Data? else { return Data() }
        return data
    }

    // layout() screens keep their hits in layers, which the iOS host does not
    // expose to accessibility (no buttons at all on those screens): tap the
    // fallback key where it is drawn, the header's Back corner, and the
    // screen must change under it.
    private func leaveByCorner(_ app: XCUIApplication, _ name: String) {
        Thread.sleep(forTimeInterval: 4)          // first frames + the key's reconcile
        let corner = CGRect(x: 8, y: 36, width: 56, height: 56)
        let before = pixels(corner)
        attach(name + " before")
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: corner.midX, dy: corner.midY)).tap()
        Thread.sleep(forTimeInterval: 2)
        attach(name + " after")
        XCTAssertNotEqual(before, pixels(corner), "\(name): the screen did not change after a tap on the key")
    }

    func testNeonViceOwnBack() {
        leave(open("app.neonvice@full()"), "back_btn", "Neon Vice")
    }

    // A widget agents show in a modal, opened on its own: plain render path.
    func testFallbackKeyOnCitypick() {
        leaveByCorner(open("app.citypick@full()"), "citypick fallback")
    }

    // The same through a layout() tree: the key is a card over the tree.
    func testFallbackKeyOnRoadtrip() {
        leaveByCorner(open("app.roadtrip@full()"), "roadtrip fallback")
    }
}
