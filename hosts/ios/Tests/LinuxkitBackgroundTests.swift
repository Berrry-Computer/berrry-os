import XCTest

// What happens to a running Linux guest (GPL flavor, BERRRY_LINUXKIT=1) when
// Berrry goes to the background. The app starts a guest TCP server at launch
// (BERRRY_LINUX_PROBE_BG, a Debug-only hook in CommandLinux.m; the server is
// /usr/local/bin/probe-srv, which a test rootfs adds with
// prepare-linuxkit-rootfs.sh --add), and this runner, a different app, connects
// to 127.0.0.1:7070 in the foreground and at 10 s, 60 s and 5 min after Home.
// LINUX_KEEPALIVE=0 (TEST_RUNNER_LINUX_KEEPALIVE) turns off the keepalive a
// guest run normally holds. Results go to the log ("LKBG ...").
final class LinuxkitBackgroundTests: XCTestCase {
    private func probe(_ port: UInt16 = 7070) -> String {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return "socket() failed" }
        defer { close(fd) }
        var tv = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let start = Date()
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        if rc != 0 { return "connect failed errno=\(errno) after \(String(format: "%.2f", Date().timeIntervalSince(start)))s" }
        var buf = [UInt8](repeating: 0, count: 256)
        let n = read(fd, &buf, buf.count)
        let ms = Date().timeIntervalSince(start) * 1000
        if n <= 0 { return "connected, no reply (n=\(n) errno=\(errno)) after \(String(format: "%.0f", ms))ms" }
        let text = String(decoding: buf[0..<n], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return "OK \(String(format: "%.0f", ms))ms: \(text)"
    }

    private func log(_ s: String) { NSLog("LKBG %@", s); print("LKBG \(s)") }

    func testGuestServerAcrossBackground() {
        let env = ProcessInfo.processInfo.environment
        let keepalive = env["LINUX_KEEPALIVE"] ?? "1"
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "linux"
        app.launchEnvironment["BERRRY_LINUX_PROBE_BG"] = "linux /usr/local/bin/probe-srv"
        app.launchEnvironment["BERRRY_LINUX_KEEPALIVE"] = keepalive
        app.launch()
        log("keepalive=\(keepalive) launched")
        var up = ""
        let deadline = Date().addingTimeInterval(180)
        while Date() < deadline {
            up = probe()
            if up.hasPrefix("OK") { break }
            Thread.sleep(forTimeInterval: 1)
        }
        log("foreground: \(up)")
        XCTAssertTrue(up.hasPrefix("OK"), up)
        guard up.hasPrefix("OK") else { return }

        XCUIDevice.shared.press(.home)
        let home = Date()
        log("pressed home")
        for mark in [10.0, 60.0, 300.0] {
            let wait = mark - Date().timeIntervalSince(home)
            if wait > 0 { Thread.sleep(forTimeInterval: wait) }
            log("background \(Int(mark))s (state=\(app.state.rawValue)): \(probe())")
        }
        app.activate()
        Thread.sleep(forTimeInterval: 3)
        log("after activate (state=\(app.state.rawValue)): \(probe())")
    }

    // The same start, then Home, and the test ends at once: the app is left in
    // the background with no test runner attached (an XCTest-launched app that
    // the runner still holds may not be suspended). The Mac then probes the
    // guest port through iproxy and reads the guest's heartbeat log
    // (Documents/linux/alpine/data/root/hb.log) for gaps.
    func testLeaveGuestServerInBackground() {
        let keepalive = ProcessInfo.processInfo.environment["LINUX_KEEPALIVE"] ?? "1"
        let app = XCUIApplication()
        app.launchEnvironment["BERRRY_TEST_RUN"] = "linux"
        app.launchEnvironment["BERRRY_LINUX_PROBE_BG"] = "linux /usr/local/bin/probe-srv"
        app.launchEnvironment["BERRRY_LINUX_KEEPALIVE"] = keepalive
        app.launch()
        var up = ""
        let deadline = Date().addingTimeInterval(180)
        while Date() < deadline {
            up = probe()
            if up.hasPrefix("OK") { break }
            Thread.sleep(forTimeInterval: 1)
        }
        log("detach keepalive=\(keepalive) foreground: \(up)")
        XCTAssertTrue(up.hasPrefix("OK"), up)
        XCUIDevice.shared.press(.home)
        log("detach pressed home at \(Date().timeIntervalSince1970)")
    }
}
