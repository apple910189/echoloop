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

        webView.load(URLRequest(url: URL(string: "https://m.youtube.com")!))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate {
        let bridge: EchoLoopBridge

        init(model: BridgeModel) {
            self.bridge = EchoLoopBridge(model: model)
            super.init()
        }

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
