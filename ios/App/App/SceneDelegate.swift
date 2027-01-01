import UIKit
import Capacitor
import WebKit

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = NotesBridgeController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}

private final class NotesBridgeController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard UIDevice.current.userInterfaceIdiom == .pad, let webView = webView else { return }
        webView.configuration.userContentController.add(FieldBridge(webView), name: "cardinalFields")
    }
}

// Give UIKit the first finger tap after writing. WebKit handles all editing
// gestures once the field has focus, and continues to receive Pencil input.
private final class FieldEntry: UIButton {
    private var start = CGPoint.zero

    override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        start = touch.location(in: window)
        return touch.type == .direct && super.beginTracking(touch, with: event)
    }

    override func continueTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
        let p = touch.location(in: window)
        return hypot(p.x - start.x, p.y - start.y) < 10 && super.continueTracking(touch, with: event)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard bounds.contains(point), event?.type == .touches,
              UIScribbleInteraction.isPencilInputExpected else { return nil }
        if let touches = event?.allTouches, touches.contains(where: { $0.type != .direct }) {
            return nil
        }
        return super.hitTest(point, with: event)
    }
}

private final class FieldBridge: NSObject, WKScriptMessageHandler {
    private weak var web: WKWebView?
    private var entries: [Int: FieldEntry] = [:]

    init(_ view: WKWebView) {
        web = view
        super.init()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let web = web, message.frameInfo.isMainFrame,
              message.frameInfo.request.url?.scheme == "capacitor",
              let fields = message.body as? [[NSNumber]] else { return }
        var previous = entries
        entries.removeAll(keepingCapacity: true)
        // Frames are fractions of the visible web viewport, never field contents.
        for field in fields where field.count == 5 {
            let id = field[0].intValue
            let v = field.map { CGFloat($0.doubleValue) }
            guard v.allSatisfy({ $0.isFinite }), id > 0 else { continue }
            let size = web.bounds.size
            let frame = CGRect(x: v[1]*size.width, y: v[2]*size.width,
                               width: v[3]*size.width, height: v[4]*size.width).intersection(web.bounds)
            guard !frame.isEmpty else { continue }
            let entry = previous.removeValue(forKey: id) ?? FieldEntry(frame: .zero)
            if entry.superview == nil {
                entry.isAccessibilityElement = false
                entry.tag = id
                entry.addTarget(self, action: #selector(activate(_:event:)), for: .touchUpInside)
                web.addSubview(entry)
            }
            entry.frame = frame
            entries[id] = entry
        }
        for entry in previous.values { entry.removeFromSuperview() }
    }

    @objc private func activate(_ entry: FieldEntry, event: UIEvent) {
        guard let web = web, entries[entry.tag] === entry, web.bounds.width > 0,
              let touches = event.allTouches, touches.count == 1,
              let touch = touches.first, touch.type == .direct else { return }
        let point = touch.location(in: web)
        guard entry.frame.contains(point) else { return }
        let x = point.x / web.bounds.width
        let y = point.y / web.bounds.width
        web.becomeFirstResponder()
        web.evaluateJavaScript("window.cardinalFocusField?.(\(entry.tag),\(x),\(y))")
    }
}
