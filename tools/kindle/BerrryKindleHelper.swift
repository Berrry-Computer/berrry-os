import Cocoa

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var textView: NSTextView!

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildWindow()
        append("""
        Berrry Kindle Helper

        This app copies the post-jailbreak hello-world scripts and native test
        binary to the mounted Kindle, then imports resulting reports back into
        artifacts.

        Install locations on Kindle:
        - /Volumes/Kindle/documents/berrry-hello.sh
        - /Volumes/Kindle/documents/berrry-native-run.sh
        - /Volumes/Kindle/berrry-native-hello
        - /Volumes/Kindle/runme.sh

        Imported report locations:
        - tools/kindle/artifacts/berrry-hello.txt
        - tools/kindle/artifacts/berrry-device-report.txt
        - tools/kindle/artifacts/berrry-native-hello.txt
        - tools/kindle/artifacts/berrry-native-report.txt

        After copying, eject and unplug the Kindle. Run either:
        - tap Berrry Hello / Berrry Native Hello in the library, or
        - search ;log runme for the latest installed runme target

        """)

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            self?.run()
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

    private func run() {
        let artifactURL = Bundle.main.bundleURL.deletingLastPathComponent()
        let scriptURL = artifactURL.appendingPathComponent("berrry-hello.sh")
        let nativeScriptURL = artifactURL.appendingPathComponent("berrry-native-run.sh")
        let nativeBinaryURL = artifactURL.appendingPathComponent("berrry-native-hello")
        let kindleURL = URL(fileURLWithPath: "/Volumes/Kindle")
        importReports(artifactURL: artifactURL, kindleURL: kindleURL)
        installHello(
            artifactURL: artifactURL,
            scriptURL: scriptURL,
            nativeScriptURL: nativeScriptURL,
            nativeBinaryURL: nativeBinaryURL,
            kindleURL: kindleURL
        )
    }

    private func installHello(artifactURL: URL, scriptURL: URL, nativeScriptURL: URL, nativeBinaryURL: URL, kindleURL: URL) {
        let documentsURL = kindleURL.appendingPathComponent("documents", isDirectory: true)
        let scriptletURL = documentsURL.appendingPathComponent("berrry-hello.sh")
        let nativeScriptletURL = documentsURL.appendingPathComponent("berrry-native-run.sh")
        let nativeBinaryKindleURL = kindleURL.appendingPathComponent("berrry-native-hello")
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
            append("[helper] Installed \(scriptletURL.path)\n")

            let hasNativeScript = FileManager.default.fileExists(atPath: nativeScriptURL.path)
            let hasNativeBinary = FileManager.default.fileExists(atPath: nativeBinaryURL.path)
            if hasNativeScript && hasNativeBinary {
                try replaceFile(from: nativeScriptURL, to: nativeScriptletURL)
                try replaceFile(from: nativeBinaryURL, to: nativeBinaryKindleURL)
                try replaceFile(from: nativeScriptURL, to: runmeURL)
                append("[helper] Installed \(nativeScriptletURL.path)\n")
                append("[helper] Installed \(nativeBinaryKindleURL.path)\n")
                append("[helper] Installed \(runmeURL.path) -> native runner\n")
            } else {
                try replaceFile(from: scriptURL, to: runmeURL)
                append("[helper] Installed \(runmeURL.path) -> scriptlet smoke test\n")
            }

            append("[helper] Done. Eject Kindle before unplugging.\n")
        } catch {
            append("[helper] Install failed: \(error)\n")
            append("[helper] Grant Removable Volumes or Full Disk Access to this app, then reopen it.\n")
        }
    }

    private func importReports(artifactURL: URL, kindleURL: URL) {
        let reports = [
            "berrry-hello.txt",
            "berrry-device-report.txt",
            "berrry-native-hello.txt",
            "berrry-native-report.txt"
        ]
        for name in reports {
            let src = kindleURL.appendingPathComponent(name)
            let dst = artifactURL.appendingPathComponent(name)
            guard FileManager.default.fileExists(atPath: src.path) else {
                continue
            }
            do {
                try replaceFile(from: src, to: dst)
                append("[helper] Imported \(dst.path)\n")
            } catch {
                append("[helper] Import failed for \(src.path): \(error)\n")
            }
        }
    }

    private func replaceFile(from src: URL, to dst: URL) throws {
        if FileManager.default.fileExists(atPath: dst.path) {
            try FileManager.default.removeItem(at: dst)
        }
        let data = try Data(contentsOf: src)
        try data.write(to: dst, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: dst.path)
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
