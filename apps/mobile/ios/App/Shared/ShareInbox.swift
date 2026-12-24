import Foundation
import os

/// What was shared to Workspace from other apps (Share → Workspace) and the app hasn't taken
/// yet. The share extension adds to it; the app takes all of it when it opens or comes back
/// (ShareInboxPlugin). It's kept in the App Group the two share, so it outlives the extension,
/// and several shares before the app is opened all wait.
enum ShareInbox {
    private static let key = "shares"
    /// The most that wait; past this the oldest go.
    private static let limit = 50

    /// What happens to shares, in the system log (subsystem "Workspace"; Console.app, or
    /// `log show --predicate 'subsystem == "Workspace"'` for the Simulator). Counts only, never
    /// what was shared.
    static let log = Logger(subsystem: "Workspace", category: "share")

    /// The App Group (WORKSPACE_APP_GROUP in the Xcode project, in each Info.plist).
    private static var appGroup: String? {
        Bundle.main.object(forInfoDictionaryKey: "WorkspaceAppGroup") as? String
    }

    /// Whether the app and the extension really share the group: a build signed without it (a
    /// free Apple ID can't sign App Groups) has no container, and the two couldn't see each
    /// other's shares.
    static var available: Bool {
        guard let appGroup = appGroup else { return false }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) != nil
    }

    /// The inbox. Without the group's container (`available`) it's still there, but only the
    /// app or the extension that wrote to it sees it: the extension checks `available` first.
    private static var store: UserDefaults? {
        guard let appGroup = appGroup, !appGroup.isEmpty else {
            log.error("No App Group in Info.plist (WorkspaceAppGroup): shares aren't kept")
            return nil
        }
        return UserDefaults(suiteName: appGroup)
    }

    /// Adds a share: its title (may be empty) and the texts and links in it. A share with
    /// nothing in it isn't kept (false).
    @discardableResult
    static func add(title: String, texts: [String]) -> Bool {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let texts = texts
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard let store = store, !(title.isEmpty && texts.isEmpty) else { return false }
        var shares = store.array(forKey: key) as? [[String: Any]] ?? []
        shares.append(["title": title, "texts": texts])
        store.set(Array(shares.suffix(limit)), forKey: key)
        return true
    }

    /// Takes everything waiting, oldest first.
    static func take() -> [[String: Any]] {
        guard let store = store else { return [] }
        let shares = store.array(forKey: key) as? [[String: Any]] ?? []
        if !shares.isEmpty { store.removeObject(forKey: key) }
        return shares
    }
}
