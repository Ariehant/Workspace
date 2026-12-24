import UIKit
import Capacitor

class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        #if DEBUG
        // The UI test's stand-in for the share extension: shares given as a launch argument
        // (-WorkspaceTestShares '[{"title": …, "texts": […]}, …]') wait as if shared.
        if let json = UserDefaults.standard.string(forKey: "WorkspaceTestShares"),
           let shares = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: Any]] {
            let added = shares.filter {
                ShareInbox.add(title: $0["title"] as? String ?? "", texts: $0["texts"] as? [String] ?? [])
            }
            NSLog("Workspace: %d of %d test share(s) put in the share inbox (App Group container: %@)",
                  added.count, shares.count, ShareInbox.available ? "yes" : "no")
        } else if UserDefaults.standard.object(forKey: "WorkspaceTestShares") != nil {
            NSLog("Workspace: WorkspaceTestShares isn't a JSON list of shares")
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
