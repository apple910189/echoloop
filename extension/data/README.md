# extension/data/

## wordlist.json

打包進擴充功能的本地常用字詞義表。**這是整個成本策略的核心**：命中這份表的字
完全不會產生 API 呼叫，回應是 0ms 且離線可用。

目前 repo 裡的是**種子版（約 150 字）**，只是讓功能在沒有 API Key 的情況下也能
立刻測試。正式版請用 Batch API（半價）產生完整的 10000 字：

```sh
export ANTHROPIC_API_KEY=sk-ant-...
pip install anthropic
python3 tools/build_wordlist.py          # 一次性，約 $0.26
```

產生後會覆蓋這個檔案（約 250KB），並讓每支影片需要問 LLM 的生字數再降約 54%
（實測見計畫書的 Phase 0 結果）。

格式：`{"word": "詞義", ...}`，一字多義用「／」分隔，例如 `"bank": "銀行／河岸"`。
執行期只讀不寫。

## dev-key.json（不進版控，也不打包）

由 `python3 tools/sync_key.py` 從 `.env` 的 `ANTHROPIC_API_KEY` 產生。**開發者專用**：
它存在時優先於用戶在設定頁輸入的金鑰（見專案 README「自帶金鑰」），所以開發機不必
在設定頁重打一次。

`.env` 仍是金鑰的唯一真相；這個檔案只是產物，已列入 `.gitignore`。
改完 `.env` 要重跑 `sync_key.py` 並在 `chrome://extensions` 重新載入擴充功能。
用 `--clear` 可刪除此檔。

**上架用的 zip 一律不含這個檔案**：`tools/pack_extension.py` 會排除它，並掃描其他
檔案有沒有金鑰被貼進去。用戶在擴充功能的「選項」頁輸入自己的金鑰。

## en_top_frequency.txt

在 `tools/data/`，不隨擴充功能打包。那是純詞頻表（沒有詞義），
給 `tools/measure_funnel.py` 量測與 `tools/build_wordlist.py` 當輸入用。
