import XCTest

final class SmokeTests: XCTestCase {
    func testMicrophonePermissionDenial() {
        let app = XCUIApplication()
        app.resetAuthorizationStatus(for: .microphone)
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Tuner"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Tuner"].tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        alert.denyButton.tap()
        XCTAssertTrue(app.buttons["mic_retry"].waitForExistence(timeout: 5))
        app.buttons["mic_retry"].tap()
        XCTAssertTrue(app.buttons["mic_retry"].waitForExistence(timeout: 5))
        let tuner = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        tuner.name = "Tuner microphone denial"; tuner.lifetime = .keepAlways; add(tuner)
        app.buttons["Back"].tap()
        for _ in 0..<8 {
            if app.buttons["Recorder"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        app.buttons["Recorder"].tap()
        XCTAssertTrue(app.buttons["rec_btn"].waitForExistence(timeout: 5))
        app.buttons["rec_btn"].tap()
        XCTAssertFalse(app.buttons["stop_btn"].waitForExistence(timeout: 2))
        let recorder = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        recorder.name = "Recorder microphone denial"; recorder.lifetime = .keepAlways; add(recorder)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Recorder"].waitForExistence(timeout: 5))
    }
    func testClockTimerBackgroundNotification() {
        let app=XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Clock"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Clock"].tap(); app.buttons["tab_2"].tap()
        app.buttons["timer_key_Clear"].tap()
        app.buttons["timer_key_1"].tap(); app.buttons["timer_key_5"].tap()
        let editor=XCTAttachment(screenshot:XCUIScreen.main.screenshot())
        editor.name="Clock touch timer"; editor.lifetime = .keepAlways; add(editor)
        app.buttons["timer_start"].tap()
        let springboard=XCUIApplication(bundleIdentifier:"com.apple.springboard")
        let alert=springboard.alerts.firstMatch
        if alert.waitForExistence(timeout:2) { alert.allowButton.tap() }
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Clock"].waitForExistence(timeout:5))
        XCUIDevice.shared.press(.home)
        // The banner may fold title and body into one label (iOS 16 hardware).
        let banner=springboard.descendants(matching:.any).matching(NSPredicate(format:"label CONTAINS %@", "Timer finished")).firstMatch
        if !banner.waitForExistence(timeout:25) { print("TIMER_BANNER_MISSING\n" + springboard.debugDescription) }
        XCTAssertTrue(banner.exists)
        let delivered=XCTAttachment(screenshot:XCUIScreen.main.screenshot())
        delivered.name="Timer notification while Berrry is backgrounded"; delivered.lifetime = .keepAlways; add(delivered)
        banner.tap()
        XCTAssertTrue(app.buttons["alarm_dismiss"].waitForExistence(timeout:5))
        app.buttons["alarm_dismiss"].tap()
        app.buttons["timer_reset"].tap()
    }
    func testClockNativeAlarms() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Clock"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Clock"].tap()
        app.buttons["tab_1"].tap()
        app.buttons["add_alarm"].tap()
        app.buttons["ahour_up"].tap()
        app.buttons["amin_up"].tap()
        app.buttons["arep_weekdays"].tap()
        let form = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        form.name = "Clock touch alarm editor"; form.lifetime = .keepAlways; add(form)
        app.buttons["alarm_save"].tap()
        let alert = XCUIApplication(bundleIdentifier:"com.apple.springboard").alerts.firstMatch
        if alert.waitForExistence(timeout: 3) { alert.allowButton.tap() }
        XCTAssertTrue(app.buttons["atoggle_0"].waitForExistence(timeout: 5))
        app.buttons["atoggle_0"].tap()
        app.buttons["atoggle_0"].tap()
        let list = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        list.name = "Clock scheduled weekday alarm"; list.lifetime = .keepAlways; add(list)
        app.buttons["adel_0"].tap()
        expectation(for:NSPredicate { _,_ in !app.buttons["atoggle_0"].exists }, evaluatedWith:app)
        waitForExpectations(timeout:5)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Clock"].waitForExistence(timeout:5))
    }
    func testChordsPCMControls() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Chords"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Chords"].tap()
        XCTAssertTrue(app.buttons["menu"].waitForExistence(timeout: 5))
        app.buttons["menu"].tap()
        app.buttons["menu_strum"].tap()
        app.buttons["bpm_up"].tap()
        let progression = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        progression.name = "Chords native PCM progression"; progression.lifetime = .keepAlways; add(progression)
        app.buttons["menu_strum"].tap()
        app.buttons["metro"].tap()
        app.buttons["bpm_down"].tap()
        let metronome = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        metronome.name = "Chords native PCM metronome"; metronome.lifetime = .keepAlways; add(metronome)
        app.buttons["Back"].tap()
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Chords"].waitForExistence(timeout: 5))
    }
    func testCameraQRControls() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_CAMERA_QR_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Camera"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Camera"].tap()
        XCTAssertTrue(app.buttons["qr_copy"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["qr_open"].exists)
        XCTAssertTrue(app.buttons["shutter"].exists)
        app.buttons["qr_copy"].tap()
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Camera QR controls - injected metadata fixture"
        screenshot.lifetime = .keepAlways; add(screenshot)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Camera"].waitForExistence(timeout: 5))
    }
    func testQRScanUsesNativeCameraDetector() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_CAMERA_QR_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["QR Scan"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["QR Scan"].tap()
        XCTAssertTrue(app.buttons["copy"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["open"].exists)
        XCTAssertTrue(app.buttons["again"].exists)
        XCTAssertTrue(app.buttons["share"].exists)  // iOS has env.share since a86916e9
        app.buttons["copy"].tap()
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "QR Scan - native detector fixture"
        screenshot.lifetime = .keepAlways; add(screenshot)
    }
    func testCameraUnavailableAndGallery() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_CAMERA_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Camera"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Camera"].tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if alert.waitForExistence(timeout: 3) { alert.allowButton.tap() }
        // The simulator has no camera (Retry); hardware opens a live preview.
        let cameraUp = NSPredicate { _, _ in app.buttons["camera_retry"].exists || app.buttons["focus_preview"].exists }
        expectation(for: cameraUp, evaluatedWith: app); waitForExpectations(timeout: 10)
        // A failed camera shows one message with Retry + Gallery and hides the
        // capture controls; a live preview has the full control row.
        if app.buttons["focus_preview"].exists {
            app.buttons["timer"].tap()
            app.buttons["bw"].tap()
        } else {
            XCTAssertFalse(app.buttons["shutter"].exists)
        }
        app.buttons["open_gallery"].tap()
        // Tiles are keyed by path ("img:<hash>"), not by position.
        let firstImage = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'img:'")).firstMatch
        XCTAssertTrue(firstImage.waitForExistence(timeout: 5))
        firstImage.tap()
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "App-owned camera photo in Gallery"; screenshot.lifetime = .keepAlways; add(screenshot)
        app.buttons["Back"].tap()
        app.buttons["Back"].tap()
        expectation(for: cameraUp, evaluatedWith: app); waitForExpectations(timeout: 10)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Camera"].waitForExistence(timeout: 5))
    }
    func testCalendarCreateAndOpenEvent() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_CALENDAR_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Calendar"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Calendar"].tap()
        XCTAssertTrue(app.buttons["add_event"].waitForExistence(timeout: 5))
        app.buttons["add_event"].tap()
        XCTAssertTrue(app.buttons["title_input"].waitForExistence(timeout: 5))
        app.buttons["title_input"].tap()
        XCTAssertTrue(latinKeyboard(app, "t"))
        for letter in ["t", "e", "s", "t"] { app.keyboards.keys[letter].tap() }
        app.buttons["save"].tap()
        XCTAssertTrue(app.buttons["edit_0"].waitForExistence(timeout: 5))
        app.buttons["edit_0"].tap()
        // A row opens the read-only Event page; its Edit opens the editor.
        XCTAssertTrue(app.buttons["ev_edit"].waitForExistence(timeout: 5))
        app.buttons["ev_edit"].tap()
        XCTAssertTrue(app.buttons["title_input"].waitForExistence(timeout: 5))
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Calendar event editor"; screenshot.lifetime = .keepAlways; add(screenshot)
        app.buttons["hr_plus"].tap()
        app.buttons["save"].tap()
        XCTAssertTrue(app.buttons["edit_0"].waitForExistence(timeout: 5))
        app.buttons["edit_0"].tap()
        // A row opens the read-only Event page; its Edit opens the editor.
        XCTAssertTrue(app.buttons["ev_edit"].waitForExistence(timeout: 5))
        app.buttons["ev_edit"].tap()
        XCTAssertTrue(app.buttons["title_input"].waitForExistence(timeout: 5))
        let updated = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        updated.name = "Updated calendar event"; updated.lifetime = .keepAlways; add(updated)
        app.buttons["cancel"].tap()
        app.buttons["del_0"].tap()
        expectation(for: NSPredicate { _, _ in !app.buttons["edit_0"].exists }, evaluatedWith: app)
        waitForExpectations(timeout: 5)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Calendar"].waitForExistence(timeout: 5))
    }
    func testCalendarPermissionDenial() {
        let app = XCUIApplication()
        app.resetAuthorizationStatus(for: .calendar)
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Calendar"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Calendar"].tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        alert.denyButton.tap()
        // iOS asks once: after a no, only Settings turns access back on.
        XCTAssertTrue(app.buttons["cal_settings"].waitForExistence(timeout: 5))
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Calendar"].waitForExistence(timeout: 5))
    }
    func testContactsBrowseAndAdd() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_CONTACTS_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Contacts"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Contacts"].tap()
        XCTAssertTrue(app.buttons["contact:0"].waitForExistence(timeout: 5))
        app.buttons["contact:0"].tap()
        XCTAssertTrue(app.buttons["call_btn"].waitForExistence(timeout: 5))
        app.buttons["Back"].tap()
        app.buttons["add_new"].tap()
        XCTAssertTrue(latinKeyboard(app, "z"))
        for letter in ["z", "o", "e"] { app.keyboards.keys[letter].tap() }
        app.buttons["save"].tap()
        XCTAssertTrue(app.buttons["contact:1"].waitForExistence(timeout: 5))
        app.buttons["search"].tap()
        XCTAssertTrue(latinKeyboard(app, "z"))
        app.keyboards.keys["z"].tap()
        XCTAssertFalse(app.buttons["contact:1"].exists)
        app.buttons["contact:0"].tap()
        XCTAssertFalse(app.buttons["call_btn"].exists)
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "New phoneless contact"; screenshot.lifetime = .keepAlways; add(screenshot)
        app.buttons["Back"].tap()
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Contacts"].waitForExistence(timeout: 5))
    }
    func testContactsPermissionDenial() {
        let app = XCUIApplication()
        app.resetAuthorizationStatus(for: .contacts)
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Contacts"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Contacts"].tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        alert.denyButton.tap()
        XCTAssertTrue(app.buttons["contacts_settings"].waitForExistence(timeout: 5))
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Contacts"].waitForExistence(timeout: 5))
    }
    func testSystemInfoConnectivityAndSettings() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        func openTile(_ label: String) {
            for _ in 0..<8 {
                if app.buttons[label].waitForExistence(timeout: 1) || !app.buttons["_page_next"].exists { break }
                app.buttons["_page_next"].tap()
            }
            XCTAssertTrue(app.buttons[label].waitForExistence(timeout: 2), "\(label) tile is hidden")
            app.buttons[label].tap()
        }
        func capture(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = name; shot.lifetime = .keepAlways; add(shot)
        }
        // Launcher order (Essentials, then More: Connectivity, Sound, System);
        // the pager only moves forward here.
        // An LCD host has no e-ink refresh modes.
        openTile("Settings")
        XCTAssertTrue(app.buttons["set:clockFormat:24h"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["set:refreshRate:fast"].exists)
        capture("Settings without e-ink refresh")
        app.buttons["Back"].tap()
        // Read-only network path: shown on iOS, no radio toggles.
        openTile("Connectivity")
        XCTAssertTrue(app.buttons["Back"].waitForExistence(timeout: 5))
        sleep(1)
        XCTAssertFalse(app.buttons["wifi_toggle"].exists)
        capture("Connectivity path status")
        app.buttons["Back"].tap()
        // Volume and route are reported, never set: no ringer-mode buttons.
        openTile("Sound")
        XCTAssertTrue(app.buttons["Back"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["mode_0"].exists)
        capture("Sound volume status")
        app.buttons["Back"].tap()
        openTile("System")
        XCTAssertTrue(app.buttons["Back"].waitForExistence(timeout: 5))
        capture("System info on iOS")
        app.buttons["Back"].tap()
    }
    // iPhone hardware only: iPad and the simulator have no tel:/sms: handlers,
    // so the tiles are hidden there. Never taps Call or Send.
    func testPhoneAndMessagesHandoffOnIPhone() throws {
        #if targetEnvironment(simulator)
        throw XCTSkip("Needs an iPhone")
        #else
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("Needs an iPhone") }
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        func openTile(_ label: String) {
            for _ in 0..<8 {
                if app.buttons[label].waitForExistence(timeout: 1) || !app.buttons["_page_next"].exists { break }
                app.buttons["_page_next"].tap()
            }
            XCTAssertTrue(app.buttons[label].waitForExistence(timeout: 2), "\(label) tile is hidden")
            app.buttons[label].tap()
        }
        func capture(_ name: String) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = name; shot.lifetime = .keepAlways; add(shot)
        }
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        // Phone: the dialled number goes to the system call prompt.
        openTile("Phone")
        XCTAssertTrue(app.buttons["key_1"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["tab_recent"].exists) // no call log on iOS
        app.buttons["key_1"].tap()
        app.buttons["call_btn"].tap()
        let prompt = springboard.alerts.firstMatch
        let cancel = springboard.buttons.labeled("Cancel", "Скасувати")
        XCTAssertTrue(cancel.waitForExistence(timeout: 10), "No system call prompt")
        capture("System call prompt")
        if prompt.exists { XCTAssertTrue(prompt.label.contains("1") || prompt.debugDescription.contains("1")) }
        cancel.tap()
        XCTAssertTrue(app.buttons["call_btn"].waitForExistence(timeout: 5))
        app.buttons["Back"].tap()
        // SMS: compose here, review in the system sheet, cancel without sending.
        openTile("Messages")
        XCTAssertTrue(app.buttons["compose_body"].waitForExistence(timeout: 5))
        app.buttons["compose_body"].tap()
        XCTAssertTrue(latinKeyboard(app, "h"))
        for letter in ["h", "i"] { app.keyboards.keys[letter].tap() }
        app.buttons["compose_send"].tap()
        let sheetCancel = app.buttons.labeled("Cancel", "Скасувати")
        XCTAssertTrue(sheetCancel.waitForExistence(timeout: 10), "No Messages compose sheet")
        capture("Messages compose sheet")
        sheetCancel.tap()
        XCTAssertTrue(app.buttons["compose_send"].waitForExistence(timeout: 5))
        capture("Back in SMS after cancel")
        app.buttons["Back"].tap()
        #endif
    }
    func testScreenLightControlsAndExit() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Flashlight"].exists { break }
            app.buttons["_page_next"].tap()
        }
        XCTAssertTrue(app.buttons["Flashlight"].exists)
        app.buttons["Flashlight"].tap()
        XCTAssertTrue(app.buttons["screen_toggle"].waitForExistence(timeout: 5))
        app.buttons["screen_toggle"].tap()
        XCTAssertTrue(app.buttons["brightness_down"].waitForExistence(timeout: 5))
        app.buttons["brightness_down"].tap()
        app.buttons["brightness_up"].tap()
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Screen light controls"; screenshot.lifetime = .keepAlways; add(screenshot)
        app.buttons["screen_exit"].firstMatch.tap()
        XCTAssertTrue(app.buttons["screen_toggle"].waitForExistence(timeout: 5))
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Flashlight"].waitForExistence(timeout: 5))
    }
    func testMapRenderingSearchAndNavigation() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        print("MAP_TEST_RUN=" + run)
        app.resetAuthorizationStatus(for: .location)
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launchEnvironment["BERRRY_MAP_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Map"].exists { break }
            app.buttons["_page_next"].tap()
        }
        XCTAssertTrue(app.buttons["Map"].exists)
        app.buttons["Map"].tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        alert.denyButton.tap()
        XCTAssertTrue(app.buttons["zoom_in"].waitForExistence(timeout: 5))
        app.buttons["zoom_in"].tap()
        app.swipeLeft()
        let map = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        map.name = "Map fixture roads and park"; map.lifetime = .keepAlways; add(map)
        app.buttons["search_btn"].tap()
        XCTAssertTrue(latinKeyboard(app, "f"))
        for letter in ["f", "i", "x", "t", "u", "r", "e"] { app.keyboards.keys[letter].tap() }
        app.buttons["go"].tap()
        XCTAssertTrue(app.buttons["r:0"].waitForExistence(timeout: 10))
        app.buttons["r:0"].tap()
        // A result opens its place card, which replaces the zoom controls;
        // the first Back closes the card, not the map.
        XCTAssertTrue(app.buttons["card_dir"].waitForExistence(timeout: 5))
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["zoom_out"].waitForExistence(timeout: 5))
        app.buttons["zoom_out"].tap()
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Map"].waitForExistence(timeout: 5))
    }
    // Drag and pinch move the map's layer texture with the fingers; tiles are
    // redrawn when the gesture lands (pinch snaps to a whole zoom).
    func testMapDragAndPinch() {
        let app = XCUIApplication()
        app.resetAuthorizationStatus(for: .location)
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_MAP_FIXTURE"] = "1"
        app.launchEnvironment["BERRRY_TRACE_FRAMES"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Map"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Map"].tap()
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if alert.waitForExistence(timeout: 10) { alert.denyButton.tap() }
        XCTAssertTrue(app.buttons["zoom_in"].waitForExistence(timeout: 5))
        func shot(_ name: String) {
            let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            a.name = name; a.lifetime = .keepAlways; add(a)
        }
        shot("map before")
        let mid = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        mid.press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.35)),
                  withVelocity: 300, thenHoldForDuration: 0.3)
        shot("map after drag")
        app.pinch(withScale: 2.2, velocity: 1.5)
        sleep(1)
        shot("map after pinch out")
        app.pinch(withScale: 0.45, velocity: -1.5)
        sleep(1)
        shot("map after pinch in")
        XCTAssertTrue(app.buttons["zoom_in"].exists)
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Map"].waitForExistence(timeout: 5))
    }
    func testWeatherLocationPermissionDenial() {
        let app = XCUIApplication()
        app.resetAuthorizationStatus(for: .location)
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Weather"].exists { break }
            app.buttons["_page_next"].tap()
        }
        XCTAssertTrue(app.buttons["Weather"].exists)
        app.buttons["Weather"].tap()
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = system.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        let denied = alert.denyButton
        XCTAssertTrue(denied.exists)
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Weather location permission"; screenshot.lifetime = .keepAlways; add(screenshot)
        denied.tap()
        XCTAssertTrue(app.buttons["Back"].waitForExistence(timeout: 5))
        app.buttons["Back"].tap()
        XCTAssertTrue(app.buttons["Weather"].waitForExistence(timeout: 5))
    }
    func testNotesReflowAfterRotation() {
        XCUIDevice.shared.orientation = .portrait
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        XCTAssertTrue(app.buttons["_page_next"].waitForExistence(timeout: 5))
        for _ in 0..<8 {
            if app.buttons["Notes"].exists { break }
            app.buttons["_page_next"].tap()
        }
        // A tap in the first frames after launch can land before the launcher
        // has settled; retry once rather than fail on startup timing.
        app.buttons["Notes"].tap()
        if !app.buttons["note:1"].waitForExistence(timeout: 3), app.buttons["Notes"].exists {
            app.buttons["Notes"].tap()
        }
        XCTAssertTrue(app.buttons["note:1"].waitForExistence(timeout: 5))
        app.buttons["note:1"].tap()
        // Touch hosts open a note to read; a tap in the body raises the keyboard.
        XCTAssertTrue(app.buttons["notes_editor_body"].waitForExistence(timeout: 5))
        app.buttons["notes_editor_body"].tap()
        XCTAssertTrue(latinKeyboard(app, "a"))
        app.keyboards.keys["a"].tap()
        let portrait = app.keyboards.keys["a"].frame
        XCUIDevice.shared.orientation = .landscapeLeft
        let rotated = NSPredicate { _, _ in app.frame.width > app.frame.height && app.keyboards.keys["a"].frame != portrait }
        expectation(for: rotated, evaluatedWith: app)
        waitForExpectations(timeout: 10)
        XCTAssertTrue(app.keyboards.keys["b"].isHittable)
        app.keyboards.keys["b"].tap()
        expectation(for: NSPredicate { _, _ in
            let size = XCUIScreen.main.screenshot().image.size
            return size.width > size.height
        }, evaluatedWith: app)
        waitForExpectations(timeout: 10)
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Notes landscape reflow"; screenshot.lifetime = .keepAlways; add(screenshot)
        XCUIDevice.shared.orientation = .portrait
        expectation(for: NSPredicate { _, _ in app.frame.height > app.frame.width }, evaluatedWith: app)
        waitForExpectations(timeout: 10)
        XCTAssertTrue(app.keyboards.keys["c"].isHittable)
        app.keyboards.keys["c"].tap()
    }
    func testMusicSystemControls() throws {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_AUDIO_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Music"].exists { break }
            if app.buttons["_page_next"].exists { app.buttons["_page_next"].tap() }
        }
        app.buttons["Music"].tap()
        XCTAssertTrue(app.buttons["track_0"].waitForExistence(timeout: 5))
        app.buttons["track_0"].tap()
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.01))
        let lower = app.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.65))
        top.press(forDuration: 0.05, thenDragTo: lower)
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        if !system.buttons.labeled("Pause", "Призупинити").waitForExistence(timeout: 3), system.buttons["Add Controls"].exists {
            system.buttons["Add Controls"].tap()
            XCTAssertTrue(system.buttons["Add a Control"].waitForExistence(timeout: 5))
            system.buttons["Add a Control"].tap()
            let search = system.searchFields["Search Controls"]
            XCTAssertTrue(search.waitForExistence(timeout: 5))
            search.tap()
            search.typeText("Now Playing")
            let control = system.icons["Now Playing"].firstMatch
            if !control.waitForExistence(timeout: 5) {
                let unavailable = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
                unavailable.name = "System media control unavailable"
                unavailable.lifetime = .keepAlways; add(unavailable)
                print("SYSTEM_AUDIO_UNAVAILABLE\n" + system.debugDescription)
                XCUIDevice.shared.press(.home)
                app.activate()
                throw XCTSkip("This OS control gallery has no Now Playing control; system command dispatch requires device verification")
            }
            control.tap()
            XCUIDevice.shared.press(.home)
            app.activate()
            top.press(forDuration: 0.05, thenDragTo: lower)
        }
        XCTAssertTrue(system.buttons.labeled("Pause", "Призупинити").waitForExistence(timeout: 10))
        // Control Center pages vertically: the media module can sit on a page
        // that is not showing (found in the tree ~2000pt off screen, and Control
        // Center refuses to scroll it into view). Page toward it.
        let pause = system.buttons.labeled("Pause", "Призупинити")
        let upper = system.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        let below = system.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
        // A drag the wrong way closes Control Center: stop once Pause is gone.
        for _ in 0..<4 where pause.exists && !pause.isHittable {
            if pause.frame.minY < 0 { upper.press(forDuration: 0.05, thenDragTo: below) }
            else { below.press(forDuration: 0.05, thenDragTo: upper) }
        }
        if !pause.exists || !pause.isHittable {
            let offscreen = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            offscreen.name = "System media control off screen"
            offscreen.lifetime = .keepAlways; add(offscreen)
            // Reading .frame of a button that is gone fails the test outright.
            print("SYSTEM_AUDIO_OFFSCREEN \(pause.exists ? "\(pause.frame)" : "closed")\n" + system.debugDescription)
            XCUIDevice.shared.press(.home)
            app.activate()
            throw XCTSkip("Control Center keeps Now Playing on a page this test cannot reach; system command dispatch requires device verification")
        }
        print("SYSTEM_AUDIO_CONTROLS\n" + system.debugDescription)
        system.buttons.labeled("Pause", "Призупинити").tap()
        let play = system.buttons.labeled("Play", "Грати")
        if !play.waitForExistence(timeout: 5) { print("SYSTEM_AUDIO_AFTER_PAUSE\n" + system.debugDescription) }
        XCTAssertTrue(play.exists)
        system.buttons.labeled("Play", "Грати").tap()
        XCTAssertTrue(system.buttons.labeled("Pause", "Призупинити").waitForExistence(timeout: 5))
        system.buttons.labeled("Pause", "Призупинити").tap()
        let controls = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        controls.name = "System audio controls"; controls.lifetime = .keepAlways; add(controls)
        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(app.buttons["playpause"].waitForExistence(timeout: 5))
    }
    func testMusicNativeLocalPlaybackControls() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launchEnvironment["BERRRY_AUDIO_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Music"].exists { break }
            if app.buttons["_page_next"].exists { app.buttons["_page_next"].tap() }
        }
        XCTAssertTrue(app.buttons["Music"].exists)
        app.buttons["Music"].tap()
        XCTAssertTrue(app.buttons["track_0"].waitForExistence(timeout: 5))
        app.buttons["track_0"].tap()
        XCTAssertTrue(app.buttons["playpause"].waitForExistence(timeout: 5))
        let playing = XCTAttachment(screenshot: app.screenshot())
        playing.name = "Native local music playback"
        playing.lifetime = .keepAlways
        add(playing)
        XCUIDevice.shared.press(.home)
        let backgroundInterval = expectation(description: "Audio continues past a track boundary in background")
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { backgroundInterval.fulfill() }
        wait(for: [backgroundInterval], timeout: 10)
        XCTAssertEqual(app.state, .runningBackground)
        print("AUDIO_BACKGROUND_RUN=" + run)
        app.activate()
        XCTAssertTrue(app.buttons["playpause"].waitForExistence(timeout: 5))
        app.buttons["playpause"].tap()
        let paused = XCTAttachment(screenshot: app.screenshot())
        paused.name = "Native local music paused"
        paused.lifetime = .keepAlways
        add(paused)
        app.buttons["back_btn"].tap()
        XCTAssertTrue(app.buttons["Music"].waitForExistence(timeout: 5))
    }
    // Background keepalive (docs/background-jobs.md), driven from the Mac:
    // the app comes up on the workdir data dir, BG_JOB_READY gives a
    // TEST_RUNNER_BG_SEED_SECONDS window (default 40) to seed a job over the
    // bridge (vibe-data --ios jobs set ...), then it sits in the background
    // for TEST_RUNNER_BG_SECONDS (default 240) while the Mac queries the
    // bridge; answers past ~30 s mean the process was kept running.
    func testBackgroundJobKeepsRunning() {
        let env = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "bg"
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        app.launch()
        print("BG_JOB_READY")
        Thread.sleep(forTimeInterval: Double(env["BG_SEED_SECONDS"] ?? "40") ?? 40)
        XCUIDevice.shared.press(.home)
        print("BG_JOB_HOME")
        let seconds = Double(env["BG_SECONDS"] ?? "240") ?? 240
        let away = expectation(description: "Background interval")
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { away.fulfill() }
        wait(for: [away], timeout: seconds + 30)
        print("BG_JOB_STATE=\(app.state.rawValue)")
        app.activate()
        print("BG_JOB_BACK")
        Thread.sleep(forTimeInterval: 5)
        let back = XCTAttachment(screenshot: app.screenshot())
        back.name = "Back from background"
        back.lifetime = .keepAlways
        add(back)
    }
    func testFilesDocumentPickerAndCancellation() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Files"].exists { break }
            if app.buttons["_page_next"].exists { app.buttons["_page_next"].tap() }
        }
        XCTAssertTrue(app.buttons["Files"].exists)
        app.buttons["Files"].tap()
        XCTAssertTrue(app.buttons["documents_home"].waitForExistence(timeout: 5))
        app.buttons["documents_home"].tap()
        app.buttons["documents_import"].tap()
        XCTAssertTrue(app.buttons.labeled("Cancel", "Скасувати").waitForExistence(timeout: 10))
        app.buttons.labeled("Cancel", "Скасувати").tap()
        XCTAssertTrue(app.buttons["documents_import"].waitForExistence(timeout: 5))
        app.buttons["documents_import"].tap()
        let cancel = app.buttons.labeled("Cancel", "Скасувати")
        XCTAssertTrue(cancel.waitForExistence(timeout: 10))
        cancel.tap()
        let sheetDismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: cancel)
        XCTAssertEqual(XCTWaiter.wait(for: [sheetDismissed], timeout: 5), .completed)
        XCTAssertTrue(app.buttons["documents_import"].waitForExistence(timeout: 5))
        app.buttons["documents_import"].tap()
        XCTAssertTrue(cancel.waitForExistence(timeout: 10), "Import must reopen after cancelling the sheet")
        cancel.tap()
        let files = XCTAttachment(screenshot: app.screenshot())
        files.name = "Files import controls after picker cancellation"
        files.lifetime = .keepAlways
        add(files)
    }
    func testFilesLocalProviderImportAndExport() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launchEnvironment["BERRRY_DOCUMENT_FIXTURE"] = "1"
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Files"].exists { break }
            if app.buttons["_page_next"].exists { app.buttons["_page_next"].tap() }
        }
        app.buttons["Files"].tap()
        app.buttons["documents_home"].tap()
        app.buttons["documents_import"].tap()
        // "On My iPad" is localized, identifier included.
        let local = app.cells.matching(NSPredicate(format: "identifier BEGINSWITH 'DOC.sidebar.item.' AND identifier CONTAINS 'iPad'")).firstMatch
        if !local.waitForExistence(timeout: 10) { print("FILES_SIDEBAR_MISSING\n" + app.debugDescription) }
        XCTAssertTrue(local.exists)
        local.tap()
        let folder = app.cells.matching(NSPredicate(format: "label BEGINSWITH %@", "Berrry")).firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 10))
        folder.tap()
        let fixture = app.cells.matching(NSPredicate(format: "label CONTAINS %@", "Transfer-" + run)).firstMatch
        XCTAssertTrue(fixture.waitForExistence(timeout: 10))
        fixture.tap()
        let open = app.buttons.labeled("Open", "Відкрити")
        if open.waitForExistence(timeout: 2) { open.tap() }
        let pickerGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.buttons.labeled("Cancel", "Скасувати"))
        XCTAssertEqual(XCTWaiter.wait(for: [pickerGone], timeout: 10), .completed)
        XCTAssertTrue(app.buttons["documents_import"].waitForExistence(timeout: 5))
        print("DOCUMENT_TRANSFER_RUN=" + run)
        XCTAssertTrue(app.buttons["documents_open"].waitForExistence(timeout: 5))
        app.buttons["documents_open"].tap()
        XCTAssertTrue(app.buttons["file_export"].waitForExistence(timeout: 5))
        app.buttons["file_export"].tap()
        XCTAssertTrue(app.buttons.labeled("Cancel", "Скасувати").waitForExistence(timeout: 10))
        local.tap()
        XCTAssertTrue(folder.waitForExistence(timeout: 10))
        folder.tap()
        let destination = app.cells.matching(NSPredicate(format: "label BEGINSWITH %@", "data,")).firstMatch
        XCTAssertTrue(destination.waitForExistence(timeout: 10))
        destination.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "data,")).firstMatch.waitForExistence(timeout: 5))
        app.buttons.labeled("Save", "Зберегти").tap()
        let exportGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.buttons.labeled("Cancel", "Скасувати"))
        XCTAssertEqual(XCTWaiter.wait(for: [exportGone], timeout: 10), .completed)
        XCTAssertTrue(app.buttons["file_export"].waitForExistence(timeout: 5))
        let result = XCTAttachment(screenshot: app.screenshot())
        result.name = "Imported document after export through local Files provider"
        result.lifetime = .keepAlways
        add(result)
    }
    func testLocalTerminalKeyboardAndOutput() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Terminal"].exists { break }
            if app.buttons["_page_next"].exists { app.buttons["_page_next"].tap() }
        }
        XCTAssertTrue(app.buttons["Terminal"].exists)
        app.buttons["Terminal"].tap()
        // A touch-only device opens the keyboard with the terminal; wait for it
        // to animate in before deciding to toggle it.
        if !app.keyboards.keys["e"].waitForExistence(timeout: 3) { app.buttons["keyboard_btn"].tap() }
        XCTAssertTrue(latinKeyboard(app, "e"))
        for key in ["e", "c", "h", "o", "space", "h", "i", "enter"] {
            app.typeText(key == "space" ? " " : key == "enter" ? "\n" : key)
        }
        let terminal = XCTAttachment(screenshot: app.screenshot())
        terminal.name = "Local iPad terminal command output"
        terminal.lifetime = .keepAlways
        add(terminal)
        XCTAssertTrue(app.buttons["back_btn"].exists)
    }

    // Bare codex, claude and fx open their full-screen UIs in the app's own
    // terminal, the app keeps answering taps, and Ctrl-C returns to the shell.
    // Screenshots are the evidence: the terminal draws pixels, not elements.
    func testTerminalRunsAgentUIs() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Terminal"].exists { break }
            if app.buttons["_page_next"].exists { app.buttons["_page_next"].tap() }
        }
        app.buttons["Terminal"].tap()
        if !app.buttons["native_key_Control"].waitForExistence(timeout: 3) { app.buttons["keyboard_btn"].tap() }
        XCTAssertTrue(app.buttons["native_key_Control"].waitForExistence(timeout: 5))
        for agent in ["codex", "claude", "fx"] {
            app.typeText(agent + "\n")
            sleep(agent == "claude" ? 40 : 20)
            XCTAssertEqual(app.state, .runningForeground, agent)
            XCTAssertTrue(app.buttons["native_key_Control"].isHittable, agent)
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = agent + " full-screen UI"; shot.lifetime = .keepAlways; add(shot)
            for _ in 0..<3 { app.buttons["native_key_Control"].tap(); app.typeText("c"); sleep(2) }
            app.typeText("echo back-from-" + agent + "\n")
            sleep(2)
            let back = XCTAttachment(screenshot: app.screenshot())
            back.name = "shell after " + agent; back.lifetime = .keepAlways; add(back)
        }
    }

    // A terminal flooding output must not stall the main thread: UI taps
    // keep answering while it runs, and Back reaches home.
    func testTerminalFloodKeepsMainResponsive() { terminalResponsiveness(flood: true) }
    func testTerminalIdleResponsiveness() { terminalResponsiveness(flood: false) }

    private func terminalResponsiveness(flood: Bool) {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_MAIN_WATCHDOG"] = "1"   // worst main wait, in the app log
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Terminal"].exists { break }
            if app.buttons["_page_next"].exists { app.buttons["_page_next"].tap() }
        }
        app.buttons["Terminal"].tap()
        // A simulator with its hardware keyboard connected shows no soft keys;
        // typeText then goes through that keyboard (and fails without focus).
        if !app.keyboards.keys["e"].waitForExistence(timeout: 3) { app.buttons["keyboard_btn"].tap() }
        _ = latinKeyboard(app, "e")
        if flood { app.typeText("js -e 'for(;;)print(\"flood flood flood flood flood flood flood\")'\n") }
        Thread.sleep(forTimeInterval: 3)
        var worst = 0.0
        for _ in 0..<4 {
            let t0 = Date()
            app.buttons["keyboard_btn"].tap()
            worst = max(worst, Date().timeIntervalSince(t0))
        }
        let t0 = Date()
        // The first Back blurs the focused terminal; the next one pops it.
        for _ in 0..<3 where !app.buttons["Terminal"].exists { app.buttons["back_btn"].tap() }
        let home = app.buttons["Terminal"].waitForExistence(timeout: 5)
        let back = Date().timeIntervalSince(t0)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "after back flood=\(flood)"; shot.lifetime = .keepAlways; add(shot)
        XCTAssertTrue(home)
        print(String(format: "flood=\(flood): worst tap %.2fs, back to home %.2fs", worst, back))
        XCTAssertLessThan(worst, 3)
        XCTAssertLessThan(back, 3)
    }

    // dev/jsbusy@full spins the JS thread 2s of every 2.1s. Main must not
    // notice: taps return as fast as idle ones, and Back lands once the
    // current spin ends (input policy is JS, so it waits for the thread).
    func testBusyJsKeepsMainResponsive() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_OPEN"] = "berrry://app.jsbusy@full"
        app.launchEnvironment["BERRRY_MAIN_WATCHDOG"] = "1"
        app.launch()
        XCTAssertTrue(app.buttons["back_btn"].waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 3)
        var worst = 0.0
        let empty = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
        for _ in 0..<4 {
            let t0 = Date()
            empty.tap()
            worst = max(worst, Date().timeIntervalSince(t0))
        }
        // Each queued tap gets its own busy frame on the JS thread; let them
        // drain so Back is timed alone (at most one spin plus the pop).
        Thread.sleep(forTimeInterval: 9)
        let t0 = Date()
        app.buttons["back_btn"].tap()
        let home = app.buttons["_page_next"].waitForExistence(timeout: 8)
        let back = Date().timeIntervalSince(t0)
        XCTAssertTrue(home)
        print(String(format: "jsbusy: worst tap %.2fs, back to home %.2fs", worst, back))
        XCTAssertLessThan(worst, 3)
        XCTAssertLessThan(back, 6)
    }

    func testConverterFieldClipboard() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        print("Field clipboard test run: " + run)
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Converter"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Converter"].tap(); app.buttons["value_input"].tap()
        XCTAssertTrue(app.buttons["native_key_Edit"].waitForExistence(timeout:5))
        app.typeText("12.5")
        for action in ["Select All", "Copy", "Cut", "Undo", "Redo", "Paste"] {
            app.buttons["native_key_Edit"].tap(); app.cells.buttons[action].tap()
            if action == "Select All" || action == "Paste" || action == "Undo" || action == "Redo" {
                let shot = XCTAttachment(screenshot:app.screenshot())
                shot.name = "Converter field " + action; shot.lifetime = .keepAlways; add(shot)
            }
        }
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        app.typeText("7")
        app.buttons["Back"].tap()
    }

    func testFxNativeSettings() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        // Fx setup is a Settings row (the agent choice moved there).
        app.launchEnvironment["BERRRY_TEST_SPEC"] = "app.settings@full()"
        app.launch()
        XCTAssertTrue(app.buttons["agent_setup"].waitForExistence(timeout:10))
        app.buttons["agent_setup"].tap()
        XCTAssertTrue(app.alerts["Fx setup"].waitForExistence(timeout:5))
        app.secureTextFields["fx_api_key"].tap()
        app.secureTextFields["fx_api_key"].typeText("fixture-not-a-real-key")
        app.textFields["fx_model"].tap(); app.textFields["fx_model"].typeText("openai/test-model")
        app.alerts["Fx setup"].buttons["Save"].tap()
        app.buttons["agent_setup"].tap()
        XCTAssertTrue(app.alerts["Fx setup"].waitForExistence(timeout:5))
        XCTAssertEqual(app.textFields["fx_model"].value as? String,"openai/test-model")
        XCTAssertTrue(app.alerts["Fx setup"].staticTexts.matching(NSPredicate(format:"label CONTAINS %@","Gateway key saved")).firstMatch.exists)
        let configured = XCTAttachment(screenshot:app.screenshot())
        configured.name = "Fx setup keeps saved key hidden"; configured.lifetime = .keepAlways; add(configured)
        // An invalid replacement must report an error after the setup sheet
        // dismisses, and preserve the previously saved key/model.
        app.textFields["fx_model"].tap()
        app.textFields["fx_model"].typeText(" invalid")
        app.alerts["Fx setup"].buttons["Save"].tap()
        XCTAssertTrue(app.alerts["Fx settings"].waitForExistence(timeout:5))
        XCTAssertTrue(app.alerts["Fx settings"].staticTexts.matching(NSPredicate(format:"label CONTAINS %@","without spaces")).firstMatch.exists)
        app.alerts["Fx settings"].buttons["OK"].tap()
        app.buttons["agent_setup"].tap()
        XCTAssertTrue(app.alerts["Fx setup"].waitForExistence(timeout:5))
        XCTAssertEqual(app.textFields["fx_model"].value as? String,"openai/test-model")
        XCTAssertTrue(app.alerts["Fx setup"].staticTexts.matching(NSPredicate(format:"label CONTAINS %@","Gateway key saved")).firstMatch.exists)
        app.alerts["Fx setup"].buttons["Save"].tap() // Blank key preserves it.
        app.buttons["agent_setup"].tap()
        XCTAssertTrue(app.alerts["Fx setup"].buttons["Remove settings"].waitForExistence(timeout:5))
        app.alerts["Fx setup"].buttons["Remove settings"].tap()
        app.buttons["agent_setup"].tap()
        XCTAssertTrue(app.alerts["Fx setup"].waitForExistence(timeout:5))
        XCTAssertFalse(app.alerts["Fx setup"].buttons["Remove settings"].exists)
        app.alerts["Fx setup"].buttons["Cancel"].tap()
    }

    func testBusyAgentLaunchCanRetry() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["new_agent"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        app.buttons["new_agent"].tap()
        XCTAssertTrue(app.buttons["new_tab"].waitForExistence(timeout:10))
        // Fill every tab slot: "New tab" disappears at MAX_TABS. Counting
        // taps instead left a free slot whenever one tap was lost.
        for _ in 0..<20 where app.buttons["new_tab"].exists { app.buttons["new_tab"].tap() }
        expectation(for:NSPredicate { _,_ in !app.buttons["new_tab"].exists }, evaluatedWith:app)
        waitForExpectations(timeout:10)
        if !app.buttons["native_key_Edit"].exists { app.buttons["keyboard_btn"].tap() }
        XCTAssertTrue(app.buttons["native_key_Control"].waitForExistence(timeout:5))
        app.typeText("cat\n")
        for _ in 0..<3 {
            if app.buttons["new_agent"].exists { break }
            app.buttons["Back"].tap()
        }
        XCTAssertTrue(app.buttons["new_agent"].waitForExistence(timeout:5))
        app.buttons["new_agent"].tap()
        XCTAssertTrue(app.buttons["agent_retry"].waitForExistence(timeout:10))
        let failed = XCTAttachment(screenshot:app.screenshot())
        failed.name = "Busy agent launch retains retry"; failed.lifetime = .keepAlways; add(failed)
        if !app.buttons["native_key_Control"].exists { app.buttons["keyboard_btn"].tap() }
        app.buttons["native_key_Control"].tap(); app.typeText("c")
        app.buttons["agent_retry"].tap()
        expectation(for:NSPredicate { _,_ in !app.buttons["agent_retry"].exists }, evaluatedWith:app)
        waitForExpectations(timeout:10)
        let recovered = XCTAttachment(screenshot:app.screenshot())
        recovered.name = "Retried Fx launch"; recovered.lifetime = .keepAlways; add(recovered)
    }

    func testAgentLaunchesBundledFx() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        print("Agent Fx launch test run: " + run)
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launch()
        for _ in 0..<8 {
            if app.buttons["new_agent"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        XCTAssertTrue(app.buttons["new_agent"].waitForExistence(timeout:5))
        app.buttons["new_agent"].tap()
        XCTAssertTrue(app.buttons["keyboard_btn"].waitForExistence(timeout:10))
        if !app.buttons["native_key_Edit"].exists { app.buttons["keyboard_btn"].tap() }
        XCTAssertTrue(app.buttons["native_key_Edit"].waitForExistence(timeout:10))
        // Let the terminal's deferred handoff dispatch and finish local help.
        sleep(3)
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
        let shot = XCTAttachment(screenshot:app.screenshot())
        shot.name = "Agent opens bundled Fx help"; shot.lifetime = .keepAlways; add(shot)
    }

    func testPinyinCompositionKeyboard() throws {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["search"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        app.buttons["search"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout:5))
        let globe = app.buttons["Next keyboard"]
        if globe.exists { globe.press(forDuration:1) }
        let chinese = app.descendants(matching:.any).matching(NSPredicate(format:"label CONTAINS %@ OR label CONTAINS %@", "简体", "Pinyin")).firstMatch
        guard chinese.waitForExistence(timeout:5) else { throw XCTSkip("Run tools/ios/test-pinyin-keyboard.mjs to provision Pinyin temporarily") }
        chinese.tap()
        app.keyboards.keys["n"].tap(); app.keyboards.keys["i"].tap()
        let pending = XCTAttachment(screenshot:app.screenshot())
        pending.name = "Pinyin pending candidate"; pending.lifetime = .keepAlways; add(pending)
        XCTAssertEqual(app.staticTexts["native_composition"].label,"ni")
        let candidate = app.descendants(matching:.any).matching(NSPredicate(format:"label == %@", "你")).firstMatch
        XCTAssertTrue(candidate.waitForExistence(timeout:5)); candidate.tap()
        // A canvas tap can move the field/caret without resigning UIKit focus.
        // An unfinished candidate must not follow that new insertion target.
        app.keyboards.keys["n"].tap(); app.keyboards.keys["i"].tap()
        XCTAssertEqual(app.staticTexts["native_composition"].label,"ni")
        app.buttons["search"].tap()
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
        let committed = XCTAttachment(screenshot:app.screenshot())
        committed.name = "Pinyin committed candidate"; committed.lifetime = .keepAlways; add(committed)
    }

    func testAgentLongPressWordSelection() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["search"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        app.buttons["search"].tap(); app.typeText("hello world")
        app.buttons["search"].coordinate(withNormalizedOffset:CGVector(dx:0.04,dy:0.5)).press(forDuration:0.9)
        let selected = XCTAttachment(screenshot:app.screenshot())
        selected.name = "Long press selects hello"; selected.lifetime = .keepAlways; add(selected)
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
    }

    func testAgentDragSelection() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["search"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        app.buttons["search"].tap(); app.typeText("hello world")
        app.buttons["search"].coordinate(withNormalizedOffset:CGVector(dx:0.04,dy:0.5)).press(forDuration:0.9)
        let field = app.buttons["search"]
        field.coordinate(withNormalizedOffset:CGVector(dx:0.04,dy:0.5)).press(forDuration:0.7,
            thenDragTo:field.coordinate(withNormalizedOffset:CGVector(dx:0.45,dy:0.5)))
        let selected = XCTAttachment(screenshot:app.screenshot())
        selected.name = "Drag extends selected prompt"; selected.lifetime = .keepAlways; add(selected)
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
    }

    func testAgentStationaryEdgeSelection() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["search"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        let field = app.buttons["search"]
        field.tap()
        app.typeText(String(repeating:"alpha ", count:200))
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        flickJoystick(app, dx:-30)
        field.coordinate(withNormalizedOffset:CGVector(dx:0.04,dy:0.05)).press(forDuration:0.9)
        field.coordinate(withNormalizedOffset:CGVector(dx:0.04,dy:0.05)).press(forDuration:0.7,
            thenDragTo:field.coordinate(withNormalizedOffset:CGVector(dx:0.95,dy:1.3)),
            withVelocity:.slow, thenHoldForDuration:3)
        let shot = XCTAttachment(screenshot:app.screenshot())
        shot.name = "Stationary edge drag extends through prompt"; shot.lifetime = .keepAlways; add(shot)
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
    }

    func testAgentPromptVerticalEditing() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        print("Agent vertical test run: " + run)
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launch()
        for _ in 0..<8 {
            if app.buttons["search"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        XCTAssertTrue(app.buttons["search"].waitForExistence(timeout:5))
        app.buttons["search"].tap()
        let prompt = String(repeating:"abcdefghij ", count:12)
        app.typeText(prompt)
        XCTAssertTrue(app.buttons["native_key_Joystick"].waitForExistence(timeout:5))
        flickJoystick(app, dy:-30)
        app.typeText("X")
        let shot = XCTAttachment(screenshot:app.screenshot())
        shot.name = "Agent prompt insertion after Up"; shot.lifetime = .keepAlways; add(shot)
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
        app.buttons["native_key_Escape"].tap()
    }

    func testConverterCursorEditing() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        print("Field cursor test run: " + run)
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Converter"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Converter"].tap(); app.buttons["value_input"].tap()
        XCTAssertTrue(app.buttons["native_key_Joystick"].waitForExistence(timeout:5))
        app.typeText("12.5")
        flickJoystick(app, dx:-30); flickJoystick(app, dx:-30)
        app.typeText("3")
        let inserted = XCTAttachment(screenshot:app.screenshot())
        inserted.name = "Converter middle insertion 123.5"; inserted.lifetime = .keepAlways; add(inserted)
        flickJoystick(app, dx:-30); app.keyboards.keys["delete"].tap()
        for action in ["Undo", "Redo"] {
            app.buttons["native_key_Edit"].tap(); app.cells.buttons[action].tap()
            let shot = XCTAttachment(screenshot:app.screenshot())
            shot.name = "Converter cursor " + action; shot.lifetime = .keepAlways; add(shot)
        }
        app.buttons["Back"].tap()
    }

    func testNativeKeyboardTerminalPaste() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Notes"].exists { break }
            app.buttons["_page_next"].tap()
        }
        openFirstNote(app)
        XCTAssertTrue(app.buttons["native_key_Edit"].waitForExistence(timeout:5))
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        app.typeText("echo clipboard-ok")
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
        app.buttons["Back"].tap(); app.buttons["Back"].tap()
        for _ in 0..<8 {
            if app.buttons["Terminal"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Terminal"].tap()
        if !app.keyboards.keys["e"].waitForExistence(timeout: 3) { app.buttons["keyboard_btn"].tap() }
        XCTAssertTrue(app.buttons["native_key_Edit"].waitForExistence(timeout:5))
        app.buttons["native_key_Edit"].tap()
        // iPad also has a Paste in the keyboard shortcut bar; take the menu's visible one.
        let pastes = app.buttons.matching(NSPredicate(format: "label IN %@", ["Paste", "Вставити"]))
        XCTAssertTrue(pastes.firstMatch.waitForExistence(timeout: 5))
        let paste = (0..<pastes.count).map { pastes.element(boundBy: $0) }.first { $0.isHittable } ?? pastes.firstMatch
        paste.tap()
        app.typeText("\n")
        let result = XCTAttachment(screenshot:app.screenshot())
        result.name = "Terminal clipboard command output"; result.lifetime = .keepAlways; add(result)
        app.buttons["Back"].tap()
    }

    func testNotesUnicodeWordSelection() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Notes"].exists { break }
            app.buttons["_page_next"].tap()
        }
        openFirstNote(app)
        XCTAssertTrue(app.buttons["native_key_Edit"].waitForExistence(timeout:5))
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        app.typeText("café monde")
        app.buttons["notes_editor_body"].coordinate(withNormalizedOffset:CGVector(dx:0.04,dy:0.03)).press(forDuration:0.9)
        let selected = XCTAttachment(screenshot:app.screenshot())
        selected.name = "Notes Unicode word selection"; selected.lifetime = .keepAlways; add(selected)
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
        let menuClosed = XCTNSPredicateExpectation(predicate:NSPredicate(format:"exists == false"), object:app.buttons["Copy"])
        XCTAssertEqual(XCTWaiter.wait(for:[menuClosed],timeout:5),.completed)
        let body = app.buttons["notes_editor_body"]
        body.coordinate(withNormalizedOffset:CGVector(dx:0.04,dy:0.03)).press(forDuration:0.7,
            thenDragTo:body.coordinate(withNormalizedOffset:CGVector(dx:0.11,dy:0.03)))
        let extended = XCTAttachment(screenshot:app.screenshot())
        extended.name = "Notes drag extends Unicode selection"; extended.lifetime = .keepAlways; add(extended)
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Copy"].tap()
    }

    func testNotesNativeClipboardMenu() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        print("Clipboard test run: " + run)
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Notes"].exists { break }
            app.buttons["_page_next"].tap()
        }
        openFirstNote(app)
        XCTAssertTrue(app.buttons["native_key_Edit"].waitForExistence(timeout:5))
        for action in ["Select All", "Copy", "Cut", "Undo", "Redo", "Paste"] {
            app.buttons["native_key_Edit"].tap()
            XCTAssertTrue(app.cells.buttons[action].waitForExistence(timeout:5))
            app.cells.buttons[action].tap()
            if action == "Cut" || action == "Paste" || action == "Undo" || action == "Redo" {
                let result = XCTAttachment(screenshot: app.screenshot())
                result.name = "Notes after " + action; result.lifetime = .keepAlways; add(result)
            }
        }
        app.buttons["Back"].tap()
    }

    func testTerminalOutputCopyToNotes() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        print("Terminal copy test run: " + run)
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Terminal"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Terminal"].tap()
        if !app.keyboards.keys["e"].waitForExistence(timeout: 3) { app.buttons["keyboard_btn"].tap() }
        let message = "terminal-copy-ok-" + String(repeating:"wrap", count:35)
        app.typeText("echo " + message + "\n")
        for action in ["Select All", "Copy"] {
            app.buttons["native_key_Edit"].tap(); app.cells.buttons[action].tap()
        }
        let selected = XCTAttachment(screenshot:app.screenshot())
        selected.name = "Selected terminal output"; selected.lifetime = .keepAlways; add(selected)
        app.buttons["Back"].tap()
        if !app.buttons["Notes"].exists && app.buttons["Back"].exists { app.buttons["Back"].tap() }
        // The grid is sorted, so Notes sits on Terminal's page or before it.
        for _ in 0..<8 {
            if app.buttons["Notes"].exists { break }
            app.buttons["_page_prev"].tap()
        }
        openFirstNote(app)
        for action in ["Select All", "Paste"] {
            app.buttons["native_key_Edit"].tap(); app.cells.buttons[action].tap()
        }
        let pasted = XCTAttachment(screenshot:app.screenshot())
        pasted.name = "Copied terminal output in Notes"; pasted.lifetime = .keepAlways; add(pasted)
        app.buttons["Back"].tap()
    }

    func testTerminalUnicodeRendering() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Terminal"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Terminal"].tap()
        if !app.keyboards.keys["e"].waitForExistence(timeout: 3) { app.buttons["keyboard_btn"].tap() }
        app.typeText("printf 'A\\360\\237\\230\\200B\\n'\n")
        // Open the edit menu before capturing, allowing the local job to finish.
        app.buttons["native_key_Edit"].tap(); app.cells.buttons["Select All"].tap()
        let shot = XCTAttachment(screenshot:app.screenshot())
        shot.name = "Terminal emoji between A and B"; shot.lifetime = .keepAlways; add(shot)
        app.buttons["Back"].tap()
    }

    func testNativeKeyboardTerminalCancellation() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Terminal"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Terminal"].tap()
        if !app.keyboards.keys["e"].waitForExistence(timeout: 3) { app.buttons["keyboard_btn"].tap() }
        // iPad may keep the soft keyboard laid out below the screen (keys in the
        // tree, not on screen): require the focused input, type through it.
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.typeText("cat\n")
        app.buttons["native_key_Control"].tap()
        app.typeText("c")
        app.typeText("echo resumed\n")
        let result = XCTAttachment(screenshot: app.screenshot())
        result.name = "Native keyboard terminal Ctrl-C recovery"; result.lifetime = .keepAlways; add(result)
        app.buttons["Back"].tap()
    }

    func testBrowserNavigationAndOverlayDismissal() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        XCTAssertTrue(app.buttons["_page_next"].waitForExistence(timeout: 5))
        for _ in 0..<8 {
            if app.buttons["Browser"].exists { break }
            app.buttons["_page_next"].tap()
        }
        XCTAssertTrue(app.buttons["Browser"].waitForExistence(timeout: 5))
        app.buttons["Browser"].tap()
        XCTAssertTrue(app.buttons["url_bar"].waitForExistence(timeout: 5))
        app.buttons["tabs_btn"].tap()
        app.buttons["tabs_back"].tap()
        XCTAssertTrue(app.buttons["url_bar"].exists)
        app.buttons["back_btn"].tap()
        XCTAssertTrue(app.buttons["Browser"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.webViews.firstMatch.exists)
    }

    func testAppDrawerCatalog() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<8 {
            if app.buttons["Apps"].exists { break }
            app.buttons["_page_next"].tap()
        }
        app.buttons["Apps"].tap()
        // The drawer lists the catalog apps canOpenURL reports installed.
        XCTAssertTrue(app.buttons["app:0"].waitForExistence(timeout: 10))
        let drawer = XCTAttachment(screenshot: app.screenshot())
        drawer.name = "App drawer catalog"; drawer.lifetime = .keepAlways; add(drawer)
        app.buttons["back_btn"].tap()
        XCTAssertTrue(app.buttons["Apps"].waitForExistence(timeout: 5))
    }

    func testLayersOnCoreAnimation() {
        // dev/layertest@full: retained cards + a painted texture over raster swatches.
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_OPEN"] = "berrry://app.layertest@full"
        app.launch()
        XCTAssertTrue(app.buttons["lt_step"].waitForExistence(timeout: 10))
        let first = XCTAttachment(screenshot: app.screenshot())
        first.name = "Layer test"; first.lifetime = .keepAlways; add(first)
        app.buttons["lt_step"].tap()
        // From the second frame on, the layers are CALayers (LayerPresenter.m).
        XCTAssertTrue(app.buttons["lt_comp_host"].waitForExistence(timeout: 5))
        sleep(1)
        let stepped = XCTAttachment(screenshot: app.screenshot())
        stepped.name = "Layer test after a step"; stepped.lifetime = .keepAlways; add(stepped)
        app.terminate()
        let lab = XCUIApplication()
        lab.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        lab.launchEnvironment["BERRRY_TEST_OPEN"] = "berrry://app.present_lab@full"
        lab.launch()
        XCTAssertTrue(lab.buttons["back_btn"].waitForExistence(timeout: 10))
        sleep(2)
        let shot = XCTAttachment(screenshot: lab.screenshot())
        shot.name = "PRESENT Lab"; shot.lifetime = .keepAlways; add(shot)
    }

    /// Test runs start onboarded (Main.m seeds data/settings.json); with
    /// BERRRY_TEST_WELCOME=1 a run is truly fresh and the launcher must push
    /// the welcome flow over itself, once.
    func testWelcomeOnFreshRun() {
        let app = XCUIApplication()
        let run = UUID().uuidString
        app.launchEnvironment["BERRRY_TEST_RUN"] = run
        app.launchEnvironment["BERRRY_TEST_WELCOME"] = "1"
        app.launch()
        XCTAssertTrue(app.buttons["skip"].waitForExistence(timeout: 5))
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "Welcome on fresh run"; shot.lifetime = .keepAlways; add(shot)
        app.buttons["skip"].tap()
        XCTAssertFalse(app.buttons["skip"].waitForExistence(timeout: 2))
        app.terminate()
        app.launch()
        XCTAssertFalse(app.buttons["skip"].waitForExistence(timeout: 3))
    }

    func testLauncherNotesAndPersistence() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = UUID().uuidString
        app.launch()
        for _ in 0..<5 {
            if app.buttons["back_btn"].exists { app.buttons["back_btn"].tap() } else { break }
        }
        // First launch dashboard -> app grid. The Phone tile follows the
        // callHandoff capability: a simulator has none, while an iPad can hand
        // calls to a paired iPhone.
        if !app.buttons["Notes"].exists { app.buttons["_page_next"].tap() }
        if isSimulator { XCTAssertFalse(app.buttons["Phone"].exists) }
        XCTAssertTrue(app.buttons["Notes"].waitForExistence(timeout: 5))
        let grid = XCTAttachment(screenshot: app.screenshot())
        grid.name = "iPad app grid"; grid.lifetime = .keepAlways; add(grid)
        app.buttons["Notes"].tap()
        XCTAssertTrue(app.buttons["note:1"].waitForExistence(timeout: 5))
        app.buttons["note:1"].tap()
        // Touch hosts open a note to read; a tap in the body raises the keyboard.
        XCTAssertTrue(app.buttons["notes_editor_body"].waitForExistence(timeout: 5))
        app.buttons["notes_editor_body"].tap()
        XCTAssertTrue(latinKeyboard(app, "a"))
        app.keyboards.keys["a"].tap()
        app.keyboards.keys["b"].tap()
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

/// Notes opens a note with the keyboard down on touch hosts (by design); a tap
/// in the body raises it. Retries the launcher tap once for startup timing.
private func openFirstNote(_ app: XCUIApplication) {
    app.buttons["Notes"].tap()
    if !app.buttons["note:1"].waitForExistence(timeout: 3), app.buttons["Notes"].exists {
        app.buttons["Notes"].tap()
    }
    XCTAssertTrue(app.buttons["note:1"].waitForExistence(timeout: 5))
    app.buttons["note:1"].tap()
    XCTAssertTrue(app.buttons["notes_editor_body"].waitForExistence(timeout: 5))
    app.buttons["notes_editor_body"].tap()
}

private let isSimulator = ProcessInfo.processInfo.environment["SIMULATOR_UDID"] != nil


// System UI on hardware follows the device language: match English and the
// test iPad's Ukrainian labels, never one exact English string.
private extension XCUIElementQuery {
    func labeled(_ labels: String...) -> XCUIElement {
        matching(NSPredicate(format: "label IN %@", labels)).firstMatch
    }
}
private extension XCUIElement {
    var allowButton: XCUIElement {
        buttons.matching(NSPredicate(format: "label IN %@ OR label BEGINSWITH 'Allow While' OR label BEGINSWITH 'Дозволяти'", ["Allow", "Дозволити"])).firstMatch
    }
    var denyButton: XCUIElement {
        buttons.matching(NSPredicate(format: "label BEGINSWITH 'Don' OR label BEGINSWITH 'Заборон' OR label BEGINSWITH 'Не дозвол'")).firstMatch
    }
}

/// The letter keys these tests tap are the Latin layout's. This iPad cycles
/// Ukrainian -> Emoji -> Russian, and a plain globe tap stranded the tests on
/// the emoji keyboard (no globe there, only "letters"). Pick English from the
/// globe's long-press menu instead; the iPad stays on it for later tests.
/// False if no installed layout has the key.
fileprivate func latinKeyboard(_ app: XCUIApplication, _ key: String) -> Bool {
    if !app.keyboards.firstMatch.waitForExistence(timeout: 5) { return false }
    let english = app.descendants(matching: .any).matching(NSPredicate(format:
        "label BEGINSWITH 'English' OR label BEGINSWITH 'Англ' OR label BEGINSWITH 'Анг'")).firstMatch
    for _ in 0..<4 {
        if app.keyboards.keys[key].waitForExistence(timeout: 1) { return true }
        // Latin layout with shift on (auto-capitalized empty field): keys are
        // "A", not "a". Turn shift off so the test types lower case.
        let upper = key.uppercased()
        if upper != key && app.keyboards.keys[upper].exists {
            let shift = app.keyboards.keys["shift"]
            if shift.exists { shift.tap(); continue }
            return false
        }
        let letters = app.keyboards.buttons["letters"]
        if letters.exists { letters.tap(); continue }
        let globe = app.keyboards.buttons["Next keyboard"]
        guard globe.exists else { return false }
        globe.press(forDuration: 1)
        if english.waitForExistence(timeout: 2) { english.tap() } else { globe.tap() }
    }
    return app.keyboards.keys[key].exists
}

/// One arrow key from the accessory joystick: a quick drag in that direction
/// (held longer than 300ms it would start repeating).
fileprivate func flickJoystick(_ app: XCUIApplication, dx: CGFloat = 0, dy: CGFloat = 0) {
    let center = app.buttons["native_key_Joystick"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
    center.press(forDuration: 0.01, thenDragTo: center.withOffset(CGVector(dx: dx, dy: dy)),
                 withVelocity: .fast, thenHoldForDuration: 0)
}
