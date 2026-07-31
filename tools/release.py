#!/usr/bin/env python3
"""發布一個版本。只能在 main 上執行。

    python3 tools/release.py minor       # 0.4.1 → 0.5.0
    python3 tools/release.py patch       # 0.4.1 → 0.4.2
    python3 tools/release.py major       # 0.4.1 → 1.0.0
    python3 tools/release.py 0.7.0       # 指定版本
    python3 tools/release.py minor -n    # 只預覽，不改東西

做的事（依序）：
  1. 檢查在 main、工作區乾淨
  2. 改 content.js 的 ECHOLOOP_VERSION（版本號的唯一真相）
  3. 跑 build_userscript.py 同步 manifest.json 與 dist/
  4. commit + 建立 vX.Y.Z tag

為什麼發布動作放在 main 而不是功能分支：
tag 需要一個永久的落點，功能分支合併後就會被刪除；而且多個分支各自改版本號
一定會在合併時衝突。分支只做功能與修正，版本號一律在 main 上動。
"""

import argparse
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).parent.parent
CONTENT = ROOT / "extension" / "content.js"
VERSION_RE = re.compile(r"(const ECHOLOOP_VERSION = ')([\d.]+)(')")


def sh(*args, check=True):
    return subprocess.run(args, cwd=ROOT, capture_output=True, text=True,
                          check=check).stdout.strip()


def current_version():
    m = VERSION_RE.search(CONTENT.read_text(encoding="utf-8"))
    if not m:
        sys.exit("在 content.js 找不到 ECHOLOOP_VERSION")
    return m.group(2)


def bump(version, kind):
    if re.fullmatch(r"\d+\.\d+\.\d+", kind):
        return kind
    major, minor, patch = (int(x) for x in version.split("."))
    if kind == "major":
        return f"{major + 1}.0.0"
    if kind == "minor":
        return f"{major}.{minor + 1}.0"
    if kind == "patch":
        return f"{major}.{minor}.{patch + 1}"
    sys.exit(f"認不得的版本指定：{kind}")


def preflight(new_version, dry_run):
    problems = []

    branch = sh("git", "rev-parse", "--abbrev-ref", "HEAD")
    if branch != "main":
        problems.append(f"目前在 {branch}，發布只能在 main 上做")

    if sh("git", "status", "--porcelain"):
        problems.append("工作區有未提交的變更，請先處理乾淨")

    if sh("git", "tag", "-l", f"v{new_version}"):
        problems.append(f"tag v{new_version} 已存在")

    cur = current_version()
    cur_t = tuple(int(x) for x in cur.split("."))
    new_t = tuple(int(x) for x in new_version.split("."))
    if new_t <= cur_t:
        # Chrome 要求版本號必須遞增，否則使用者端不會更新
        problems.append(f"新版本 {new_version} 沒有大於目前的 {cur}")

    if problems:
        print("無法發布：")
        for p in problems:
            print("  ✗ " + p)
        if not dry_run:
            sys.exit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("version", help="major / minor / patch，或直接給 X.Y.Z")
    ap.add_argument("-n", "--dry-run", action="store_true", help="只預覽")
    args = ap.parse_args()

    cur = current_version()
    new = bump(cur, args.version)

    print(f"目前版本：{cur}")
    print(f"新版本：  {new}")
    preflight(new, args.dry_run)

    since = sh("git", "tag", "--sort=-v:refname")
    last_tag = since.splitlines()[0] if since else None
    rng = f"{last_tag}..HEAD" if last_tag else "HEAD"
    log = sh("git", "log", "--oneline", rng)
    print(f"\n自 {last_tag or '專案開始'} 以來的變更：")
    print("\n".join("  " + x for x in log.splitlines()) or "  （無）")

    if args.dry_run:
        print("\n（--dry-run，沒有實際變更）")
        return

    text = CONTENT.read_text(encoding="utf-8")
    CONTENT.write_text(VERSION_RE.sub(rf"\g<1>{new}\g<3>", text, count=1),
                       encoding="utf-8")

    # build_userscript.py 會把版本同步到 manifest.json 與 dist/
    print("\n" + sh(sys.executable, str(ROOT / "tools" / "build_userscript.py")))

    sh("git", "add", "extension/content.js", "extension/manifest.json")
    subprocess.run(["git", "commit", "-m", f"release: v{new}"], cwd=ROOT, check=True)
    subprocess.run(["git", "tag", "-a", f"v{new}", "-m", f"EchoLoop v{new}"],
                   cwd=ROOT, check=True)

    print(f"\n✓ 已發布 v{new}")
    print("  安裝：chrome://extensions → 重新載入未封裝的擴充功能")
    print(f"  回退：git tag -d v{new} && git reset --hard HEAD~1")


if __name__ == "__main__":
    main()
