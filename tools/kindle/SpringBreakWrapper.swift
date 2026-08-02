import Cocoa

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var textView: NSTextView!
    private var runButton: NSButton!
    private var enterButton: NSButton!
    private var stopButton: NSButton!
    private var process: Process?
    private var stdinPipe: Pipe?
    private var output = ""
    private var selectedDrive = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildWindow()
        append("""
        SpringBreak Wrapper

        1. Kindle must be rebooted in Airplane Mode.
        2. Kindle must be mounted at /Volumes/Kindle.
        3. SpringBreak starts automatically on launch.
        4. Allow removable-volume access if macOS asks.
        5. The wrapper will select /Volumes/Kindle automatically.

        After the first run completes: unplug Kindle, open Store, enable Wi-Fi when prompted, wait for success, plug USB back in, then run this wrapper again for cleanup.

        """)

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            self?.runSpringBreak()
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private func buildWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 780, height: 560),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "SpringBreak Wrapper"
        window.center()

        let content = NSView(frame: window.contentView!.bounds)
        content.autoresizingMask = [.width, .height]
        window.contentView = content

        runButton = NSButton(title: "Run SpringBreak", target: self, action: #selector(runSpringBreak))
        runButton.frame = NSRect(x: 16, y: 516, width: 150, height: 28)
        content.addSubview(runButton)

        enterButton = NSButton(title: "Send Enter", target: self, action: #selector(sendEnter))
        enterButton.frame = NSRect(x: 176, y: 516, width: 110, height: 28)
        enterButton.isEnabled = false
        content.addSubview(enterButton)

        stopButton = NSButton(title: "Stop", target: self, action: #selector(stopSpringBreak))
        stopButton.frame = NSRect(x: 296, y: 516, width: 80, height: 28)
        stopButton.isEnabled = false
        content.addSubview(stopButton)

        let scroll = NSScrollView(frame: NSRect(x: 16, y: 16, width: 748, height: 488))
        scroll.autoresizingMask = [.width, .height]
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true

        textView = NSTextView(frame: scroll.bounds)
        textView.isEditable = false
        textView.font = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        textView.autoresizingMask = [.width]
        scroll.documentView = textView

        content.addSubview(scroll)
        window.makeKeyAndOrderFront(nil)
    }

    @objc private func runSpringBreak() {
        guard process == nil else { return }

        let rootURL = Bundle.main.bundleURL.deletingLastPathComponent()
        let springbreakURL = rootURL.appendingPathComponent("springbreak/springbreak-darwin")
        let springbreakDir = rootURL.appendingPathComponent("springbreak")
        let kindleURL = URL(fileURLWithPath: "/Volumes/Kindle")

        guard FileManager.default.fileExists(atPath: springbreakURL.path) else {
            append("[wrapper] Missing binary: \(springbreakURL.path)\n")
            return
        }
        guard FileManager.default.fileExists(atPath: kindleURL.path) else {
            append("[wrapper] Kindle is not mounted at /Volumes/Kindle.\n")
            return
        }

        if !probeKindleWriteAccess(kindleURL) {
            append("""
            [wrapper] Could not write to /Volumes/Kindle.
            [wrapper] In macOS, allow this app under Privacy & Security -> Files and Folders -> Removable Volumes, or Full Disk Access.
            [wrapper] Then quit and reopen the wrapper.

            """)
            return
        }

        append("[wrapper] Starting \(springbreakURL.path)\n\n")
        selectedDrive = false
        output = ""

        let p = Process()
        p.executableURL = springbreakURL
        p.currentDirectoryURL = springbreakDir

        let out = Pipe()
        let input = Pipe()
        p.standardOutput = out
        p.standardError = out
        p.standardInput = input

        out.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { return }
            let text = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async {
                self?.handleOutput(text)
            }
        }

        p.terminationHandler = { [weak self] proc in
            out.fileHandleForReading.readabilityHandler = nil
            DispatchQueue.main.async {
                self?.append("\n[wrapper] SpringBreak exited with status \(proc.terminationStatus).\n")
                self?.process = nil
                self?.stdinPipe = nil
                self?.runButton.isEnabled = true
                self?.enterButton.isEnabled = false
                self?.stopButton.isEnabled = false
            }
        }

        do {
            try p.run()
            process = p
            stdinPipe = input
            runButton.isEnabled = false
            enterButton.isEnabled = true
            stopButton.isEnabled = true
        } catch {
            append("[wrapper] Failed to start SpringBreak: \(error)\n")
        }
    }

    private func probeKindleWriteAccess(_ kindleURL: URL) -> Bool {
        let probe = kindleURL.appendingPathComponent(".berrry_permission_probe_\(Int(Date().timeIntervalSince1970))")
        do {
            try FileManager.default.createDirectory(at: probe, withIntermediateDirectories: false)
            try FileManager.default.removeItem(at: probe)
            return true
        } catch {
            append("[wrapper] Write probe failed: \(error)\n")
            return false
        }
    }

    private func handleOutput(_ text: String) {
        output += text
        append(text)

        if !selectedDrive, output.contains("Select The Kindle Drive:") {
            if let choice = kindleChoice(from: output) {
                selectedDrive = true
                append("\n[wrapper] Selecting Kindle drive option \(choice).\n")
                writeToProcess("\(choice)\n")
            } else {
                append("\n[wrapper] Could not find /Volumes/Kindle in SpringBreak device list.\n")
            }
        }
    }

    private func kindleChoice(from text: String) -> String? {
        for line in text.components(separatedBy: .newlines) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.contains("/Volumes/Kindle") else { continue }
            guard trimmed.first == "[" else { continue }
            guard let close = trimmed.firstIndex(of: "]") else { continue }
            let start = trimmed.index(after: trimmed.startIndex)
            let value = String(trimmed[start..<close])
            if Int(value) != nil {
                return value
            }
        }
        return nil
    }

    @objc private func sendEnter() {
        writeToProcess("\n")
    }

    @objc private func stopSpringBreak() {
        process?.terminate()
    }

    private func writeToProcess(_ text: String) {
        guard let data = text.data(using: .utf8), let pipe = stdinPipe else { return }
        pipe.fileHandleForWriting.write(data)
    }

    private func append(_ text: String) {
        guard textView != nil else { return }
        let attr = NSAttributedString(string: text)
        textView.textStorage?.append(attr)
        textView.scrollToEndOfDocument(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.activate(ignoringOtherApps: true)
app.run()
