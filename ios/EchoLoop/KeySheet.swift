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

    private let source = APIKey.source
    private let fingerprint = APIKey.fingerprint

    var body: some View {
        NavigationStack {
            Form {
                switch source {
                case .bundle:
                    bundleSection
                case .keychain, .none:
                    inputSection
                }

                if let fingerprint {
                    Section("目前使用中") {
                        Text(fingerprint)
                            .font(.system(.footnote, design: .monospaced))
                            .foregroundStyle(.secondary)
                        if source == .keychain {
                            Button("清除金鑰", role: .destructive) {
                                KeychainStore.clear()
                                key = ""
                                onSaved()
                                dismiss()
                            }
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
                    Button(source == .bundle ? "關閉" : "取消") { dismiss() }
                }
                if source != .bundle {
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

    /// 金鑰是從 .env 打包進來的：這裡沒有東西要填，講清楚要改的話該改哪裡就好。
    /// 不提供「在這裡覆蓋」的選項是刻意的 —— 那正是擴充功能踩過的坑（手打的那把
    /// 會永久遮蔽 .env，重跑 sync_key.py 完全沒有效果）。
    private var bundleSection: some View {
        Section {
            Label("金鑰來自電腦上的 .env", systemImage: "checkmark.seal")
                .foregroundStyle(.green)
        } footer: {
            Text("這把金鑰是 build 的時候由 `tools/sync_key.py` 從 .env 打包進來的，"
                 + "不需要在手機上輸入。\n\n"
                 + "要換金鑰就改電腦上的 .env，重跑：\n"
                 + "    python3 tools/sync_key.py\n"
                 + "再重新 build 一次 app。\n\n"
                 + "這裡不提供覆蓋，是因為手打的那把會永久遮蔽 .env —— "
                 + "擴充功能那側踩過這個坑，改 .env 之後完全沒有效果，而且很難查。")
                .font(.footnote)
        }
    }

    private var inputSection: some View {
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
                 + "如果你是在自己的電腦上 build 這支 app，可以不用在這裡打字："
                 + "在電腦上跑 `python3 tools/sync_key.py`，"
                 + "金鑰就會從 .env 一起打包進來。")
        }
    }
}
