import XCTest

/// The iOS app on a Simulator, against a test server on this Mac. `apps/mobile/e2e/ios.spec.ts`
/// starts the server, runs this with its address in WORKSPACE_SERVER, then checks from a browser
/// that what the app wrote reached the server.
///
/// Connect to the server, sign up, make a workspace, write a page, and still be signed in after
/// the app is restarted (the sign-in is kept in the Keychain). Then Share → Workspace: shares
/// waiting in the share extension's inbox open the "Add to" sheet, one by one, and become pages.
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

    /// Types into a field and checks it took. Under load the Simulator can drop keys (the last
    /// ones, or all of them when a tap lands as the page moves), so what's missing is typed
    /// again: the rest, when the field holds the start of the text, or all of it, after
    /// clearing, when it holds something else. (Text ending in Return has moved on, so it isn't
    /// checked; passwords: `typePassword`.)
    private func type(_ text: String, into element: XCUIElement) {
        waitFor(element)
        if text.hasSuffix("\n") {
            focus(element)
            element.typeText(text)
            return
        }
        for attempt in 1...5 {
            // What a field reports can trail what was typed by a moment.
            if attempt > 1 { _ = waitForValue(text, of: element, timeout: 2) }
            var typed = typedValue(element)
            if typed == text { return }
            if !text.hasPrefix(typed) {
                clear(element)
                typed = typedValue(element)
            }
            focus(element)
            element.typeText(String(text.dropFirst(typed.count)))
        }
        _ = waitForValue(text, of: element, timeout: 2)
        let typed = typedValue(element)
        if typed != text {
            XCTFail("Typed \"\(text)\" but the field has \"\(typed)\"\n\(app.debugDescription)")
        }
    }

    /// Types into the page's text, where the cursor already is, and checks it took, as `type`
    /// does for a field: the Simulator can drop the last keys, and then the rest is typed again.
    /// The editor is left as it is: only a start of the text is completed, and anything else
    /// (such as its placeholder, when nothing took) fails here, rather than later in the browser
    /// that checks what reached the server.
    private func write(_ text: String, into editor: XCUIElement) {
        app.typeText(text)
        // Without the editor in the accessibility tree there is nothing to check here; the
        // browser at the end still checks the text reached the server.
        guard editor.waitForExistence(timeout: 10) else {
            print("The page's text isn't in the accessibility tree; not checked here")
            return
        }
        for _ in 1...5 {
            let shown = XCTNSPredicateExpectation(
                predicate: NSPredicate(format: "value CONTAINS %@", text), object: editor)
            if XCTWaiter().wait(for: [shown], timeout: 2) == .completed { return }
            let typed = (editor.value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !typed.isEmpty && !text.hasPrefix(typed) { break }
            app.typeText(String(text.dropFirst(typed.count)))
        }
        // What the last round typed can show a moment later: wait for it before failing.
        let shown = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value CONTAINS %@", text), object: editor)
        if XCTWaiter().wait(for: [shown], timeout: 5) == .completed { return }
        XCTFail("Wrote \"\(text)\" but the page has \"\(editor.value as? String ?? "")\"\n\(app.debugDescription)")
    }

    /// Taps a field at its end, so the cursor is after its text, and waits for the keyboard:
    /// text typed before it's up can lose its first keys (a cold Simulator is slow to bring it).
    private func focus(_ element: XCUIElement) {
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        _ = app.keyboards.firstMatch.waitForExistence(timeout: 5)
    }

    /// Empties a field: deletes from its end until nothing is left (a few tries, in case a tap
    /// put the cursor elsewhere).
    private func clear(_ element: XCUIElement) {
        for _ in 1...3 {
            let typed = typedValue(element)
            if typed.isEmpty { return }
            focus(element)
            element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: typed.count + 2))
        }
    }

    private func waitForValue(_ text: String, of element: XCUIElement, timeout: TimeInterval) -> Bool {
        let shown = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", text), object: element)
        return XCTWaiter().wait(for: [shown], timeout: timeout) == .completed
    }

    /// A field's text: an empty field gives its placeholder as its value.
    private func typedValue(_ element: XCUIElement) -> String {
        let value = element.value as? String ?? ""
        return value == element.placeholderValue ? "" : value
    }

    /// Connect, then the sign-up form. On a cold Simulator WebKit's first request can hang until
    /// the app gives up on it (10 s, then "No Workspace server answered"), so Connect is tried
    /// again, a few times, while the form isn't there.
    private func connect() {
        for _ in 1...3 {
            tap(button("Connect"))
            if field("Name").waitForExistence(timeout: 30) { return }
        }
        waitFor(field("Name"))
    }

    /// Taps a button once it can be used: a disabled one means something before it didn't take.
    private func tap(_ element: XCUIElement) {
        waitFor(element)
        if !waitUntilEnabled(element, timeout: 15) {
            XCTFail("Still disabled: \(element)\n\(app.debugDescription)")
        }
        element.tap()
    }

    private func waitUntilEnabled(_ element: XCUIElement, timeout: TimeInterval) -> Bool {
        let enabled = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "isEnabled == true"), object: element)
        return XCTWaiter().wait(for: [enabled], timeout: timeout) == .completed
    }

    /// Types a password, whose field shows only dots, so `button` (which needs every field
    /// filled) tells whether it took: while it stays disabled the field is still empty, and the
    /// password is typed again.
    private func typePassword(_ text: String, into element: XCUIElement, enabling button: XCUIElement) {
        for _ in 1...3 {
            waitFor(element)
            clear(element)
            focus(element)
            element.typeText(text)
            if waitUntilEnabled(button, timeout: 5) { return }
        }
    }

    func testConnectSignUpWriteRestartShare() throws {
        let server = ProcessInfo.processInfo.environment["WORKSPACE_SERVER"] ?? "http://127.0.0.1:3000"
        app.launch()

        // The first start on a fresh Simulator can be slow: WebKit's processes start then, and
        // the page may not reach the accessibility tree until they settle (on CI WebKit has had
        // to restart its GPU process first). Sometimes it never does: the page is loaded but the
        // tree stops at the web view. Nothing is saved before this field, so start the app again.
        if !field("Server address").waitForExistence(timeout: 90) {
            print("The first screen isn't in the accessibility tree; starting the app again")
            app.terminate()
            app.launch()
        }
        waitFor(field("Server address"), timeout: 120)
        type(server, into: field("Server address"))
        connect()
        type("Ada", into: field("Name"))
        type("ada@lab.io", into: field("Email"))
        typePassword("correct horse battery", into: field("Password"), enabling: button("Create account"))
        tap(button("Create account"))
        // The list of workspaces loads above the field; wait for it so the field stays put.
        waitFor(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "No workspaces yet")).firstMatch)
        type("Robotics lab", into: field("New workspace name"))
        tap(button("Create", exact: true))

        // A page, written on the phone. Return in the title moves on to the page's text.
        tap(button("Open sidebar"))
        tap(button("Add a page to Robotics lab"))
        type("From the phone\n", into: field("Page title"))
        write("Torque limits checked.", into: field("Page content"))
        // Give the edit a moment to reach the server before the app is closed.
        sleep(3)

        // Still signed in after a restart, back on the page.
        app.terminate()
        app.launch()
        waitFor(field("Page title"), timeout: 60)
        XCTAssertFalse(field("Server address").exists, "Signed out after a restart")

        // Share → Workspace: a link from another app with its page's title, then text, shared
        // before the app was opened. The share sheet is the system's, so the app is given the
        // shares at launch in the extension's place (Debug builds: AppDelegate puts them in the
        // inbox the extension writes to). They open one after the other, oldest first.
        app.terminate()
        app.launchEnvironment["WORKSPACE_TEST_SHARES"] =
            #"[{"title": "Servo tuning guide", "texts": ["https://example.com/servo"]},"#
            + #" {"title": "", "texts": ["Gripper torque\nlimit 2.5 Nm"]}]"#
        app.launch()
        let title = web([.textField], "Title", exact: true)
        waitFor(title, timeout: 60)
        XCTAssertEqual(title.value as? String, "Servo tuning guide")
        tap(button("Add", exact: true))
        let next = expectation(
            for: NSPredicate(format: "value == %@", "Gripper torque"), evaluatedWith: title)
        wait(for: [next], timeout: 30)
        tap(button("Add", exact: true))
        XCTAssertTrue(title.waitForNonExistence(timeout: 30), "The Add to sheet stayed open")
        // Give the new page a moment to reach the server before the test ends.
        sleep(3)
    }
}
