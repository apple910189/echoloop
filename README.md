# EchoLoop

YouTube 英語精聽工具 —— 看 YouTube 學英文時，把聽不懂的片段方便地反覆精聽。

## 問題

YouTube 原生播放器對精聽的不足：

- 不能指定快進/快退秒數
- 不能循環播放指定片段

## 功能需求

1. 播放指定片段（A-B 循環）
2. 自訂快進/快退秒數（0.5–30s，每階 0.5s）
3. 播放速度 0.1–4.0x
4. 循環播放
5. 顯示字幕，且要**可互動的逐句字幕**（點某一句跳到該句播放、一鍵循環該句）

## 已確認的決策（2026-07-29）

- **呈現方式：瀏覽器外掛（WebExtension）**，理由見下方評估
- 裝置：桌面 + 手機都要，但**手機端後補**（第二階段再評估）
- **手機端（2026-07-30）：iPhone，走 userscript 路線**（Safari + 免費 Userscripts app），不建原生 app、不用 Xcode 打包，理由見「手機端」一節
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
2. ✅ 自訂快進/快退秒數 0.5–30s，每階 0.5s（面板輸入 + 鍵盤快捷鍵）
3. ✅ A-B 循環（設 A 點 / 設 B 點 / 清除，進度條上有 A/B 標記，rAF 檢查精準跳回）
4. ✅ 逐句字幕側欄：從 player response 抓字幕軌（timedtext `fmt=json3`）→ 點句跳播、單句循環、跟隨播放高亮與自動捲動、可切換字幕軌
5. ✅ 字幕以**整句**為單位切分（見下方「逐句切分規則」）
6. ✅ 滑鼠懸停查詞義、每句「譯」鈕整句翻譯（見下方「整句翻譯」）
7. ✅ 選段循環：在字幕上點兩個單字圈出片段，可存多組（見下方「選段循環」）
8. ✅ AI 提問：圈一段字幕丟進對話框問 AI，可選模型、顯示累計花費（見下方「AI 提問」）
9. ✅ 帳號與雲端紀錄：提問留得住、可回頭翻，花費一筆一筆記（見下方「帳號與雲端紀錄」）

### 帳號與雲端紀錄（2026-08-03，v0.22.0）

原本所有資料都散在瀏覽器裡，而且各有各的壽命：提問問完就沒了（`askState.messages`
是純記憶體）、設定與選段掛在 youtube.com 的 `localStorage`（清一次網站資料歸零）、
詞義與翻譯有 `MAX_VIDEOS = 60` 的 LRU 上限（本來就是設計成會遺失的）、花費只有
一組總計（推不出哪部影片、哪次提問花了多少）、桌機與 iPhone 互不相通。

**先講一個沒有改的決定：不做網頁版取代外掛。** 上面「方案評估」當初以「速度只有
0.25–2x 的檔位、字幕要後端代抓」否決 IFrame API。2026-08-03 重新檢視，那兩點其實
是最輕的；真正擋路的是拿不到真正的 `<video>` 元素：

- **A-B 循環會衝過頭**。現在是 rAF 每一幀直接讀 `currentTime` 比對後寫回；IFrame
  只能輪詢 `getCurrentTime()`，而 `seekTo()` 要跨 origin 送 postMessage。每一圈都會
  先播到下一句的開頭才被拉回來 —— 而反覆聽同一句正是這個工具存在的理由
- **有些影片根本播不了**：關閉嵌入、年齡限制、地區限制的影片，IFrame 直接拒播
- **字幕代抓不是架個 proxy 就好**：`timedtext` 帶 `credentials:'same-origin'` 能成功
  正是因為它在 YouTube 頁面裡、有 session；後端沒有，而 YouTube 持續在收緊簽章參數
- **快捷鍵會被吃掉**：焦點一進 iframe，`H` / `G` / 空白鍵就收不到
- **沒有帳號脈絡就會有廣告**，插在精聽的循環中間

所以外掛繼續當操作介面，雲端只存資料。

**架構：Supabase（Postgres + Auth + RLS），但不做 LLM proxy。** 金鑰本來就在使用者
自己的瀏覽器裡，`background.js` 直接打 Anthropic 那條路原封不動保留，`callClaude()`
一行都沒改。伺服器只存紀錄、不轉發請求，省掉整套 proxy、伺服器端金鑰加密、
per-user 額度與濫用防護；金鑰永遠不離開裝置。

**也沒有裝 supabase-js。** MV3 禁止遠端程式碼，要用就得 vendoring 一包壓縮檔，而這個
專案至今零依賴、零 build system。Auth 與 PostgREST 都是純 REST，`background.js` 本來
就在用原生 `fetch`。

**同步是 local-first + write-behind。** 讀永遠先讀 `chrome.storage.local`（一格都不能
慢，也不能因為斷網或沒登入就不能用）；寫則本地照寫、另外排進佇列，service worker
有機會就沖出去，失敗留著下次。佇列本身也放 `chrome.storage.local` —— 放記憶體就是
「查了一整部影片的詞，關掉分頁就沒上傳」。

**每張表的衝突策略不一樣，這是硬需求不是風格：**

| 表 | 策略 | 為什麼 |
|---|---|---|
| `usage_events` | `ignore-duplicates` | 重送若變成第二筆，花費**直接翻倍** |
| `ask_messages` | `ignore-duplicates` | 只增不改 |
| `translations` / `gloss_*` | `ignore-duplicates` | 沿用本地 `transPut` 的「已有的優先」 |
| `settings` / `loops` / `ask_sessions` | `merge-duplicates` | 真的要覆蓋 |

所有只增不改的表都以用戶端產生的 `client_id` 當主鍵，配 `on conflict do nothing`，
所以佇列重試永遠安全。

**提問紀錄推在「答完之後」而不是「離開對話時」**：分頁被關、瀏覽器當掉、換影片，
都不會讓剛剛那次問答消失。也因此「清除」只是收拾桌面，不再是刪除。花費掛在
assistant 那一則而不是整場對話 —— 每一輪都整包重送，`in_tok` 隨對話變長而增加，
那正是「愈問愈貴」看得見的地方。

**PostgREST 的批次寫入要求陣列裡每個物件的 key 完全一致**，不一致整批回 400
（`PGRST102`）。一問一答就是欄位數不同的兩列（回答多帶 `model` 與 token、花費），
所以這是必踩的一腳。而症狀會騙人：`ask_sessions` 是單列所以寫得進去，
`ask_messages` 整批被拒、又被佇列當成「資料本身有問題」丟掉 —— 使用者看到的是
歷史清單有那一場、但顯示「沒有留下訊息」，看起來像沒存到，其實是存了又被丟掉。
送出前一律把一批裡出現過的欄位取聯集、缺的補 `null`（`alignRows`）。

這一腳踩下去的真正原因是**測試用的假 PostgREST 沒有實作那條規則**，所以假的過了、
真的失敗。假伺服器只要比真的寬鬆一點，測試就會變成保證錯誤的東西。

**被丟棄的批次會記進 `chrome.storage.local` 的 `lastSyncError` 並顯示在設定頁。**
只寫 console 的話沒人會看到，而「紀錄少了幾筆」看起來像功能根本沒做 ——
那是最難查的一種。

**寫測試的過程逼出三個並行 bug**，全都不會報錯、只會靜靜掉資料，記在這裡免得重犯：

1. 沖佇列時把「過濾後的快照」整包寫回去，會蓋掉往返期間新排進來的項目
   → 佇列的讀改寫全部過一道鎖，且只從**當下**的佇列移除確實處理掉的那些
2. 移除時只認 id，會把「上傳途中又被改過一次」的新版本一起刪掉 → 加 `rev`，比對 `id+rev`
3. 已經有一次沖在飛時直接共用它的結果，等於忽略它拍快照之後才排進來的東西
   → 改成安排一次後續，最多一次

**安全：**

- 登入放在外掛的設定頁（`options.html`），不放 YouTube 頁面。`content.js` 跑在 MAIN
  world，YouTube 上任何頁面腳本都讀得到它碰過的東西
- `bridge.js` 是無差別轉送的，所以 SW 不開放「帶任意查詢字串讀資料庫」的端點，
  只開放 `askHistory` / `askMessages` 兩個具名操作；`authState` 只回登入狀態與 email，
  永遠不回 token
- RLS 是唯一的單點失效，所以有兩層測試：`tools/test_rls.py` 在本機臨時 Postgres 上
  驗 schema 邏輯（含跨帳號讀寫、冒名寫入），`tools/check_supabase.py` 驗**真專案**上
  真的套用了。後者的關鍵是「未登入寫入」—— 讀取檢查在資料庫還空的時候完全沒有
  鑑別力，寫入才驗得出來
- `tools/sync_supabase.py` 會解開 JWT 擋下 `service_role` 金鑰。它繞過所有 RLS，
  在後台就在 anon key 正下方，拿錯就等於把整個資料庫交給任何裝了外掛的人

**沒登入 / 沒接雲端 / 斷網時，所有功能與以前完全一樣，只是不留紀錄。** iOS 的
userscript 沒有 bridge、沒有 `chrome.storage`，整層自動關閉（本來也沒有 LLM 功能）。

**設定方式：**

```sh
# .env 補上（Supabase 後台 → Project Settings → API，要 anon / public 那把）
#   SUPABASE_URL=https://xxxxxxxxxxxx.supabase.co
#   SUPABASE_ANON_KEY=eyJhbGci...
python3 tools/sync_supabase.py     # → extension/data/supabase.json（gitignored）
python3 tools/check_supabase.py    # 驗設定與資料隔離
```

帳號在 Supabase 後台 Authentication → Users → Add user 手建（記得勾 Auto Confirm
User），並關掉註冊 —— 只給自己用時少一個入口比較安全。schema 在 `supabase/schema.sql`，
貼進 SQL Editor 執行即可（冪等，可重跑）。

**還沒做：** 詞義／翻譯／選段／設定的同步（Phase 2）、網頁 dashboard（Phase 3）、
BYOK 與開放註冊（Phase 4，屬 major 版號）。

### AI 提問（2026-08-03）

詞義解決「這個字」、翻譯解決「這句話」，中間那一段沒人管：一個片語、一個梗、
一句聽得懂每個字卻不懂在講什麼的話。YouTube 自己的 Ask 能問，但**不能選字** ——
要問就得先把那幾個字抄出來，而抄的過程比問還累。

面板「AI 提問」鈕（快捷鍵 `H`）沿用選段那套挑字操作：**點兩個字圈出範圍，範圍
直接落進對話框**，剩下的只差按一下建議 prompt。

- **建議 prompt**：圈完就出現「解釋 / 翻譯 / 俚語·背景 / 文法」四顆鈕，點下去
  直接送出。開始問之後就收起來 —— 那時使用者已經在打字，它們只是佔位置
- **依影片背景回答**：送出去的 system 帶影片標題、字幕軌、所選內容，以及**前後
  各 4 句字幕**。少了那段上下文，模型只能給字典義 —— 而字典義正是使用者已經
  有的東西。前後句也讓「代名詞指誰、省略的主詞是什麼」有跡可循
- **可選模型**：Sonnet 5（預設）／ Haiku 4.5（最便宜）／ Opus 5（最強）。詞義與
  翻譯**不受影響**，永遠走 Haiku —— 那是整批、格式固定的工作，貴的模型買不到
  什麼；提問不一樣，答得好不好差很多
- **顯示累計花費**：標題列的「累計 $X」是**全部功能**（詞義／翻譯／提問）從第一天
  起的總額，滑過去看得到今日與呼叫次數。金額在寫入當下就依該次用的模型換算好，
  不是事後從 token 數回推 —— 多模型之後 token 數已經不足以還原花了多少錢
- **視窗可拖曳、可拉大小**，位置與尺寸記在 `localStorage`；換影片會清掉對話
  （換影片＝換背景，舊對話只會讓模型拿上一部片的上下文回答）
- **對話最多留 20 則**：API 是無狀態的，每一輪都整包重送，太長會愈問愈貴

沒有做快取。詞義與翻譯值得快取是因為「同一個字／同一句話」會重複出現，而問題
每次都不一樣，快取命中率趨近於零。

### 選段循環（2026-08-02）

A-B 循環要靠聽力抓時間點，而人抓到的邊界幾乎都切在字中間 —— 精聽時真正想圈的
是「這幾個字」，不是「這兩個秒數」。

面板「循環」列的 **選段**（快捷鍵 `G`）進入挑字模式：字幕側欄的每一個字（包含
`the` / `of` 這類停用詞，因為片段常常正好從它們開始）都變成可點的目標，點**起點**
與**終點**兩個字就圈出一段。兩個字可以跨句，倒著點（先點後面的字）也成立。

- **時間怎麼算**：字幕只有每一句的起訖時間，句內用字元位置線性內插換算成秒
  （與 `splitCueAtSentences` 同一套假設：同一句內語速固定，誤差零點幾秒），
  兩端各留 `SEG_PAD = 0.15s` 的餘裕，免得循環吃掉頭尾的音
- **可存多組**：存起來的片段列在字幕側欄上方，點整列開/關循環、右邊 ✕ 刪除。
  綁 `videoId` 存在 `localStorage`（`echoloop-loops`，最多保留最近 40 部影片），
  記的是時間所以**換字幕軌照樣有效**
- **清單平常收起來**：只留一條 22px 的橫條（`選段 N`，正在循環時顯示該段時間），
  滑鼠移過去才展開；觸控沒有 hover，所以點橫條可以釘住展開、再點收起。
  展開的清單是**覆蓋**在字幕上而不是把字幕往下推 —— 推的話游標底下那一句會位移，
  正要點的字就跑掉了
- **與其他循環互斥**：選段、單句循環、A-B 三者同時只有一個在跑，設其中一個會
  停掉另外兩個。面板的「清除」只停掉正在跑的循環，**不會刪掉存起來的片段**

### 逐句切分規則（2026-08-02）

YouTube 給的字幕事件是按「一行顯示多久」切的（約 1–3 秒），與句子邊界無關；
精聽時要循環的是一句話，所以 `parseJson3` 之後會重新切一次（`mergeIntoSentences`）：

1. **段落內先切**：一句結束在段落中間（`…he left. Then I`）時，在標點處切開，
   時間依字元位置線性內插（同段語速視為固定），邊界前後各留 0.12s 餘裕
2. **合併**：把片段一路併起來，遇到句尾標點或 ≥0.9s 的停頓就結束這一句
3. **太長再切**：超過 12s 或 200 字的段落，從內部**最大停頓**處遞迴切開，
   停頓分數再加上「切點兩邊的字」修正（見下）

第 3 步是為了自動字幕（ASR）—— 它整支影片一個標點都沒有，唯一的句子線索
就是說話者的換氣停頓。句點的判定會避開縮寫（`Mr.` / `U.S.` / `J.`），
否則 "I met Mr. Smith" 會被切成兩句。

#### 沒有停頓可用的時候（2026-08-02）

ASR 的片段是**首尾相接**的 —— `parseJson3` 會把每段的 `end` 收斂到下一段的
`start`，所以整組的停頓全部是 0，「最大停頓」這個線索等於不存在。只剩平衡項的話
就退化成「從正中間切」，而正中間幾乎不會剛好是句子邊界：

```
… making money because when you in the │ SpaceX IPO perspectives it it looked as …
```

所以評分再加兩項，判斷只看切點左右各一個字：

| 條件 | 分數 | 理由 |
|---|---|---|
| 左邊結尾是冠詞／介系詞／助動詞（`the` `in` `to` `be` …） | −0.5 | 話還沒講完，切下去兩邊都是殘句 |
| 右邊開頭是連接詞／疑問詞／轉折詞（`because` `how` `but` …） | +0.25 | 新的子句正好從這裡開始 |

分數與停頓同單位（秒），所以真正的長停頓仍然壓得過這兩項。同一段話改切成
`… a very prosaic matter │ how are your companies going to be …`。

**這不只是好不好看的問題**：殘句會讓翻譯整批錯位，見下方「模型把索引重新編號」。
有時整段話每個候選切點都結束在虛詞上（`… it looked as`），那就只能挑最不差的 ——
挑不出乾淨邊界時至少不會挑到最糟的。

規則由 `node tools/test_sentences.js` 守著（直接從 content.js 取那一段來跑，
不另外複製一份）。

### 整句翻譯（2026-08-02）

側欄每一句有一顆「譯」鈕，**點了才呼叫 API**，譯文顯示在該句下方；再點一次收起。
側欄工具列另有「**全部翻譯**」：一次翻完整部影片，執行中變成「停止」，可中途喊停
（已送出的那一批仍會計費）。

**翻完不會直接攤開**：整片翻完就全部展開的話，字幕欄會變成中英對照的長牆，精聽時
反而看不到原句。翻好的句子只把「譯」鈕淡淡點亮，點下去才顯示該句。

工具列那顆鈕是**一顆按鈕四種狀態**，文字永遠就是「再點一次會發生什麼」：

| 狀態 | 按鈕 | 點下去 |
|---|---|---|
| 還有沒翻的句子 | 全部翻譯 | 翻完剩下的（會計費） |
| 執行中 | 停止 | 中途喊停（已送出的那一批仍計費） |
| 全翻完、沒展開 | **展開譯文** | 一次展開全部（讀快取，不打 API） |
| 全翻完、已展開 | **收起譯文** | 一次全部收起 |

也就是說整片翻完之後，這顆就退化成純顯示的開關 —— 展開／收起都不會再花錢。
還有沒翻的句子時「全部翻譯」優先，主要動作不會被開關擋住。

- 為什麼不預先全翻：一部影片幾百句，全翻的錢沒必要在使用者開口之前就先付掉。
  詞義查詢的邏輯相反（開側欄就整批預跑）—— 每個字很便宜，而且整部片都會用到。
- 翻過的句子存進 `chrome.storage.local` 的 `tr:<影片>|<字幕軌>`，鍵是句子內容的
  雜湊：重看、重新整理、之後回來看，點「譯」都是讀快取，不會再打 API
- 快取的汰換佇列（`trIndex`，上限 60 部）與詞義的 `vidIndex` **分開**：混在一起
  的話翻譯多的人會把詞義擠掉，反之亦然，而它們是分開計費的兩筆錢
- 匯出/匯入詞庫時翻譯一起帶走；匯入以「句」為單位合併，已經有的句子不被覆蓋

快取行為（併入而非覆蓋、兩條汰換佇列、匯入合併）由 `node tools/test_cache.js` 守著 ——
這一層壞掉的症狀是帳單默默變貴，不會報錯。

#### 批次比一句一句便宜多少（2026-08-02 實測）

用 `/v1/messages/count_tokens`（免費）量本專案真正送出的 payload：

| 項目 | tokens | 來源 |
|---|---|---|
| 批次的固定開銷（system prompt + schema） | **938**／每次請求 | 實測 |
| 單句的固定開銷（精簡 prompt + schema） | **836**／每次請求 | 實測 |
| 每個英文字元的 input | 0.30 | 實測 |
| 每個英文字元換算的譯文 output | 0.381 | **由真實譯文回推** |

count_tokens 只算得出 input；output 要真的產生才知道，所以最後一項是拿實際跑出來的
中譯回推的（6 句樣本，0.29–0.51 tok/字元）。它在兩種做法裡一樣，所以準不準只影響總額，
不影響「批次省多少」的結論。

**兩條 prompt**：批次那份有一半的字在講「不准合併、不准重新編號」，只有多行請求用得到；
單句用精簡版，並且連前後各一句一起送當語境（見下方「單句翻譯的上下文」）。

以 claude-haiku-4-5（input $1/MTok、output $5/MTok），拿本專案實測過的那支 51 分鐘
訪談（1028 句、平均 74.4 字元）算：

| 做法 | 請求次數 | 花費 |
|---|---|---|
| 全部翻譯（25 句一批） | 42 | **$0.208** |
| 一句一句點完整部 | 1028 | $1.074 |

**整部翻完約省 81%。** 但真正的問題不是「翻完整部要多少」，而是**點到第幾句才划不來**：

| 單句點的句數 | 花費 | 佔全部翻譯 |
|---|---|---|
| 50 | $0.052 | 25% |
| 100 | $0.105 | 50% |
| **199** | **$0.208** | **100%** ← 打平 |
| 400 | $0.418 | 201% |

**打平點約 199 句**（佔全片 19%）—— 只卡住一兩句就點那一句，預期會需要五分之一以上
就直接按「全部翻譯」。這個數字跟句子長度有關，所以是**當場算的**（`transEconomics()`），
不是寫死的。

另外一句一句點會用掉一次「每日呼叫次數」，1028 句就是 1028 次 —— 預設上限 200 次／日
根本翻不完一部長片；批次只要 42 次。

#### 快划不來的時候會提醒（2026-08-02）

使用者看不到上面那條曲線，只看到面板上「今日 N 次 ≈ $X」，等發現的時候錢已經花掉了。
所以單句翻譯點到**打平點的四成**時，側欄會浮出一條提醒，把三個數字講出來：

```
已單句翻譯 85 句。剩下的 1028 句用「全部翻譯」約 $0.208，
一句一句點約 $1.011 —— 再點 127 句就打平。      [全部翻譯] [知道了]
```

- **四成而不是十成**：走到打平點才說「你剛好白花了一份錢」沒有意義，要在還能省的時候講
- **只講數字，不替使用者決定**：一句一句點有它的道理（只卡住幾句、想省錢），划不划算
  要看他接下來還想點幾句，那件事只有他自己知道
- 每部影片只提醒一次（`hinted` 旗標），按「知道了」就不再出現
- 次數存在 `localStorage` 的 `echoloop-trans-singles`（最近 40 部）而不是記憶體：
  重新整理、隔天回來繼續點都要接續算，不然**真正會踩到的人**（分很多次慢慢點的那種）
  永遠不會觸發
- 剩不到一批（25 句）就不提醒 —— 那時候批次也省不了什麼

#### 單句翻譯的上下文（2026-08-02）

prompt 第 (5) 條要求「依上下文合理判讀」。批次一次送 25 句連續對話，這條成立；
單句原本只送孤零零一行，這條等於空話 —— 代名詞指誰、省略的主詞是什麼、被切在片語
中間的半句接的是什麼，全都無從判斷。

所以單句改成**連前後各一句一起送，但只翻中間那一句**：

```
So this is I guess a message of of optimism and uh excitement about the future.
【翻這行】	137	>> So we'll talk about the abundance in a second but just a very prosaic matter
how are your companies going to be making money because when you in the SpaceX IPO…
```

標記不能用 `>>`：YouTube 的自動字幕本身就用它標換人講話，撞在一起模型會分不清要翻哪行。

代價是每次多約 45 tokens。加上精簡 prompt 省下的，單句請求從 960 降到 903 tokens
（省 6%），**同時拿回了批次本來就有的語境**。

#### 每日呼叫次數上限

`state.glossDailyCap`（預設 200）是**本專案自己設的煞車**，不是 Anthropic 的限制：
用量記在 youtube.com 的 `localStorage`（`echoloop-gloss-usage`，按日期歸零），
每送出一次請求就 +1，達到上限後詞義與翻譯都會停下並顯示「已達今日查詢上限」。
目的是擋住「某個 bug 讓它整夜狂打 API」這種事故，面板上的「今日 N 次 ≈ $X」
就是這個計數器。

詞義與翻譯共用同一個計數器。目前沒有 UI 可以調，要改的話：

```js
// YouTube 頁面的 console
const s = JSON.parse(localStorage.getItem('echoloop-settings'));
s.glossDailyCap = 500;                    // 0–10000
localStorage.setItem('echoloop-settings', JSON.stringify(s));
```

Anthropic 自己的速率限制是另一回事（HTTP 429），由 `glossState.pausedUntil`
依 `retry-after` 暫停處理。

所以：想整部看懂就按「全部翻譯」，只卡住一兩句就點那一句的「譯」。

#### 批次大小為什麼是 25

省錢的效果集中在前面幾句，之後很快就平掉了（每句固定開銷 = 938 ÷ 批次句數）。
以平均 98 字元的句子算：

| 每批句數 | 每句 input | 120 句影片 | 300 句影片 | 比 25 句再省 | 需要的 `max_tokens` |
|---|---|---|---|---|---|
| 1 | 967 tok | $0.139 | $0.346 | −355% | 460 |
| 5 | 217 tok | $0.048 | $0.121 | −59% | 1,100 |
| 15 | 92 tok | $0.033 | $0.084 | −10% | 2,700 |
| **25** | **67 tok** | **$0.030** | **$0.076** | 基準 | 4,300 |
| 60 | 45 tok | $0.028 | $0.070 | +9% | 9,900 |
| 120 | 37 tok | $0.027 | $0.067 | +12% | 19,500 |

（第一列是拿批次 prompt 一句一句送的假想值。真正的單句路徑用的是精簡 prompt，
比這個便宜一些 —— 見上方「單句翻譯的上下文」。）

78% 的省幅在 25 句就拿到了，再往上最多只能多省 12%，而代價是線性成長的：

- **截斷的損失變大**：`max_tokens` 一超過就 JSON 解析失敗，整批的錢白花
  （`MAX_TOKENS = 4500`，正好容得下 25 句所需的 4,300）
- **失敗的爆炸半徑變大**：一次逾時損失的是整批 25 句
- **模型漏句的機率變高**：一次要對齊 60 個索引比對齊 25 個容易出錯（見下方
  「模型漏回索引」）
- **進度感變差**：25 句一批約 12 秒更新一次，60 句要等半分鐘才動一次

**時間幾乎不會因此變快**：省下的只是請求往返（120 句從 8 次變 5 次），真正的耗時
是生成譯文的 output token，總量完全沒變。

要調整就是 content.js 的 `TRANS_CHUNK` 一個常數（超過 26 句要一併放寬
background.js 的 `MAX_TOKENS`）。

順帶一提，**prompt caching 在這裡救不了**：claude-haiku-4-5 的最小可快取前綴是
4096 tokens，我們的 system prompt + schema 只有 938，根本進不了快取。

#### 模型漏回索引（2026-08-02）

送 25 句進去，模型偶爾只回 23 筆 —— 結構化輸出保證回傳的是合法 JSON，但**不保證
筆數**。症狀是「全部翻譯」跑完之後按鈕還能按，再按又翻好幾句。

處理方式：

- 每一批送出後比對「送了哪些 vs 回了哪些」，漏掉的收集起來，**跑完自動補送一輪**
- 補送後仍漏就把數字講出來（`已翻好 N 句，M 句模型沒回應 —— 再按一次可補翻`），
  不無限重試 —— 每一輪都要花錢，要不要再花是使用者的決定
- console 會記錄每批漏了幾句，方便判斷是不是該把 `TRANS_CHUNK` 調小
- prompt 第 (1) 條明講「收到幾行就回幾筆，一個都不能跳過」，從源頭降低漏的機率

修掉的一併還有兩個假象：進度計數器原本用「送出的句數」而不是「真的拿到譯文的
句數」，所以會灌水；結束訊息的「已翻好 N 句」也是同一個數字，等於在說謊。

#### 模型把索引重新編號（2026-08-02）

比漏句更難發現的一種：模型把兩句**併成一句翻**，然後從 0 重新編號 —— 於是第 0 筆
是第 0+1 句的合譯、第 1 筆是第 2 句、第 2 筆是第 3 句……整批從那裡開始，每一句的
譯文都掛到前一句身上。

症狀是使用者看到的「中文排版整個亂掉」：每一句底下的譯文其實是**下一句**的意思。
它不會報錯，`items` 是合法 JSON、筆數也只少一筆（會被當成漏句補送），錯的譯文照樣
**寫進快取** —— 重新整理、明天再看都還是錯的。

觸發點通常是上游的切句：某一句被切在片語中間（`… when you in the`），模型看到沒講完
的半句，就自作主張把它跟下一句併起來。所以切句那邊的修正是第一道防線。

第二道防線是讓錯位變成**可偵測**的。原本送 `0…24`，回來的編號直接當陣列索引用，
而連號的編號**分辨不出「照抄」與「重新編號」**——兩者長得一模一樣。現在改送不連號的
亂數編號（100–999 取樣），回來用 Map 對照：

- 重新編號的輸出立刻對不上送出的清單，那幾筆被丟掉、計入「模型沒回應」，
  由既有的補送機制重來一次 —— 錯的譯文進不了畫面，也進不了快取
- console 會講明白發生了什麼（`編號不在送出的清單裡…照收會讓譯文整排錯位`）
- prompt 第 (2) 條同步改成「索引是不連號的亂數，請原封不動抄回來，不要自己重新編號」，
  並明講「某一行看起來只有半句時就照那半句翻」

代價是零：編號本來就要送，換成亂數不多花任何 token。

> 舊版本已經存進快取的錯位譯文**不會自動清掉**（快取的鍵是句子內容的雜湊，不是
> 索引，所以看不出哪幾筆是錯的）。切句規則這次有動到的句子，文字變了就等於換了鍵，
> 會自然重翻；沒動到的那些用側欄的「清除譯文」自己清，見下一節。

#### 清除譯文（2026-08-02）

側欄工具列最右邊有一顆「**清除譯文**」，只清**這一部影片這一條字幕軌**的譯文快取。

需要它的理由是快取認不出「錯的譯文」—— 鍵是句子內容的雜湊，模型曾經錯位、或某幾句
翻得不好，沒辦法只挑那幾句重來，只能整部清掉重翻。

這是整個外掛裡唯一會讓使用者**重付一次錢**的操作，所以三層防呆：

1. **沒東西可清就是灰的**，按下去才說「沒有快取」是白跑一趟
2. 點下去先跳確認框，把**影片標題、字幕軌、要清掉幾句**攤開來對照 —— 使用者可能
   同時開了好幾個分頁，光說「確定要清除嗎」等於沒問
3. 確認鈕寫的是「清除這 N 句」而不是「確定」，而且**焦點預設落在「取消」**上，
   順手一個 Enter 不會把東西刪掉；Esc 與點背景都等於取消

範圍刻意收到最窄：不碰其他影片、不碰詞庫（那是分開計費的另一筆錢）。鍵會一併從
LRU 佇列移除，否則佇列裡會留一個指向空白的名字，白佔 60 部的額度。

清除的行為由 `node tools/test_cache.js` 守著。

### 安裝測試

1. Chrome 打開 `chrome://extensions`，開啟「開發人員模式」
2. 「載入未封裝項目」→ 選 `echoloop/extension/` 資料夾
3. 打開任一 YouTube 影片頁，右下角會出現 EchoLoop 面板

改完程式碼按「重新載入」後**不必重新整理 YouTube 分頁**：service worker 會把
`bridge.js` 重新注入已開的分頁（見下方「詞義查詢的橋接」），詞義與翻譯自己會接回來。
面板本身是 `content.js`（MAIN world）畫的，那份沒被重載殺掉，但**它也不會更新** ——
要看到 UI 或字幕邏輯的改動，還是得重新整理分頁。

若查詢仍顯示「此環境不支援查詢」，括號裡的 code 就是原因：

| code | 意思 | 處理 |
|---|---|---|
| `notransport` | 沒人接 —— `bridge.js` 根本沒載入 | 確認網址是 `www.youtube.com`（`m.` 與少了 `www` 的都不在 `matches` 裡）；iOS userscript 屬正常，那邊只用本地詞表 |
| `bridge` | bridge 在，但 `chrome.runtime` 已失效 | 自動重新注入沒成功，重新整理分頁 |
| `storage` | service worker 活著，是它那側出錯 | 看 `chrome://extensions` 卡片上的 Errors |
| `reconnect` | 橋接剛重新接上、請求被中止 | 再試一次即可 |

### 鍵盤快捷鍵（輸入框聚焦時不觸發）

| 鍵 | 功能 |
|---|---|
| `←` / `→` | 快退 / 快進（自訂秒數，覆蓋 YouTube 原生 5s） |
| `Z` / `X` | 快退 / 快進（同上，備用鍵） |
| `Q` / `W` | 跳轉秒數 −0.5s / +0.5s（0.5–30s） |
| `S` / `D` | 減速 / 加速 0.1x（加 Shift 為 0.5x） |
| `R` | 速度恢復 1.0x |
| `G` | 選段：在字幕上點兩個單字圈出循環片段（再按一次取消） |
| `H` | AI 提問：開提問視窗並進入挑字（點兩個單字圈出要問的內容） |
| `A` | 設 A 點 |
| `B` | 設 B 點並開始循環 |
| `E` | 清除循環（存起來的片段不受影響） |
| `U` | 開關逐句字幕側欄 |

### 面板操作

- 點**工具列的 EchoLoop 圖示**＝**整體**顯示/隱藏（連收合後的圓鈕一起收掉）
- 面板右上角的 **👁‍🗨 眼睛加斜線**鈕＝**收合**：面板縮成一顆 **EL 圓鈕**，就停在那顆眼睛鈕原本的位置；點圓鈕展開回面板
- 按住面板標題列可**拖曳**到任意位置，位置會記住
- **圓鈕自己也能拖**。面板與圓鈕是同一個東西的兩種樣子，**位置永遠是同一個點**（那顆眼睛鈕的中心）：
  搬面板 → 收起來的圓鈕出現在新位置；搬圓鈕 → 展開的面板也出現在新位置
- 兩個狀態各自獨立記住：收合中再按工具列圖示，是把圓鈕也藏起來；再按一次圓鈕回來

### 字幕視窗（v0.13.0 起可拖曳）

- 預設貼齊畫面右側、滿版高度；拖**左緣**可調寬度（240–900px，右邊是釘死的，往左拖＝變寬）
- 按住「EchoLoop 字幕」標題列**拖走**，就變成可自由擺放的浮動視窗（拖出去時高度縮成 70vh，才不會超出畫面）
- 浮動時改用**右下角那顆角**同時拉寬高
- 位置與尺寸都會記住，貼齊與浮動兩種狀態各記各的
- **雙擊標題列**回到貼齊右側的原樣（寬度沿用你調過的）

### 點字幕就複製（v0.19.0）

非選段狀態下，點字幕側欄的一句話，除了原本的跳播之外還會**順手複製**：

| 點的位置 | 複製的內容 |
|---|---|
| 某個**單字** | 那個字（原本的大小寫） |
| 句子的**空白處**（秒數欄、秒數下方、句尾右邊的留白） | 整句原文 |
| 展開的**譯文那一列** | 譯文 |

- **跳播照舊**。點句跳播是這個清單本來的用途，複製是疊上去的，不是拿來換掉它的；
  複製了什麼由 toast 告訴你
- 自己拉了一段文字反白時**不動剪貼簿** —— 那時候你要的是自己選的範圍，不是整句
- 詞義查詢關掉時也能點字複製：那一列會在點下去的當下才切詞（切詞本來就是惰性的，
  一開始就把上千句切成 span 會生出好幾萬個節點）

### 停用/啟用（v0.4.0）

- 面板標題列的 **⏻** 鈕停用整個外掛：速度還原 1x（YouTube 原生速度選單恢復可用）、快捷鍵不再攔截（`←`/`→` 還給 YouTube）、循環清除、面板/側欄移除
- 重新啟用：桌面點**工具列圖示**；手機點右下角**灰色浮球**
- 停用狀態與其他設定都會記住（`localStorage`），重新整理、換影片都維持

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
- **詞義查詢的橋接**：`content.js` 在 MAIN world 拿不到 `chrome.*`，所以查詢一律走
  `content.js` →（`postMessage`）→ `bridge.js`（ISOLATED world）→ service worker。
  API key 只存在 service worker 那一側，YouTube 頁面自己的 JS 讀不到。
  重載擴充功能會讓分頁裡的 `bridge.js` 變成孤兒（`chrome.runtime` 失效），以前只能
  重新整理分頁；現在 `onInstalled` / `onStartup` 會對所有 YouTube 分頁重新注入
  `bridge.js`，新的一份上線後廣播 ready，`content.js` 收到就把探測結論作廢重測。
  同一頁上兩份 bridge 並存時，靠 `window.__echoloopBridgeGen` 世代編號讓孤兒閉嘴，
  免得它搶著回一個失敗把新的蓋掉。這條路徑由 `node tools/test_bridge.js` 守著。
  自動重新注入需要 `*://www.youtube.com/*` 的 host permission（`activeTab` 只在
  使用者點圖示那一下才有效，沒有點擊手勢就注入不了）
- SPA 導航：監聽 `yt-navigate-finish` 重新初始化，切影片後字幕軌會重抓
- 設定（速度、跳轉秒數、側欄開關、面板位置/顯示/收合、圓鈕位置、字幕欄寬度與浮動視窗位置尺寸）存 youtube.com 的 `localStorage`，跨影片保留
- 限制：速度由 EchoLoop 接管後，YouTube 原生速度選單會被覆寫；全螢幕時面板/側欄不可見（MVP 先不處理）；Shorts 頁不啟用

## 手機端最終路線：iOS App（WKWebView 殼，2026-07-30）

userscript 路線實測放棄：Userscripts app 的目錄設定、iCloud 同步、通用連結劫持到 YouTube app 等安裝摩擦太多（詳見下方「userscript 路線」一節的踩坑紀錄，程式碼與打包腳本保留）。改為**自建 iOS app**：

- **架構：WKWebView 專屬瀏覽器殼**（`ios/`）——app 直接載 m.youtube.com，登入一次 Google 帳號後 cookie 保留，訂閱/播放清單就是本人帳號的真實 YouTube；用 `WKUserScript` 注入 `dist/echoloop.user.js`（單一程式碼源不變：改功能只改 `extension/`，重跑打包腳本再 build）
- 不用 YouTube Data API（拿不到觀看紀錄/稍後觀看，還要 OAuth 審核）、不自抽串流（ToS + 對抗成本）——全原生方案再次否決
- 簽名：先用免費 Apple ID（7 天過期需接 Mac 重裝），好用再升級 $99/年
- 已知風險：Google 可能擋內嵌 WebView 登入（`disallowed_useragent`），已用 Safari UA 偽裝繞過；若仍被擋，備援是先在 app 內走一次「用網頁登入」流程或改 `ASWebAuthenticationSession` 取 cookie

### iOS App 開發流程

```bash
python3 tools/build_userscript.py   # 更新注入腳本（並同步版本號：單一來源是 content.js 的 ECHOLOOP_VERSION）
cd ios && xcodegen                  # 產生 EchoLoop.xcodeproj（project.yml 是唯一真相，Team/scheme/icon 都在裡面）
open EchoLoop.xcodeproj             # Xcode：接 iPhone → Run
```

App icon 由 `tools/make_app_icon.py` 產生（需 Pillow，venv 安裝），輸出到 `ios/EchoLoop/Assets.xcassets/`；要換設計改腳本重跑即可。

iPhone 第一次裝要在 設定 → 一般 → VPN 與裝置管理 信任開發者憑證；免費簽名每 7 天重裝一次。

## userscript 路線（已放棄，紀錄保留，2026-07-30）

### 路線決策

- **採用：userscript**。`tools/build_userscript.py` 把 `extension/content.js` + `content.css` 打包成 `dist/echoloop.user.js`，用 App Store 免費的 **Userscripts** app 裝進 iOS Safari。免 Xcode、免上架、更新只要換檔案。
- 不採用 Safari Web Extension（Xcode 打包）：需 Mac + Xcode，個人側載還有免費帳號 7 天過期或 $99/年的負擔。
- 不採用原生 app：WebView/IFrame API 版就是已否決的方案 B（速度檔位、字幕代抓都不滿足）；NewPipe 式自抽串流功能雖全，但維護成本高（YouTube 對抗）、違反 ToS、iOS 側載難，維持「過度工程」的原判斷。

### 單一程式碼源

content.js 只有一份，內部以 `IS_MOBILE_YT`（`location.hostname === 'm.youtube.com'`）分歧：

- **可直接沿用**（2026-07-30 已驗證：手機版 watch 頁的 player root 也是 `#movie_player`、載同一支 player JS、HTML 內嵌 `ytInitialPlayerResponse` 含 `captionTracks`）：`getVideo()`、`getPlayerResponse()`、變速/快進退/A-B 循環、字幕雙路線（含網路攔截）
- **手機版適配**：
  - 進度條 A/B 標記：選擇器候選清單依序嘗試（`.ytp-progress-bar` → `.progress-bar-line` → `[class*="ProgressBarLine"]` → `.progress-bar`），都找不到就退化為只在面板顯示 A/B 時間
  - SPA 導航：手機版沒有 `yt-navigate-finish`（已驗證 HTML 無此事件），改 hook `history.pushState/replaceState` + `popstate`，URL 變了才觸發
  - SPA 切影片時 `<video>` 會被重用，初始化前先等 player response 的 videoId 跟上 URL（最多 8 秒），避免抓到上一部的字幕軌
  - 觸控 UI：面板變成底部固定大按鈕列（tap target ≥ 44px、輸入框 16px 防 iOS 自動縮放）；字幕側欄變成疊在面板上方的 bottom sheet（40vh）；面板隱藏時右下角有浮球（EL）重新叫出；停用拖曳，鍵盤快捷鍵無鍵盤自然不觸發

### iPhone 安裝

注意：Userscripts app（v1.5.0+）**不會自動建立 iCloud 資料夾**，預設用「我的 iPhone 上」的本機資料夾；要跨裝置同步得自己建 iCloud 資料夾並在 app 裡指定（2026-07-30 踩過：在 iCloud 裡找不到資料夾就是這個原因）。

1. `python3 tools/build_userscript.py` 產出 `dist/echoloop.user.js`
2. Mac：在 iCloud Drive 根目錄建 `Userscripts` 資料夾，把 `dist/echoloop.user.js` 複製進去（路徑 `~/Library/Mobile Documents/com~apple~CloudDocs/Userscripts/`）
3. iPhone 從 App Store 安裝 **Userscripts**（免費、開源）
4. 打開 Userscripts app → 「Set Userscripts Directory / 變更目錄」→ 檔案選擇器裡選 iCloud Drive 的 `Userscripts` 資料夾
5. 設定 → Safari → 延伸功能（iOS 18 為 設定 → App → Safari → 延伸功能）→ 啟用 Userscripts，網站權限對 youtube.com 選「允許」
6. iPhone 檔案 app 裡對 `echoloop.user.js` 長按 → 「保留下載項目」，避免 iCloud 自動釋出檔案（iOS 18 / macOS 15 的已知坑）
7. Safari 開任一 YouTube 影片頁（m.youtube.com），底部應出現 EchoLoop 面板；沒出現就點網址列 aA（或拼圖圖示）→ Userscripts 看腳本有沒有被偵測到

**坑：點 YouTube 連結會被劫到 YouTube app**（iOS 通用連結，2026-07-30 踩過）：

- 一次性修正：**長按**任一 YouTube 連結 → 選「打開」（非「在 YouTube 中打開」），iOS 會記住此網域改用 Safari
- 日常入口：Safari 網址列手動輸入 `m.youtube.com`（手動輸入不觸發通用連結），再「加入主畫面」當固定入口；站內點影片是 SPA 導航，不會跳 app
- 想恢復 app 行為：開網頁後點頂部「在 App 中打開」橫幅

### 實機驗證 checklist（待跑）

- [ ] Userscripts 有注入且在頁面 JS 環境（Safari 桌面接 iPhone 檢查 `window.__echoloop` 存在）
- [ ] **playbackRate 實際範圍**：iOS WebKit 對極端值（0.1x、>2x）可能鉗制或靜音——最大未知數，實測後把真實可用範圍記回這裡
- [ ] A-B 循環精度、逐句字幕抓取（POT token 攔截路線在手機上是否同樣有效）
- [ ] 觸控面板可用性（單手、直式）、字幕 bottom sheet 捲動
- [ ] 切換影片（SPA 導航）後功能仍正常
- [ ] 進度條 A/B 標記是否有找到可用的容器（沒有也不影響核心功能）

備援：若 Userscripts 拿不到頁面 JS 環境，退回 Safari「切換為桌面版網站」讓 DOM 與桌面一致；再不行才評估 Xcode 打包路線。

## 版本與分支規範（2026-07-31）

### 原則

`main` 永遠是可以直接安裝來用的狀態。任何開發中的東西都不進 main。

### 分支

超過一兩行的改動就開分支，命名 `feat/…`、`fix/…`、`chore/…`。
單純的錯字、README 補字可以直接在 main 上做。

**分支上絕對不動版本號。** 這是最容易搞錯的一點：

- tag 需要一個永久的落點，而功能分支合併完就會被刪掉
- 兩個分支各自改版本號，合併時一定衝突
- 分支的職責是「做出改變」，發布是另一件事

所以分支只做功能與修正，版本號一律在 main 上動。

### 發布

合併回 main 之後，在 main 上執行：

```sh
python3 tools/release.py minor      # 或 patch / major / 直接給 0.7.0
python3 tools/release.py minor -n   # 先預覽
```

腳本會檢查「在 main、工作區乾淨、版本遞增、tag 未重複」，然後改
`ECHOLOOP_VERSION`、跑 build 同步 manifest 與 dist、commit 並打上 `vX.Y.Z` tag。

不必每合併一個分支就發一版。可以連續合併幾個分支，累積到一個有意義的段落
再發布一次。

### 版號怎麼選

| 類型 | 什麼時候 | 例子 |
|---|---|---|
| `patch` | 修 bug、prompt 微調，使用者不需要改變任何習慣 | 注音輸入法快捷鍵失效 |
| `minor` | 新功能，或使用者看得到的行為改變 | 逐句字幕懸停查詞義 |
| `major` | 破壞性改變，使用者必須重新設定才能用 | 設定格式不相容、金鑰來源改變 |

⚠️ Chrome 要求 manifest 的版本號**必須遞增**，否則使用者端不會更新。
`release.py` 會擋掉沒有遞增的情況。

### 一次完整的流程

```sh
git checkout -b feat/whatever
# ...改東西，過程中不要碰 ECHOLOOP_VERSION...
git checkout main
git merge --no-ff feat/whatever
git branch -d feat/whatever
python3 tools/release.py minor
```

## 目錄結構（WAT 框架）

```
.tmp/           # 暫存與中間檔案（可隨時重新產生）
extension/      # Chrome MV3 外掛（content.js 也是 userscript 的單一程式碼源）
dist/           # 打包產物（echoloop.user.js，由 tools/build_userscript.py 產生）
supabase/       # 雲端資料模型（schema.sql，貼進 Supabase 的 SQL Editor 執行）
tools/          # 確定性執行的腳本
workflows/      # 定義做什麼、怎麼做的 Markdown SOP
```

`extension/` 底下由 `.env` 產生、不進版控的兩個檔案：

```
data/dev-key.json     # Anthropic 金鑰（tools/sync_key.py）
data/supabase.json    # Supabase URL 與 anon key（tools/sync_supabase.py）
```
