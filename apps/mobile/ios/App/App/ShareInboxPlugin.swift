import Capacitor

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
        if !shares.isEmpty { NSLog("Workspace: %d shared item(s) taken from the share inbox", shares.count) }
        call.resolve(["shares": shares])
    }
}
