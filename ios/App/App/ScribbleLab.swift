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

private final class LogBridge: NSObject, WKScriptMessageHandler {
    weak var owner: ScribbleLab?
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let line = message.body as? String else { return }
        owner?.record(String(line.prefix(96)))
    }
}

final class ScribbleLab: UIViewController, UIScribbleInteractionDelegate, UITextFieldDelegate {
    private let web = CAPBridgeViewController()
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
    private var webFocused = false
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

        let title = label("Scribble Lab", 22, bold: true)
        title.textAlignment = .center
        form.addArrangedSubview(title)
        let instructions = label("先用手指测试，再用 Pencil 试写几笔，立即用手指点一个输入框。每轮收起键盘，分别测试 A、B、C。", 14)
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
        web.view.heightAnchor.constraint(equalToConstant: 238).isActive = true
        web.didMove(toParent: self)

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
        form.addArrangedSubview(button("收起键盘", #selector(dismissKeyboard)))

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
        return webFocused ? "A" : "—"
    }

    func observe(_ touch: UITouch) {
        let source = touch.type == .pencil ? "Pencil" : touch.type == .direct ? "手指" : "指针"
        for (area, name) in [(normal as UIView, "B"), (blocked as UIView, "C"), (web.view!, "Web")] {
            if area.bounds.contains(touch.location(in: area)) && touch.view?.isDescendant(of: area) == true {
                record(source + " ↓ " + name)
                return
            }
        }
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
            } else if webFocused {
                scroll.scrollRectToVisible(web.view.convert(web.view.bounds, to: scroll), animated: false)
            }
        }
    }

    func record(_ event: String) {
        if event.hasPrefix("A focus ") { webFocused = true }
        if event.hasPrefix("A blur ") { webFocused = false }
        let elapsed = String(format: "%07.3f", ProcessInfo.processInfo.systemUptime - started)
        let pencil = UIScribbleInteraction.isPencilInputExpected
        lines.append("\(elapsed)  P\(pencil ? 1 : 0)  [\(focus)]  \(event)")
        if lines.count > 400 { lines.removeFirst() }
        guard !pendingRefresh else { return }
        pendingRefresh = true
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.pendingRefresh = false
            self.status.text = "焦点 \(self.focus)   ·   Pencil 预期 \(UIScribbleInteraction.isPencilInputExpected ? "是" : "否")\n键盘 \(self.keyboard)"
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
        UIPasteboard.general.string = "Scribble Lab 1 · \(UIDevice.current.model) · iPadOS \(UIDevice.current.systemVersion)\n" + lines.joined(separator: "\n")
        record("已复制日志")
    }
    @objc private func clearLog() {
        lines.removeAll()
        record("开始新一轮")
    }
}
