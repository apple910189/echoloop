# EchoLoop

YouTube 英語精聽工具 —— 看 YouTube 學英文時，把聽不懂的片段方便地反覆精聽。

## 問題

YouTube 原生播放器對精聽的不足：

- 不能指定快進/快退秒數
- 不能循環播放指定片段

## 功能需求

1. 播放指定片段（A-B 循環）
2. 自訂快進/快退秒數（1–30s）
3. 播放速度 0.1–4.0x
4. 循環播放
5. 顯示字幕，且要**可互動的逐句字幕**（點某一句跳到該句播放、一鍵循環該句）

## 已確認的決策（2026-07-29）

- **呈現方式：瀏覽器外掛（WebExtension）**，理由見下方評估
- 裝置：桌面 + 手機都要，但**手機端後補**（第二階段再評估）
- 影片來源：直接在 YouTube 上操作，**不採用**先下載到本地的流程
- 專案名稱：EchoLoop（資料夾 `echoloop`）

## 方案評估（decision record）

| 方案 | 速度 0.1–4x | 任意秒數快進 | A-B 循環 | 逐句字幕 | 免下載 | 手機 | 結論 |
|---|---|---|---|---|---|---|---|
| A. 瀏覽器外掛（WebExtension） | ✅ | ✅ | ✅ | ✅ | ✅ | ⚠️ 後補可行 | **採用** |
| B. 網頁 App（YouTube IFrame API） | ❌ 只有 0.25–2x 檔位 | ✅ | ⚠️ 輪詢、精度差 | ⚠️ 需後端代抓字幕 | ✅ | ✅ | 關鍵需求不滿足 |
| C. 本地播放器 + yt-dlp（延伸 sam-player） | ✅ | ✅ | ✅ | ✅ | ❌ 需下載 | ❌ | 不要下載流程 |
| D. 原生 App | ✅ | ✅ | ✅ | ✅ | 視來源 | ✅ | 過度工程 |

**採用方案 A 的理由：**

- Content script 直接操作 YouTube 頁面上真正的 `<video>` 元素：`playbackRate` Chrome 實際支援 0.0625–16x（涵蓋 0.1–4.0）、`currentTime` 任意跳轉、`timeupdate` 事件做精準 A-B 循環
- 逐句字幕：可從頁面的 player response 取得字幕軌資料，渲染成可點擊的逐句清單
- 照常打開 YouTube 就能用，零額外流程；不需 API 金鑰、不需下載
- 用標準 WebExtension 寫，手機端可低成本移植：Android → Firefox for Android 直接安裝；iPhone → `safari-web-extension-converter` + Xcode 包裝

**已知風險：**

- YouTube 改版 DOM 時外掛需小幅維護
- YouTube 播放器會不定期重設 `playbackRate`，需監聽並覆寫（Video Speed Controller 等外掛已驗證此路可行）

## 外掛 MVP（已完成初版，2026-07-29）

Chrome MV3 extension，位於 `extension/`，content script 以 MAIN world 注入 youtube.com：

1. ✅ 速度控制 0.1–4.0x（監聽 `ratechange`，YouTube 重設時自動覆寫回來）
2. ✅ 自訂快進/快退秒數 1–30s（面板輸入 + 鍵盤快捷鍵）
3. ✅ A-B 循環（設 A 點 / 設 B 點 / 清除，進度條上有 A/B 標記，rAF 檢查精準跳回）
4. ✅ 逐句字幕側欄：從 player response 抓字幕軌（timedtext `fmt=json3`）→ 點句跳播、單句循環、跟隨播放高亮與自動捲動、可切換字幕軌

### 安裝測試

1. Chrome 打開 `chrome://extensions`，開啟「開發人員模式」
2. 「載入未封裝項目」→ 選 `echoloop/extension/` 資料夾
3. 打開任一 YouTube 影片頁，右下角會出現 EchoLoop 面板

### 鍵盤快捷鍵（輸入框聚焦時不觸發）

| 鍵 | 功能 |
|---|---|
| `←` / `→` | 快退 / 快進（自訂秒數，覆蓋 YouTube 原生 5s） |
| `Z` / `X` | 快退 / 快進（同上，備用鍵） |
| `S` / `D` | 減速 / 加速 0.1x（加 Shift 為 0.5x） |
| `R` | 速度恢復 1.0x |
| `A` | 設 A 點 |
| `B` | 設 B 點並開始循環 |
| `E` | 清除循環 |
| `U` | 開關逐句字幕側欄 |

### 面板操作

- 點**工具列的 EchoLoop 圖示**一鍵開關面板（面板右上角 ✕ 也可隱藏）
- 按住面板標題列可**拖曳**到任意位置，位置會記住

### 已撤回的實驗：暫停時隱藏控制列（2026-07-29）

想做 sam-player 式「控制列永不自動出現、游標移到底部才顯示」，避免字幕隨控制列上下跳。試過兩種做法都失敗，**已全部撤回**：

1. CSS 蓋 `opacity`：控制列視覺上隱藏，但 YouTube 內部狀態（`ytp-autohide` class）仍在切換，字幕位置跟著內部狀態走，照樣跳
2. JS 接管 `ytp-autohide` class（MutationObserver 強制同步）：與 YouTube 播放器狀態機打架，最終導致 **YouTube 頁面完全載入不了**，即使延後到播放開始才接管也一樣

教訓：`ytp-autohide` 由 YouTube 狀態機管理，外部強改 class 不可行。未來若重做此功能，方向應是「把字幕位置釘死」（覆寫 `.caption-window` 的定位）而不是去動控制列狀態。

### 技術要點與已知限制

- Content script 用 `"world": "MAIN"`（Chrome 111+），才能讀 `movie_player.getPlayerResponse()` 拿字幕軌與呼叫播放器 API
- **字幕抓取雙路線**（2026-07-29 已驗證 POT token 問題存在：直接 fetch timedtext 回 200 + 空 body）：
  1. 先試直接 fetch `baseUrl&fmt=json3`（老路線，部分情況仍可用）
  2. 失敗則 hook 頁面的 `fetch`/`XHR` 攔截 `/api/timedtext` 回應，並用 `player.loadModule('captions')` + `setOption('captions','track',…)` 強迫播放器自己去抓（它的請求帶合法 token）；使用者手動開 CC 時也會順手攔截快取
- 工具列圖示：background service worker 監聽 `action.onClicked`，用 `chrome.scripting.executeScript`（MAIN world）呼叫頁面的面板開關；需要 `scripting` + `activeTab` 權限
- SPA 導航：監聽 `yt-navigate-finish` 重新初始化，切影片後字幕軌會重抓
- 設定（速度、跳轉秒數、側欄開關、面板位置/顯示）存 youtube.com 的 `localStorage`，跨影片保留
- 限制：速度由 EchoLoop 接管後，YouTube 原生速度選單會被覆寫；全螢幕時面板/側欄不可見（MVP 先不處理）；Shorts 頁不啟用

手機端（第二階段）：屆時依手機系統選 Firefox for Android 或 Safari Web Extension 路線。

## 目錄結構（WAT 框架）

```
.tmp/           # 暫存與中間檔案（可隨時重新產生）
tools/          # 確定性執行的腳本
workflows/      # 定義做什麼、怎麼做的 Markdown SOP
```
