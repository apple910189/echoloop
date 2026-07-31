#!/usr/bin/env python3
"""把 .env 裡的 ANTHROPIC_API_KEY 同步給擴充功能。

    python3 tools/sync_key.py

瀏覽器擴充功能沒有檔案系統存取權，執行期讀不到 .env。所以這支腳本把金鑰寫成
extension/data/dev-key.json，讓 background.js 在 chrome.storage.local 沒有金鑰時
當備援讀取。.env 仍是唯一真相（符合 CLAUDE.md 的規範），dev-key.json 只是產物。

⚠️ dev-key.json 已列入 .gitignore，但它會被打包進擴充功能目錄。
   這適合本機自用；要分發給別人的話請改用面板上的「API Key」按鈕
   （那條路徑金鑰只會進 chrome.storage.local，不會落地成檔案）。

改完 .env 後要重跑這支，並在 chrome://extensions 重新載入擴充功能。
"""

import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).parent.parent
ENV = ROOT / ".env"
OUT = ROOT / "extension" / "data" / "dev-key.json"


def read_env_key(path):
    if not path.exists():
        return None
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r"^(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*(.*)$", line)
        if m:
            val = m.group(1).strip()
            # 去掉包住的引號
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                val = val[1:-1]
            return val.strip()
    return None


def main():
    if "--clear" in sys.argv:
        if OUT.exists():
            OUT.unlink()
            print(f"已刪除 {OUT}")
        else:
            print("本來就不存在。")
        return

    key = read_env_key(ENV)
    if not key:
        sys.exit(
            f"在 {ENV} 找不到 ANTHROPIC_API_KEY。\n"
            "請在 .env 加上一行：\n"
            "    ANTHROPIC_API_KEY=sk-ant-...")

    if not key.startswith("sk-ant-"):
        print(f"⚠️  金鑰不是以 sk-ant- 開頭（實際開頭：{key[:8]}…）")
        print("    Anthropic 的 API 金鑰格式應為 sk-ant-...。確定沒貼錯嗎？")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"key": key}), encoding="utf-8")

    print(f"已寫入 {OUT}")
    print(f"  金鑰長度 {len(key)}，開頭 {key[:12]}…，結尾 …{key[-4:]}")
    print("\n接著到 chrome://extensions 重新載入 EchoLoop，再重整 YouTube 分頁。")


if __name__ == "__main__":
    main()
