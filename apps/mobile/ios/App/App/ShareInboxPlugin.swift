import Capacitor
import os

/// The share extension's inbox (ShareInbox) for the web app: `take()` gives what was shared to
/// Workspace since it last asked (apps/mobile/src/bridge.ts). Registered by
/// WorkspaceBridgeViewController.
@objc(ShareInboxPlugin)
class ShareInboxPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "ShareInboxPlugin"
    let jsName = "ShareInbox"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "take", returnType: CAPPluginReturnPromise),
    ]

    @objc func take(_ call: CAPPluginCall) {
        let shares = ShareInbox.take()
        ShareInbox.log.notice("The app took \(shares.count) share(s) from the share inbox")
        call.resolve(["shares": shares])
    }
}
