# echoloop

YouTube 英語精聽用的瀏覽器外掛（Chrome MV3）+ iPhone userscript + Supabase 後端。

**`README.md` 就是這個專案的記憶檔。** 909 行，記著每個功能的決策理由、被否決的
方案、以及踩過的坑（例如三個「不報錯只默默掉資料」的並行 bug、假 PostgREST 比真
的寬鬆導致測試變成保證錯誤的東西）。動手前先讀相關章節，不要在這裡重複它。

這份檔案只放 README 裡不好找、但一做錯就會出事的幾件事。

## 版本號的唯一真相在 content.js

`extension/content.js` 的 `ECHOLOOP_VERSION` 是唯一真相。`extension/manifest.json`
和 `dist/` 都是 `build_userscript.py` **產生**的 —— 手改 manifest.json 會在下次
build 被蓋掉，而且會讓兩邊版本不一致。

發版一律用腳本，而且只能在 `main` 上：

```sh
python3 tools/release.py minor      # patch / minor / major，-n 只預覽
```

## 測試分三類，代價差很多

- **純邏輯，隨便跑**：`node tools/test_sentences.js`、`test_ask.js`、`test_cache.js`
  等 JS 測試，以及 `tools/test_parity.py`
- **需要本機臨時 Postgres**：`tools/test_rls.py`
- **會打到真的 Supabase 專案**：`tools/check_supabase.py`、`check_key.py`。跑之前
  先問。

`check_supabase.py` 的關鍵檢查是「未登入寫入」—— 讀取檢查在資料庫還空的時候完全
沒有鑑別力。不要把它簡化成只讀。

## 沒有 Python venv

`tools/` 底下的腳本是各自獨立跑的，沒有 `requirements.txt` 也沒有 `.venv`。
直接 `python3 tools/xxx.py`。

## 機密檔案

`.env`、`extension/data/dev-key.json`、`ios/EchoLoop/dev-key.json`、
`extension/data/supabase.json` 都 gitignore。兩份 `dev-key.json` 是 `sync_key.py` 從 `.env` 產生的
同一把金鑰，分別打包進擴充功能與 iOS app。

`sync_supabase.py` 會解開 JWT 主動擋下 `service_role` 金鑰 —— 那把金鑰繞過所有
RLS，不要想辦法把那道檢查關掉。

## 新機器：先確認環境齊不齊

這個 repo 在兩台 Mac 上輪流開發。`git clone` 只帶程式碼，機密檔案（`.env`）與產物
（兩份 `dev-key.json`、`supabase.json`、`dist/`、`EchoLoop.xcodeproj`）都不在裡面，
少了的症狀是功能靜靜不動、不是報錯。所以在一台沒動過的機器上動手前先跑：

```sh
python3 tools/doctor.py     # 只看、不動手，缺什麼就印修法
```

完整說明（含 `.env` 怎麼搬、兩台機器的 tag 怎麼不打架）在
`docs/setup-new-machine.md`。
