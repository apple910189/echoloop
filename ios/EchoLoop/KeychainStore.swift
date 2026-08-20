import Foundation
import Security

/// Anthropic API 金鑰的唯一存放處。
///
/// 為什麼是 Keychain，而不是 UserDefaults、更不是直接餵給網頁：EchoLoop 的網頁那
/// 半跑在 m.youtube.com 的環境裡，YouTube 自己的 JS 讀得到那裡的一切。擴充功能版
/// 把金鑰關在 service worker（見 extension/bridge.js 開頭的說明），iOS 這邊對應的
/// 位置就是 app 本體 —— 網頁只送出「請幫我把這個 body 送出去」，金鑰在 Swift 這側
/// 才被貼到 header 上。
///
/// kSecAttrAccessibleAfterFirstUnlock：背景要能用（提問可能跨越鎖屏），但不需要
/// 跟著 iCloud 同步到別的裝置 —— 那是另一台裝置自己該設定的事。
enum KeychainStore {
    private static let service = "com.samc.echoloop"
    private static let account = "anthropic-api-key"

    private static func baseQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    static func load() -> String? {
        var query = baseQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data,
              let key = String(data: data, encoding: .utf8) else { return nil }
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    static var hasKey: Bool { load() != nil }

    /// 先刪再寫。SecItemUpdate 少一次呼叫，但要分「本來有沒有」兩條路徑寫，
    /// 而這裡一天最多跑一次，省那一次呼叫換來兩條分支不划算。
    @discardableResult
    static func save(_ key: String) -> Bool {
        clear()
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }   // 存空字串等於清掉

        var query = baseQuery()
        query[kSecValueData as String] = Data(trimmed.utf8)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    static func clear() {
        SecItemDelete(baseQuery() as CFDictionary)
    }

    /// 只給畫面顯示用：確認「現在用的是哪一把」而不把整串露出來。
    /// 擴充功能那側在 console 印的也是同樣形式的指紋。
    static func fingerprint() -> String? {
        guard let k = load(), k.count > 8 else { return nil }
        return "\(k.prefix(12))…\(k.suffix(4))（長度 \(k.count)）"
    }
}
