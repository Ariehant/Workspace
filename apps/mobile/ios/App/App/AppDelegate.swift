import UIKit
import Capacitor
import os

class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        #if DEBUG
        // The UI test's stand-in for the share extension: shares given in the environment
        // (WORKSPACE_TEST_SHARES='[{"title": …, "texts": […]}, …]') wait as if shared.
        if let json = ProcessInfo.processInfo.environment["WORKSPACE_TEST_SHARES"] {
            if let shares = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: Any]] {
                let added = shares.filter {
                    ShareInbox.add(title: $0["title"] as? String ?? "", texts: $0["texts"] as? [String] ?? [])
                }
                let container = ShareInbox.available ? "yes" : "no"
                ShareInbox.log.notice(
                    "\(added.count) of \(shares.count) test share(s) put in the share inbox (App Group container: \(container, privacy: .public))")
            } else {
                ShareInbox.log.error("WORKSPACE_TEST_SHARES isn't a JSON list of shares")
            }
        } else {
            ShareInbox.log.notice("Debug build started, with no test shares")
        }
        #endif
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        ApplicationDelegateProxy.shared.application(application, supportedInterfaceOrientationsFor: window)
    }
}
