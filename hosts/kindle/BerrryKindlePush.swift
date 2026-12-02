// Copies an arbitrary list of files onto the mounted Kindle volume.
//
// Same TCC reasoning as BerrryKindleInspect/BerrryKindleRunme: the
// removable-volumes grant belongs to an *app bundle*, never to a shell, so
// Terminal gets "Operation not permitted" on /Volumes/Kindle even with the
// sandbox off. The existing apps each hardcode one job -- Inspect only reads,
// Runme writes exactly one runme.sh, Helper runs a fixed install pipeline and
// skips itself once the community stack looks present. None of them can put
// one arbitrary file back, which is what a reaped documents/KUAL.jar needs.
//
// This one is the generic write half: it takes a manifest and performs it, so
// "put file X on the Kindle at Y" never again means driving Finder by hand.
//
// Manifest: kindle-push-list.txt next to the app. One operation per line;
// blank lines and '#' comments ignored. Paths on the right are relative to the
// volume root (a leading / is tolerated and stripped).
//
//   <source path>  ->  <dest path on Kindle>     copy, replacing any existing
//   rm  <dest path on Kindle>                    delete
//
//   # example
//   hosts/kindle/artifacts/community-tools/kindle-root/documents/KUAL.jar -> documents/KUAL.jar
//   rm documents/stale-thing.sh
//
// A relative source resolves against the repo root (two levels above the
// artifacts dir), so manifests can be written in repo-relative terms.
// Intermediate destination directories are created as needed. Every operation
// is verified by stat-ing the result and reporting its size, because a silent
// short write on FAT32 is exactly the failure mode worth catching. A copy of
// the run log is written to artifacts/kindle-push-log.txt.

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
            contentRect: NSRect(x: 0, y: 0, width: 820, height: 480),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Berrry Kindle Push"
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
        // artifacts -> kindle -> tools -> repo root
        let rootURL = artifactURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let kindleURL = URL(fileURLWithPath: "/Volumes/Kindle")
        let listURL = artifactURL.appendingPathComponent("kindle-push-list.txt")
        let fm = FileManager.default

        emit("berrry-kindle-push")
        emit("manifest: \(listURL.path)")
        emit("volume:   \(kindleURL.path)")
        emit("repo:     \(rootURL.path)")
        emit("")

        guard fm.fileExists(atPath: kindleURL.path) else {
            finish("NOT MOUNTED. Put the Kindle in USB storage mode and rerun.", artifactURL)
            return
        }
        guard let text = try? String(contentsOf: listURL, encoding: .utf8) else {
            finish("No kindle-push-list.txt next to the app -- nothing to do.", artifactURL)
            return
        }

        var ok = 0
        var failed = 0

        for raw in text.components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }

            if line.lowercased().hasPrefix("rm ") {
                let dest = clean(String(line.dropFirst(3)))
                let target = kindleURL.appendingPathComponent(dest)
                if !fm.fileExists(atPath: target.path) {
                    emit("rm   \(dest)  (already absent)")
                    continue
                }
                do {
                    try fm.removeItem(at: target)
                    emit("rm   \(dest)  OK")
                    ok += 1
                } catch {
                    emit("rm   \(dest)  FAILED -- \(error.localizedDescription)")
                    failed += 1
                }
                continue
            }

            let parts = line.components(separatedBy: "->")
            guard parts.count == 2 else {
                emit("?    unparsable line: \(line)")
                failed += 1
                continue
            }
            let srcRaw = parts[0].trimmingCharacters(in: .whitespaces)
            let dest = clean(parts[1])
            let srcURL = srcRaw.hasPrefix("/")
                ? URL(fileURLWithPath: srcRaw)
                : rootURL.appendingPathComponent(srcRaw)
            let dstURL = kindleURL.appendingPathComponent(dest)

            guard fm.fileExists(atPath: srcURL.path) else {
                emit("cp   \(dest)  FAILED -- missing source \(srcURL.path)")
                failed += 1
                continue
            }
            let srcSize = size(of: srcURL)

            do {
                let parent = dstURL.deletingLastPathComponent()
                if !fm.fileExists(atPath: parent.path) {
                    try fm.createDirectory(at: parent, withIntermediateDirectories: true)
                }
                if fm.fileExists(atPath: dstURL.path) { try fm.removeItem(at: dstURL) }
                try fm.copyItem(at: srcURL, to: dstURL)

                // Verify rather than trust: a truncated copy is the failure
                // that looks like success until the device chokes on it.
                let dstSize = size(of: dstURL)
                if dstSize == srcSize {
                    emit("cp   \(dest)  OK  (\(dstSize) bytes)")
                    ok += 1
                } else {
                    emit("cp   \(dest)  SIZE MISMATCH  src=\(srcSize) dst=\(dstSize)")
                    failed += 1
                }
            } catch {
                emit("cp   \(dest)  FAILED -- \(error.localizedDescription)")
                failed += 1
            }
        }

        emit("")
        finish("done: \(ok) ok, \(failed) failed", artifactURL)
    }

    private func clean(_ s: String) -> String {
        var t = s.trimmingCharacters(in: .whitespaces)
        while t.hasPrefix("/") { t.removeFirst() }
        return t
    }

    private func size(of url: URL) -> Int {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attrs?[.size] as? NSNumber)?.intValue ?? -1
    }

    private func finish(_ line: String, _ artifactURL: URL) {
        emit(line)
        let out = artifactURL.appendingPathComponent("kindle-push-log.txt")
        try? log.write(to: out, atomically: true, encoding: .utf8)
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
