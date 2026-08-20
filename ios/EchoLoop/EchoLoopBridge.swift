import Foundation
import WebKit

/// app 這側要開的一點點 UI 狀態。金鑰輸入畫面由網頁那邊按鈕觸發，
/// 所以需要一個 webview 與 SwiftUI 都看得到的地方。
final class BridgeModel: ObservableObject {
    @Published var askingForKey = false
    /// 金鑰存好（或清掉）之後由畫面呼叫，讓網頁那側不必重開 app 才知道狀態變了。
    /// 由 EchoLoopBridge.attach 填上。
    var onKeyChanged: (() -> Void)?
}

/// 網頁那半（content.js 的 makeNativeBridge）與 app 之間的橋。
///
/// 協定刻意做得很小，只有三種訊息：
///   keyState  → 回「有沒有設定金鑰」，永遠不回金鑰本身
///   anthropic → 把網頁組好的 body 帶著金鑰送出去，原樣回傳 status 與 body 文字
///   promptKey → 叫出金鑰輸入畫面
///
/// 特別注意 anthropic 這條**不解析內容也不組 prompt**。prompt、schema、錯誤對應
/// 全部住在 extension/llm.js，那支同時被擴充功能與這裡的 userscript 載入 ——
/// 所以手機跟電腦的答案不可能不一致。這裡多做一步，就多一份會各自演化的東西。
final class EchoLoopBridge: NSObject, WKScriptMessageHandler {
    static let handlerName = "echoloop"
    private static let apiURL = URL(string: "https://api.anthropic.com/v1/messages")!

    private weak var webView: WKWebView?
    private let model: BridgeModel
    private let session: URLSession

    init(model: BridgeModel) {
        self.model = model
        let cfg = URLSessionConfiguration.ephemeral
        // 提問開了 thinking 之後一分鐘以上很正常。網頁那側的逾時是 180 秒，
        // 這裡設一樣 —— 兩邊不同的話，先到的那個會讓另一邊的錯誤訊息對不上原因。
        cfg.timeoutIntervalForRequest = 180
        cfg.timeoutIntervalForResource = 180
        self.session = URLSession(configuration: cfg)
        super.init()
    }

    func attach(to webView: WKWebView) {
        self.webView = webView
        model.onKeyChanged = { [weak self] in self?.notifyKeyChanged() }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ controller: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let dict = message.body as? [String: Any],
              let reqId = dict["reqId"] as? String,
              let type = dict["type"] as? String else { return }

        switch type {
        case "keyState":
            resolve(reqId, ["hasKey": KeychainStore.hasKey])

        case "promptKey":
            DispatchQueue.main.async { self.model.askingForKey = true }
            resolve(reqId, ["ok": true])

        case "anthropic":
            guard let body = dict["body"] else {
                reject(reqId, "缺少 body", code: "badreq")
                return
            }
            send(reqId: reqId, body: body)

        default:
            reject(reqId, "不認得的訊息：\(type)", code: "badreq")
        }
    }

    // MARK: - Anthropic

    private func send(reqId: String, body: Any) {
        guard let key = KeychainStore.load() else {
            // 這個 code 會一路傳回 llm.js，變成使用者看到的「請先設定金鑰」，
            // 而不是含糊的網路錯誤。
            reject(reqId, "尚未設定 API 金鑰", code: "nokey")
            return
        }
        guard JSONSerialization.isValidJSONObject(body),
              let data = try? JSONSerialization.data(withJSONObject: body) else {
            reject(reqId, "body 不是合法的 JSON", code: "badreq")
            return
        }

        var req = URLRequest(url: Self.apiURL)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        req.setValue(key, forHTTPHeaderField: "x-api-key")
        req.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
        // 這裡**不需要** anthropic-dangerous-direct-browser-access。擴充功能那側要，
        // 是因為 service worker 的 fetch 會帶上 Origin: chrome-extension://…，而
        // Anthropic 對帶瀏覽器 Origin 的請求預設拒絕。URLSession 不帶 Origin，
        // 所以這是一般的伺服器端請求。
        req.httpBody = data

        session.dataTask(with: req) { [weak self] data, response, error in
            guard let self else { return }
            if let error {
                self.reject(reqId, error.localizedDescription, code: "net")
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let retryAfter = (response as? HTTPURLResponse)?
                .value(forHTTPHeaderField: "retry-after")
                .flatMap(Double.init) ?? 0
            let text = String(data: data ?? Data(), encoding: .utf8) ?? ""
            // 原樣回傳。狀態碼要怎麼解讀（401 是金鑰、429 是速率）由 llm.js 決定 ——
            // 那份對應表已經有測試蓋著，不要在這裡再判斷一次。
            self.resolve(reqId, ["status": status, "text": text, "retryAfter": retryAfter])
        }.resume()
    }

    // MARK: - 回呼網頁

    private func resolve(_ reqId: String, _ payload: [String: Any]) {
        callBack("resolve", args: [reqId, payload])
    }

    private func reject(_ reqId: String, _ message: String, code: String) {
        callBack("reject", args: [reqId, message, code])
    }

    /// 用 JSONSerialization 把參數轉成字面值再串進去，不要自己拼字串 ——
    /// API 回來的內容裡有引號、反斜線與換行，手拼一定會在某一次回應上炸掉，
    /// 而且症狀會是「偶爾有一次提問沒反應」，最難查的那種。
    private func callBack(_ fn: String, args: [Any]) {
        let literals = args.map { Self.jsLiteral($0) }.joined(separator: ", ")
        let js = "window.__echoloopNative && window.__echoloopNative.\(fn)(\(literals));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private static func jsLiteral(_ value: Any) -> String {
        // fragmentsAllowed 讓字串、數字這種非容器也序列化得出來
        guard let data = try? JSONSerialization.data(withJSONObject: value,
                                                     options: [.fragmentsAllowed]),
              let text = String(data: data, encoding: .utf8) else { return "null" }
        return text
    }

    /// 存好金鑰之後叫網頁那邊更新狀態，省掉「設定完要重開 app」這一步。
    func notifyKeyChanged() {
        callBackRaw("window.__echoloopNative && window.__echoloopNative.keyChanged("
                    + (KeychainStore.hasKey ? "true" : "false") + ");")
    }

    private func callBackRaw(_ js: String) {
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }
}
