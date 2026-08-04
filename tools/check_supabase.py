#!/usr/bin/env python3
"""驗證 Supabase 專案設定好了、而且資料是關起來的。不需要裝任何套件。

    python3 tools/check_supabase.py

tools/test_rls.py 在本機的臨時 Postgres 上驗 schema.sql 的邏輯；這支驗的是
**你那個真的專案**。兩者測的不是同一件事：本機測「這份 SQL 寫對了嗎」，
這支測「這份 SQL 真的套上去了嗎、套的是不是這一版」。schema 沒貼、貼到一半
失敗、貼到另一個專案，本機測試一律照樣全過。

用途和 check_key.py 一樣：把「設定有問題」跟「程式有問題」分開。之後外掛
同步不上去時，先跑這支確認雲端那頭是好的。

檢查項目：
    1. supabase.json 存在、且與 .env 一致（外掛讀的是產物，不是 .env）
    2. 金鑰不是 service_role（sync_supabase.py 擋過一次，這裡擋產物）
    3. REST 端點通、金鑰被接受
    4. schema.sql 的八張表都在
    5. 未登入讀不到東西
    6. 未登入寫不進去 ← 最重要的一項，見下方說明
    7. Auth 設定（順便報告 Phase 1 需要知道的：email 登入開了沒）
"""

import json
import pathlib
import sys
import urllib.error
import urllib.request
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from sync_supabase import check_key, read_env  # noqa: E402

ROOT = pathlib.Path(__file__).parent.parent
ENV = ROOT / ".env"
CONF = ROOT / "extension" / "data" / "supabase.json"

TABLES = ["ask_sessions", "ask_messages", "usage_events", "gloss_global",
          "gloss_video", "translations", "ask_answers", "loops", "settings"]

failures = []


def ok(label, detail=""):
    print(f"  ✓ {label}" + (f"：{detail}" if detail else ""))


def bad(label, detail=""):
    print(f"  ✗ {label}" + (f"：{detail}" if detail else ""))
    failures.append(label)


def req(url, key, method="GET", body=None, extra=None):
    """回傳 (status, body_text)。HTTP 錯誤不拋例外 —— 這裡「被拒絕」常常
    正是我們要的結果（例如未登入寫入被擋），拋例外反而難寫。"""
    headers = {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
    }
    if body is not None:
        headers["Content-Type"] = "application/json"
    if extra:
        headers.update(extra)
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(r, timeout=30) as res:
            return res.status, res.read().decode("utf-8", "ignore")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "ignore")
    except urllib.error.URLError as e:
        sys.exit(f"❌ 連線失敗：{e.reason}\n   確認 SUPABASE_URL 沒打錯、專案沒被暫停。")


def main():
    # ---- 1. 產物存在且與 .env 一致 ----
    print("設定檔")
    if not CONF.exists():
        sys.exit(f"✗ 找不到 {CONF}\n  請先執行： python3 tools/sync_supabase.py")
    try:
        conf = json.loads(CONF.read_text(encoding="utf-8"))
    except Exception as e:
        sys.exit(f"✗ {CONF} 不是合法的 JSON：{e}")

    url = (conf.get("url") or "").rstrip("/")
    key = (conf.get("anonKey") or "").strip()
    if not url or not key:
        sys.exit(f"✗ {CONF} 缺 url 或 anonKey，請重跑 tools/sync_supabase.py")

    ok("supabase.json 存在", url)

    env_url = (read_env(ENV, "SUPABASE_URL") or "").rstrip("/")
    env_key = (read_env(ENV, "SUPABASE_ANON_KEY") or "").strip()
    if env_url and env_key and (env_url != url or env_key != key):
        # 跟 check_key.py 一樣的陷阱：改了 .env 卻忘了重跑同步，
        # 於是外掛用的是舊的那一組，而你在看新的那一組除錯。
        bad("supabase.json 與 .env 不一致", "外掛用的是舊設定，請重跑 tools/sync_supabase.py")
    else:
        ok("與 .env 一致")

    # ---- 2. 產物裡的金鑰不是 service_role ----
    err = check_key(key)
    if err:
        bad("金鑰種類", err.splitlines()[0])
    else:
        ok("是 anon 金鑰", f"長度 {len(key)}，開頭 {key[:12]}…")

    # ---- 3 & 4. 八張表都在，而且未登入讀不到 ----
    #
    # 本來是打 /rest/v1/ 拿 OpenAPI 一次列出所有表，但 Supabase 現在把那個端點
    # 鎖成只有 service_role 能讀（anon 會收到 "Only the `service_role` API key
    # can be used for this endpoint"）。改成一張一張探，其實更直接：
    #
    #   200 + []    表在，而且未登入讀不到東西  ← 想要的結果
    #   200 + rows  表在，但資料露出來了
    #   404 (42P01) 表不存在 —— schema 沒貼或貼到一半
    #   401         金鑰不被接受
    #
    # 「表不存在」和「表是空的」因此分得開，這是空資料庫上唯一分得開的做法。
    print("\n八張表都在，而且未登入讀不到")
    missing, leaked = [], []
    for t in TABLES:
        status, text = req(f"{url}/rest/v1/{t}?select=*&limit=1", key)
        if status == 401 or status == 403:
            bad("金鑰被拒絕", f"讀 {t} 收到 HTTP {status}：{text[:200]}")
            print("\n→ anon 金鑰貼錯，或 URL 指到了別的專案。")
            return 1
        if status == 404:
            missing.append(t)
            continue
        if status != 200:
            bad(f"讀 {t}", f"HTTP {status}：{text[:150]}")
            continue
        try:
            rows = json.loads(text)
        except Exception:
            rows = []
        if rows:
            leaked.append(t)

    if missing:
        bad("schema 的表", f"少了 {'、'.join(missing)}")
        print("\n→ schema.sql 沒貼、貼到一半失敗、或貼到了另一個專案。")
        print("  Supabase 後台 → SQL Editor → 貼上 supabase/schema.sql 整份 → Run。")
    else:
        ok("八張表都在")

    if leaked:
        bad("未登入讀取", f"竟然讀得到 {'、'.join(leaked)} 的資料")
    else:
        ok("未登入讀不到任何資料")

    # ---- 6. 未登入寫不進去 ----
    #
    # 這一項才是真的證據。上面那項在資料庫還空的時候完全沒有鑑別力 ——
    # RLS 開著會回 []，RLS 關著也會回 []，因為本來就沒有東西。
    # 寫入不一樣：RLS 開著會被擋（401/403），關著會成功。空資料庫也驗得出來。
    #
    # 對你的正式專案動手寫是刻意的，而且預期結果是「寫不進去」——
    # 真的寫進去了就代表 RLS 是壞的，那正是這支腳本存在的理由。
    # 萬一真的寫進去了，下面會把它刪掉並大聲報告。
    probe_id = str(uuid.uuid4())
    status, text = req(f"{url}/rest/v1/usage_events", key, method="POST", body={
        "client_id": probe_id,
        "user_id": str(uuid.uuid4()),
        "feature": "ask",
        "model": "check_supabase.py 的探針，看到這一列代表 RLS 沒開",
        "cost_usd": 0,
    }, extra={"Prefer": "return=minimal"})

    if status in (401, 403):
        ok("未登入寫不進去", f"HTTP {status}，被 RLS 擋下")
    elif status in (200, 201, 204):
        bad("未登入寫入", "竟然寫成功了 —— RLS 沒有生效")
        print("\n  ⚠️  任何拿到 anon key 的人都能寫進你的資料庫。anon key 會被打包進")
        print("      外掛，所以這等於完全沒有保護。")
        print("      請確認 supabase/schema.sql 的最後一段（alter table … enable row")
        print("      level security 與 create policy）真的執行到了。")
        d, _ = req(f"{url}/rest/v1/usage_events?client_id=eq.{probe_id}", key, method="DELETE")
        print(f"      （探針列已嘗試刪除，HTTP {d}）")
    else:
        bad("未登入寫入", f"預期被擋，但收到 HTTP {status}：{text[:200]}")

    # ---- 7. Auth 設定 ----
    print("\nAuth（Phase 1 會用到）")
    status, text = req(f"{url}/auth/v1/settings", key)
    if status != 200:
        bad("Auth 端點", f"HTTP {status}")
    else:
        try:
            s = json.loads(text)
        except Exception:
            s = {}
        ok("Auth 端點可連")
        # disable_signup=True 的話，得先在後台手動建一個使用者，
        # 不然 Phase 1 的登入畫面會卡在「註冊不了也登入不了」。
        if s.get("disable_signup"):
            print("    ⓘ 這個專案關閉了註冊。你自己那個帳號要在後台")
            print("      （Authentication → Users → Add user）手動建。")
        else:
            print("    ⓘ 註冊是開的。只給自己用的話，之後建議到後台關掉。")
        if s.get("mailer_autoconfirm") is False:
            print("    ⓘ 註冊需要收信確認。自用的話在後台把 Confirm email 關掉最省事。")

    print()
    if failures:
        print(f"❌ {len(failures)} 項失敗：" + "、".join(failures))
        return 1
    print("✅ Supabase 專案設定正確，資料是關起來的。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
