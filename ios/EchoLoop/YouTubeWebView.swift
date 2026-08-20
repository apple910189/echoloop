import SwiftUI
import WebKit

/// 專屬瀏覽器殼：載入 m.youtube.com，注入 EchoLoop userscript。
/// 登入狀態（cookie）存在 default data store，登入一次之後就會保留。
struct YouTubeWebView: UIViewRepresentable {
    @ObservedObject var model: BridgeModel

    func makeCoordinator() -> Coordinator { Coordinator(model: model) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.websiteDataStore = .default()

        // 注入 EchoLoop（dist/echoloop.user.js，由 tools/build_userscript.py 產生，含 CSS）
        if let url = Bundle.main.url(forResource: "echoloop.user", withExtension: "js"),
           let source = try? String(contentsOf: url, encoding: .utf8) {
            let script = WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true)
            config.userContentController.addUserScript(script)
        }

        // 原生橋接：注入的 userscript 偵測到這個 handler 就會把 LLM 請求走這條路，
        // 金鑰由 Swift 這側貼上去（見 EchoLoopBridge 與 KeychainStore）。
        // 沒有它的話 content.js 會退回擴充功能那條 postMessage 的路，而那裡沒人接。
        config.userContentController.add(context.coordinator.bridge,
                                         name: EchoLoopBridge.handlerName)

        let webView = WKWebView(frame: .zero, configuration: config)
        context.coordinator.bridge.attach(to: webView)
        // Google 會擋內嵌 WebView 的帳號登入（disallowed_useragent），偽裝成 iOS Safari
        webView.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.backgroundColor = .black
        webView.uiDelegate = context.coordinator
        webView.navigationDelegate = context.coordinator

        webView.load(URLRequest(url: Self.startURL))
        return webView
    }

    /// 開發時可以用啟動參數直接開某一部影片：
    ///
    ///     xcrun simctl launch <udid> com.samc.echoloop -echoloopURL "https://m.youtube.com/watch?v=…"
    ///
    /// 存在的理由很實際：模擬器上沒辦法用程式點畫面，沒有這個就只能停在首頁，
    /// 而 EchoLoop 只在 watch 頁才會出現 —— 等於整條路徑在模擬器上驗不到。
    /// 包在 #if DEBUG 裡，release build 連讀都不會讀這個參數。
    private static var startURL: URL {
        let fallback = URL(string: "https://m.youtube.com")!
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-echoloopURL"), i + 1 < args.count,
           let url = URL(string: args[i + 1]), url.host?.hasSuffix("youtube.com") == true {
            return url
        }
        #endif
        return fallback
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate {
        let bridge: EchoLoopBridge

        init(model: BridgeModel) {
            self.bridge = EchoLoopBridge(model: model)
            super.init()
        }

        #if DEBUG
        /// 頁面載完之後把橋接狀態印進 log，用
        ///     xcrun simctl spawn <udid> log stream --predicate 'process == "EchoLoop"'
        /// 看。模擬器上點不了畫面，這是唯一能確認「Swift 這半真的接上了」的辦法：
        /// 它會走完 JS → postMessage → Swift → evaluateJavaScript 一整圈。
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard ProcessInfo.processInfo.arguments.contains("-echoloopSelfTest") else { return }
            // callAsyncJavaScript 會自己把這段包成 async function，所以要用 return，
            // 不能寫成一個 IIFE 運算式 —— 那樣的回傳值是 undefined，log 只會印 nil。
            let probe = """
            const el = window.__echoloop;
            if (!el) return 'content.js 沒有載入';
            const ok = await el.probeBridge();
            return JSON.stringify({
              nativeBridge: el.nativeBridge, probe: ok,
              hasBridge: el.glossState.hasBridge, hasKey: el.glossState.hasKey,
              bridgeStore: el.glossState.bridgeStore, cache: el.cacheBackend(),
            });
            """
            // 延一下：content.js 是 atDocumentEnd 注入，YouTube 的 SPA 還要一會兒才就緒
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
                webView.callAsyncJavaScript(probe, in: nil, in: .page) { result in
                    switch result {
                    case .success(let value): NSLog("[EchoLoop 自我檢查] %@", String(describing: value))
                    case .failure(let error): NSLog("[EchoLoop 自我檢查] 失敗：%@", String(describing: error))
                    }
                }
                // 順便把金鑰畫面叫出來（走的是網頁那顆按鈕同一條路：postMessage →
                // promptKey → SwiftUI sheet），模擬器上點不了按鈕，只能這樣驗。
                if ProcessInfo.processInfo.arguments.contains("-echoloopKeySheet") {
                    webView.evaluateJavaScript(
                        "window.webkit.messageHandlers.echoloop.postMessage("
                        + "{ reqId: 'selftest', type: 'promptKey' })", completionHandler: nil)
                }
            }
        }
        #endif

        // target=_blank（登入流程常用）一律留在同一個 webview 開
        func webView(_ webView: WKWebView,
                     createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction,
                     windowFeatures: WKWindowFeatures) -> WKWebView? {
            if navigationAction.targetFrame == nil {
                webView.load(navigationAction.request)
            }
            return nil
        }
    }
}
