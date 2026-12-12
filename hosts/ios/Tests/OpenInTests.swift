import XCTest

// Photos, linked folders and Open in Berrry on hardware
// (docs/ios-berrry-os.md, "Photos, folders and Open in Berrry").
// Each test drives the system UI it needs (the Photos prompt, the folder
// picker, the Photos app's share sheet) and attaches screenshots; nothing is
// asserted about the person's own photos beyond "there is at least one".
// Run one at a time: -only-testing:BerrryUITests/OpenInTests/<name>.
// OPENIN_FOLDER (TEST_RUNNER_OPENIN_FOLDER): the folder to pick under
// On My iPhone/iPad (default "Berrry"; created by the test when missing).
final class OpenInTests: XCTestCase {
    private func shot(_ name: String) {
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = name; a.lifetime = .keepAlways; add(a)
    }
    private func dump(_ app: XCUIApplication, _ name: String) {
        let a = XCTAttachment(string: app.debugDescription)
        a.name = name; a.lifetime = .keepAlways; add(a)
    }
    private func launch(_ open: String?) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        if let open = open { app.launchEnvironment["BERRRY_TEST_OPEN"] = open }
        app.launch()
        return app
    }
    private func zone(_ app: XCUIApplication, prefix: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix)).firstMatch
    }
    // The Photos prompt: "Allow Full Access" (iOS 17+), "Allow Access to All
    // Photos" (14-16), or plain "Allow" / "OK".
    private func allowPhotos() -> Bool {
        let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = sb.alerts.firstMatch
        guard alert.waitForExistence(timeout: 8) else { return false }
        for label in ["Allow Full Access", "Allow Access to All Photos", "Allow", "OK"] {
            let b = alert.buttons[label]
            if b.exists { b.tap(); return true }
        }
        dump(sb, "photos alert")
        return false
    }

    func testPhotosLibraryInGallery() {
        let app = XCUIApplication()
        app.resetAuthorizationStatus(for: .photos)
        let g = launch("berrry://app.gallery@full")
        _ = app
        if g.buttons["photos_allow"].waitForExistence(timeout: 15) {
            shot("Gallery before access")
            g.buttons["photos_allow"].tap()
            XCTAssertTrue(allowPhotos(), "no Photos prompt")
        }
        XCTAssertTrue(g.buttons["albums"].waitForExistence(timeout: 15))
        sleep(4)
        shot("Gallery: Recents from the photo library")
        g.buttons["albums"].tap()
        sleep(3)
        shot("Gallery: albums")
        dump(g, "albums tree")
        let album = zone(g, prefix: "album:")
        XCTAssertTrue(album.waitForExistence(timeout: 10))
        album.tap()
        sleep(3)
        let photo = zone(g, prefix: "img:")
        XCTAssertTrue(photo.waitForExistence(timeout: 15), "no thumbnail")
        photo.tap()
        sleep(4)
        shot("Gallery: one library photo")
    }

    func testFolderPickAndWrite() {
        let name = ProcessInfo.processInfo.environment["OPENIN_FOLDER"] ?? "Berrry"
        let app = launch("berrry://app.files@full")
        XCTAssertTrue(app.buttons["folder_add"].waitForExistence(timeout: 15))
        shot("Files before the pick")
        app.buttons["folder_add"].tap()
        sleep(3)
        dump(app, "picker")
        // Browse > On My iPhone/iPad > <name> > Open.
        let browse = app.buttons["Browse"]
        if browse.exists { browse.tap(); sleep(1); if browse.exists { browse.tap(); sleep(1) } }
        let local = app.cells.matching(NSPredicate(format: "label BEGINSWITH 'On My'")).firstMatch
        if local.waitForExistence(timeout: 5) { local.tap(); sleep(2) }
        var folder = app.cells.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        if !folder.waitForExistence(timeout: 4) {
            // Make it: the picker's New Folder button, then the name.
            let create = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'New Folder'")).firstMatch
            if create.exists { create.tap(); sleep(1); app.typeText(name + "\n"); sleep(2) }
            folder = app.cells.matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        }
        dump(app, "picker in On My")
        XCTAssertTrue(folder.waitForExistence(timeout: 5), "no folder " + name)
        folder.tap()
        sleep(2)
        shot("Picker inside the folder")
        let open = app.buttons["Open"]
        XCTAssertTrue(open.waitForExistence(timeout: 5))
        open.tap()
        sleep(4)
        shot("Files: the linked folder")
        // A write from the terminal into the folder link, then Files again.
        app.terminate()
        let term = launch("berrry://app.terminal@full")
        sleep(8)
        term.typeText("echo written-by-berrry > ~/folders/\(name)/berrry-write-test.txt && ls -la ~/folders/\(name)/\n")
        sleep(4)
        shot("Terminal: write into the linked folder")
        term.terminate()
        let files = launch("berrry://app.files@full")
        sleep(5)
        let row = files.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'row:'")).element(boundBy: 0)
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        shot("Files: Documents with the linked folder")
        dump(files, "files rows")
    }

    // Share one photo from the Photos app to Berrry. `attach` = pick the
    // first recent session instead of a new one.
    private func shareFromPhotos(_ app: XCUIApplication, label: String) -> Bool {
        let photos = XCUIApplication(bundleIdentifier: "com.apple.mobileslideshow")
        photos.activate()
        sleep(3)
        let cell = photos.cells.matching(NSPredicate(format: "identifier BEGINSWITH 'PXGGridLayout' OR label CONTAINS 'Photo'")).firstMatch
        let first = cell.exists ? cell : photos.images.firstMatch
        if !first.waitForExistence(timeout: 8) { dump(photos, "photos app"); return false }
        first.tap()
        sleep(2)
        let share = photos.buttons["Share"]
        if !share.waitForExistence(timeout: 5) { dump(photos, "photo view"); return false }
        share.tap()
        sleep(3)
        var target = photos.cells.matching(NSPredicate(format: "label == 'Berrry'")).firstMatch
        if !target.exists { target = photos.buttons.matching(NSPredicate(format: "label == 'Berrry'")).firstMatch }
        if !target.waitForExistence(timeout: 5) {
            // Not in the first row: More (the last app cell) lists every target.
            dump(photos, "share sheet " + label)
            shot("Share sheet without Berrry")
            return false
        }
        shot("Share sheet " + label)
        target.tap()
        sleep(6)
        return true
    }

    func testShareFromPhotosNewAndAttach() {
        let app = launch(nil)
        sleep(6)
        XCTAssertTrue(shareFromPhotos(app, label: "new"))
        let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        if sb.alerts.firstMatch.exists { dump(sb, "open alert"); sb.alerts.firstMatch.buttons.element(boundBy: 1).tap(); sleep(3) }
        if app.state != .runningForeground { app.activate(); sleep(3) }
        let fresh = zone(app, prefix: "new:")
        XCTAssertTrue(fresh.waitForExistence(timeout: 15), "no chooser")
        shot("Chooser after a share from Photos")
        dump(app, "chooser")
        fresh.tap()
        sleep(10)
        shot("Terminal: new agent session with the shared photo")

        XCTAssertTrue(shareFromPhotos(app, label: "attach"))
        if app.state != .runningForeground { app.activate(); sleep(3) }
        XCTAssertTrue(app.buttons["attach"].waitForExistence(timeout: 15))
        app.buttons["attach"].tap()
        sleep(2)
        shot("Attach: recent sessions")
        let sess = zone(app, prefix: "sess:")
        XCTAssertTrue(sess.waitForExistence(timeout: 10))
        sess.tap()
        sleep(8)
        shot("Terminal: attached session with the shared photo")
    }
}
