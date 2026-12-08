# 在另一台 Mac 上開發 EchoLoop

**給誰看：** 剛在新機器上 `git clone` 完這個 repo 的我自己，以及那台機器上的 Claude。

**為什麼需要這份文件：** `git clone` 拿到的是程式碼，但跑得起來的開發環境還缺三類
東西 —— 機密檔案（沒進版控，而且不可能進）、產物（可以重新產生，但不會自己產生）、
以及本機工具鏈。少了哪一個的症狀都不是「報錯說缺檔案」，而是某個功能靜靜地不動。

---

## 給那台機器上的 Claude

你現在在一台只有 `git clone` 的機器上。動手之前先確認環境是否齊備：

```sh
python3 tools/doctor.py
```

這支腳本會把下面「缺什麼」整張表檢查一遍，並印出每一項的修法。**它不會自己動手，
也不會碰 .env** —— 機密只能由本人搬過來。

接著照 `README.md` 做事（那份是這個專案的記憶檔，2000 多行，記著每個決策的理由與
踩過的坑），`CLAUDE.md` 是「一做錯就出事」的幾條規則。這份文件只管「環境怎麼生出來」，
不重複它們。

有幾件事在這台機器上**不要做**，等問過我：

- 跑 `tools/check_supabase.py`、`tools/check_key.py` —— 會打到真的 Supabase 專案與
  Anthropic API，要花錢／留紀錄
- 跑 `tools/release.py` —— 兩台機器各自發版會做出對不上的 tag，見下方「兩台機器一起開發」
- 自己生一把金鑰或改 `.env` 的內容 —— `.env` 是金鑰的唯一真相，只有我能動

---

## 缺什麼

| 缺的東西 | 怎麼來 | 缺了會怎樣 |
|---|---|---|
| `.env` | **只能手動從舊機器搬**（範本在 `.env.example`） | 下面三份產物都生不出來 |
| `extension/data/dev-key.json` | `python3 tools/sync_key.py` | 詞義／翻譯／AI 提問要你自己在設定頁貼金鑰 |
| `ios/EchoLoop/dev-key.json` | 同上（同一支腳本一起產） | iOS app 裡要手動輸入金鑰 |
| `extension/data/supabase.json` | `python3 tools/sync_supabase.py` | 雲端那層整個自動關閉，功能照用但不留紀錄 |
| `dist/echoloop.user.js` | `python3 tools/build_userscript.py` | iOS app 沒有可注入的腳本 |
| `ios/EchoLoop.xcodeproj` | `cd ios && xcodegen` | 開不了 Xcode 專案 |
| `~/.claude/CLAUDE.md` | 手動從舊機器複製 | 那台機器的 Claude 不知道我的語言偏好與 commit 規範 |
| Claude 的 memory 檔 | 不搬（見下方「Claude 的設定不在 repo 裡」） | 會重新累積，不影響開發 |

`.tmp/`、`__pycache__/` 這些不用管，用到時自己會生。

---

## 一次性設定

### 1. 工具鏈

```sh
python3 -V    # 3.9+ 就夠。tools/ 底下只用標準庫，沒有 requirements.txt、沒有 venv
node -v       # 跑 tools/test_*.js 那批純邏輯測試用
```

選用的，缺了只是對應的事做不了：

```sh
brew install xcodegen         # iOS：產生 EchoLoop.xcodeproj
brew install postgresql@16    # tools/test_rls.py 用的本機臨時 Postgres（沒裝會自己跳過）
# Xcode（App Store）           # iOS：build 與接實機
# Pillow                      # 只有 tools/make_app_icon.py 要，幾乎不會動到
```

### 2. 搬 `.env` 過來

這是整件事唯一沒辦法自動化的一步。三個變數：`ANTHROPIC_API_KEY`、`SUPABASE_URL`、
`SUPABASE_ANON_KEY`，格式見 `.env.example`。

搬的方式：**AirDrop、密碼管理器，或同網段 `scp`**。不要走 email、不要丟雲端硬碟、
不要貼到任何聊天視窗 —— 金鑰一旦進了那些地方就撤不回來，只能重新簽發。

從舊機器：

```sh
scp ~/ClaudeProject/echoloop/.env <新機器>:~/ClaudeProject/echoloop/.env
```

重新取得也可以（舊的不用停用，兩台共用同一把沒問題）：

- `ANTHROPIC_API_KEY`：https://console.anthropic.com → API keys
- `SUPABASE_URL` / `SUPABASE_ANON_KEY`：Supabase 後台 → Project Settings → API，
  要 **anon / public** 那把

### 3. 產生產物

```sh
python3 tools/sync_key.py           # → extension/data/dev-key.json、ios/EchoLoop/dev-key.json
python3 tools/sync_supabase.py      # → extension/data/supabase.json
python3 tools/build_userscript.py   # → dist/echoloop.user.js（並同步 manifest 版本號）
```

三支都是冪等的，重跑沒有副作用。**改完 `.env` 後要重跑前兩支**，然後到
`chrome://extensions` 按重新載入。

### 4. 裝擴充功能

1. Chrome 打開 `chrome://extensions`，開啟「開發人員模式」
2. 「載入未封裝項目」→ 選 `echoloop/extension/` 資料夾
3. 打開任一 YouTube 影片頁，右下角出現 EchoLoop 面板就成了

面板標題列會顯示版本號，跟 `extension/content.js` 的 `ECHOLOOP_VERSION` 對一下，
確認載到的是這份原始碼而不是舊的。

### 5. 驗一遍

純邏輯測試，不花錢、不打網路，可以隨便跑：

```sh
for f in tools/test_*.js; do case "$f" in *parity*) continue;; esac; echo "== $f"; node "$f" || break; done
python3 tools/test_keys.py          # 金鑰把關：service_role 不能流進瀏覽器
python3 tools/test_pack.py          # 打包的三道防線（用假金鑰）
python3 tools/test_rls.py           # 需要本機 Postgres，沒裝會自己跳過
```

`test_parity.js` / `test_parity.py` 刻意不在這一批：它們要吃一份字幕 cues JSON
（`python3 tools/test_parity.py <cues.json>`），不給參數就直接報用法。那種檔案在
`.tmp/` 底下、屬於可丟棄的中間檔，新 clone 沒有，要驗的時候自己先抓一支影片的字幕。

**不要在設定階段跑** `tools/check_supabase.py`、`tools/check_key.py` —— 它們會打到
真的 Supabase 專案與 Anthropic API。要驗雲端有沒有接上，先問我。

### 6. iOS（只有要動手機版才需要）

```sh
python3 tools/build_userscript.py   # 先更新注入腳本
cd ios && xcodegen                  # 產生 EchoLoop.xcodeproj（project.yml 是唯一真相）
open EchoLoop.xcodeproj             # Xcode：接 iPhone → Run
```

兩個坑：

- `ios/EchoLoop/dev-key.json` **第一次產生之後要重跑一次 `xcodegen`**。xcodegen 是在
  產生專案的當下列舉目錄的，之前不存在的檔案不會被收進去。
- Xcode 的 signing team 在 `ios/project.yml` 裡。新機器用的是同一個 Apple ID 就不用動；
  換 ID 要改那份，不要在 Xcode 介面裡改（會被下次 `xcodegen` 蓋掉）。

免費簽名每 7 天過期，要接 Mac 重裝；iPhone 第一次裝要在 設定 → 一般 →
VPN 與裝置管理 信任開發者憑證。

### 7. git

```sh
git config user.name  "Sam.Chen"
git config user.email "<跟舊機器一樣那個>"
gh auth login          # remote 是 https，要能 push 就得先認證
```

兩台機器的 `user.email` 要一致，否則 GitHub 上會看成兩個不同的作者。

---

## 兩台機器一起開發

同一個 repo 兩台機器輪流動，會出事的地方只有一個：**版本號與 tag**。

`tools/release.py` 只檢查本機的狀態（在 main、工作區乾淨、版本遞增、tag 未重複），
它**看不到 origin 上有什麼**。所以如果 A 機發了 v0.64.0 並推上去，B 機沒有 fetch
就再發一次，B 機會做出一個同名但內容不同的 tag，推不上去，而且本機歷史已經分岔。

規則：

1. **開工前先 `git pull --tags`**，收工後 `git push --follow-tags`。`release.py` 不會
   自己 push，tag 要靠 `--follow-tags` 才會一起上去。
2. **發版前一定 `git fetch --tags`**，確認 `git tag --sort=-v:refname | head -1` 跟
   `git ls-remote --tags origin | tail -1` 對得上。
3. **同一個版本只在一台機器上發。** 哪一台都可以，但不要兩台同時進行。
4. 分支上絕對不動版本號（這條跟單機時一樣，理由見 README「版本與分支規範」）。

沒推上去的 commit 在另一台機器上是不存在的。這件事在單機時無所謂，兩台時會變成
「我明明改過」卻找不到 —— 所以**收工就推**，哪怕只是一個 WIP 分支。

---

## Claude 的設定不在 repo 裡

那台機器的 Claude 看得到這個 repo 的 `CLAUDE.md`、`AGENTS.md` 與 `README.md`，但下面
這些是在 repo 外面的，clone 不會帶過去：

- **`~/.claude/CLAUDE.md`** —— 我的全域偏好：回覆語言、英文練習的規則、commit 訊息
  要中文且按主題拆開。這份要搬，不然那台機器的 Claude 會用英文回我、會把所有改動塞成
  一個大 commit。**刻意不複製進 repo**：同一條規則有兩份，兩邊都會進 context，之後
  改了一份就開始互相矛盾。

  ```sh
  scp ~/.claude/CLAUDE.md <新機器>:~/.claude/CLAUDE.md
  ```

- **`~/ClaudeProject/CLAUDE.md`** —— 上一層的 WAT 框架說明。目前第一行寫著停用，
  要搬也可以，但不搬不影響。

- **memory 檔**（`~/.claude/projects/<專案>/memory/`）—— 不搬。那是一台機器上累積的
  對話脈絡，新機器重新累積就好，重要的決策本來就該在 `README.md` 裡。

---

## 常見狀況

| 症狀 | 原因 | 修法 |
|---|---|---|
| 詞義查詢顯示「此環境不支援查詢（notransport）」 | `bridge.js` 沒載入 | 確認網址是 `www.youtube.com`（`m.` 與少了 `www` 的都不在 `matches` 裡）；其餘 code 的意思見 README「安裝測試」那張表 |
| 面板版本號跟 `content.js` 不一致 | Chrome 載的是舊的 | `chrome://extensions` 重新載入，**再重新整理 YouTube 分頁**（面板是 `content.js` 畫的，重載 SW 不會更新它） |
| 改了 `.env` 但功能還是說沒金鑰 | 產物沒重跑 | `sync_key.py` / `sync_supabase.py` 再跑一次，然後重新載入擴充功能 |
| `sync_supabase.py` 拒絕我的金鑰 | 貼到 service_role 了 | 回後台拿 anon / public 那把。這個檢查不要繞過 —— service_role 繞過所有 RLS |
| `xcodegen` 產的專案裡沒有 `dev-key.json` | 先 xcodegen 才生的金鑰 | 重跑一次 `xcodegen` |
| `release.py` 說 tag 已存在 | 另一台機器發過同一版 | `git pull --tags`，重新選版號 |
| `test_rls.py` 直接跳過 | PATH 上沒有 `initdb` / `psql` | `brew install postgresql@16`，或就讓它跳過（它是額外保險） |
