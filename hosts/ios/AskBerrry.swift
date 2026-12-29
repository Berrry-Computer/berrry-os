// "Ask Berrry" and "Search sessions": App Shortcuts (Spotlight, Siri,
// Shortcuts, the Action button). Ask takes the prompt in iOS's own text box,
// saves it to data/widgets/ask.json and opens app.agentlink@full?ask=1, which
// starts a new agent session with it. A berrry:// link can never carry a
// prompt itself (any web page can fire one); this file only exists for two
// minutes after the user typed it.
import AppIntents
import UIKit

private func openBerrry(_ link: String) async {
    guard let url = URL(string: link) else { return }
    await MainActor.run { UIApplication.shared.open(url) }
}

struct AskBerrryIntent: AppIntent {
    static var title: LocalizedStringResource = "Ask Berrry"
    static var description = IntentDescription("Start a new agent session in Berrry with a prompt.")
    static var openAppWhenRun = true

    @Parameter(title: "Prompt", requestValueDialog: "What should the agent do?")
    var prompt: String

    func perform() async throws -> some IntentResult {
        let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty {
            let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            let dir = docs.appendingPathComponent("data/widgets", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let ask: [String: Any] = ["prompt": String(text.prefix(4000)), "at": Date().timeIntervalSince1970 * 1000]
            if let data = try? JSONSerialization.data(withJSONObject: ask) {
                try? data.write(to: dir.appendingPathComponent("ask.json"), options: .atomic)
            }
            await openBerrry("berrry://app.agentlink@full?ask=1")
        }
        return .result()
    }
}

struct SearchSessionsIntent: AppIntent {
    static var title: LocalizedStringResource = "Search Berrry sessions"
    static var description = IntentDescription("Open Berrry's agent session search with the keyboard up.")
    static var openAppWhenRun = true

    func perform() async throws -> some IntentResult {
        await openBerrry("berrry://app.agentlink@full?search=1")
        return .result()
    }
}

struct BerrryShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: AskBerrryIntent(),
                    phrases: ["Ask \(.applicationName)", "New \(.applicationName) session"],
                    shortTitle: "Ask Berrry", systemImageName: "sparkles")
        AppShortcut(intent: SearchSessionsIntent(),
                    phrases: ["Search \(.applicationName) sessions"],
                    shortTitle: "Search sessions", systemImageName: "magnifyingglass")
    }
}
