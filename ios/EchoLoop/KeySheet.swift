import SwiftUI

/// 輸入 Anthropic API 金鑰的畫面。由網頁那側的面板（⋯ → 金鑰）叫出來。
///
/// 為什麼入口在網頁而不是 app 的原生工具列：WebView 佔滿整個畫面，多一條原生列
/// 就等於從影片與字幕那邊再挖掉幾十點高度，而那正是上一輪好不容易爭回來的。
struct KeySheet: View {
    @Environment(\.dismiss) private var dismiss
    let onSaved: () -> Void

    @State private var key = ""
    @State private var saveFailed = false

    private var existing: String? { KeychainStore.fingerprint() }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SecureField("sk-ant-…", text: $key)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.system(.body, design: .monospaced))
                } header: {
                    Text("Anthropic API 金鑰")
                } footer: {
                    Text("金鑰存在這支 app 的 Keychain 裡，不會交給網頁 —— "
                         + "EchoLoop 的網頁部分跑在 m.youtube.com 的環境，"
                         + "那裡的東西 YouTube 自己的程式讀得到。\n\n"
                         + "詞義、翻譯、AI 提問都會用這把金鑰計費。")
                }

                if let existing {
                    Section("目前使用中") {
                        Text(existing)
                            .font(.system(.footnote, design: .monospaced))
                            .foregroundStyle(.secondary)
                        Button("清除金鑰", role: .destructive) {
                            KeychainStore.clear()
                            key = ""
                            onSaved()
                            dismiss()
                        }
                    }
                }

                if saveFailed {
                    Section {
                        Text("寫入 Keychain 失敗，請再試一次。")
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("EchoLoop 金鑰")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("儲存") {
                        if KeychainStore.save(key) {
                            onSaved()
                            dismiss()
                        } else {
                            saveFailed = true
                        }
                    }
                    .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}
