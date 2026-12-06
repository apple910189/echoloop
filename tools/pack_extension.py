#!/usr/bin/env python3
"""把擴充功能打包成上架用的 zip（Chrome Web Store 收的就是 zip）。

    python3 tools/pack_extension.py              # → dist/echoloop-<版本>.zip
    python3 tools/pack_extension.py --no-cloud   # 不含 supabase.json（雲端同步停用）
    python3 tools/pack_extension.py --dev        # 跳過 git 檢查，打包工作區現況（只供自己試裝）

**這支存在的唯一理由是「拒絕」。** extension/ 底下就躺著 data/dev-key.json ——
開發者自己的 Anthropic 金鑰。直接把資料夾壓成 zip，它就跟著上架，任何人解開
安裝檔都拿得到，所有人的查詢都算在同一個帳戶。靠「打包前記得先刪」防不住：
那是一個每次都要對、錯一次就無法收回的步驟。

拒絕的情況（任何一條成立就不產生 zip）：
  1. 不在一個已發布的版本上：工作區不乾淨，或 HEAD 沒有 v<版本> 這個 tag。
     上架的東西要能對回一個 commit，不然出事時不知道用戶手上的是哪一份
  2. manifest.json 的版本跟 content.js 的 ECHOLOOP_VERSION 不一致
     （manifest 是 build_userscript.py 產生的，不一致代表沒重跑 build）
  3. 任何要打包的檔案裡出現像 Anthropic 金鑰的字串（sk-ant-…）——
     dev-key.json 本來就排除了，這條擋的是「金鑰被貼進別的檔案」
  4. data/supabase.json 帶的是 service_role / secret key（繞過所有 RLS）
  5. 沒有 data/supabase.json 又沒給 --no-cloud（上架版沒有雲端是個決定，不是意外）
  6. manifest、background.js、options.html 引用到的檔案不在包裡
     （少一個檔案，症狀是用戶端某個功能靜靜失效，商店審核不會幫你抓）
  7. supabase.json 的網址不是 https

包裡的 manifest 跟 repo 裡的差一處：host_permissions 的 `https://*.supabase.co/*`
換成 supabase.json 裡那個專案的網址（--no-cloud 時整條拿掉）。萬用字元等於要求存取
「所有 Supabase 專案」，審核會問，用戶也看不出外掛到底連到哪裡。repo 裡留著萬用字元，
是因為開發時換專案只要重跑 sync_supabase.py，不必去改 manifest。

zip 寫完之後會重新打開再檢查一次 —— 檢查的是真正要交出去的那個檔案，
不是「應該會被寫進去的清單」。
"""

import argparse
import json
import pathlib
import re
import subprocess
import sys
import zipfile
from urllib.parse import urlsplit

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from sync_supabase import check_key  # noqa: E402

ROOT = pathlib.Path(__file__).parent.parent
EXT = ROOT / "extension"
DIST = ROOT / "dist"
VERSION_RE = re.compile(r"const ECHOLOOP_VERSION = '([\d.]+)'")

# 永遠不進包。dev-key.json 是重點；其餘是不該出現在用戶安裝檔裡的雜物。
NEVER = {"data/dev-key.json"}
SKIP_SUFFIXES = {".md"}            # data/README.md 是給開發者看的
# Anthropic 金鑰：sk-ant- 後面接一長串。options.html 的提示文字（sk-ant-api03-…）
# 只有 6 個字元就斷了，不會誤判。
SECRET_RE = re.compile(rb"sk-ant-[A-Za-z0-9_\-]{16,}")
TEXT_SUFFIXES = {".js", ".json", ".html", ".css", ".txt", ".md"}

# 執行期用 getURL 讀、必須存在的資料檔。dev-key.json 刻意不在這裡；
# supabase.json 另外處理（可以用 --no-cloud 拿掉）。
REQUIRED_DATA = {"data/wordlist.json"}
SUPABASE = "data/supabase.json"

# 固定時間戳：同一份內容打兩次包，zip 的 bytes 一模一樣，比對得出有沒有變
ZIP_TIME = (2020, 1, 1, 0, 0, 0)

# repo 的 manifest 裡代表「雲端」的那條 host permission
SUPABASE_WILDCARD = "https://*.supabase.co/*"


class PackError(Exception):
    pass


def collect(src, include_cloud):
    """回傳 {zip 裡的路徑: 實際檔案}。"""
    files = {}
    for p in sorted(src.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(src).as_posix()
        if any(part.startswith(".") for part in rel.split("/")):
            continue
        if rel in NEVER or p.suffix in SKIP_SUFFIXES:
            continue
        if rel == SUPABASE and not include_cloud:
            continue
        files[rel] = p
    return files


def check_secrets(name, data):
    if pathlib.PurePosixPath(name).suffix not in TEXT_SUFFIXES:
        return
    m = SECRET_RE.search(data)
    if m:
        shown = m.group(0)[:14].decode("ascii", "replace")
        raise PackError(f"{name} 裡有像 Anthropic 金鑰的字串（{shown}…）。拿掉它再打包。")


def check_supabase(data):
    try:
        conf = json.loads(data)
    except ValueError:
        raise PackError(f"{SUPABASE} 不是合法的 JSON。重跑 python3 tools/sync_supabase.py")
    key = conf.get("anonKey") or ""
    if not conf.get("url") or not key:
        raise PackError(f"{SUPABASE} 缺 url 或 anonKey。重跑 python3 tools/sync_supabase.py")
    err = check_key(key)
    if err:
        raise PackError(f"{SUPABASE} 的金鑰不能上架：{err}")
    return conf["url"]


def project_host(url):
    u = urlsplit(url)
    if u.scheme != "https" or not u.hostname:
        raise PackError(f"{SUPABASE} 的 url 要是 https：{url}")
    return f"https://{u.hostname}/*"


def narrow_manifest(data, project_url):
    """把 Supabase 的萬用字元換成實際專案（project_url 為 None 時拿掉）。回傳新的 bytes。"""
    manifest = json.loads(data)
    hosts = []
    for h in manifest.get("host_permissions", []):
        if h == SUPABASE_WILDCARD:
            if project_url:
                hosts.append(project_host(project_url))
        else:
            hosts.append(h)
    manifest["host_permissions"] = hosts
    return (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def check_hosts(manifest_data, project_url):
    """包裡的 manifest：雲端只能連到 project_url 那一個專案；沒雲端就一條都不能有。

    比對的是「含 supabase 字樣的每一條」，不只是萬用字元那條 —— 有人手動在 manifest
    多加一個別的專案，這裡一樣要擋。"""
    hosts = json.loads(manifest_data).get("host_permissions", [])
    cloud = [h for h in hosts if "supabase" in h]
    want = [project_host(project_url)] if project_url else []
    if cloud != want:
        raise PackError(f"manifest 的 Supabase 權限是 {cloud or '（無）'}，應該是 {want or '（無）'}")


def referenced(names, read):
    """包裡的檔案引用到、但包裡沒有的檔案。read(name) → bytes。"""
    manifest = json.loads(read("manifest.json"))
    want = set()
    bg = manifest.get("background", {}).get("service_worker")
    if bg:
        want.add(bg)
    for cs in manifest.get("content_scripts", []):
        want.update(cs.get("js", []))
        want.update(cs.get("css", []))
    want.update(manifest.get("icons", {}).values())
    want.update(manifest.get("action", {}).get("default_icon", {}).values())
    page = manifest.get("options_ui", {}).get("page")
    if page:
        want.add(page)
    # 只往下追一層：background 的 importScripts、設定頁的 <script src>。
    # 這個專案沒有 build system，引用關係就只有這兩種。
    if bg and bg in names:
        want.update(re.findall(r"importScripts\('([^']+)'\)", read(bg).decode("utf-8")))
    if page and page in names:
        want.update(re.findall(r'<script src="([^"]+)"', read(page).decode("utf-8")))
    want.update(REQUIRED_DATA)
    return sorted(w for w in want if w not in names)


def pack(src, out, include_cloud, expect_version=None):
    """打包並驗證。回傳摘要 dict；任何問題拋 PackError，而且不留下 zip。"""
    files = collect(src, include_cloud)
    if "manifest.json" not in files:
        raise PackError("找不到 manifest.json")

    contents = {name: p.read_bytes() for name, p in files.items()}
    version = json.loads(contents["manifest.json"]).get("version")
    if expect_version is not None and version != expect_version:
        raise PackError(f"manifest.json 是 {version}，content.js 是 {expect_version}。"
                        "先跑 python3 tools/build_userscript.py")

    for name, data in contents.items():
        check_secrets(name, data)

    project = None
    if include_cloud:
        if SUPABASE not in contents:
            raise PackError(f"沒有 {SUPABASE}：上架版會沒有雲端同步。"
                            "要接雲端就跑 python3 tools/sync_supabase.py；確定不要就加 --no-cloud")
        project = check_supabase(contents[SUPABASE])
    contents["manifest.json"] = narrow_manifest(contents["manifest.json"], project)

    missing = referenced(set(contents), contents.__getitem__)
    if missing:
        raise PackError("這些檔案被引用了，但不在包裡：" + "、".join(missing))

    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".zip.tmp")
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
            for name in sorted(contents):
                info = zipfile.ZipInfo(name, ZIP_TIME)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                z.writestr(info, contents[name])
        verify(tmp, include_cloud, project)
        tmp.replace(out)
    finally:
        if tmp.exists():
            tmp.unlink()

    return {"version": version, "files": len(contents), "bytes": out.stat().st_size,
            "project": project}


def verify(zip_path, include_cloud, project):
    """重新打開寫好的 zip，用同一套規則再檢查一次。"""
    with zipfile.ZipFile(zip_path) as z:
        check_hosts(z.read("manifest.json"), project)
        names = set(z.namelist())
        leaked = sorted(n for n in names if n in NEVER or n.endswith("dev-key.json"))
        if leaked:
            raise PackError("zip 裡出現了不該有的檔案：" + "、".join(leaked))
        for n in names:
            check_secrets(n, z.read(n))
        if include_cloud:
            check_supabase(z.read(SUPABASE))
        missing = referenced(names, z.read)
        if missing:
            raise PackError("zip 裡少了被引用的檔案：" + "、".join(missing))


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True,
                          text=True).stdout.strip()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--no-cloud", action="store_true", help="不含 supabase.json")
    ap.add_argument("--dev", action="store_true",
                    help="跳過 git 檢查（工作區乾淨、HEAD 有版本 tag），只供自己試裝")
    args = ap.parse_args()

    m = VERSION_RE.search((EXT / "content.js").read_text(encoding="utf-8"))
    if not m:
        sys.exit("在 content.js 找不到 ECHOLOOP_VERSION")
    version = m.group(1)

    if not args.dev:
        if git("status", "--porcelain"):
            sys.exit("工作區不乾淨。上架的東西要能對回一個 commit —— 先提交，或加 --dev 只做試裝用的包。")
        tags = git("tag", "--points-at", "HEAD").split()
        if f"v{version}" not in tags:
            sys.exit(f"HEAD 沒有 v{version} 這個 tag。先用 tools/release.py 發版，或加 --dev。")

    suffix = "-dev" if args.dev else ""
    out = DIST / f"echoloop-{version}{suffix}.zip"
    try:
        r = pack(EXT, out, include_cloud=not args.no_cloud, expect_version=version)
    except PackError as e:
        sys.exit(f"✗ 拒絕打包：{e}")

    print(f"✓ {out.relative_to(ROOT)}（{r['files']} 個檔案，{r['bytes'] / 1024:.0f} KB）")
    print("  已排除：data/dev-key.json（開發者金鑰）")
    if r["project"]:
        print(f"  雲端：{r['project']} —— 確認這是要給用戶用的那個 Supabase 專案")
    else:
        print("  雲端：不含（--no-cloud），用戶端的雲端同步會停用")


if __name__ == "__main__":
    main()
