import SwiftUI

@main
struct EchoLoopApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

struct ContentView: View {
    // 金鑰輸入畫面由網頁那側的面板叫出來，所以這個狀態要讓 WebView 與 SwiftUI
    // 都碰得到（見 EchoLoopBridge 的 promptKey）
    @StateObject private var model = BridgeModel()

    var body: some View {
        ZStack {
            // 背景鋪滿全螢幕（含狀態列後面），WebView 本體留在安全區內，
            // 避免 YouTube 的 header 與 iPhone 狀態列重疊
            Color.black.ignoresSafeArea()
            YouTubeWebView(model: model)
        }
        .preferredColorScheme(.dark) // 狀態列文字用白色，配黑背景
        .sheet(isPresented: $model.askingForKey) {
            KeySheet(onSaved: { model.onKeyChanged?() })
        }
    }
}
