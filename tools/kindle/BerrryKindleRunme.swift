// Installs one scriptlet as /Volumes/Kindle/runme.sh and imports its output.
//
// Same TCC reasoning as BerrryKindleInspect: only an app bundle can touch the
// mounted Kindle, never a shell. The difference is direction -- this one writes
// exactly one file and copies results back, which is the whole loop needed to
// run a command as root on a device whose ssh is down:
//
//   1. Kindle in USB storage mode -> run this, it writes runme.sh
//   2. eject + unplug
//   3. on the Kindle, search:  ;log runme     (executes it as root)
//   4. replug -> run this again (or the inspector) to read the output back
//
// BerrryKindleHelper.app also lands a runme.sh, but only as one step of a
// fixed install pipeline that copies the whole hello/probe/community tree. When
// the device is already provisioned and the question is "run THIS script now",
// that pipeline is the wrong instrument.
//
// Source script: kindle-runme.sh next to the app (copy the one you want there).
// Imported back: every /Volumes/Kindle/berrry-*.txt newer than the install.

import Cocoa

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var textView: NSTextView!
    private var log = ""

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildWindow()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            self?.run()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private func buildWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 780, height: 460),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Berrry Kindle Runme"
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
        let kindleURL = URL(fileURLWithPath: "/Volumes/Kindle")
        let srcURL = artifactURL.appendingPathComponent("kindle-runme.sh")
        let fm = FileManager.default

        emit("berrry-kindle-runme")
        emit("source: \(srcURL.lastPathComponent)")
        emit("volume: \(kindleURL.path)")
        emit("")

        guard fm.fileExists(atPath: kindleURL.path) else {
            emit("NOT MOUNTED. Put the Kindle in USB storage mode and rerun.")
            return
        }

        // Import first: results from the PREVIOUS run are sitting there now,
        // and installing a new script does not disturb them.
        importResults(kindleURL: kindleURL, artifactURL: artifactURL)

        guard fm.fileExists(atPath: srcURL.path) else {
            emit("")
            emit("No kindle-runme.sh next to the app -- nothing to install.")
            emit("Copy the scriptlet you want to run there and rerun.")
            return
        }

        let dstURL = kindleURL.appendingPathComponent("runme.sh")
        do {
            if fm.fileExists(atPath: dstURL.path) {
                try fm.removeItem(at: dstURL)
            }
            try fm.copyItem(at: srcURL, to: dstURL)
            emit("")
            emit("installed: \(dstURL.path)")
            emit("")
            emit("Next: eject and unplug the Kindle, then on the device search")
            emit("  ;log runme")
            emit("Replug and run this again to import the output.")
        } catch {
            emit("")
            emit("INSTALL FAILED: \(error.localizedDescription)")
        }
    }

    private func importResults(kindleURL: URL, artifactURL: URL) {
        let fm = FileManager.default
        guard let names = try? fm.contentsOfDirectory(atPath: kindleURL.path) else {
            emit("cannot list the volume -- approve the removable-volume prompt")
            return
        }
        var found = 0
        for name in names.sorted() where name.hasPrefix("berrry-") && name.hasSuffix(".txt") {
            let src = kindleURL.appendingPathComponent(name)
            let dst = artifactURL.appendingPathComponent(name)
            do {
                if fm.fileExists(atPath: dst.path) { try fm.removeItem(at: dst) }
                try fm.copyItem(at: src, to: dst)
                let size = ((try? fm.attributesOfItem(atPath: dst.path))?[.size] as? NSNumber)?.intValue ?? -1
                emit("imported: \(name)  (\(size) bytes)")
                found += 1
            } catch {
                emit("import failed: \(name) -- \(error.localizedDescription)")
            }
        }
        if found == 0 { emit("(no berrry-*.txt results on the volume yet)") }
    }

    private func emit(_ line: String) {
        log += line + "\n"
        textView.string = log
        textView.scrollToEndOfDocument(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
