import XCTest

// The wine app's on-screen game pad (apps/tools/wine@full/_controls.js) on a
// real touch screen: Berrry hit zones are accessibility buttons named by their
// id, so the test taps New game and holds the right arrow like a finger.
// Needs a BERRRY_WINE=1 build and Rodent's Revenge already fetched into the
// app's data (open it once from the Windows launcher): BERRRY_TEST_RUN is not
// a UUID here, so the run uses the installed app's own data, not a fresh one.
//
// Orientation: TEST_RUNNER_ORIENTATION=portrait|landscape on the xcodebuild
// line (ORIENTATION here; default portrait) turns the device before each test,
// and every attachment name ends with it. Geometry is read from the element
// frames, never assumed, so the same assertions hold both ways.
final class WineControlsTests: XCTestCase {
    private var orientation: UIDeviceOrientation {
        ProcessInfo.processInfo.environment["ORIENTATION"] == "landscape" ? .landscapeLeft : .portrait
    }

    override func setUp() {
        super.setUp()
        rotate(orientation)
    }

    private func rotate(_ o: UIDeviceOrientation) {
        if XCUIDevice.shared.orientation != o {
            XCUIDevice.shared.orientation = o
            Thread.sleep(forTimeInterval: 2)   // the rotation animation and the engine's resize
        }
    }

    private func open(_ id: String, _ extra: String = "&controls=1") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "wine"
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        app.launchEnvironment["BERRRY_TEST_OPEN"] = "berrry://app.wine@full?app=\(id)\(extra)"
        if let ms = ProcessInfo.processInfo.environment["STALL_PROBE"] { app.launchEnvironment["BERRRY_STALL_PROBE"] = ms }
        app.launch()
        return app
    }

    // The pixels of `rect` (points, in the app's frames) in a fresh
    // screenshot. The screenshot is the panel's own portrait buffer, so in
    // landscape the rect is turned into it first.
    private func pixels(_ rect: CGRect) -> Data {
        let image = XCUIScreen.main.screenshot().image
        guard let full = image.cgImage else { return Data() }
        let s = image.scale
        let r = toPanel(rect, CGSize(width: CGFloat(full.width) / s, height: CGFloat(full.height) / s))
        let px = CGRect(x: r.minX * s, y: r.minY * s, width: r.width * s, height: r.height * s).integral
        guard let cg = full.cropping(to: px),
              let data = cg.dataProvider?.data as Data? else { return Data() }
        return data
    }

    // A rect in interface points -> the panel's portrait points (`panel`:
    // the panel's size in points, portrait).
    private func toPanel(_ rect: CGRect, _ panel: CGSize? = nil) -> CGRect {
        let size = panel ?? { let b = XCUIScreen.main.screenshot().image
            return CGSize(width: CGFloat(b.cgImage?.width ?? 0) / b.scale, height: CGFloat(b.cgImage?.height ?? 0) / b.scale) }()
        guard size.width < size.height else { return rect }
        switch XCUIDevice.shared.orientation {
        case .landscapeLeft:    // the interface's top is the panel's right edge
            return CGRect(x: size.width - rect.maxY, y: rect.minX, width: rect.height, height: rect.width)
        case .landscapeRight:   // ... its left edge
            return CGRect(x: rect.minY, y: size.height - rect.maxX, width: rect.height, height: rect.width)
        default: return rect
        }
    }

    private func attach(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = name + " [" + (XCUIDevice.shared.orientation.isLandscape ? "landscape" : "portrait") + "]"; shot.lifetime = .keepAlways; add(shot)
    }

    // The on-screen pad, on. The Pad toggle is remembered per program in the
    // app's data (shared by every test: BERRRY_TEST_RUN=wine) and wins over
    // ?controls=1, so a run that ended with it off left the next one padless.
    private func showPad(_ app: XCUIApplication) {
        let right = app.buttons["wine_pad_right"]
        if !right.waitForExistence(timeout: 5), app.buttons["wine_pad"].exists { app.buttons["wine_pad"].tap() }
        XCTAssertTrue(right.waitForExistence(timeout: 10), "no on-screen pad")
    }

    // The program's window: the biggest wine_win zone (a desktop program
    // can have several, one per visible piece, and firstMatch may be a sliver).
    private func programWindow(_ app: XCUIApplication) -> XCUIElement {
        let all = app.buttons.matching(identifier: "wine_win").allElementsBoundByIndex
        return all.max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
            ?? app.buttons["wine_win"].firstMatch
    }

    // Rodent's Revenge: New game (F2), then a finger held still on the right
    // arrow. The arrows are keystrokes that repeat while held, so the mouse
    // walks right and pushes the row of blocks. The middle of the board is
    // block field the cats cannot reach until blocks move, so it is still
    // while idle and changes only when the mouse does.
    func testRodentArrowPadMovesTheBlocks() {
        let app = open("wep16_rodent")
        let right = app.buttons["wine_pad_right"], newGame = app.buttons["wine_pad_b0"]
        let window = app.buttons["wine_win"].firstMatch
        XCTAssertTrue(window.waitForExistence(timeout: 90), "no Rodent window")
        showPad(app)
        XCTAssertTrue(newGame.exists)
        Thread.sleep(forTimeInterval: 3)
        let f = programWindow(app).frame
        attach("Rodent with the pad")
        newGame.tap()
        Thread.sleep(forTimeInterval: 3)
        let middle = CGRect(x: f.minX + f.width * 0.35, y: f.minY + f.height * 0.45,
                            width: f.width * 0.3, height: f.height * 0.3)
        let idle0 = pixels(middle)
        Thread.sleep(forTimeInterval: 1.5)
        let idle1 = pixels(middle)
        attach("Rodent new game")
        XCTAssertFalse(idle0.isEmpty)
        XCTAssertEqual(idle0, idle1, "the middle of the board moved by itself")
        right.press(forDuration: 1.5)
        Thread.sleep(forTimeInterval: 1)
        let moved = pixels(middle)
        attach("Rodent after holding Right 1.5 s")
        XCTAssertNotEqual(moved, idle1, "holding the right arrow did not move the mouse")
        // Let go means let go: nothing keeps walking.
        Thread.sleep(forTimeInterval: 1)
        XCTAssertEqual(pixels(middle), moved, "the mouse kept moving after the finger lifted")
        // The Pad toggle hides the controls and brings them back.
        app.buttons["wine_pad"].tap()
        XCTAssertTrue(right.waitForNonExistence(timeout: 5))
        app.buttons["wine_pad"].tap()
        XCTAssertTrue(right.waitForExistence(timeout: 5))
        // The toggle is remembered per program and saved ~2s after a change:
        // quitting sooner kept the "off" save and the next Rodent test (same
        // BERRRY_TEST_RUN data) opened with no pad.
        Thread.sleep(forTimeInterval: 3)
    }

    // Rodent's Revenge turned while it runs: the view refits (the window and
    // the pad stay on screen), the pad still walks the mouse after the turn,
    // and turning back with no finger down leaves no key held (the board
    // stays still). Ends in the orientation it started in.
    func testRotationWhileRunning() {
        let start = orientation
        let other: UIDeviceOrientation = start.isLandscape ? .portrait : .landscapeLeft
        let app = open("wep16_rodent")
        let right = app.buttons["wine_pad_right"], newGame = app.buttons["wine_pad_b0"]
        XCTAssertTrue(app.buttons["wine_win"].firstMatch.waitForExistence(timeout: 90), "no Rodent window")
        showPad(app)
        Thread.sleep(forTimeInterval: 3)
        func onScreen(_ tag: String) {
            let screen = app.frame, w = programWindow(app).frame, seen = screen.intersection(w)
            XCTAssertTrue(screen.contains(right.frame), "\(tag): the pad's right arrow \(right.frame) is off \(screen)")
            XCTAssertGreaterThanOrEqual(seen.width * seen.height, w.width * w.height * 0.9, "\(tag): the window \(w) is off \(screen)")
            XCTAssertFalse(right.frame.intersects(w), "\(tag): the pad \(right.frame) covers the window \(w)")
        }
        onScreen("before the turn")
        newGame.tap()
        Thread.sleep(forTimeInterval: 2)
        rotate(other)
        Thread.sleep(forTimeInterval: 1)
        attach("Rodent turned")
        onScreen("after the turn")
        func middle() -> CGRect {
            let f = programWindow(app).frame
            return CGRect(x: f.minX + f.width * 0.35, y: f.minY + f.height * 0.45, width: f.width * 0.3, height: f.height * 0.3)
        }
        let idle = pixels(middle())
        right.press(forDuration: 1.5)
        Thread.sleep(forTimeInterval: 1)
        let moved = pixels(middle())
        attach("Rodent turned, after holding Right")
        XCTAssertNotEqual(moved, idle, "after the turn, holding the right arrow did not move the mouse")
        rotate(start)
        Thread.sleep(forTimeInterval: 1)
        onScreen("turned back")
        let back0 = pixels(middle())
        Thread.sleep(forTimeInterval: 1.5)
        attach("Rodent turned back")
        XCTAssertEqual(pixels(middle()), back0, "the board moved by itself after turning back (a key stuck)")
        app.terminate()
    }

    // DX-Ball: the web's mouse stick (the cursor's speed follows the tilt,
    // so the paddle moves) and Launch (the left button: past the title
    // screen). One finger at a time here: XCUITest cannot hold two; the
    // two-finger case is the Mac test pad.blobby.two and touch.mjs two on
    // Android. Needs DX-Ball fetched.
    func testDXBallMouseStickAndLaunch() {
        let app = open("dxball")
        let stick = app.buttons["wine_pad_stick"], launch = app.buttons["wine_pad_b0"]
        XCTAssertTrue(stick.waitForExistence(timeout: 60), "no mouse stick")
        XCTAssertTrue(launch.exists)
        Thread.sleep(forTimeInterval: 8)
        attach("DX-Ball with the stick")
        for _ in 0..<3 { launch.tap(); Thread.sleep(forTimeInterval: 2) }
        attach("DX-Ball after Launch")
        let window = app.buttons["wine_win"].firstMatch
        let f = window.exists ? window.frame : app.frame
        let paddle = CGRect(x: f.minX, y: f.minY + f.height * 0.8, width: f.width, height: f.height * 0.2)
        let before = pixels(paddle)
        let mid = stick.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        mid.press(forDuration: 0.05, thenDragTo: stick.coordinate(withNormalizedOffset: CGVector(dx: 1.0, dy: 0.5)),
                  withVelocity: .slow, thenHoldForDuration: 1.5)
        Thread.sleep(forTimeInterval: 0.5)
        attach("DX-Ball after the stick held right")
        XCTAssertNotEqual(pixels(paddle), before, "holding the stick right did not move the paddle")
    }

    // Pinball: the web's in-picture zones (flippers = the table's halves,
    // the plunger over its corner), the nudges on the table's corners and
    // the New game chip. New game, then a finger held on the plunger zone
    // pulls it (Space) and launches the ball. Needs Pinball fetched.
    func testPinballZonesLaunchTheBall() {
        let app = open("pinball")
        let plunger = app.buttons["wine_pad_z2"], newGame = app.buttons["wine_pad_b2"]
        XCTAssertTrue(plunger.waitForExistence(timeout: 60), "no plunger zone")
        XCTAssertTrue(app.buttons["wine_pad_z0"].exists && app.buttons["wine_pad_z1"].exists, "no flipper zones")
        XCTAssertTrue(app.buttons["wine_pad_b0"].exists && app.buttons["wine_pad_b1"].exists, "no nudges")
        Thread.sleep(forTimeInterval: 8)
        attach("Pinball with zones")
        // The score panel: blank right after New game, then "Player 1" /
        // "Awaiting Deployment" once the ball drops into the plunger lane,
        // and it changes again only when the ball is launched (the table's
        // lights blink by themselves, the panel does not).
        let w = programWindow(app).frame
        let panel = CGRect(x: w.minX + w.width * 0.64, y: w.minY + w.height * 0.62,
                           width: w.width * 0.33, height: w.height * 0.3)
        newGame.tap()
        Thread.sleep(forTimeInterval: 0.5)
        let blank = pixels(panel)
        var before = blank, prev = Data()
        for _ in 0..<20 {
            Thread.sleep(forTimeInterval: 1)
            before = pixels(panel)
            if before != blank && before == prev { break }
            prev = before
        }
        XCTAssertNotEqual(before, blank, "New game never put the ball in the plunger lane")
        attach("Pinball before the plunger")
        plunger.press(forDuration: 1.2)
        Thread.sleep(forTimeInterval: 3)
        attach("Pinball after the plunger")
        XCTAssertNotEqual(pixels(panel), before, "holding the plunger zone did not launch the ball")
    }

    // The mouse as a trackpad (apps/tools/wine@full/_mouse.js, the web's touch
    // rules), forced onto Minesweeper with ?mouse=trackpad. On the iPad desktop
    // one guest pixel is one point (2x zoom on a 2x screen), so a drag of N
    // points moves the cursor N guest pixels. A big drag up-left parks the
    // cursor at the desktop's corner, measured drags put it on the board's
    // middle, and a long press on cell 0,0 right-clicks THERE: a flag goes
    // up (the mine counter drops) while cell 0,0 under the finger stays as it
    // was. Then the cursor moves two cells on and a tap on cell 0,0 opens a
    // cell under the cursor, not cell 0,0 (the attachments show where). Needs Minesweeper fetched (open it once from the launcher).
    func testTrackpadDragMovesTheCursorAndClicksWhereItIs() {
        let app = open("winmine_wep", "&mouse=trackpad")
        let window = app.buttons["wine_win"].firstMatch
        XCTAssertTrue(window.waitForExistence(timeout: 60), "no Minesweeper window")
        Thread.sleep(forTimeInterval: 3)
        let f = programWindow(app).frame
        // Screen points -> app coordinates (frames are in screen points; the
        // app's own top-left is guest 0,0 on the desktop).
        let origin = app.frame.origin
        func at(_ p: CGPoint) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: p.x - origin.x, dy: p.y - origin.y))
        }
        // Minesweeper's cells are 16 px from (15, 95) in its window.
        func cellCentre(_ i: CGFloat, _ j: CGFloat) -> CGPoint {
            CGPoint(x: f.minX + 15 + 8 + 16 * i, y: f.minY + 95 + 8 + 16 * j)
        }
        func cell(_ i: CGFloat, _ j: CGFloat) -> CGRect {
            let c = cellCentre(i, j)
            return CGRect(x: c.x - 6, y: c.y - 6, width: 12, height: 12)
        }
        func drag(from p: CGPoint, to q: CGPoint) {
            at(p).press(forDuration: 0.05, thenDragTo: at(q))
            Thread.sleep(forTimeInterval: 0.7)   // past the 400 ms tap-and-drag window
        }
        let start = CGPoint(x: f.maxX - 10, y: f.maxY - 10)
        let far = cellCentre(0, 0)
        // Park the cursor in the desktop's top-left corner (it stops there).
        let corner = CGPoint(x: origin.x + 4, y: origin.y + 4)
        for _ in 0..<4 { drag(from: start, to: corner) }
        attach("Minesweeper, cursor parked")
        // Two drags, from the window's corner (a drag must start on the
        // program), that add up to the cell's guest position (1 point = 1 px).
        let target = cellCentre(4, 4)
        let half = CGVector(dx: (target.x - origin.x) / 2, dy: (target.y - origin.y) / 2)
        let a = CGPoint(x: f.minX + 10, y: f.minY + 10)
        for _ in 0..<2 { drag(from: a, to: CGPoint(x: a.x + half.dx, y: a.y + half.dy)) }
        attach("Minesweeper, cursor on cell 4,4")
        // The app's content may start below the status bar, so the cursor
        // lands near cell 4,4, not on it: the checks below only need it to be
        // somewhere other than the finger. Window-relative crops are exact.
        let counter = CGRect(x: f.minX + 18, y: f.minY + 55, width: 40, height: 25)
        let board = CGRect(x: f.minX + 15, y: f.minY + 95 + 32, width: 144, height: 112)
        let c00 = pixels(cell(0, 0)), mines = pixels(counter)
        // Long press on cell 0,0: a right click at the cursor.
        at(far).press(forDuration: 1.0)
        Thread.sleep(forTimeInterval: 1)
        attach("Minesweeper, long press on 0,0 flags 4,4")
        XCTAssertNotEqual(pixels(counter), mines, "the long press placed no flag (mine counter unchanged)")
        XCTAssertEqual(pixels(cell(0, 0)), c00, "the right click landed under the finger")
        // Two cells back up-left, then a tap on cell 0,0: a left click at the
        // cursor. Up-left: the cursor lands rows below 4,4 (the status bar
        // offset above), and two cells further down left the board, so the
        // click hit the window frame and opened nothing (iPad, 2026-12-07).
        drag(from: CGPoint(x: start.x - 8, y: start.y - 8), to: CGPoint(x: start.x - 40, y: start.y - 40))
        let b0 = pixels(board)
        at(far).tap()
        Thread.sleep(forTimeInterval: 1)
        attach("Minesweeper, tap on 0,0 opens a cell at the cursor")
        XCTAssertNotEqual(pixels(board), b0, "the tap opened nothing at the cursor")
        XCTAssertEqual(pixels(cell(0, 0)), c00, "the tap clicked under the finger")
    }

    // Two fingers down and up at once at `points` (interface points), through
    // XCTest's own event synthesis (XCPointerEventPath, as WebDriverAgent
    // does): XCUIElement.twoFingerTap spreads its fingers across the element's
    // width in the panel's portrait axis, so on a small window in landscape
    // the first finger fell on the title bar. Nil when XCTest lacks it.
    private func multiTap(_ points: [CGPoint]) -> Bool? {
        guard let pathClass = NSClassFromString("XCPointerEventPath") as? NSObject.Type,
              let recordClass = NSClassFromString("XCSynthesizedEventRecord") as? NSObject.Type else { return nil }
        typealias InitTouch = @convention(c) (AnyObject, Selector, CGPoint, Double) -> AnyObject
        typealias Lift = @convention(c) (AnyObject, Selector, Double) -> Void
        typealias InitRecord = @convention(c) (AnyObject, Selector, NSString, Int) -> AnyObject
        typealias Add = @convention(c) (AnyObject, Selector, AnyObject) -> Void
        typealias Synth = @convention(c) (AnyObject, Selector, UnsafeMutablePointer<NSError?>?) -> Bool
        func call<T>(_ o: AnyObject, _ name: String, _ type: T.Type) -> (T, Selector)? {
            let sel = NSSelectorFromString(name)
            guard o.responds(to: sel), let imp = (o as? NSObject)?.method(for: sel) else { return nil }
            return (unsafeBitCast(imp, to: type), sel)
        }
        // The paths land in the panel's portrait points whatever orientation
        // the record names (seen on the iPad), so turn them like pixels().
        let interface = 1
        let record = recordClass.perform(NSSelectorFromString("alloc")).takeUnretainedValue()
        guard let (initRecord, rs) = call(record, "initWithName:interfaceOrientation:", InitRecord.self) else { return nil }
        let rec = initRecord(record, rs, "two-finger tap", interface)
        guard let (add, addSel) = call(rec, "addPointerEventPath:", Add.self) else { return nil }
        for p in points {
            let path = pathClass.perform(NSSelectorFromString("alloc")).takeUnretainedValue()
            guard let (initTouch, ts) = call(path, "initForTouchAtPoint:offset:", InitTouch.self) else { return nil }
            let touch = initTouch(path, ts, toPanel(CGRect(origin: p, size: .zero)).origin, 0)
            guard let (lift, ls) = call(touch, "liftUpAtOffset:", Lift.self) else { return nil }
            lift(touch, ls, 0.1)
            add(rec, addSel, touch)
        }
        guard let (synth, ss) = call(rec, "synthesizeWithError:", Synth.self) else { return nil }
        var error: NSError?
        let ok = synth(rec, ss, &error)
        if let error { print("[two-finger] " + error.localizedDescription) }
        return ok
    }

    // Two fingers (apps/tools/wine@full/_mouse.js observe): a quick
    // two-finger tap is one right click under the first finger, so on
    // Minesweeper it flags a cell and the mine counter drops; nothing opens.
    func testTwoFingerTapRightClicks() {
        let app = open("winmine_wep", "")
        let window = app.buttons["wine_win"].firstMatch
        XCTAssertTrue(window.waitForExistence(timeout: 60), "no Minesweeper window")
        Thread.sleep(forTimeInterval: 3)
        let win = programWindow(app), f = win.frame
        attach("Minesweeper before")
        let counter = CGRect(x: f.minX + 18, y: f.minY + 55, width: 40, height: 25)
        let mines = pixels(counter)
        // Minesweeper's cells are 16 px from (15, 95) in its window (1 pt = 1 px):
        // one finger on cell 4,4, the other on cell 6,6, so whichever the app
        // counts first, the right click lands on a cell.
        let first = CGPoint(x: f.minX + 15 + 8 + 16 * 4, y: f.minY + 95 + 8 + 16 * 4)
        let second = CGPoint(x: first.x + 32, y: first.y + 32)
        if multiTap([first, second]) == nil { win.twoFingerTap() }
        Thread.sleep(forTimeInterval: 1.5)
        attach("Minesweeper after a two-finger tap")
        XCTAssertNotEqual(pixels(counter), mines, "the two-finger tap placed no flag (mine counter unchanged)")
        app.terminate()
    }

    // Heroes II builds its own cursor (CreateIconIndirect); the drawn touch
    // cursor is that picture, not the generic arrow. A tap on the menu's
    // empty cobbles moves it there; the screenshot is for review.
    func testHeroesShowsItsOwnCursor() {
        let app = open("heroes2_demo", "")
        let win = app.buttons["wine_win"].firstMatch
        let deadline = Date().addingTimeInterval(400)
        while !win.exists && Date() < deadline {
            for id in ["wine_dlg_go"] where app.buttons[id].exists {
                app.buttons[id].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            }
            Thread.sleep(forTimeInterval: 2)
        }
        XCTAssertTrue(win.exists, "no Heroes window")
        Thread.sleep(forTimeInterval: 12)
        win.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.62)).press(forDuration: 0.05)
        Thread.sleep(forTimeInterval: 2)
        attach("Heroes menu, its own cursor")
        app.terminate()
    }

    // A full-screen DirectDraw game: no soft keyboard unless the taskbar
    // toggle asks for one in this session, and the web's close chip (a ✕ at
    // the top right, apps/tools/wine@full drawCloseChip) brings the desktop
    // back. Needs Moorhuhn fetched (open it once from the launcher).
    func testFullscreenGameHasNoKeyboardAndTheCloseChipQuits() {
        let app = open("moorhuhn", "")
        // A plain tap() asks AX to scroll the element into view first, which
        // a canvas hit zone cannot do; tap its middle instead.
        func press(_ e: XCUIElement) { e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
        let chip = app.buttons["wine_close"]
        XCTAssertTrue(chip.waitForExistence(timeout: 60), "no close chip over Moorhuhn")
        Thread.sleep(forTimeInterval: 2)
        attach("Moorhuhn with the close chip")
        XCTAssertFalse(app.keyboards.firstMatch.exists, "a soft keyboard is up over the game")
        XCTAssertGreaterThanOrEqual(chip.frame.width, 44, "close target under 44 pt")
        // The taskbar toggle brings the keyboard up and takes it down.
        let kbd = app.buttons["wine_kbd"]
        XCTAssertTrue(kbd.exists)
        press(kbd)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "the toggle did not show the keyboard")
        attach("Moorhuhn, keyboard toggled on")
        press(kbd)
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "the toggle did not hide the keyboard")
        // On again, then close: the keyboard goes with the program.
        press(kbd)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        press(chip)
        let icon = app.buttons["wine_app_moorhuhn"]
        XCTAssertTrue(icon.waitForExistence(timeout: 15), "the desktop did not come back")
        XCTAssertTrue(chip.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5), "the keyboard outlived the program")
        attach("Desktop after the close chip")
        // Relaunch from the desktop (a double tap, the web desktop's
        // double-click: one tap only selects): still no keyboard.
        icon.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).doubleTap()
        XCTAssertTrue(chip.waitForExistence(timeout: 60), "Moorhuhn did not relaunch")
        Thread.sleep(forTimeInterval: 2)
        XCTAssertFalse(app.keyboards.firstMatch.exists, "a soft keyboard came back on relaunch")
        attach("Moorhuhn relaunched")
        press(chip)
        XCTAssertTrue(icon.waitForExistence(timeout: 15))
    }

    // Sound (lib/_wine_audio.js). With stats=1 the app appends its perf line
    // every 2 s to wine/perf.log in its data (fps, audio=pcm|clock, voices,
    // lead, mix ms per 20 ms block, underruns, env.pcm frames played); read it
    // back with `xcrun devicectl device copy from`. audio=0 keeps the old
    // stubs: the before of the before/after fps.
    private var statLines: [String] = []

    // Every 2 s for `seconds`: the app's stat zone (wine_stat:fps=.. audio=..).
    private func sample(_ app: XCUIApplication, _ tag: String, seconds: Double) {
        let stat = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'wine_stat:'"))
        // GPU programs: the GL thread's zone (busy/wait %, guest ms, top ops).
        let gps = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'wine_gps:'"))
        var last = "", lastGps = ""
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            Thread.sleep(forTimeInterval: 2)
            let e = stat.firstMatch
            if e.exists, e.identifier != last {
                last = e.identifier
                let line = tag + " " + last
                statLines.append(line)
                print("[audio] " + line)
            }
            let g = gps.firstMatch
            if g.exists, g.identifier != lastGps {
                lastGps = g.identifier
                statLines.append(tag + " " + lastGps)
                print("[gps] " + tag + " " + lastGps)
            }
        }
    }

    private func attachStats(_ name: String) {
        let a = XCTAttachment(string: statLines.joined(separator: "\n"))
        a.name = name; a.lifetime = .keepAlways; add(a)
    }

    private func run(_ id: String, _ extra: String, seconds: Double, shot: String) {
        let app = open(id, "&stats=1" + extra)
        XCTAssertTrue(app.buttons["wine_win"].firstMatch.waitForExistence(timeout: 120), "no \(id) window")
        sample(app, id + (extra.isEmpty ? "" : " " + extra), seconds: seconds)
        attach(shot)
        app.terminate()
    }

    // Moorhuhn's aim (trackpad): fps idle, then while a finger drags the
    // crosshair around, from the stat zone. A drop while dragging is the lag.
    func testMoorhuhnAimFps() {
        let app = open("moorhuhn", "&stats=1")
        let win = app.buttons["wine_win"].firstMatch
        XCTAssertTrue(win.waitForExistence(timeout: 120), "no moorhuhn window")
        sample(app, "moorhuhn idle", seconds: 8)
        let start = app.buttons["wine_pad_b0"]
        if start.exists { start.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
        sample(app, "moorhuhn playing", seconds: 6)
        let stat = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'wine_stat:'"))
        for i in 0..<6 {
            let a = win.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.45))
            let b = win.coordinate(withNormalizedOffset: CGVector(dx: i % 2 == 0 ? 0.7 : 0.35, dy: 0.55))
            a.press(forDuration: 0.05, thenDragTo: b, withVelocity: 400, thenHoldForDuration: 0.3)
            if stat.firstMatch.exists { statLines.append("moorhuhn drag \(i) " + stat.firstMatch.identifier); print("[aim] " + statLines.last!) }
        }
        attach("Moorhuhn after aiming")
        attachStats("aim stats")
        app.terminate()
    }

    // MIDI music (lib/_wine_midi.js + env.midi): SimCity 2000's demo plays
    // a .mid through MCI at its title. The stat zone's mid=loaded/seconds is
    // what the synth alone added. The SoundFont (32 MB) is fetched first.
    func testSimCityPlaysMidiMusic() { midiMusic("simcity2000_demo", "SimCity") }
    // Heroes II: Miles (mss32.dll) through midiOut; a registry saved before
    // there was a MIDI device has Music Volume 0, which the app drops.
    func testHeroesPlaysMidiMusic() { midiMusic("heroes2_demo", "Heroes") }

    private func midiMusic(_ id: String, _ name: String) {
        let app = open(id, "&stats=1")
        let win = app.buttons["wine_win"].firstMatch
        let deadline = Date().addingTimeInterval(400)
        while !win.exists && Date() < deadline {
            // The download prompt, if one is up: accept it.
            for id in ["wine_dlg_go"] where app.buttons[id].exists {
                app.buttons[id].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            }
            Thread.sleep(forTimeInterval: 2)
        }
        attach(name + " after launch")
        XCTAssertTrue(win.exists, "no \(name) window")
        sample(app, id, seconds: 24)
        attach(name + " with music")
        attachStats("midi stats")
        let heard = statLines.contains { l in
            guard let r = l.range(of: "mid=1/") else { return false }
            return (Double(l[r.upperBound...].prefix { "0123456789.".contains($0) }) ?? 0) > 2
        }
        XCTAssertTrue(heard, "no MIDI music: \(statLines.last ?? "no stats")")
        app.terminate()
    }

    func testGameSoundBeforeAndAfter() {
        run("moorhuhn", "&audio=0", seconds: 20, shot: "Moorhuhn, audio=0")
        run("moorhuhn", "", seconds: 20, shot: "Moorhuhn with sound")
        run("diablo_shareware", "&audio=0", seconds: 30, shot: "Diablo, audio=0")
        run("diablo_shareware", "", seconds: 30, shot: "Diablo with sound")
        attachStats("stats")
    }

    // Winamp plays C:\DEMO.MP3 through out_wave.dll (waveOut): close the
    // first-run Setup dialog with its close box, then press Play on the
    // classic skin (guest 50,97 in the 275x116 main window).
    func testWinampPlaysTheDemo() {
        let app = open("winamp", "&stats=1")
        let wins = app.buttons.matching(identifier: "wine_win")
        XCTAssertTrue(wins.firstMatch.waitForExistence(timeout: 120), "no Winamp window")
        Thread.sleep(forTimeInterval: 3)
        let origin = app.frame.origin
        func tap(_ x: CGFloat, _ y: CGFloat) {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x - origin.x, dy: y - origin.y)).tap()
        }
        // A window by its guest size (the zone is the window at the desktop zoom).
        func window(_ w: CGFloat, _ h: CGFloat) -> CGRect? {
            for e in wins.allElementsBoundByIndex {
                let f = e.frame
                if f.height > 0 && abs(f.width / f.height - w / h) < 0.1 { return f }
            }
            return nil
        }
        attach("Winamp started")
        print("[audio] winamp windows: " + wins.allElementsBoundByIndex.map { "\($0.frame)" }.joined(separator: " "))
        // The Setup dialog may sit partly off the left edge: size it by its
        // height and find the close box from its right edge.
        for e in wins.allElementsBoundByIndex {
            let d = e.frame
            guard d.height > 0, abs(d.width / d.height - 275.0 / 116.0) > 0.1 else { continue }
            let k = d.height / 200
            tap(d.maxX - 14 * k, d.minY + 12 * k)
            Thread.sleep(forTimeInterval: 2)
            if wins.allElementsBoundByIndex.contains(where: { $0.frame == d }) {
                // Still up: Escape is the dialog's IDCANCEL.
                tap(d.midX, d.midY)
                app.typeKey(XCUIKeyboardKey.escape.rawValue, modifierFlags: [])
                Thread.sleep(forTimeInterval: 2)
            }
            break
        }
        print("[audio] winamp windows after setup: " + wins.allElementsBoundByIndex.map { "\($0.frame)" }.joined(separator: " "))
        attach("Winamp setup closed")
        guard let m = window(275, 116) else { XCTFail("no Winamp main window"); return }
        let k = m.width / 275
        tap(m.minX + 50 * k, m.minY + 97 * k)
        sample(app, "winamp", seconds: 12)
        attach("Winamp playing")
        attachStats("stats")
        app.terminate()
    }

    // Every catalog program on the iPad: open it (fetching when missing,
    // pressing the download dialog's Go), wait for its window, give it time to
    // draw, screenshot. WINE_SWEEP="id id ..." (TEST_RUNNER_WINE_SWEEP to
    // xcodebuild) narrows the list. The screenshots are the evidence; a
    // program with no window in time is a failure.
    // The desktop as it opens: icons, labels, taskbar.
    func testDesktopScreenshot() {
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "wine"
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        app.launchEnvironment["BERRRY_TEST_OPEN"] = "berrry://app.wine@full"
        app.launch()
        sleep(8)
        // A program left open last time comes back first: close it.
        for _ in 0..<3 where app.buttons["wine_close"].exists { app.buttons["wine_close"].tap(); sleep(3) }
        attach("desktop")
        XCTAssertTrue(app.buttons["wine_start"].exists || app.otherElements.count > 0)
    }

    // Not a check: opens a wine program and keeps the app up for a Mac-side
    // agent to drive it over the vibe-data bridge (scripts/vibe-data --ios
    // wine status|key|mouse|shot; docs/ios-berrry-os.md, "Remote control").
    // TEST_RUNNER_HOLD_APP: catalog id (default: the desktop),
    // TEST_RUNNER_HOLD_EXTRA: more link params ("&stats=1"),
    // TEST_RUNNER_HOLD_SECONDS: how long (default 600). The app is
    // terminated when the test ends.
    func testHoldOpenForRemote() {
        let env = ProcessInfo.processInfo.environment
        let id = env["HOLD_APP"] ?? ""
        let extra = env["HOLD_EXTRA"] ?? "&stats=1"
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "wine"
        // Widgets from the workdir checkout, as a normal launch: a remote
        // agent edits JS there (afcclient) and the session should run it.
        // TEST_RUNNER_HOLD_BUNDLED=1 takes the app's bundled copy instead.
        if env["HOLD_BUNDLED"] == "1" { app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1" }
        // Engine stdout (wine traps, env.log) lands in Documents/stdout.log.
        if env["HOLD_TRACE"] == "1" { app.launchEnvironment["BERRRY_TRACE_FRAMES"] = "1" }
        app.launchEnvironment["BERRRY_TEST_OPEN"] = id.isEmpty ? "berrry://app.wine@full" : "berrry://app.wine@full?app=\(id)\(extra)"
        app.launch()
        let deadline = Date().addingTimeInterval(Double(env["HOLD_SECONDS"] ?? "600") ?? 600)
        while Date() < deadline {
            // A program not fetched yet asks first.
            if app.buttons["wine_dlg_go"].exists { app.buttons["wine_dlg_go"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
            Thread.sleep(forTimeInterval: 5)
        }
        attach("hold end")
    }

    // GPU stream v2 (engine/wine/gps/ on LayerGL's ES3 thread): Glide and
    // OpenGL programs draw on the GPU. Each must keep presenting with no
    // executor error (the stat zone's gps=<presents/s>/<draws per present>/
    // e<errors>) and put a picture over its window, not one flat colour.
    // Downloads a program that is not fetched yet. TEST_RUNNER_GPU_APPS
    // (comma list) narrows the set.
    func testGpuProgramsPresent() {
        let ids = (ProcessInfo.processInfo.environment["GPU_APPS"] ?? "nfs2se_glide_demo,nfs3_glide_demo,quake3_demo,hexen2_demo")
            .split(separator: ",").map(String.init)
        var failures: [String] = []
        for id in ids {
            let app = open(id, "&stats=1")
            let win = app.buttons["wine_win"].firstMatch
            let deadline = Date().addingTimeInterval(600)
            while !win.exists && Date() < deadline {
                for b in ["wine_dlg_go"] where app.buttons[b].exists {
                    app.buttons[b].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                }
                Thread.sleep(forTimeInterval: 2)
            }
            if !win.exists { failures.append("\(id): no window"); attach(id + " no window"); app.terminate(); continue }
            let before = statLines.count
            sample(app, id, seconds: 30)
            attach(id + " on the GPU")
            // The last stat line with gps=: rate/draws/eN.
            var rate = 0.0, errs = -1
            for l in statLines[before...].reversed() {
                guard let r = l.range(of: " gps=") else { continue }
                let f = l[r.upperBound...].prefix { $0 != " " }.split(separator: "/")
                if f.count == 3 { rate = Double(f[0]) ?? 0; errs = Int(f[2].dropFirst()) ?? -1 }
                break
            }
            let px = pixels(win.frame)
            var distinct = Set<UInt32>()
            px.withUnsafeBytes { (b: UnsafeRawBufferPointer) in
                let n = b.count / 4
                var i = 0
                while i < n && distinct.count < 64 { distinct.insert(b.load(fromByteOffset: i * 4, as: UInt32.self) & 0xF0F0F0); i += 97 }
            }
            let line = "\(id): \(rate) presents/s, errors \(errs), \(distinct.count) colours"
            statLines.append("[gpu] " + line); print("[gpu] " + line)
            if rate <= 0 || errs != 0 || distinct.count < 8 { failures.append(line) }
            app.terminate()
        }
        attachStats("gpu stats")
        XCTAssertTrue(failures.isEmpty, failures.joined(separator: "; "))
    }

    // Long sound runs in the Need for Speed Glide demos (docs/berrry-wine.md,
    // Audio): per program, Enter on the pad through the intro and menus, then
    // TEST_RUNNER_NFS_SECONDS (default 300) in the race with Gas held in 20 s
    // presses, the stat zone read between them. The zone's T=u/s/g/w/l are
    // the program's totals (underruns / stale ring blocks / pump gaps > 70 ms
    // / refused PCM writes / late ring rewrites);
    // the attachment has every line. TEST_RUNNER_NFS_EXTRA adds app params
    // ("&audiolegacy=1": the cursor and lead rules before the fix, for A/B).
    func testNfsAudioLong() {
        let env = ProcessInfo.processInfo.environment
        let ids = (env["NFS_APPS"] ?? "nfs2se_glide_demo,nfs3_glide_demo").split(separator: ",").map(String.init)
        let seconds = Double(env["NFS_SECONDS"] ?? "300") ?? 300
        let extra = env["NFS_EXTRA"] ?? ""
        func press(_ e: XCUIElement) { e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
        func totals(_ l: String) -> [Int] {
            guard let r = l.range(of: " T=") else { return [] }
            return l[r.upperBound...].prefix { $0 != " " }.split(separator: "/").map { Int($0) ?? 0 }
        }
        let stat = { (app: XCUIApplication) in app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'wine_stat:'")).firstMatch }
        for id in ids {
            let app = open(id, "&stats=1&controls=1" + extra)
            let win = app.buttons["wine_win"].firstMatch
            let deadline = Date().addingTimeInterval(600)
            while !win.exists && Date() < deadline {
                if app.buttons["wine_dlg_go"].exists { press(app.buttons["wine_dlg_go"]) }
                Thread.sleep(forTimeInterval: 2)
            }
            if !win.exists { attach(id + " no window"); app.terminate(); continue }
            let enter = app.buttons["wine_pad_b4"], gas = app.buttons["wine_pad_b0"]
            for _ in 0..<10 { if enter.exists { press(enter) }; Thread.sleep(forTimeInterval: 3) }
            attach(id + " race start")
            var first: [Int] = [], last: [Int] = []
            let t0 = Date()
            while Date().timeIntervalSince(t0) < seconds {
                if gas.exists { gas.press(forDuration: 20) } else { Thread.sleep(forTimeInterval: 20) }
                let s = stat(app)
                // jsprof=1: what the JS thread did in pump gaps over 70 ms.
                let jp = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'wine_jsprof:'")).firstMatch
                if jp.exists { statLines.append("\(id) \(extra) " + jp.identifier); print("[nfsaudio] " + jp.identifier) }
                if s.exists {
                    let line = "\(id) \(extra) t=\(Int(Date().timeIntervalSince(t0)))s " + s.identifier
                    statLines.append(line); print("[nfsaudio] " + line)
                    let t = totals(s.identifier)
                    if first.isEmpty { first = t }
                    if !t.isEmpty { last = t }
                }
            }
            attach(id + " race end")
            let mins = Date().timeIntervalSince(t0) / 60
            if first.count == 5 && last.count == 5 {
                let line = String(format: "[nfsaudio] %@%@: %.1f min, underruns %d (%.1f/min), stale blocks %d, pump gaps >70 ms %d, refused writes %d, late rewrites %d",
                                  id, extra, mins, last[0] - first[0], Double(last[0] - first[0]) / mins, last[1] - first[1], last[2] - first[2], last[3] - first[3], last[4] - first[4])
                statLines.append(line); print(line)
            }
            app.terminate()
        }
        attachStats("nfsaudio stats")
    }

    // dev/winetest@full on the device: TEST_RUNNER_WINETEST_RUN picks the
    // scenarios (default diablosave). Its PASS/FAIL lines go to the log; the
    // screen is attached every 30 s while it runs.
    func testWinetestOnDevice() {
        let run = ProcessInfo.processInfo.environment["WINETEST_RUN"] ?? "diablosave"
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "wine"
        app.launchEnvironment["BERRRY_BUNDLED_WIDGETS"] = "1"
        app.launchEnvironment["BERRRY_TEST_OPEN"] = "berrry://app.winetest@full?run=\(run)"
        app.launch()
        for i in 0..<10 { sleep(30); attach("winetest \(i)") }
    }

    // Diablo shareware: Single Player, Warrior, a name, OK, then the town.
    // The save archive was "Unable to write to save file archive" before the
    // fs_* imports (lib/_wine_fs.js). Taps are guest pixels on the 640x480
    // game fitted to the screen; a screenshot per step.
    func testDiabloNewHeroReachesTown() {
        let app = open("diablo_shareware", "")
        let win = app.windows.firstMatch
        func tap(_ gx: Double, _ gy: Double) {
            // Fitted and centred: by width in portrait, by height in landscape.
            let f = win.frame, k = min(f.width / 640, f.height / 480)
            let left = (f.width - 640 * k) / 2, top = (f.height - 480 * k) / 2
            win.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: left + gx * k, dy: top + gy * k)).tap()
        }
        sleep(60); attach("diablo menu")
        tap(320, 213); sleep(6); attach("diablo after single player")
        tap(420, 298); sleep(2); tap(348, 446); sleep(4); attach("diablo enter name")
        if app.buttons["wine_kbd"].exists { app.buttons["wine_kbd"].tap(); sleep(2) }
        attach("diablo keyboard")
        for ch in ["g", "a", "l"] {
            let k = app.buttons["kbd:" + ch]
            if k.exists { k.tap() } else if app.keyboards.keys[ch.uppercased()].exists { app.keyboards.keys[ch.uppercased()].tap() } else { app.typeText(ch) }
            sleep(1)
        }
        attach("diablo name typed")
        if app.buttons["wine_kbd"].exists { app.buttons["wine_kbd"].tap(); sleep(1) }
        tap(348, 446); sleep(40); attach("diablo town")
        sleep(10); attach("diablo town later")
    }

    // A saved hero (listed first in Select Hero) loads into the town.
    func testDiabloSavedHeroLoads() {
        let app = open("diablo_shareware", "")
        let win = app.windows.firstMatch
        func tap(_ gx: Double, _ gy: Double) {
            // Fitted and centred: by width in portrait, by height in landscape.
            let f = win.frame, k = min(f.width / 640, f.height / 480)
            let left = (f.width - 640 * k) / 2, top = (f.height - 480 * k) / 2
            win.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: left + gx * k, dy: top + gy * k)).tap()
        }
        sleep(60)
        tap(320, 213); sleep(6); attach("diablo select hero")
        tap(423, 271); sleep(2); tap(297, 447); sleep(45); attach("diablo loaded")
        sleep(10); attach("diablo loaded later")
    }

    // Every catalog program but screensavers, which open no window by design
    // (a box says they need the web's WAT module; winetest's catalog checks it).
    func testSweepEveryCatalogApp() {
        let all = """
        notepad calc mspaint98 wordpad regedit taskman sndrec32_98 freecell sol cruel golf \
        pegged snake wep16_rodent wep16_jezzball taipei tictac reversi winmine_wep ski32 pinball spider \
        marbles bricks empipe funtris peaks pyramid fourstones cwordzap qblackjack dxball blobby_volley \
        winamp starcraft_shareware diablo_shareware heroes2_demo rct quake2_demo quake3_demo \
        halflife_uplink nfs2se_glide_demo nfs3_glide_demo simcity2000_demo moorhuhn hexen2_demo
        """
        let only = ProcessInfo.processInfo.environment["WINE_SWEEP"] ?? ""
        let ids = (only.isEmpty ? all : only).split(whereSeparator: { " \n\\".contains($0) }).map(String.init)
        var missing: [String] = []
        for id in ids {
            let app = open(id, "")
            let go = app.buttons["wine_dlg_go"]
            let win = app.buttons["wine_win"].firstMatch
            let end = Date().addingTimeInterval(600)
            while Date() < end && !win.exists {
                if go.exists { go.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
                Thread.sleep(forTimeInterval: 2)
            }
            // RollerCoaster Tycoon reads its data for most of a minute first.
            if win.exists { Thread.sleep(forTimeInterval: id == "rct" ? 75 : 12) } else { missing.append(id) }
            attach("sweep " + id + (win.exists ? "" : " (no window)"))
            app.terminate()
        }
        XCTAssertTrue(missing.isEmpty, "no window: " + missing.joined(separator: " "))
    }
}
