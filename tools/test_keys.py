#!/usr/bin/env python3
"""驗證金鑰把關：service_role 永遠不能流進瀏覽器。

    python3 tools/test_keys.py

anon key 與 service_role key 在 Supabase 後台是上下相鄰的兩個欄位、長得幾乎
一樣，而後者**繞過所有 RLS**。它一旦被 sync_supabase.py 寫進外掛、或被
dashboard.py 送進網頁，就等於把整個資料庫交給任何拿得到那個檔案的人。

這種錯不能靠「複製時看清楚」來防，所以 check_key 會實際解開 JWT 檢查 role。
兩個工具共用同一道把關，這支測試守的就是那一道。
"""

import base64
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from sync_supabase import check_key, jwt_role, read_env  # noqa: E402

failed = 0


def check(name, cond, extra=""):
    global failed
    if cond:
        print(f"  ✓ {name}")
        return
    failed += 1
    print(f"  ✗ {name}" + (f"：{extra}" if extra else ""))


def jwt(role):
    def enc(d):
        return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
    return (enc({"alg": "HS256", "typ": "JWT"}) + "."
            + enc({"iss": "supabase", "role": role, "exp": 2000000000}) + ".sig")


print("\n該放行的")
check("anon JWT", check_key(jwt("anon")) is None)
check("新格式 sb_publishable_", check_key("sb_publishable_abc123") is None)

print("\n該擋下的（這幾把都會繞過 RLS 或根本不是 Supabase 的金鑰）")
for label, key, want in [
    ("service_role JWT", jwt("service_role"), "service_role"),
    ("新格式 sb_secret_", "sb_secret_abc123", "secret key"),
    ("Anthropic 金鑰貼錯欄", "sk-ant-api03-xxxx", "不是 Supabase"),
    ("三段式亂碼", "a.b.c", "不是 Supabase"),
    ("空字串", "", "不是 Supabase"),
    ("role 是 authenticated", jwt("authenticated"), "authenticated"),
]:
    err = check_key(key)
    check(label, err is not None and want in err, f"回傳 {err!r}")

print("\njwt_role 不會因為壞資料而拋例外")
for bad in ["", "x", "a.b", "a.b.c.d", "not.a.jwt", "!!!.###.???"]:
    try:
        jwt_role(bad)
        ok = True
    except Exception as e:
        ok = False
    check(f"{bad!r}", ok)

print("\n實際產出的設定檔（如果存在）")
conf = pathlib.Path(__file__).parent.parent / "extension" / "data" / "supabase.json"
if not conf.exists():
    print("  – 還沒跑 tools/sync_supabase.py，跳過")
else:
    key = (json.loads(conf.read_text(encoding="utf-8")).get("anonKey") or "").strip()
    check("supabase.json 裡放的不是 service_role", check_key(key) is None,
          str(check_key(key)))
    env_key = (read_env(pathlib.Path(__file__).parent.parent / ".env",
                        "SUPABASE_ANON_KEY") or "").strip()
    if env_key:
        check("與 .env 一致（外掛用的不是舊的那一把）", env_key == key)

print()
if failed:
    print(f"✗ {failed} 項失敗")
    sys.exit(1)
print("✓ 全部通過")
