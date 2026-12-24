import UIKit
import Capacitor

class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        #if DEBUG
        // The UI test's stand-in for the share extension: shares given as a launch argument
        // (-WorkspaceTestShares '[{"title": …, "texts": […]}, …]') wait as if shared.
        if let json = UserDefaults.standard.string(forKey: "WorkspaceTestShares"),
           let shares = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: Any]] {
            for share in shares {
                ShareInbox.add(
                    title: share["title"] as? String ?? "", texts: share["texts"] as? [String] ?? [])
            }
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
