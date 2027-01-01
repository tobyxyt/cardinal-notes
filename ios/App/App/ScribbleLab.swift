import UIKit
import WebKit
import Capacitor

// Observe delivery without competing with UIKit or WebKit gesture recognizers.
final class LabWindow: UIWindow {
    weak var lab: ScribbleLab?
    override func sendEvent(_ event: UIEvent) {
        if event.type == .touches {
            for touch in event.allTouches ?? [] where touch.phase == .began {
                lab?.observe(touch)
            }
        }
        super.sendEvent(event)
    }
}

// Only cover the unfocused E field. Let other input types hit WebKit.
private final class FingerEntry: UIButton {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard event?.type == .touches else { return nil }
        if let touches = event?.allTouches, touches.contains(where: { $0.type != .direct }) {
            return nil
        }
        return super.hitTest(point, with: event)
    }
}

private final class LogBridge: NSObject, WKScriptMessageHandler {
    weak var owner: ScribbleLab?
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let data = message.body as? [String: Any] else { return }
        if let rect = data["entry"] as? [NSNumber] {
            owner?.positionEntry(rect)
            return
        }
        guard let line = data["message"] as? String,
              let focused = data["documentFocused"] as? Bool,
              let active = data["active"] as? String else { return }
        owner?.webEvent(String(line.prefix(96)), focused, String(active.prefix(16)))
    }
}

final class ScribbleLab: UIViewController, UIScribbleInteractionDelegate, UITextFieldDelegate {
    private let web = CAPBridgeViewController()
    private let entry = FingerEntry(frame: .zero)
    private let normal = UITextField()
    private let blocked = UITextField()
    private let status = UILabel()
    private let logView = UITextView()
    private let columns = UIStackView()
    private let form = UIStackView()
    private let scroll = UIScrollView()
    private let output = UIStackView()
    private let started = ProcessInfo.processInfo.systemUptime
    private var lines: [String] = []
    private var keyboard = "尚无通知"
    private var wide: NSLayoutConstraint!
    private var compact: NSLayoutConstraint!
    private var documentFocus = "?"
    private var activeElement = "?"
    private var trialNumber = 0
    private var webFocus: String {
        documentFocus == "1" && ["A", "D", "E"].contains(activeElement) ? activeElement : "—"
    }
    private lazy var launchD2 = button("启动 D2", #selector(focusD2))
    private lazy var launchD = button("启动 D", #selector(focusD))
    private lazy var control = button("原生对照", #selector(controlTap))
    private var sampleID = 0
    private var pendingRefresh = false

    private func label(_ text: String, _ size: CGFloat, bold: Bool = false) -> UILabel {
        let v = UILabel()
        v.text = text
        v.font = .systemFont(ofSize: size, weight: bold ? .semibold : .regular)
        v.numberOfLines = 0
        return v
    }

    private func button(_ title: String, _ action: Selector) -> UIButton {
        let b = UIButton(type: .system)
        b.setTitle(title, for: .normal)
        b.titleLabel?.font = .systemFont(ofSize: 15, weight: .medium)
        b.addTarget(self, action: action, for: .touchUpInside)
        b.heightAnchor.constraint(equalToConstant: 42).isActive = true
        return b
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemGroupedBackground
        view.tintColor = .systemIndigo
        columns.spacing = 12
        columns.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(columns)
        columns.addArrangedSubview(scroll)
        columns.addArrangedSubview(output)
        scroll.backgroundColor = .secondarySystemGroupedBackground
        scroll.layer.cornerRadius = 16
        scroll.keyboardDismissMode = .interactive
        form.axis = .vertical
        form.spacing = 9
        form.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(form)
        let safe = view.safeAreaLayoutGuide
        let content = scroll.contentLayoutGuide
        NSLayoutConstraint.activate([
            columns.topAnchor.constraint(equalTo: safe.topAnchor, constant: 12),
            columns.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
            columns.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -14),
            columns.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -10),
            form.topAnchor.constraint(equalTo: content.topAnchor, constant: 16),
            form.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
            form.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 14),
            form.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -14),
            form.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -28)
        ])
        wide = scroll.widthAnchor.constraint(equalTo: columns.widthAnchor, multiplier: 0.49)
        compact = scroll.heightAnchor.constraint(equalTo: columns.heightAnchor, multiplier: 0.59)
        layout(for: view.bounds.width)

        let title = label("Scribble Lab 4", 22, bold: true)
        title.textAlignment = .center
        form.addArrangedSubview(title)
        let instructions = label("每轮先收起键盘，用 Pencil 试写后用手指直接点一次 E 输入框。对照组点「启动 D」或「启动 D2」。等待 3 秒，期间不要再点屏幕。", 14)
        instructions.textColor = .secondaryLabel
        form.addArrangedSubview(instructions)

        addChild(web)
        web.loadViewIfNeeded()
        let bridge = LogBridge()
        bridge.owner = self
        web.webView?.configuration.userContentController.add(bridge, name: "scribbleLab")
        web.webView?.isOpaque = false
        web.webView?.backgroundColor = .clear
        web.webView?.scrollView.isScrollEnabled = false
        form.addArrangedSubview(web.view)
        web.view.heightAnchor.constraint(equalToConstant: 400).isActive = true
        entry.isAccessibilityElement = false
        entry.addTarget(self, action: #selector(focusE(_:event:)), for: .touchUpInside)
        web.view.addSubview(entry)
        web.didMove(toParent: self)
        for entry in [launchD, launchD2] {
            entry.backgroundColor = .systemIndigo
            entry.setTitleColor(.white, for: .normal)
            entry.layer.cornerRadius = 10
        }
        control.backgroundColor = .tertiarySystemFill
        control.layer.cornerRadius = 10
        let experiments = UIStackView(arrangedSubviews: [launchD, launchD2, control, button("收起键盘", #selector(dismissKeyboard))])
        for case let entry as UIButton in experiments.arrangedSubviews {
            entry.titleLabel?.adjustsFontSizeToFitWidth = true
            entry.titleLabel?.minimumScaleFactor = 0.75
        }
        experiments.distribution = .fillEqually
        experiments.spacing = 6
        form.addArrangedSubview(experiments)

        for field in [normal, blocked] {
            let name = field === normal ? "B　原生 UITextField" : "C　原生 UITextField · 拒绝随手写"
            form.addArrangedSubview(label(name, 15, bold: true))
            field.borderStyle = .roundedRect
            field.font = .systemFont(ofSize: 17)
            field.placeholder = "用手指轻点，观察键盘"
            field.accessibilityLabel = name
            field.delegate = self
            field.heightAnchor.constraint(equalToConstant: 45).isActive = true
            field.addTarget(self, action: #selector(fieldEvent(_:)), for: .editingChanged)
            form.addArrangedSubview(field)
        }
        blocked.addInteraction(UIScribbleInteraction(delegate: self))

        output.axis = .vertical
        output.spacing = 6
        let actions = UIStackView(arrangedSubviews: [
            label("事件日志", 17, bold: true), UIView(),
            button("复制日志", #selector(copyLog)), button("清空", #selector(clearLog))
        ])
        actions.spacing = 14
        output.addArrangedSubview(actions)
        status.font = .systemFont(ofSize: 14, weight: .medium)
        status.textColor = .secondaryLabel
        status.numberOfLines = 0
        status.setContentCompressionResistancePriority(.required, for: .vertical)
        output.addArrangedSubview(status)
        logView.isEditable = false
        logView.isSelectable = false
        logView.backgroundColor = .secondarySystemGroupedBackground
        logView.layer.cornerRadius = 14
        logView.textContainerInset = UIEdgeInsets(top: 12, left: 8, bottom: 12, right: 8)
        logView.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
        output.addArrangedSubview(logView)
        for event in [UIResponder.keyboardWillShowNotification, UIResponder.keyboardDidShowNotification,
                      UIResponder.keyboardWillHideNotification, UIResponder.keyboardDidHideNotification,
                      UIResponder.keyboardDidChangeFrameNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardEvent(_:)), name: event, object: nil)
        }
        record("启动 · P 表示系统预计使用 Pencil，非随手写开关")
    }

    private func layout(for width: CGFloat) {
        wide.isActive = false
        compact.isActive = false
        columns.axis = width >= 700 ? .horizontal : .vertical
        if width >= 700 { wide.isActive = true } else { compact.isActive = true }
    }

    override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        if wide != nil { layout(for: size.width) }
    }

    private var focus: String {
        if normal.isFirstResponder { return "B" }
        if blocked.isFirstResponder { return "C" }
        return webFocus
    }

    func observe(_ touch: UITouch) {
        let source = touch.type == .pencil ? "Pencil" : touch.type == .direct ? "手指" : "指针"
        let areas: [(UIView, String)] = [(entry, "E 原生入口"), (launchD, "D 原生入口"), (launchD2, "D2 原生入口"), (control, "原生对照"),
                                        (normal, "B"), (blocked, "C"), (web.view, "Web")]
        let hit = areas.first { touch.view?.isDescendant(of: $0.0) == true }?.1 ?? "其他区域"
        record(source + " ↓ " + hit)
        sampleID += 1
        if touch.type == .direct {
            sample(sampleID, 0, UIScribbleInteraction.isPencilInputExpected)
        }
    }

    // Only read UIKit state. Even a read-only evaluateJavaScript call would
    // introduce another native-to-web interaction into the control trial.
    private func sample(_ id: Int, _ tick: Int, _ previous: Bool) {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
            guard let self = self, id == self.sampleID else { return }
            let now = UIScribbleInteraction.isPencilInputExpected
            if now != previous {
                self.record("Pencil 预期变化 P\(previous ? 1 : 0) → P\(now ? 1 : 0)")
            }
            if tick == 59 {
                self.record("手指按下约 3 秒后 · \(self.keyboard)")
            } else {
                self.sample(id, tick + 1, now)
            }
        }
    }

    func positionEntry(_ values: [NSNumber]) {
        guard values.count == 5, let wk = web.webView else { return }
        let v = values.map { CGFloat($0.doubleValue) }
        guard v[4] > 0 else { return }
        let scale = wk.bounds.width / v[4]
        let box = CGRect(x: v[0]*scale, y: v[1]*scale, width: v[2]*scale, height: v[3]*scale)
        entry.frame = wk.convert(box, to: web.view)
        web.view.bringSubviewToFront(entry)
        record("E 入口位置 \(entry.frame.integral)")
    }

    @objc private func focusE(_ sender: UIButton, event: UIEvent) {
        guard event.allTouches?.contains(where: { $0.type == .direct }) == true else { return }
        runTrial("E")
    }
    @objc private func focusD() { runTrial("D") }
    @objc private func focusD2() { runTrial("D2") }

    private func runTrial(_ name: String) {
        guard let view = web.webView else { record("WebView 未就绪"); return }
        trialNumber += 1
        let id = name + "#\(trialNumber)"
        record("\(id) touchUpInside")
        if name != "D" {
            let accepted = view.becomeFirstResponder()
            record("\(id) becomeFirstResponder() → \(accepted)")
        }
        record("\(id) 请求网页聚焦")
        view.evaluateJavaScript("window.focusD('\(id)')") { [weak self] result, error in
            if let error = error {
                self?.record("\(id) 脚本调用失败 code=\((error as NSError).code)")
            } else {
                self?.record("\(id) JS 返回 " + (result as? String ?? "?"))
            }
        }
    }

    @objc private func controlTap() {
        record("原生对照 touchUpInside · 仅记录")
    }

    func scribbleInteraction(_ interaction: UIScribbleInteraction, shouldBeginAt location: CGPoint) -> Bool {
        record("C shouldBeginAt → false")
        return false
    }

    @objc private func fieldEvent(_ field: UITextField) {
        record((field === normal ? "B" : "C") + " 输入")
    }

    func textFieldDidEndEditing(_ textField: UITextField) {
        record((textField === normal ? "B" : "C") + " 结束编辑")
    }

    func textFieldDidBeginEditing(_ field: UITextField) {
        record((field === normal ? "B" : "C") + " 获得焦点")
        if field.isFirstResponder {
            scroll.scrollRectToVisible(field.convert(field.bounds, to: scroll).insetBy(dx: 0, dy: -10), animated: false)
        }
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        return true
    }

    @objc private func keyboardEvent(_ note: Notification) {
        let frame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue ?? .zero
        let event = note.name.rawValue.replacingOccurrences(of: "UIKeyboard", with: "").replacingOccurrences(of: "Notification", with: "")
        let size = "\(Int(frame.width))×\(Int(frame.height))"
        keyboard = event.contains("Hide") ? "已收起" : event + " " + size
        record("键盘 \(event) \(size) y=\(Int(frame.minY))")
        if note.name == UIResponder.keyboardDidShowNotification {
            let field = normal.isFirstResponder ? normal : blocked.isFirstResponder ? blocked : nil
            if let field = field {
                scroll.scrollRectToVisible(field.convert(field.bounds, to: scroll).insetBy(dx: 0, dy: -10), animated: false)
            } else if webFocus == "E" {
                scroll.scrollRectToVisible(entry.convert(entry.bounds, to: scroll).insetBy(dx: 0, dy: -10), animated: false)
            } else if webFocus != "—" {
                scroll.scrollRectToVisible(web.view.convert(web.view.bounds, to: scroll), animated: false)
            }
        }
    }

    func webEvent(_ event: String, _ focused: Bool, _ element: String) {
        documentFocus = focused ? "1" : "0"
        activeElement = element
        entry.isHidden = focused && element == "E"
        record(event)
    }

    private var webState: String {
        let responder = web.webView?.isFirstResponder == true
        return "WK=\(responder ? 1 : 0) doc=\(documentFocus) DOM=\(activeElement)"
    }

    func record(_ event: String) {
        let elapsed = String(format: "%07.3f", ProcessInfo.processInfo.systemUptime - started)
        let pencil = UIScribbleInteraction.isPencilInputExpected
        lines.append("\(elapsed)  P\(pencil ? 1 : 0)  [\(focus)] \(webState)  \(event)")
        if lines.count > 1000 { lines.removeFirst() }
        guard !pendingRefresh else { return }
        pendingRefresh = true
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.pendingRefresh = false
            self.status.text = "焦点 \(self.focus)   ·   Pencil 预期 \(UIScribbleInteraction.isPencilInputExpected ? "是" : "否")\n\(self.webState)\n键盘 \(self.keyboard)"
            self.logView.text = self.lines.reversed().joined(separator: "\n")
            self.logView.setContentOffset(.zero, animated: false)
        }
    }

    @objc private func dismissKeyboard() {
        view.endEditing(true)
        web.webView?.evaluateJavaScript("document.activeElement?.blur()")
        record("手动收起")
    }
    @objc private func copyLog() {
        UIPasteboard.general.string = "Scribble Lab 4 · \(UIDevice.current.model) · iPadOS \(UIDevice.current.systemVersion)\nWK=WebView.isFirstResponder · doc=document.hasFocus · DOM=activeElement（网页状态取最近一次上报，D 和 D2 共用 DOM=D，E 直接轻点走 D2）\n" + lines.joined(separator: "\n")
        record("已复制日志")
    }
    @objc private func clearLog() {
        sampleID += 1
        lines.removeAll()
        record("开始新一轮")
    }
}
