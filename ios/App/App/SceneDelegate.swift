import UIKit
import Capacitor
import WebKit
import UniformTypeIdentifiers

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
        bridge?.registerPluginInstance(CardinalLAN())
        guard UIDevice.current.userInterfaceIdiom == .pad, let webView = webView else { return }
        let scripts = webView.configuration.userContentController
        scripts.add(ThemeBridge(), name: "cardinalTheme")
        scripts.add(FieldBridge(webView), name: "cardinalFields")
        scripts.addScriptMessageHandler(PaperDisplay(), contentWorld: .page, name: "cardinalPaperDisplay")
        if #available(iOS 16.0, *) {
            scripts.addScriptMessageHandler(PasteBridge(webView), contentWorld: .page, name: "cardinalPaste")
        }
    }
}

private final class ThemeBridge: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let mode = message.body as? String else { return }
        let style: UIUserInterfaceStyle = mode == "dark" ? .dark : (mode == "light" ? .light : .unspecified)
        message.webView?.window?.overrideUserInterfaceStyle = style
    }
}

// WebKit uses one UIKit point per CSS pixel at the default page scale.
// Only expose the conversion factor, never the device identifier.
private final class PaperDisplay: NSObject, WKScriptMessageHandlerWithReply {
    private static let panelPPI: CGFloat = {
        var info = utsname()
        uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
        }
        // Earlier mini screens share their native resolution with full-size iPads.
        let mini = ["iPad5,1", "iPad5,2", "iPad11,1", "iPad11,2",
                    "iPad14,1", "iPad14,2", "iPad16,1", "iPad16,2"]
        if mini.contains(model) { return 326 }
        let size = UIScreen.main.nativeBounds.size
        return min(size.width, size.height) == 1488 ? 326 : 264
    }()

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let web = message.webView else {
            replyHandler(nil, "No display")
            return
        }
        let screen = web.window?.windowScene?.screen ?? UIScreen.main
        guard screen === UIScreen.main, screen.nativeScale > 0 else {
            replyHandler(0, nil)
            return
        }
        replyHandler(Double(Self.panelPPI / screen.nativeScale / 96), nil)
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

// The system control owns the tap. Never inspect clipboard contents on layout,
// app activation or a timer. Only a successful app write can seed a local hit.
@available(iOS 16.0, *)
private final class PasteBridge: NSObject, WKScriptMessageHandlerWithReply {
    private weak var web: WKWebView?
    private var buttons: [Int: PasteEntry] = [:]
    private var copy: (count: Int, token: String)?

    init(_ view: WKWebView) {
        web = view
        super.init()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let web = web, message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url, url.scheme == "capacitor", url.host == "localhost" else {
            replyHandler(nil, "Invalid source")
            return
        }
        if message.body as? String == "reset" {
            copy = nil
            replyHandler(true, nil)
            return
        }
        if let item = message.body as? [String: String], let token = item["token"], UUID(uuidString: token) != nil,
           let text = item["text"], let html = item["html"] {
            let board = UIPasteboard.general
            // changeCount can be batched until the end of the run loop. Confirm
            // this specific write by type, without reading any clipboard data.
            let marker = "com.cardinalnotes.copy." + token
            board.setItems([[UTType.utf8PlainText.identifier: Data(text.utf8),
                             UTType.html.identifier: Data(html.utf8), marker: Data([1])]])
            guard board.contains(pasteboardTypes: [marker]) else {
                replyHandler(nil, "Clipboard write failed")
                return
            }
            copy = (board.changeCount, token)
            replyHandler(token, nil)
            return
        }
        guard let frames = message.body as? [[NSNumber]] else {
            replyHandler(nil, "Invalid frames")
            return
        }
        var previous = buttons
        buttons.removeAll(keepingCapacity: true)
        let width = web.bounds.width
        for row in frames where row.count == 6 {
            let id = row[0].intValue
            let v = row.map { CGFloat($0.doubleValue) }
            guard id > 0, v.allSatisfy({ $0.isFinite }) else { continue }
            let frame = CGRect(x: v[1]*width, y: v[2]*width, width: v[3]*width, height: v[4]*width)
            let button = previous.removeValue(forKey: id) ?? PasteEntry(label: row[5].boolValue)
            button.receive = { [weak self] items in self?.paste(id, items) }
            button.frame = frame
            if button.superview == nil { web.addSubview(button) }
            buttons[id] = button
        }
        for button in previous.values { button.removeFromSuperview() }
        replyHandler(true, nil)
    }

    private func paste(_ id: Int, _ items: [NSItemProvider]) {
        if let copy = copy, copy.count == UIPasteboard.general.changeCount,
           UIPasteboard.general.contains(pasteboardTypes: ["com.cardinalnotes.copy." + copy.token]) {
            deliver(id, ["token": copy.token])
            return
        }
        copy = nil
        Task { @MainActor in
            var result: [String: String] = [:]
            for item in items {
                if result["html"] == nil, let data = await Self.data(item, .html) {
                    result["html"] = String(data: data, encoding: .utf8)
                }
                if result["text"] == nil, item.canLoadObject(ofClass: NSString.self) {
                    result["text"] = await withCheckedContinuation { continuation in
                        item.loadObject(ofClass: NSString.self) { value, _ in
                            continuation.resume(returning: (value as? NSString).map { $0 as String })
                        }
                    }
                }
                if result["text"] == nil, let data = await Self.data(item, .url) {
                    result["text"] = String(data: data, encoding: .utf8)
                }
                if result["image"] == nil, item.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    if let data = await Self.data(item, .image) {
                        result["image"] = data.base64EncodedString()
                    } else if item.canLoadObject(ofClass: UIImage.self) {
                        result["image"] = await withCheckedContinuation { continuation in
                            item.loadObject(ofClass: UIImage.self) { value, _ in
                                continuation.resume(returning: (value as? UIImage)?.pngData()?.base64EncodedString())
                            }
                        }
                    }
                }
                if result["html"] != nil || result["text"] != nil || result["image"] != nil { break }
            }
            deliver(id, result)
        }
    }

    private static func data(_ item: NSItemProvider, _ type: UTType) async -> Data? {
        guard item.hasItemConformingToTypeIdentifier(type.identifier) else { return nil }
        return await withCheckedContinuation { continuation in
            item.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in
                continuation.resume(returning: data)
            }
        }
    }

    private func deliver(_ id: Int, _ payload: [String: String]) {
        guard buttons[id] != nil else { return }
        web?.callAsyncJavaScript("window.cardinalReceivePaste?.(id, payload)",
            arguments: ["id": id, "payload": payload], in: nil, in: .page, completionHandler: nil)
    }
}

@available(iOS 16.0, *)
private final class PasteEntry: UIView {
    var receive: (([NSItemProvider]) -> Void)?

    init(label: Bool) {
        super.init(frame: .zero)
        pasteConfiguration = UIPasteConfiguration(acceptableTypeIdentifiers:
            [UTType.text.identifier, UTType.image.identifier, UTType.url.identifier])
        let config = UIPasteControl.Configuration()
        config.displayMode = label ? .labelOnly : .iconOnly
        config.baseBackgroundColor = .clear
        config.baseForegroundColor = .label
        let control = UIPasteControl(configuration: config)
        control.target = self
        control.frame = bounds
        control.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(control)
    }

    required init?(coder: NSCoder) { return nil }

    override func paste(itemProviders: [NSItemProvider]) {
        receive?(itemProviders)
    }
}
