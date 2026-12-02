// Read-only inspector for the mounted Kindle volume.
//
// Terminal.app cannot read /Volumes/Kindle -- macOS refuses every access with
// "Operation not permitted" before it reaches the disk, because the removable
// volumes TCC grant belongs to the *app*, not to the shell. An app bundle with
// NSRemovableVolumesUsageDescription gets prompted once and then can read it,
// which is the same trick BerrryKindleHelper.app uses. That helper runs a fixed
// install pipeline though, so it is the wrong instrument when the question is
// simply "what is actually on the device right now".
//
// This one only looks. It walks a list of paths and writes a report back into
// hosts/kindle/artifacts/, which the shell CAN read -- so a device in storage
// mode becomes inspectable from a terminal session without granting Terminal
// itself blanket disk access, and without a shell on the Kindle.
//
// Paths come from kindle-inspect-paths.txt next to the app (one Kindle-relative
// path per line, '#' comments ignored); DEFAULT_PATHS is used when that file is
// absent. Directories are listed recursively, small text files are dumped
// inline. Nothing is written to the volume.

import Cocoa

let MAX_DEPTH = 4
let MAX_ENTRIES = 400
let MAX_FILE_BYTES = 96 * 1024

// USBNetLite's toggle state and Dropbear's host keys: enough to tell whether
// the toggle believes it is on, and whether sshd can start at all.
let DEFAULT_PATHS = [
    "usbnetlite",
    "extensions/usbnetlite",
    "extensions",
    "usbnet",
    "documents/KUAL.sh",
    "mrpackages"
]

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var textView: NSTextView!
    private var report = ""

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
        window.title = "Berrry Kindle Inspect (read-only)"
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
        let fm = FileManager.default

        emit("berrry-kindle-inspect (read-only)")
        emit("volume: \(kindleURL.path)")

        if !fm.fileExists(atPath: kindleURL.path) {
            emit("")
            emit("NOT MOUNTED. Put the Kindle in USB storage mode and rerun.")
            writeReport(artifactURL: artifactURL)
            return
        }

        // Reading the root is the TCC probe: if the grant is missing this is
        // where it fails, and it fails the same way Terminal does.
        do {
            let root = try fm.contentsOfDirectory(atPath: kindleURL.path)
            emit("root entries: \(root.count)")
            emit("")
            emit("--- / ---")
            for name in root.sorted() { emit("  \(name)") }
        } catch {
            emit("")
            emit("CANNOT READ THE VOLUME: \(error.localizedDescription)")
            emit("Approve the removable-volume prompt (or System Settings ->")
            emit("Privacy & Security -> Files and Folders -> Berrry Kindle Inspect),")
            emit("then run it again.")
            writeReport(artifactURL: artifactURL)
            return
        }

        for rel in loadPaths(artifactURL: artifactURL) {
            emit("")
            emit("=== \(rel) ===")
            walk(kindleURL: kindleURL, relative: rel, depth: 0)
        }

        writeReport(artifactURL: artifactURL)
    }

    private func loadPaths(artifactURL: URL) -> [String] {
        let listURL = artifactURL.appendingPathComponent("kindle-inspect-paths.txt")
        guard let raw = try? String(contentsOf: listURL, encoding: .utf8) else {
            return DEFAULT_PATHS
        }
        let paths = raw.split(separator: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && !$0.hasPrefix("#") }
        return paths.isEmpty ? DEFAULT_PATHS : paths
    }

    private func walk(kindleURL: URL, relative: String, depth: Int) {
        let fm = FileManager.default
        let url = kindleURL.appendingPathComponent(relative)
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: url.path, isDirectory: &isDir) else {
            emit("  (absent)")
            return
        }

        if isDir.boolValue {
            guard depth < MAX_DEPTH else {
                emit("  \(relative)/ ... (depth limit)")
                return
            }
            guard let names = try? fm.contentsOfDirectory(atPath: url.path) else {
                emit("  \(relative)/ (unreadable)")
                return
            }
            for name in names.sorted().prefix(MAX_ENTRIES) {
                walk(kindleURL: kindleURL, relative: relative + "/" + name, depth: depth + 1)
            }
            if names.count > MAX_ENTRIES {
                emit("  ... \(names.count - MAX_ENTRIES) more entries")
            }
            return
        }

        let attrs = try? fm.attributesOfItem(atPath: url.path)
        let size = (attrs?[.size] as? NSNumber)?.intValue ?? -1
        let perms = (attrs?[.posixPermissions] as? NSNumber)?.intValue ?? 0
        emit(String(format: "  %-58s %8d  %04o", (relative as NSString).utf8String!, size, perms))

        // Small text files are dumped: the answer is usually IN a two-line
        // state file, and a listing that stops at the name would mean another
        // round trip through storage mode to find out.
        if size >= 0 && size <= MAX_FILE_BYTES, looksTextual(relative) {
            if let body = try? String(contentsOf: url, encoding: .utf8) {
                for line in body.split(separator: "\n", omittingEmptySubsequences: false) {
                    emit("      | \(line)")
                }
            }
        }
    }

    private func looksTextual(_ path: String) -> Bool {
        let textExt = ["sh", "txt", "json", "cfg", "conf", "ini", "log", "js", "xml", "rc"]
        let ext = (path as NSString).pathExtension.lowercased()
        if textExt.contains(ext) { return true }
        // Extensionless files in these trees are almost always scripts or
        // state markers, which is exactly what the toggle question needs.
        return ext.isEmpty
    }

    private func emit(_ line: String) {
        report += line + "\n"
        textView.string = report
        textView.scrollToEndOfDocument(nil)
    }

    private func writeReport(artifactURL: URL) {
        let out = artifactURL.appendingPathComponent("kindle-inspect-report.txt")
        try? report.write(to: out, atomically: true, encoding: .utf8)
        emit("")
        emit("report written: \(out.path)")
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
