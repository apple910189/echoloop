import Foundation

/// 金鑰從哪裡來，以及誰贏。
///
/// 兩個來源：
///   bundle   —— ios/EchoLoop/dev-key.json，由 tools/sync_key.py 從 .env 產生，
///               跟著 app 一起打包。存在的理由是「不必把金鑰手動打進手機」。
///   keychain —— app 裡的金鑰畫面存的，給沒有 .env 可用的情況（例如把 app 裝到
///               別人的手機上）。
///
/// **bundle 優先，而且是刻意的。** .env 是這個專案的唯一真相（見 CLAUDE.md），
/// 而擴充功能那側踩過一次相反的坑：background.js 以前會先讀 chrome.storage.local，
/// 結果一旦存過一把錯的金鑰，它就永久遮蔽 .env，重跑 sync_key.py 也沒有任何效果
/// （那段歷史寫在 background.js 的 getKey 註解裡）。這裡不要再種一次同樣的東西 ——
/// 手打的那把只在沒有 .env 產物時才生效，而金鑰畫面會明白講出現在用的是哪一個。
enum APIKey {
    enum Source {
        case bundle
        case keychain
        case none
    }

    /// 打包進 .app 的那把。讀檔很便宜（幾十位元組），但每次請求都讀一次沒必要，
    /// 而且 app 存續期間這個檔案不會變 —— 它是 build 產物。
    private static let bundled: String? = {
        guard let url = Bundle.main.url(forResource: "dev-key", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let key = obj["key"] as? String else { return nil }
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }()

    static func current() -> String? {
        bundled ?? KeychainStore.load()
    }

    static var hasKey: Bool { current() != nil }

    static var source: Source {
        if bundled != nil { return .bundle }
        return KeychainStore.load() != nil ? .keychain : .none
    }

    /// 只給畫面用：確認「現在用的是哪一把」而不把整串露出來。
    static var fingerprint: String? {
        guard let k = current(), k.count > 8 else { return nil }
        return "\(k.prefix(12))…\(k.suffix(4))（長度 \(k.count)）"
    }
}
