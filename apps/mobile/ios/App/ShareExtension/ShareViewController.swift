import UIKit
import UniformTypeIdentifiers

/// Share → Workspace: keeps the text and links shared (ShareInbox) for the app, which opens them
/// in its "Add to" sheet the next time it's opened. iOS doesn't let a share extension open its
/// app, so this says to.
final class ShareViewController: UIViewController {
    private let message = UILabel()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        message.numberOfLines = 0
        message.textAlignment = .center
        message.font = .preferredFont(forTextStyle: .headline)
        message.adjustsFontForContentSizeCategory = true
        message.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(message)
        NSLayoutConstraint.activate([
            message.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            message.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            message.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
        Task { await save() }
    }

    private func save() async {
        let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        var title = ""
        var texts: [String] = []
        for item in items {
            if title.isEmpty, let given = item.attributedTitle?.string { title = given }
            let attachments = item.attachments ?? []
            for provider in attachments {
                if let text = await Self.text(from: provider) { texts.append(text) }
            }
            // Text shared without an attachment comes as the item's own text.
            if attachments.isEmpty, let content = item.attributedContentText?.string {
                texts.append(content)
            }
        }
        if !ShareInbox.available {
            message.text = "Share to Workspace needs the app built with an App Group "
                + "(an Apple Developer account). See docs/mobile.md."
        } else if ShareInbox.add(title: title, texts: texts) {
            message.text = "Saved. Open Workspace to add it."
        } else {
            message.text = "Nothing to save: Workspace takes text and links."
        }
        try? await Task.sleep(nanoseconds: 1_200_000_000)
        extensionContext?.completeRequest(returningItems: nil)
    }

    /// A link (not a file) or text, from what another app shared.
    private static func text(from provider: NSItemProvider) async -> String? {
        let url = UTType.url.identifier
        if provider.hasItemConformingToTypeIdentifier(url),
           let link = try? await provider.loadItem(forTypeIdentifier: url, options: nil) as? URL,
           !link.isFileURL {
            return link.absoluteString
        }
        let text = UTType.plainText.identifier
        if provider.hasItemConformingToTypeIdentifier(text),
           let value = try? await provider.loadItem(forTypeIdentifier: text, options: nil) as? String {
            return value
        }
        return nil
    }
}
