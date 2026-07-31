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
    var body: some View {
        ZStack {
            // 背景鋪滿全螢幕（含狀態列後面），WebView 本體留在安全區內，
            // 避免 YouTube 的 header 與 iPhone 狀態列重疊
            Color.black.ignoresSafeArea()
            YouTubeWebView()
        }
        .preferredColorScheme(.dark) // 狀態列文字用白色，配黑背景
    }
}
