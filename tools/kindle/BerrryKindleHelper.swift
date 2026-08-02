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
        into artifacts. If community helper files are staged locally, it also
        installs KUAL/PEKI, MRPI, KTerm, and the USBNetLite MRPI package.

        Install locations on Kindle:
        - /Volumes/Kindle/documents/berrry-js-run.sh
        - /Volumes/Kindle/berrry-js-runner
        - /Volumes/Kindle/berrry-js-stdlib.js
        - /Volumes/Kindle/_android.js
        - /Volumes/Kindle/berrry-js-stopwatch.js
        - /Volumes/Kindle/berrry-js-clock-app.js
        - /Volumes/Kindle/berrry-js-clock.js
        - /Volumes/Kindle/berrry-js-date.js
        - /Volumes/Kindle/documents/berrry-hello.sh
        - /Volumes/Kindle/documents/berrry-input-run.sh
        - /Volumes/Kindle/berrry-input-hello
        - /Volumes/Kindle/documents/berrry-fb-run.sh
        - /Volumes/Kindle/berrry-fb-hello
        - /Volumes/Kindle/documents/berrry-native-run.sh
        - /Volumes/Kindle/berrry-native-hello
        - /Volumes/Kindle/runme.sh

        Optional community helper install tree:
        - tools/kindle/artifacts/community-tools/kindle-root/

        Imported report locations:
        - tools/kindle/artifacts/berrry-hello.txt
        - tools/kindle/artifacts/berrry-device-report.txt
        - tools/kindle/artifacts/berrry-input-hello.txt
        - tools/kindle/artifacts/berrry-input-report.txt
        - tools/kindle/artifacts/berrry-fb-hello.txt
        - tools/kindle/artifacts/berrry-fb-report.txt
        - tools/kindle/artifacts/berrry-native-hello.txt
        - tools/kindle/artifacts/berrry-native-report.txt
        - tools/kindle/artifacts/berrry-js-hello.txt
        - tools/kindle/artifacts/berrry-js-report.txt
        - tools/kindle/artifacts/berrry-js-last.pgm
        - tools/kindle/artifacts/berrry-helper-last.log

        Tool scan:
        - KUAL / KTerm / USBNetwork paths and matching root entries

        After copying, eject and unplug the Kindle. Run either:
        - tap Berrry Hello / Berrry Native Hello / Berrry FB Hello / Berrry Input Hello / Berrry JS Runner, or
        - search ;log runme for the latest installed runme target

        If community helpers were copied:
        - tap KUAL in the Kindle library once
        - search ;log mrpi to install staged MR packages, including USBNetLite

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
        let jsScriptURL = artifactURL.appendingPathComponent("berrry-js-run.sh")
        let jsBinaryURL = artifactURL.appendingPathComponent("berrry-js-runner")
        let jsStdlibURL = artifactURL.appendingPathComponent("berrry-js-stdlib.js")
        let jsAndroidURL = artifactURL.appendingPathComponent("_android.js")
        let jsStopwatchURL = artifactURL.appendingPathComponent("berrry-js-stopwatch.js")
        let jsClockAppURL = artifactURL.appendingPathComponent("berrry-js-clock-app.js")
        let jsClockURL = artifactURL.appendingPathComponent("berrry-js-clock.js")
        let jsDateURL = artifactURL.appendingPathComponent("berrry-js-date.js")
        let inputScriptURL = artifactURL.appendingPathComponent("berrry-input-run.sh")
        let inputBinaryURL = artifactURL.appendingPathComponent("berrry-input-hello")
        let fbScriptURL = artifactURL.appendingPathComponent("berrry-fb-run.sh")
        let fbBinaryURL = artifactURL.appendingPathComponent("berrry-fb-hello")
        let nativeScriptURL = artifactURL.appendingPathComponent("berrry-native-run.sh")
        let nativeBinaryURL = artifactURL.appendingPathComponent("berrry-native-hello")
        let communityRootURL = artifactURL
            .appendingPathComponent("community-tools", isDirectory: true)
            .appendingPathComponent("kindle-root", isDirectory: true)
        let kindleURL = URL(fileURLWithPath: "/Volumes/Kindle")
        importReports(artifactURL: artifactURL, kindleURL: kindleURL)
        append("\n[helper] Pre-install tool scan\n")
        scanInstalledTools(kindleURL: kindleURL)
        installCommunityTools(communityRootURL: communityRootURL, kindleURL: kindleURL)
        installHello(
            artifactURL: artifactURL,
            scriptURL: scriptURL,
            jsScriptURL: jsScriptURL,
            jsBinaryURL: jsBinaryURL,
            jsStdlibURL: jsStdlibURL,
            jsAndroidURL: jsAndroidURL,
            jsStopwatchURL: jsStopwatchURL,
            jsClockAppURL: jsClockAppURL,
            jsClockURL: jsClockURL,
            jsDateURL: jsDateURL,
            inputScriptURL: inputScriptURL,
            inputBinaryURL: inputBinaryURL,
            fbScriptURL: fbScriptURL,
            fbBinaryURL: fbBinaryURL,
            nativeScriptURL: nativeScriptURL,
            nativeBinaryURL: nativeBinaryURL,
            kindleURL: kindleURL
        )
        append("\n[helper] Post-install tool scan\n")
        scanInstalledTools(kindleURL: kindleURL)
        writeHelperLog(artifactURL: artifactURL)
    }

    private func installHello(artifactURL: URL, scriptURL: URL, jsScriptURL: URL, jsBinaryURL: URL, jsStdlibURL: URL, jsAndroidURL: URL, jsStopwatchURL: URL, jsClockAppURL: URL, jsClockURL: URL, jsDateURL: URL, inputScriptURL: URL, inputBinaryURL: URL, fbScriptURL: URL, fbBinaryURL: URL, nativeScriptURL: URL, nativeBinaryURL: URL, kindleURL: URL) {
        let documentsURL = kindleURL.appendingPathComponent("documents", isDirectory: true)
        let scriptletURL = documentsURL.appendingPathComponent("berrry-hello.sh")
        let jsScriptletURL = documentsURL.appendingPathComponent("berrry-js-run.sh")
        let jsBinaryKindleURL = kindleURL.appendingPathComponent("berrry-js-runner")
        let jsStdlibKindleURL = kindleURL.appendingPathComponent("berrry-js-stdlib.js")
        let jsAndroidKindleURL = kindleURL.appendingPathComponent("_android.js")
        let jsStopwatchKindleURL = kindleURL.appendingPathComponent("berrry-js-stopwatch.js")
        let jsClockAppKindleURL = kindleURL.appendingPathComponent("berrry-js-clock-app.js")
        let jsClockKindleURL = kindleURL.appendingPathComponent("berrry-js-clock.js")
        let jsDateKindleURL = kindleURL.appendingPathComponent("berrry-js-date.js")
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

            let hasJs =
                FileManager.default.fileExists(atPath: jsScriptURL.path) &&
                FileManager.default.fileExists(atPath: jsBinaryURL.path) &&
                FileManager.default.fileExists(atPath: jsStdlibURL.path) &&
                FileManager.default.fileExists(atPath: jsStopwatchURL.path) &&
                FileManager.default.fileExists(atPath: jsClockAppURL.path)
            let hasInputScript = FileManager.default.fileExists(atPath: inputScriptURL.path)
            let hasInputBinary = FileManager.default.fileExists(atPath: inputBinaryURL.path)
            let hasFbScript = FileManager.default.fileExists(atPath: fbScriptURL.path)
            let hasFbBinary = FileManager.default.fileExists(atPath: fbBinaryURL.path)
            let hasNativeScript = FileManager.default.fileExists(atPath: nativeScriptURL.path)
            let hasNativeBinary = FileManager.default.fileExists(atPath: nativeBinaryURL.path)
            if hasJs {
                try replaceFile(from: jsScriptURL, to: jsScriptletURL)
                try replaceFile(from: jsBinaryURL, to: jsBinaryKindleURL)
                try replaceFile(from: jsStdlibURL, to: jsStdlibKindleURL)
                if FileManager.default.fileExists(atPath: jsAndroidURL.path) {
                    try replaceFile(from: jsAndroidURL, to: jsAndroidKindleURL)
                }
                try replaceFile(from: jsStopwatchURL, to: jsStopwatchKindleURL)
                if FileManager.default.fileExists(atPath: jsClockAppURL.path) {
                    try replaceFile(from: jsClockAppURL, to: jsClockAppKindleURL)
                }
                if FileManager.default.fileExists(atPath: jsClockURL.path) {
                    try replaceFile(from: jsClockURL, to: jsClockKindleURL)
                }
                if FileManager.default.fileExists(atPath: jsDateURL.path) {
                    try replaceFile(from: jsDateURL, to: jsDateKindleURL)
                }
                try replaceFile(from: jsScriptURL, to: runmeURL)
                append("[helper] Installed \(jsScriptletURL.path)\n")
                append("[helper] Installed \(jsBinaryKindleURL.path)\n")
                append("[helper] Installed \(jsStdlibKindleURL.path)\n")
                if FileManager.default.fileExists(atPath: jsAndroidURL.path) {
                    append("[helper] Installed \(jsAndroidKindleURL.path)\n")
                }
                append("[helper] Installed \(jsStopwatchKindleURL.path)\n")
                if FileManager.default.fileExists(atPath: jsClockAppURL.path) {
                    append("[helper] Installed \(jsClockAppKindleURL.path)\n")
                }
                if FileManager.default.fileExists(atPath: jsClockURL.path) {
                    append("[helper] Installed \(jsClockKindleURL.path)\n")
                }
                if FileManager.default.fileExists(atPath: jsDateURL.path) {
                    append("[helper] Installed \(jsDateKindleURL.path)\n")
                }
                append("[helper] Installed \(runmeURL.path) -> JS runner\n")
            } else if hasInputScript && hasInputBinary {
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

    private func installCommunityTools(communityRootURL: URL, kindleURL: URL) {
        guard FileManager.default.fileExists(atPath: communityRootURL.path) else {
            append("[helper] Community helper staging not found: \(communityRootURL.path)\n")
            append("[helper] Run tools/kindle/prepare-community-tools.sh to stage KUAL, MRPI, KTerm, and USBNetLite.\n")
            return
        }

        guard FileManager.default.fileExists(atPath: kindleURL.path) else {
            append("[helper] Community helper install skipped: Kindle is not mounted.\n")
            return
        }

        append("\n[helper] Installing staged community helpers\n")
        do {
            try cleanupInstalledCommunityPackages(kindleURL: kindleURL)
            if communityToolsAlreadyInstalled(kindleURL: kindleURL) {
                append("[helper] Community helpers already installed; skipping staged community copy.\n")
                return
            }
            try copyTree(from: communityRootURL, to: kindleURL)
            append("[helper] Community helpers copied. Eject, unplug, tap KUAL, then run ;log mrpi.\n")
        } catch {
            append("[helper] Community helper install failed: \(error)\n")
            append("[helper] Grant Removable Volumes or Full Disk Access to this app, then reopen it.\n")
        }
    }

    private func communityToolsAlreadyInstalled(kindleURL: URL) -> Bool {
        let kualReady =
            pathExists(kindleURL: kindleURL, relativePath: "documents/KUAL.sh") &&
            (
                pathExists(kindleURL: kindleURL, relativePath: "documents/KUAL.jar") ||
                pathExists(kindleURL: kindleURL, relativePath: "documents/KUAL.sh.sdr") ||
                pathExists(kindleURL: kindleURL, relativePath: "extensions/KUAL.cfg")
            )
        let mrpiReady =
            pathExists(kindleURL: kindleURL, relativePath: "extensions/MRInstaller") &&
            pathExists(kindleURL: kindleURL, relativePath: "mrpackages")
        let ktermReady =
            pathExists(kindleURL: kindleURL, relativePath: "extensions/kterm") ||
            pathExists(kindleURL: kindleURL, relativePath: "extensions/KTerm")
        let usbnetReady =
            pathExists(kindleURL: kindleURL, relativePath: "usbnetlite") ||
            pathExists(kindleURL: kindleURL, relativePath: "extensions/usbnetlite") ||
            pathExists(kindleURL: kindleURL, relativePath: "usbnet") ||
            pathExists(kindleURL: kindleURL, relativePath: "extensions/usbnet") ||
            pathExists(kindleURL: kindleURL, relativePath: "extensions/usbnetwork")
        return kualReady && mrpiReady && ktermReady && usbnetReady
    }

    private func cleanupInstalledCommunityPackages(kindleURL: URL) throws {
        let usbnetReady =
            pathExists(kindleURL: kindleURL, relativePath: "usbnetlite") ||
            pathExists(kindleURL: kindleURL, relativePath: "extensions/usbnetlite")
        let packageURL = kindleURL.appendingPathComponent("mrpackages/Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin")
        if usbnetReady && FileManager.default.fileExists(atPath: packageURL.path) {
            try FileManager.default.removeItem(at: packageURL)
            append("[helper] Removed staged USBNetLite MRPI package after installed marker was found.\n")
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
            "berrry-native-report.txt",
            "berrry-js-hello.txt",
            "berrry-js-report.txt",
            "berrry-js-last.pgm"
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
        guard FileManager.default.fileExists(atPath: kindleURL.path) else {
            append("[helper] Tool scan skipped: Kindle is not mounted.\n")
            return
        }

        let candidatePaths: [(String, String)] = [
            ("KUAL document", "documents/KUAL-KDK-2.0.azw2"),
            ("KUAL PEKI jar", "documents/KUAL.jar"),
            ("KUAL PEKI scriptlet", "documents/KUAL.sh"),
            ("KUAL PEKI sidecar", "documents/KUAL.sh.sdr"),
            ("KUAL extension dir", "extensions/KUAL"),
            ("KUAL config", "extensions/KUAL.cfg"),
            ("MRPI extension dir", "extensions/MRInstaller"),
            ("KTerm extension dir", "extensions/kterm"),
            ("KTerm extension dir", "extensions/KTerm"),
            ("USBNetwork userstore dir", "usbnet"),
            ("USBNetLite userstore dir", "usbnetlite"),
            ("USBNetwork extension dir", "extensions/usbnetwork"),
            ("USBNetwork extension dir", "extensions/usbnet"),
            ("USBNetLite extension dir", "extensions/usbnetlite"),
            ("MRPI packages dir", "mrpackages"),
            ("USBNetLite MRPI package", "mrpackages/Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin"),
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

    private func pathExists(kindleURL: URL, relativePath: String) -> Bool {
        return FileManager.default.fileExists(atPath: kindleURL.appendingPathComponent(relativePath).path)
    }

    private func copyTree(from src: URL, to dst: URL) throws {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: src.path, isDirectory: &isDirectory) else {
            throw NSError(domain: "BerrryKindleHelper", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Missing source path \(src.path)"
            ])
        }

        if !isDirectory.boolValue {
            try replaceFile(from: src, to: dst)
            append("[helper] Installed \(dst.path)\n")
            return
        }

        try FileManager.default.createDirectory(at: dst, withIntermediateDirectories: true)
        let entries = try FileManager.default.contentsOfDirectory(at: src, includingPropertiesForKeys: [.isDirectoryKey])
        for entry in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            let childDst = dst.appendingPathComponent(entry.lastPathComponent)
            var childIsDirectory: ObjCBool = false
            FileManager.default.fileExists(atPath: entry.path, isDirectory: &childIsDirectory)
            if childIsDirectory.boolValue {
                try copyTree(from: entry, to: childDst)
            } else {
                try replaceFile(from: entry, to: childDst)
                append("[helper] Installed \(childDst.path)\n")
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
