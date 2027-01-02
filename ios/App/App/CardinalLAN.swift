import Capacitor
import CryptoKit
import Foundation

@objc(CardinalLAN)
public final class CardinalLAN: CAPPlugin, CAPBridgedPlugin, NetServiceBrowserDelegate, NetServiceDelegate {
    public let identifier = "CardinalLAN"
    public let jsName = "CardinalLAN"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "post", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "discover", returnType: CAPPluginReturnPromise)
    ]
    private var browser: NetServiceBrowser?
    private var found: [NetService] = []
    private var socket: URLSessionWebSocketTask?
    private var link: URLSession?
    private var current = ""

    @objc func discover(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.browser?.stop()
            self.found.removeAll()
            let b = NetServiceBrowser()
            b.delegate = self
            self.browser = b
            b.searchForServices(ofType: "_cardinalnotes._tcp.", inDomain: "local.")
            DispatchQueue.main.asyncAfter(deadline: .now()+1.6) {
                var devices: [[String:String]] = []
                for item in self.found {
                    guard item.port == 47832, let record = item.txtRecordData(),
                          let raw = NetService.dictionary(fromTXTRecord: record)["pin"],
                          let pin = String(data: raw, encoding: .utf8), pin.count == 64 else { continue }
                    for address in item.addresses ?? [] {
                        var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                        let ok = address.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) -> Bool in
                            guard let ptr = bytes.baseAddress?.assumingMemoryBound(to: sockaddr.self),
                                  Int32(ptr.pointee.sa_family) == AF_INET else { return false }
                            return getnameinfo(ptr, socklen_t(bytes.count), &host, socklen_t(NI_MAXHOST), nil, 0, NI_NUMERICHOST) == 0
                        }
                        if ok { devices.append(["name":item.name, "address":"https://"+String(cString:host)+":47832", "pin":pin]) }
                    }
                }
                call.resolve(["devices":devices])
            }
        }
    }

    public func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        found.append(service)
        service.delegate = self
        service.resolve(withTimeout: 5)
    }

    public func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        found.removeAll { $0 == service }
    }

    private func stopSocket() {
        socket?.cancel(with: .goingAway, reason: nil)
        link?.invalidateAndCancel()
        socket = nil
        link = nil
    }

    @objc func open(_ call: CAPPluginCall) {
        guard let address = call.getString("address"), address.hasPrefix("https://"),
              let url = URL(string: "wss://" + String(address.dropFirst(8)) + "/live"),
              url.port == 47832, url.path == "/live", url.user == nil,
              let pin = call.getString("pin"), pin.count == 64, let id = call.getString("session") else {
            call.reject("连接参数无效。")
            return
        }
        DispatchQueue.main.async {
            self.stopSocket()
            self.current = id
            let session = URLSession(configuration: .ephemeral, delegate: PinnedConnection(pin), delegateQueue: nil)
            let task = session.webSocketTask(with: url)
            task.maximumMessageSize = 32 * 1024 * 1024
            self.link = session
            self.socket = task
            task.resume()
            self.receive(task, id)
            call.resolve()
        }
    }

    private func receive(_ task: URLSessionWebSocketTask, _ id: String) {
        task.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let owner = self, owner.socket === task else { return }
                if case .success(.string(let text)) = result {
                    owner.notifyListeners("packet", data: ["session":id,"body":text])
                    owner.receive(task,id)
                } else {
                    owner.stopSocket()
                    owner.notifyListeners("packet", data: ["session":id])
                }
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if self.current == call.getString("session") { self.stopSocket() }
            call.resolve()
        }
    }

    @objc func send(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.current == call.getString("session"), let task = self.socket, let text = call.getString("body") else {
                call.reject("连接已关闭。")
                return
            }
            task.send(.string(text)) { error in
                if let error = error { call.reject(error.localizedDescription) }
                else { call.resolve() }
            }
        }
    }

    @objc func post(_ call: CAPPluginCall) {
        guard let address = call.getString("address"),
              let pin = call.getString("pin"), pin.count == 64,
              let body = call.getString("body"),
              let url = URL(string: address + "/v1"),
              url.scheme == "https", url.port == 47832, url.path == "/v1",
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              let host = url.host, host.split(separator: ".").count == 4,
              host.split(separator: ".").allSatisfy({ UInt8($0) != nil }) else {
            call.reject("局域网地址无效。")
            return
        }
        let session = URLSession(configuration: .ephemeral, delegate: PinnedConnection(pin), delegateQueue: nil)
        var request = URLRequest(url: url, timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(body.utf8)
        session.dataTask(with: request) { data, response, error in
            defer { session.finishTasksAndInvalidate() }
            guard let http = response as? HTTPURLResponse, let data = data,
                  let text = String(data: data, encoding: .utf8), error == nil else {
                call.reject(error?.localizedDescription ?? "无法连接 Windows。")
                return
            }
            call.resolve(["status": http.statusCode, "text": text])
        }.resume()
    }
}

// Trust only the leaf certificate fingerprint transferred out of band.
private final class PinnedConnection: NSObject, URLSessionTaskDelegate {
    private let pin: String
    init(_ pin: String) { self.pin = pin }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let leaf = SecTrustGetCertificateAtIndex(trust, 0) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data)
        guard digest.map({ String(format: "%02x", $0) }).joined() == pin else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
