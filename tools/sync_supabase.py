#!/usr/bin/env python3
"""把 .env 裡的 Supabase 連線資訊同步給擴充功能。

    python3 tools/sync_supabase.py

擴充功能執行期讀不到 .env，所以這支腳本把 URL 與 anon key 寫成
extension/data/supabase.json 給 background.js 讀。.env 仍是唯一真相
（符合 CLAUDE.md 的規範），supabase.json 只是產物 —— 跟 sync_key.py 同一套做法。

.env 需要兩行：

    SUPABASE_URL=https://xxxxxxxxxxxx.supabase.co
    SUPABASE_ANON_KEY=eyJhbGci...        # 或新格式的 sb_publishable_...

⚠️  這支腳本會擋下 service_role 金鑰。anon key 是設計來放在用戶端的
   （RLS 才是防線），service_role key 則**繞過所有 RLS** —— 它一旦進了
   擴充功能，等於把整個資料庫交給任何裝了外掛的人。兩把金鑰長得很像，
   在 Supabase 後台是上下相鄰的兩個欄位，複製時很容易拿錯，所以這裡實際
   解開 JWT 檢查 role，而不是靠使用者自己看清楚。

改完 .env 後要重跑這支，並在 chrome://extensions 重新載入擴充功能。
"""

import base64
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).parent.parent
ENV = ROOT / ".env"
OUT = ROOT / "extension" / "data" / "supabase.json"


def read_env(path, name):
    """讀 .env 裡某一個變數。sync_key.py 有一份寫死 ANTHROPIC_API_KEY 的版本；
    這裡不去動它（它好好的），只是這支需要讀兩個變數，就寫成可帶參數的。"""
    if not path.exists():
        return None
    pattern = re.compile(rf"^(?:export\s+)?{re.escape(name)}\s*=\s*(.*)$")
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = pattern.match(line)
        if m:
            val = m.group(1).strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                val = val[1:-1]
            return val.strip()
    return None


def jwt_role(token):
    """從 JWT 的 payload 取出 role，取不到就回 None。

    不驗簽章 —— 這裡不是在做認證，只是要看清楚使用者貼了哪一把金鑰，
    而 payload 是明文 base64，看得到就夠了。
    """
    parts = token.split(".")
    if len(parts) != 3:
        return None
    try:
        payload = parts[1]
        payload += "=" * (-len(payload) % 4)          # base64url 常常沒有 padding
        data = json.loads(base64.urlsafe_b64decode(payload))
    except Exception:
        return None
    return data.get("role")


def check_key(key):
    """回傳錯誤訊息，沒問題就回 None。"""
    # 新格式（2025 之後）：sb_publishable_… / sb_secret_…
    if key.startswith("sb_secret_"):
        return ("這是 secret key（sb_secret_…），它繞過所有 RLS。\n"
                "    請改用 publishable key（sb_publishable_…）。")
    if key.startswith("sb_publishable_"):
        return None

    role = jwt_role(key)
    if role == "service_role":
        return ("這是 service_role 金鑰，它繞過所有 RLS。\n"
                "    Supabase 後台 → Project Settings → API，請複製上面那把 anon / public。")
    if role == "anon":
        return None
    if role is None:
        return ("看起來不是 Supabase 的金鑰（不是 JWT，也不是 sb_publishable_…）。\n"
                "    Supabase 後台 → Project Settings → API → anon / public。")
    return f"金鑰的 role 是 {role!r}，預期是 anon。"


def main():
    if "--clear" in sys.argv:
        if OUT.exists():
            OUT.unlink()
            print(f"已刪除 {OUT}")
        else:
            print("本來就不存在。")
        return

    url = read_env(ENV, "SUPABASE_URL")
    key = read_env(ENV, "SUPABASE_ANON_KEY")

    missing = [n for n, v in (("SUPABASE_URL", url), ("SUPABASE_ANON_KEY", key)) if not v]
    if missing:
        sys.exit(
            f"在 {ENV} 找不到 {'、'.join(missing)}。\n"
            "請在 .env 補上：\n"
            "    SUPABASE_URL=https://xxxxxxxxxxxx.supabase.co\n"
            "    SUPABASE_ANON_KEY=eyJhbGci...\n"
            "（Supabase 後台 → Project Settings → API）")

    url = url.rstrip("/")
    if not re.match(r"^https://[a-z0-9-]+\.supabase\.(co|in)$", url):
        print(f"⚠️  SUPABASE_URL 看起來不太對：{url}")
        print("    預期長得像 https://xxxxxxxxxxxx.supabase.co（不要帶路徑）。")

    err = check_key(key)
    if err:
        sys.exit(f"✗ SUPABASE_ANON_KEY 有問題：{err}")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"url": url, "anonKey": key}), encoding="utf-8")

    print(f"已寫入 {OUT}")
    print(f"  URL {url}")
    print(f"  anon key 長度 {len(key)}，開頭 {key[:12]}…，結尾 …{key[-4:]}")
    print("\n接著到 chrome://extensions 重新載入 EchoLoop，再重整 YouTube 分頁。")


if __name__ == "__main__":
    main()
