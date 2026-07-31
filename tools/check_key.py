#!/usr/bin/env python3
"""驗證 ANTHROPIC_API_KEY 是否有效。不花錢、不需要裝任何套件。

    python3 tools/check_key.py

用 count_tokens 端點（免費）測試驗證。金鑰來源依序：
    1. .env 的 ANTHROPIC_API_KEY
    2. 環境變數 ANTHROPIC_API_KEY

用途：把「金鑰本身有問題」和「擴充功能程式有問題」分開。
擴充功能顯示驗證失敗時，先跑這支確認金鑰是好的。
"""

import json
import pathlib
import sys
import urllib.error
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from sync_key import read_env_key  # noqa: E402

URL = "https://api.anthropic.com/v1/messages/count_tokens"
MODEL = "claude-haiku-4-5"


def main():
    import os
    key = read_env_key(pathlib.Path(__file__).parent.parent / ".env") \
        or os.environ.get("ANTHROPIC_API_KEY")

    if not key:
        sys.exit("找不到金鑰。請在 .env 加上 ANTHROPIC_API_KEY=sk-ant-... "
                 "或設定同名環境變數。")

    print(f".env 金鑰：長度 {len(key)}，開頭 {key[:12]}…，結尾 …{key[-4:]}")
    if not key.startswith("sk-ant-"):
        print("⚠️  格式可疑：Anthropic 金鑰應以 sk-ant- 開頭。")
        print("   （OAuth token 是 sk-ant-oat…，那個不能當 x-api-key 用）")
    if key != key.strip():
        print("⚠️  金鑰頭尾有空白字元，很可能是複製貼上時帶進來的。")

    # 擴充功能讀的是 dev-key.json，不是 .env。兩者不同步是很常見的困惑來源。
    devkey = pathlib.Path(__file__).parent.parent / "extension" / "data" / "dev-key.json"
    if not devkey.exists():
        print("⚠️  extension/data/dev-key.json 不存在 —— 擴充功能拿不到金鑰。")
        print("   請執行： python3 tools/sync_key.py")
    else:
        try:
            dk = (json.loads(devkey.read_text(encoding="utf-8")).get("key") or "").strip()
        except Exception:
            dk = ""
        if dk != key:
            print("⚠️  dev-key.json 與 .env 不一致 —— 擴充功能用的是舊金鑰。")
            print(f"   dev-key.json: 長度 {len(dk)}，開頭 {dk[:12]}…" if dk
                  else "   dev-key.json: 空的")
            print("   請重跑： python3 tools/sync_key.py，再重新載入擴充功能")
        else:
            print("✓ dev-key.json 與 .env 一致（擴充功能用的是同一把）")

    print(f"\n測試中（{MODEL}，免費端點）…\n")

    body = json.dumps({
        "model": MODEL,
        "messages": [{"role": "user", "content": "hi"}],
    }).encode()

    req = urllib.request.Request(URL, data=body, method="POST", headers={
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
    })

    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            data = json.loads(res.read())
        print(f"✅ 金鑰有效。（回報 input_tokens = {data.get('input_tokens')}）")
        print("\n金鑰沒問題，那擴充功能那邊的驗證失敗就是程式問題，請回報給我。")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "ignore")
        try:
            msg = json.loads(detail)["error"]["message"]
        except Exception:
            msg = detail[:400]
        print(f"❌ HTTP {e.code}：{msg}\n")
        if e.code == 401:
            print("→ 金鑰無效或已撤銷。到 console.anthropic.com 重新產生一把。")
        elif e.code == 403:
            print("→ 金鑰本身可用，但沒有權限，或帳戶餘額不足。")
            print("  請確認 console.anthropic.com 的 Billing 有可用額度。")
        elif e.code == 429:
            print("→ 金鑰有效，只是被速率限制擋下。")
        sys.exit(1)
    except urllib.error.URLError as e:
        sys.exit(f"❌ 連線失敗：{e.reason}")


if __name__ == "__main__":
    main()
