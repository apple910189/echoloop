#!/usr/bin/env python3
"""檢查這台機器的 EchoLoop 開發環境齊不齊。

    python3 tools/doctor.py

存在的理由：`git clone` 拿到的是程式碼，但跑得起來的環境還缺機密檔案（沒進版控）、
產物（可以重新產生，但不會自己產生）、以及本機工具鏈。少了哪一個的症狀都不是
「報錯說缺檔案」，而是某個功能靜靜地不動 —— 詞義查詢說「此環境不支援」、雲端紀錄
一筆都不留、iOS app 裡面是空白頁。一個一個試出來很慢，所以把整張清單寫成腳本。

**這支腳本只看、不動手**，也不碰 `.env` 的內容（只看有哪幾個變數、值是不是還留著
範本的 placeholder，不讀也不印實際的值）。要修什麼，它會把命令印出來給你自己跑。

搭配 `docs/setup-new-machine.md` 看：那份講為什麼，這份講現在缺什麼。

回傳碼：必要項目都齊 → 0；缺任何必要項目 → 1。選用項目缺了不影響回傳碼。
"""

import os
import pathlib
import re
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).parent.parent

OK, WARN, BAD = "✅", "⚠️ ", "❌"

_missing_required = False


def say(mark, label, detail="", fix=""):
    print(f"{mark} {label}" + (f" —— {detail}" if detail else ""))
    if fix:
        for line in fix.splitlines():
            print(f"      {line}")


def need(label, present, detail="", fix=""):
    """必要項目：缺了就讓回傳碼變 1。"""
    global _missing_required
    if present:
        say(OK, label, detail)
    else:
        _missing_required = True
        say(BAD, label, detail, fix)
    return present


def want(label, present, detail="", fix=""):
    """選用項目：缺了只是對應的事做不了。"""
    say(OK if present else WARN, label, detail, "" if present else fix)
    return present


def sh(*args):
    """跑一個命令拿 stdout，失敗就回 None。不碰網路的命令才放進來。"""
    try:
        r = subprocess.run(args, cwd=ROOT, capture_output=True, text=True)
    except FileNotFoundError:
        return None
    return r.stdout.strip() if r.returncode == 0 else None


def env_vars():
    """回 .env 裡每個變數是不是填了真東西。只看鍵名與「是否還是 placeholder」，
    不回傳也不印實際的值 —— 這支腳本沒有理由讓金鑰出現在終端機的 scrollback 裡。"""
    path = ROOT / ".env"
    if not path.exists():
        return None
    state = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r"^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$", line)
        if not m:
            continue
        name, val = m.group(1), m.group(2).strip().strip("\"'")
        # .env.example 的 placeholder：sk-ant-...、https://xxxx.supabase.co、eyJhbGci...
        placeholder = (not val) or val.endswith("...") or "xxxx" in val
        state[name] = not placeholder
    return state


def section(title):
    print(f"\n── {title} " + "─" * max(0, 56 - len(title)))


def main():
    print("EchoLoop 開發環境檢查（只看，不動手）")

    section("工具鏈")
    need("python3", sys.version_info >= (3, 9),
         f"{sys.version_info.major}.{sys.version_info.minor}",
         "需要 3.9 以上。tools/ 只用標準庫，沒有 requirements.txt、沒有 venv")
    node = shutil.which("node")
    need("node", bool(node), sh("node", "-v") or "",
         "跑 tools/test_*.js 那批純邏輯測試要用\n"
         "brew install node")
    want("xcodegen", bool(shutil.which("xcodegen")), "",
         "只有要動 iOS 才需要\nbrew install xcodegen")
    want("Xcode", bool(shutil.which("xcodebuild")), "",
         "只有要動 iOS 才需要（App Store 安裝）")
    want("Postgres（initdb / psql）",
         bool(shutil.which("initdb") and shutil.which("psql")), "",
         "tools/test_rls.py 要用；沒裝它會自己跳過\nbrew install postgresql@16")
    try:
        import PIL  # noqa: F401
        want("Pillow", True)
    except ImportError:
        want("Pillow", False, "",
             "只有 tools/make_app_icon.py 要，幾乎不會動到\nuv pip install Pillow")

    section("機密：.env（唯一真相，只能手動搬）")
    ev = env_vars()
    if ev is None:
        need(".env", False, "不存在",
             "只能從舊機器手動搬過來，格式見 .env.example：\n"
             "  scp 舊機器:~/ClaudeProject/echoloop/.env .env\n"
             "走 AirDrop 或密碼管理器也可以。不要走 email 或雲端硬碟。")
    else:
        need(".env", True, f"{len(ev)} 個變數")
        need("ANTHROPIC_API_KEY", ev.get("ANTHROPIC_API_KEY", False),
             "" if ev.get("ANTHROPIC_API_KEY") else "缺或還是 placeholder",
             "詞義查詢／整句翻譯／AI 提問要用\n"
             "https://console.anthropic.com → API keys")
        for k in ("SUPABASE_URL", "SUPABASE_ANON_KEY"):
            want(k, ev.get(k, False),
                 "" if ev.get(k) else "缺或還是 placeholder",
                 "雲端紀錄與同步要用，沒填的話那一層自動關閉\n"
                 "Supabase 後台 → Project Settings → API（要 anon / public 那把）")

    section("產物（從 .env 產生，可隨時重跑）")
    need("extension/data/dev-key.json",
         (ROOT / "extension/data/dev-key.json").exists(), "",
         "python3 tools/sync_key.py")
    want("ios/EchoLoop/dev-key.json",
         (ROOT / "ios/EchoLoop/dev-key.json").exists(),
         "", "同一支腳本一起產：python3 tools/sync_key.py\n"
             "⚠️ 第一次產生後要重跑一次 xcodegen，否則專案收不到這個檔")
    want("extension/data/supabase.json",
         (ROOT / "extension/data/supabase.json").exists(),
         "", "python3 tools/sync_supabase.py")
    want("dist/echoloop.user.js",
         (ROOT / "dist/echoloop.user.js").exists(),
         "", "iOS 注入腳本：python3 tools/build_userscript.py")
    want("ios/EchoLoop.xcodeproj",
         (ROOT / "ios/EchoLoop.xcodeproj").exists(),
         "", "cd ios && xcodegen")

    section("版本號一致性")
    content = (ROOT / "extension/content.js").read_text(encoding="utf-8")
    m = re.search(r"ECHOLOOP_VERSION\s*=\s*'([^']+)'", content)
    src_ver = m.group(1) if m else None
    mani = (ROOT / "extension/manifest.json").read_text(encoding="utf-8")
    m2 = re.search(r'"version"\s*:\s*"([^"]+)"', mani)
    mani_ver = m2.group(1) if m2 else None
    need("content.js ECHOLOOP_VERSION", bool(src_ver), src_ver or "讀不到")
    need("manifest.json 跟得上", src_ver == mani_ver,
         f"content.js {src_ver} / manifest {mani_ver}",
         "manifest 是產物，不一致代表沒重跑 build：\n"
         "python3 tools/build_userscript.py")

    section("git")
    branch = sh("git", "rev-parse", "--abbrev-ref", "HEAD")
    dirty = sh("git", "status", "--porcelain")
    say(OK, "分支", f"{branch}（工作區{'乾淨' if dirty == '' else '有未提交的改動'}）")
    need("git user.name", bool(sh("git", "config", "user.name")),
         sh("git", "config", "user.name") or "",
         'git config user.name "Sam.Chen"')
    need("git user.email", bool(sh("git", "config", "user.email")),
         sh("git", "config", "user.email") or "",
         "git config user.email <跟舊機器一樣那個>\n"
         "兩台不一致的話 GitHub 上會看成兩個作者")
    want("能 push（gh 已認證）", sh("gh", "auth", "status") is not None,
         "", "remote 是 https，要 push 得先認證：gh auth login")
    print("      ⚠️  兩台機器輪流開發：開工先 git pull --tags，收工 git push --follow-tags")
    print("          發版前一定先 git fetch --tags —— release.py 看不到 origin 上的 tag")

    section("Claude 的設定（在 repo 外面，clone 不會帶）")
    want("~/.claude/CLAUDE.md",
         (pathlib.Path(os.path.expanduser("~")) / ".claude/CLAUDE.md").exists(),
         "", "我的全域偏好（回覆語言、commit 規範）。沒有的話這台機器的 Claude\n"
             "會用英文回我、會把所有改動塞成一個大 commit：\n"
             "  scp 舊機器:~/.claude/CLAUDE.md ~/.claude/CLAUDE.md")

    print()
    if _missing_required:
        print("有必要項目還沒齊，照上面的 ❌ 修。細節看 docs/setup-new-machine.md。")
        return 1
    print("必要項目都齊了。⚠️ 的是選用，缺了只是對應的事做不了。")
    print("驗一遍（純邏輯、不花錢）：")
    print('  for f in tools/test_*.js; do case "$f" in *parity*) continue;; esac;'
          ' node "$f" || break; done')
    print("  python3 tools/test_keys.py && python3 tools/test_pack.py")
    print("（test_parity.* 要吃一份 cues.json，不在這一批）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
