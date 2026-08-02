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

### 鍵盤快捷鍵（輸入框聚焦時不觸發）

| 鍵 | 功能 |
|---|---|
| `←` / `→` | 快退 / 快進（自訂秒數，覆蓋 YouTube 原生 5s） |
| `Z` / `X` | 快退 / 快進（同上，備用鍵） |
| `Q` / `W` | 跳轉秒數 −0.5s / +0.5s（0.5–30s） |
| `S` / `D` | 減速 / 加速 0.1x（加 Shift 為 0.5x） |
| `R` | 速度恢復 1.0x |
| `A` | 設 A 點 |
| `B` | 設 B 點並開始循環 |
| `E` | 清除循環 |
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
tools/          # 確定性執行的腳本
workflows/      # 定義做什麼、怎麼做的 Markdown SOP
```
