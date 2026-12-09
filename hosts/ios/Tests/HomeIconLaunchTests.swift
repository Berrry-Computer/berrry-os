import XCTest

// A home-screen launch without a person: tap the Berrry icon on SpringBoard,
// stay ~10 s, press Home. The runner never launches or touches com.berrry.os
// (no XCUIApplication() for it), so the app is an ordinary user launch that
// RunningBoard manages and may suspend, unlike `app.launch()` or devicectl.
// Paired with tools/ios/linuxkit-background-probe.sh --attach, which writes
// probe-bg.env first and times its probes from the app's own background line.
// HOME_ICON_LABEL (TEST_RUNNER_HOME_ICON_LABEL) overrides the icon label.
// HOME_ICON_WAIT_PORT (default 7070, 0 = none): before Home, wait (up to
// 180 s) until 127.0.0.1:PORT answers, so the guest probe server is up; a
// fixed 10 s is shorter than the guest boot and a suspended app never boots.
final class HomeIconLaunchTests: XCTestCase {
    private func answers(_ port: UInt16) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var tv = timeval(tv_sec: 3, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        if rc != 0 { return false }
        var buf = [UInt8](repeating: 0, count: 64)
        return read(fd, &buf, buf.count) > 0
    }

    func testLaunchFromHomeIconThenHome() {
        let label = ProcessInfo.processInfo.environment["HOME_ICON_LABEL"] ?? "Berrry"
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        XCUIDevice.shared.press(.home)
        sleep(1)
        XCUIDevice.shared.press(.home)   // second press: back to the first page
        // The icon can be on a page and in the dock: take the first hittable one.
        let icons = springboard.icons.matching(identifier: label)
        XCTAssertTrue(icons.firstMatch.waitForExistence(timeout: 5), "no \(label) icon\n" + springboard.debugDescription)
        var swipes = 0
        func hittable() -> XCUIElement? { icons.allElementsBoundByIndex.first { $0.isHittable } }
        while hittable() == nil && swipes < 6 { springboard.swipeLeft(); swipes += 1 }
        guard let icon = hittable() else { return XCTFail("no hittable \(label) icon") }
        icon.tap()
        sleep(10)
        let port = UInt16(ProcessInfo.processInfo.environment["HOME_ICON_WAIT_PORT"] ?? "7070") ?? 7070
        let t0 = Date()
        if port != 0 {
            while !answers(port) && Date().timeIntervalSince(t0) < 180 { sleep(2) }
            NSLog("HOMEICON port %d %@ after %.0f s", Int(port), answers(port) ? "up" : "DOWN", Date().timeIntervalSince(t0) + 10)
        }
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = "Berrry after the icon tap"; shot.lifetime = .keepAlways; add(shot)
        XCUIDevice.shared.press(.home)
        sleep(2)
        NSLog("HOMEICON done after %d swipes", swipes)
    }
}
