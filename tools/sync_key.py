#!/usr/bin/env python3
"""把 .env 裡的 ANTHROPIC_API_KEY 同步給擴充功能與 iOS app。

    python3 tools/sync_key.py

兩邊在執行期都讀不到 .env（擴充功能沒有檔案系統存取權，iOS app 拿不到 Mac 上的
檔案），所以這支腳本把金鑰寫成兩份產物：

    extension/data/dev-key.json   background.js 讀
    ios/EchoLoop/dev-key.json     app 打包進去，第一順位讀

.env 仍是唯一真相（符合 CLAUDE.md 的規範），這兩份都只是產物。iOS 那份的存在是
為了不必把金鑰手動打進手機 —— 打字輸入的那條路徑還在（app 裡的金鑰畫面，存 
Keychain），只是當成沒有 .env 可用時的備援。

⚠️ 兩份都在 .gitignore 裡，但它們會被打包進擴充功能目錄與 .app。
   這適合本機自用；要分發給別人的話請把 ios/EchoLoop/dev-key.json 刪掉，
   讓使用者自己在 app 裡輸入（那條路徑金鑰只進 Keychain，不落地成檔案）。

改完 .env 後要重跑這支。擴充功能到 chrome://extensions 重新載入；iOS 要重新
build。**第一次產生 ios/EchoLoop/dev-key.json 之後要重跑一次 xcodegen** ——
xcodegen 是在產生專案的當下列舉目錄的，之前不存在的檔案不會被收進去。
"""

import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).parent.parent
ENV = ROOT / ".env"
OUT = ROOT / "extension" / "data" / "dev-key.json"
IOS_OUT = ROOT / "ios" / "EchoLoop" / "dev-key.json"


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
        gone = False
        for path in (OUT, IOS_OUT):
            if path.exists():
                path.unlink()
                print(f"已刪除 {path}")
                gone = True
        if not gone:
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

    payload = json.dumps({"key": key})
    first_ios = not IOS_OUT.exists()
    for path in (OUT, IOS_OUT):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(payload, encoding="utf-8")
        print(f"已寫入 {path}")

    print(f"  金鑰長度 {len(key)}，開頭 {key[:12]}…，結尾 …{key[-4:]}")
    print("\n桌面：到 chrome://extensions 重新載入 EchoLoop，再重整 YouTube 分頁。")
    if first_ios:
        print("手機：這是第一次產生 iOS 那份，要重跑 `cd ios && xcodegen` 才會被收進專案，")
        print("      然後在 Xcode 重新 build。")
    else:
        print("手機：在 Xcode 重新 build 即可。")


if __name__ == "__main__":
    main()
