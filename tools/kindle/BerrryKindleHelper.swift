import Cocoa

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var textView: NSTextView!
    private var logBuffer = ""

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildWindow()
        append("""
        Berrry Kindle Helper

        This app copies the post-jailbreak hello-world scripts and test
        binaries to the mounted Kindle, then imports resulting reports back
        into artifacts.

        Install locations on Kindle:
        - /Volumes/Kindle/documents/berrry-hello.sh
        - /Volumes/Kindle/documents/berrry-input-run.sh
        - /Volumes/Kindle/berrry-input-hello
        - /Volumes/Kindle/documents/berrry-fb-run.sh
        - /Volumes/Kindle/berrry-fb-hello
        - /Volumes/Kindle/documents/berrry-native-run.sh
        - /Volumes/Kindle/berrry-native-hello
        - /Volumes/Kindle/runme.sh

        Imported report locations:
        - tools/kindle/artifacts/berrry-hello.txt
        - tools/kindle/artifacts/berrry-device-report.txt
        - tools/kindle/artifacts/berrry-input-hello.txt
        - tools/kindle/artifacts/berrry-input-report.txt
        - tools/kindle/artifacts/berrry-fb-hello.txt
        - tools/kindle/artifacts/berrry-fb-report.txt
        - tools/kindle/artifacts/berrry-native-hello.txt
        - tools/kindle/artifacts/berrry-native-report.txt
        - tools/kindle/artifacts/berrry-helper-last.log

        Tool scan:
        - KUAL / KTerm / USBNetwork paths and matching root entries

        After copying, eject and unplug the Kindle. Run either:
        - tap Berrry Hello / Berrry Native Hello / Berrry FB Hello / Berrry Input Hello, or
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
        let inputScriptURL = artifactURL.appendingPathComponent("berrry-input-run.sh")
        let inputBinaryURL = artifactURL.appendingPathComponent("berrry-input-hello")
        let fbScriptURL = artifactURL.appendingPathComponent("berrry-fb-run.sh")
        let fbBinaryURL = artifactURL.appendingPathComponent("berrry-fb-hello")
        let nativeScriptURL = artifactURL.appendingPathComponent("berrry-native-run.sh")
        let nativeBinaryURL = artifactURL.appendingPathComponent("berrry-native-hello")
        let kindleURL = URL(fileURLWithPath: "/Volumes/Kindle")
        importReports(artifactURL: artifactURL, kindleURL: kindleURL)
        scanInstalledTools(kindleURL: kindleURL)
        installHello(
            artifactURL: artifactURL,
            scriptURL: scriptURL,
            inputScriptURL: inputScriptURL,
            inputBinaryURL: inputBinaryURL,
            fbScriptURL: fbScriptURL,
            fbBinaryURL: fbBinaryURL,
            nativeScriptURL: nativeScriptURL,
            nativeBinaryURL: nativeBinaryURL,
            kindleURL: kindleURL
        )
        writeHelperLog(artifactURL: artifactURL)
    }

    private func installHello(artifactURL: URL, scriptURL: URL, inputScriptURL: URL, inputBinaryURL: URL, fbScriptURL: URL, fbBinaryURL: URL, nativeScriptURL: URL, nativeBinaryURL: URL, kindleURL: URL) {
        let documentsURL = kindleURL.appendingPathComponent("documents", isDirectory: true)
        let scriptletURL = documentsURL.appendingPathComponent("berrry-hello.sh")
        let inputScriptletURL = documentsURL.appendingPathComponent("berrry-input-run.sh")
        let inputBinaryKindleURL = kindleURL.appendingPathComponent("berrry-input-hello")
        let fbScriptletURL = documentsURL.appendingPathComponent("berrry-fb-run.sh")
        let fbBinaryKindleURL = kindleURL.appendingPathComponent("berrry-fb-hello")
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

            let hasInputScript = FileManager.default.fileExists(atPath: inputScriptURL.path)
            let hasInputBinary = FileManager.default.fileExists(atPath: inputBinaryURL.path)
            let hasFbScript = FileManager.default.fileExists(atPath: fbScriptURL.path)
            let hasFbBinary = FileManager.default.fileExists(atPath: fbBinaryURL.path)
            let hasNativeScript = FileManager.default.fileExists(atPath: nativeScriptURL.path)
            let hasNativeBinary = FileManager.default.fileExists(atPath: nativeBinaryURL.path)
            if hasInputScript && hasInputBinary {
                try replaceFile(from: inputScriptURL, to: inputScriptletURL)
                try replaceFile(from: inputBinaryURL, to: inputBinaryKindleURL)
                try replaceFile(from: inputScriptURL, to: runmeURL)
                append("[helper] Installed \(inputScriptletURL.path)\n")
                append("[helper] Installed \(inputBinaryKindleURL.path)\n")
                append("[helper] Installed \(runmeURL.path) -> input runner\n")
            } else if hasFbScript && hasFbBinary {
                try replaceFile(from: fbScriptURL, to: fbScriptletURL)
                try replaceFile(from: fbBinaryURL, to: fbBinaryKindleURL)
                try replaceFile(from: fbScriptURL, to: runmeURL)
                append("[helper] Installed \(fbScriptletURL.path)\n")
                append("[helper] Installed \(fbBinaryKindleURL.path)\n")
                append("[helper] Installed \(runmeURL.path) -> framebuffer runner\n")
            } else if hasNativeScript && hasNativeBinary {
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
            "berrry-input-hello.txt",
            "berrry-input-report.txt",
            "berrry-fb-hello.txt",
            "berrry-fb-report.txt",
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

    private func scanInstalledTools(kindleURL: URL) {
        append("\n[helper] Tool scan\n")

        guard FileManager.default.fileExists(atPath: kindleURL.path) else {
            append("[helper] Tool scan skipped: Kindle is not mounted.\n")
            return
        }

        let candidatePaths: [(String, String)] = [
            ("KUAL document", "documents/KUAL-KDK-2.0.azw2"),
            ("KUAL extension dir", "extensions/KUAL"),
            ("KTerm extension dir", "extensions/kterm"),
            ("KTerm extension dir", "extensions/KTerm"),
            ("USBNetwork userstore dir", "usbnet"),
            ("USBNetwork extension dir", "extensions/usbnetwork"),
            ("USBNetwork extension dir", "extensions/usbnet"),
            ("MRPI packages dir", "mrpackages"),
            ("KOReader extension dir", "extensions/koreader"),
            ("FBInk binary hint", "extensions/fbink")
        ]

        for (label, relativePath) in candidatePaths {
            let path = kindleURL.appendingPathComponent(relativePath).path
            append("[helper] \(label): \(FileManager.default.fileExists(atPath: path) ? "present" : "missing") (\(relativePath))\n")
        }

        let keywords = ["kual", "kterm", "usb", "mrpi", "mrpackages", "koreader", "fbink"]
        for relativeDir in ["", "documents", "extensions", "mrpackages"] {
            let dirURL = relativeDir.isEmpty ? kindleURL : kindleURL.appendingPathComponent(relativeDir, isDirectory: true)
            let label = relativeDir.isEmpty ? "/" : relativeDir
            do {
                let entries = try FileManager.default.contentsOfDirectory(atPath: dirURL.path).sorted()
                let matches = entries.filter { entry in
                    let lower = entry.lowercased()
                    return keywords.contains { lower.contains($0) }
                }
                if matches.isEmpty {
                    append("[helper] \(label) matches: none\n")
                } else {
                    append("[helper] \(label) matches: \(matches.joined(separator: ", "))\n")
                }
            } catch {
                append("[helper] \(label) scan failed: \(error)\n")
            }
        }
    }

    private func writeHelperLog(artifactURL: URL) {
        let dst = artifactURL.appendingPathComponent("berrry-helper-last.log")
        do {
            let data = Data(logBuffer.utf8)
            try data.write(to: dst, options: [.atomic])
            try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: dst.path)
            append("[helper] Wrote \(dst.path)\n")
        } catch {
            append("[helper] Could not write helper log: \(error)\n")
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
        logBuffer += text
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
