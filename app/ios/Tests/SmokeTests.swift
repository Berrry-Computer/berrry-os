import XCTest

final class SmokeTests: XCTestCase {
    func testLauncherNotesAndPersistence() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<5 {
            if app.buttons["back_btn"].exists { app.buttons["back_btn"].tap() } else { break }
        }
        // First launch dashboard -> app grid. No unsupported phone tile.
        if !app.buttons["Notes"].exists { app.buttons["_page_next"].tap() }
        XCTAssertFalse(app.buttons["Phone"].exists)
        XCTAssertTrue(app.buttons["Notes"].waitForExistence(timeout: 5))
        let grid = XCTAttachment(screenshot: app.screenshot())
        grid.name = "iPad app grid"; grid.lifetime = .keepAlways; add(grid)
        app.buttons["Notes"].tap()
        XCTAssertTrue(app.buttons["note:1"].waitForExistence(timeout: 5))
        app.buttons["note:1"].tap()
        XCTAssertTrue(app.buttons["kbd:a"].waitForExistence(timeout: 5))
        app.buttons["kbd:a"].tap()
        app.buttons["kbd:b"].tap()
        let editor = XCTAttachment(screenshot: app.screenshot())
        editor.name = "iPad note editor and keyboard"; editor.lifetime = .keepAlways; add(editor)
        // Exit editor, then notes. Reopen and verify the editor is reachable.
        app.buttons["back_btn"].tap()
        app.buttons["back_btn"].tap()
        XCTAssertTrue(app.buttons["Notes"].waitForExistence(timeout: 5))
        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["Notes"].waitForExistence(timeout: 5))
        app.buttons["Notes"].tap()
        XCTAssertTrue(app.buttons["note:1"].waitForExistence(timeout: 5))
        app.buttons["note:1"].tap()
        let restored = XCTAttachment(screenshot: app.screenshot())
        restored.name = "Restored note text"; restored.lifetime = .keepAlways; add(restored)
        app.buttons["back_btn"].tap()
        app.buttons["back_btn"].tap()
        // One swipe must move one page, not a drag-end plus a second fling.
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end)
        XCTAssertFalse(app.buttons["Notes"].exists)
        app.buttons["_page_next"].tap()
        XCTAssertTrue(app.buttons["Notes"].waitForExistence(timeout: 5))
    }
}
