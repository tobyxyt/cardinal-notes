import Capacitor
import CryptoKit
import Foundation

@objc(CardinalLAN)
public final class CardinalLAN: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CardinalLAN"
    public let jsName = "CardinalLAN"
    public let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "post", returnType: CAPPluginReturnPromise)]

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
