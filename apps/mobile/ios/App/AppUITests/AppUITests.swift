import XCTest

/// The iOS app on a Simulator, against a test server on this Mac. `apps/mobile/e2e/ios.spec.ts`
/// starts the server, runs this with its address in WORKSPACE_SERVER, then checks from a browser
/// that what the app wrote reached the server.
///
/// Connect to the server, sign up, make a workspace, write a page, and still be signed in after
/// the app is restarted (the sign-in is kept in the Keychain).
final class AppUITests: XCTestCase {
    private let app = XCUIApplication()

    override func setUp() {
        continueAfterFailure = false
    }

    /// A field or button of the web app, by its label (or, for a field, its placeholder). Labels
    /// may go on (a shortcut in brackets), so a label that starts with the name will do, unless
    /// it must be exact.
    private func web(
        _ types: [XCUIElement.ElementType], _ name: String, exact: Bool = false
    ) -> XCUIElement {
        let type = NSPredicate(
            format: "elementType IN %@",
            argumentArray: [types.map { NSNumber(value: $0.rawValue) }])
        let named = exact
            ? NSPredicate(format: "label == %@", name)
            : NSPredicate(
                format: "label == %@ OR label BEGINSWITH %@ OR placeholderValue == %@",
                name, name, name)
        return app.descendants(matching: .any)
            .matching(NSCompoundPredicate(andPredicateWithSubpredicates: [type, named]))
            .firstMatch
    }

    private func field(_ name: String) -> XCUIElement {
        web([.textField, .secureTextField, .textView], name)
    }

    private func button(_ name: String, exact: Bool = false) -> XCUIElement {
        web([.button, .link], name, exact: exact)
    }

    private func waitFor(_ element: XCUIElement, timeout: TimeInterval = 30) {
        if !element.waitForExistence(timeout: timeout) {
            XCTFail("Not on screen: \(element)\n\(app.debugDescription)")
        }
    }

    private func type(_ text: String, into element: XCUIElement) {
        waitFor(element)
        element.tap()
        element.typeText(text)
    }

    private func tap(_ element: XCUIElement) {
        waitFor(element)
        element.tap()
    }

    func testConnectSignUpWriteRestart() throws {
        let server = ProcessInfo.processInfo.environment["WORKSPACE_SERVER"] ?? "http://127.0.0.1:3000"
        app.launch()

        type(server, into: field("Server address"))
        tap(button("Connect"))
        type("Ada", into: field("Name"))
        type("ada@lab.io", into: field("Email"))
        type("correct horse battery", into: field("Password"))
        tap(button("Create account"))
        type("Robotics lab", into: field("New workspace name"))
        tap(button("Create", exact: true))

        // A page, written on the phone. Return in the title moves on to the page's text.
        tap(button("Open sidebar"))
        tap(button("Add a page to Robotics lab"))
        type("From the phone\n", into: field("Page title"))
        app.typeText("Torque limits checked.")
        // Give the edit a moment to reach the server before the app is closed.
        sleep(3)

        // Still signed in after a restart, back on the page.
        app.terminate()
        app.launch()
        waitFor(field("Page title"), timeout: 60)
        XCTAssertFalse(field("Server address").exists, "Signed out after a restart")
    }
}
