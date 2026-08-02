import Cocoa

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var textView: NSTextView!

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildWindow()
        append("""
        Berrry Kindle Helper

        This app copies the post-jailbreak hello-world script to the mounted Kindle.

        Output locations on Kindle:
        - /Volumes/Kindle/documents/berrry-hello.sh
        - /Volumes/Kindle/runme.sh

        After copying, eject and unplug the Kindle. Run either:
        - tap Berrry Hello in the library, or
        - search ;log runme

        """)

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            self?.installHello()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private func buildWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 720, height: 420),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Berrry Kindle Helper"
        window.center()

        let scroll = NSScrollView(frame: window.contentView!.bounds.insetBy(dx: 16, dy: 16))
        scroll.autoresizingMask = [.width, .height]
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true

        textView = NSTextView(frame: scroll.bounds)
        textView.isEditable = false
        textView.font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        textView.autoresizingMask = [.width]
        scroll.documentView = textView

        window.contentView?.addSubview(scroll)
        window.makeKeyAndOrderFront(nil)
    }

    private func installHello() {
        let artifactURL = Bundle.main.bundleURL.deletingLastPathComponent()
        let scriptURL = artifactURL.appendingPathComponent("berrry-hello.sh")
        let kindleURL = URL(fileURLWithPath: "/Volumes/Kindle")
        let documentsURL = kindleURL.appendingPathComponent("documents", isDirectory: true)
        let scriptletURL = documentsURL.appendingPathComponent("berrry-hello.sh")
        let runmeURL = kindleURL.appendingPathComponent("runme.sh")

        guard FileManager.default.fileExists(atPath: kindleURL.path) else {
            append("[helper] Kindle is not mounted at /Volumes/Kindle.\n")
            return
        }

        guard FileManager.default.fileExists(atPath: scriptURL.path) else {
            append("[helper] Missing script: \(scriptURL.path)\n")
            return
        }

        do {
            try FileManager.default.createDirectory(at: documentsURL, withIntermediateDirectories: true)
            try replaceFile(from: scriptURL, to: scriptletURL)
            try replaceFile(from: scriptURL, to: runmeURL)
            append("[helper] Installed \(scriptletURL.path)\n")
            append("[helper] Installed \(runmeURL.path)\n")
            append("[helper] Done. Eject Kindle before unplugging.\n")
        } catch {
            append("[helper] Install failed: \(error)\n")
            append("[helper] Grant Removable Volumes or Full Disk Access to this app, then reopen it.\n")
        }
    }

    private func replaceFile(from src: URL, to dst: URL) throws {
        if FileManager.default.fileExists(atPath: dst.path) {
            try FileManager.default.removeItem(at: dst)
        }
        try FileManager.default.copyItem(at: src, to: dst)
    }

    private func append(_ text: String) {
        guard textView != nil else { return }
        textView.textStorage?.append(NSAttributedString(string: text))
        textView.scrollToEndOfDocument(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
