#!/usr/bin/env python3
"""驗證打包腳本的「拒絕」。

    python3 tools/test_pack.py

pack_extension.py 存在的理由是不讓開發者金鑰跟著上架。這種防線只在出事那一次
有用，平常完全看不出它還在不在 —— 所以每一條拒絕規則都要有一個會觸發它的情境。

做法：把真的 extension/ 複製到暫存資料夾（不帶真的 dev-key.json 與 supabase.json，
測試不碰任何真金鑰），換上假的金鑰檔，再對它跑真的 pack()。
"""

import base64
import json
import pathlib
import shutil
import sys
import tempfile
import zipfile

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from pack_extension import PackError, pack  # noqa: E402

EXT = pathlib.Path(__file__).parent.parent / "extension"
FAKE_DEV = "sk-ant-api03-" + "x" * 40 + "-fake"

failed = 0


def check(name, cond, extra=""):
    global failed
    if cond:
        print(f"  ✓ {name}")
        return
    failed += 1
    print(f"  ✗ {name}  {extra}")


def jwt(role):
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")
    return f"{enc({'alg': 'HS256'})}.{enc({'role': role})}.sig"


def zip_manifest(path):
    return json.loads(zipfile.ZipFile(path).read("manifest.json"))


def fixture(tmp, supabase_role="anon", dev_key=True, url="https://example.supabase.co"):
    src = tmp / "extension"
    shutil.copytree(EXT, src, ignore=shutil.ignore_patterns("dev-key.json", "supabase.json"))
    if dev_key:
        (src / "data" / "dev-key.json").write_text(json.dumps({"key": FAKE_DEV}))
    if supabase_role:
        (src / "data" / "supabase.json").write_text(
            json.dumps({"url": url, "anonKey": jwt(supabase_role)}))
    return src


def try_pack(src, out, **kw):
    try:
        return pack(src, out, **kw), None
    except PackError as e:
        return None, str(e)


def main():
    with tempfile.TemporaryDirectory() as d:
        tmp = pathlib.Path(d)

        print("正常情況：有 dev-key.json，照樣打得出來，但它不在包裡")
        src = fixture(tmp / "ok")
        out = tmp / "ok.zip"
        r, err = try_pack(src, out, include_cloud=True)
        check("打包成功", r and not err, err)
        names = set(zipfile.ZipFile(out).namelist()) if out.exists() else set()
        check("dev-key.json 不在 zip 裡", "data/dev-key.json" not in names, sorted(names))
        check("supabase.json 在 zip 裡", "data/supabase.json" in names)
        check("manifest、background、設定頁、詞表都在",
              {"manifest.json", "background.js", "options.html", "data/wordlist.json",
               "llm.js", "supabase.js", "bridge.js"} <= names, sorted(names))
        check("data/README.md 不打包", "data/README.md" not in names)
        check("整個 zip 裡找不到假金鑰",
              not any(FAKE_DEV.encode() in zipfile.ZipFile(out).read(n) for n in names))
        first = out.read_bytes() if out.exists() else b""
        try_pack(src, out, include_cloud=True)
        check("同樣的內容打兩次，bytes 一模一樣",
              first and out.exists() and out.read_bytes() == first)

        print("權限：包裡只連得到這一個 Supabase 專案")
        hosts = zip_manifest(out)["host_permissions"]
        check("萬用字元換成 supabase.json 那個專案", "https://example.supabase.co/*" in hosts, hosts)
        check("包裡沒有 *.supabase.co", not any("*.supabase" in h for h in hosts), hosts)
        check("YouTube 與 Anthropic 的權限原樣保留",
              "*://www.youtube.com/*" in hosts and "https://api.anthropic.com/*" in hosts, hosts)
        repo = json.loads((EXT / "manifest.json").read_text())
        check("repo 裡的 manifest 沒被改", "https://*.supabase.co/*" in repo["host_permissions"])
        check("不要求 activeTab", "activeTab" not in zip_manifest(out)["permissions"],
              zip_manifest(out)["permissions"])

        print("supabase.json 的網址不是 https")
        src = fixture(tmp / "http", url="http://example.supabase.co")
        r, err = try_pack(src, tmp / "http.zip", include_cloud=True)
        check("拒絕", err and "https" in err, err)

        print("有人在 manifest 手動多加了一個 Supabase 專案")
        src = fixture(tmp / "extra")
        mf = json.loads((src / "manifest.json").read_text())
        mf["host_permissions"].append("https://other.supabase.co/*")
        (src / "manifest.json").write_text(json.dumps(mf, ensure_ascii=False, indent=2) + "\n")
        r, err = try_pack(src, tmp / "extra.zip", include_cloud=True)
        check("拒絕", err and "other.supabase.co" in err, err)

        print("金鑰被貼進別的檔案")
        src = fixture(tmp / "leak")
        js = src / "background.js"
        js.write_text(js.read_text() + f"\n// const KEY = '{FAKE_DEV}';\n")
        r, err = try_pack(src, tmp / "leak.zip", include_cloud=True)
        check("拒絕", err and "金鑰" in err, err)
        check("而且沒有留下 zip", not (tmp / "leak.zip").exists())
        check("錯誤訊息不印出完整金鑰", err and FAKE_DEV not in err, err)

        print("supabase.json 帶的是 service_role")
        src = fixture(tmp / "svc", supabase_role="service_role")
        r, err = try_pack(src, tmp / "svc.zip", include_cloud=True)
        check("拒絕", err and "RLS" in err, err)

        print("沒有 supabase.json")
        src = fixture(tmp / "nocloud", supabase_role=None)
        r, err = try_pack(src, tmp / "nc.zip", include_cloud=True)
        check("沒說 --no-cloud 就拒絕", err and "--no-cloud" in err, err)
        r, err = try_pack(src, tmp / "nc.zip", include_cloud=False)
        check("說了 --no-cloud 就放行", r and not err, err)
        src2 = fixture(tmp / "nocloud2")
        try_pack(src2, tmp / "nc2.zip", include_cloud=False)
        check("--no-cloud 時就算有 supabase.json 也不打包",
              "data/supabase.json" not in zipfile.ZipFile(tmp / "nc2.zip").namelist())
        hosts = zip_manifest(tmp / "nc2.zip")["host_permissions"]
        check("--no-cloud 時 Supabase 權限整條拿掉", not any("supabase" in h for h in hosts), hosts)

        print("被引用的檔案不見了")
        src = fixture(tmp / "missing")
        (src / "llm.js").unlink()
        r, err = try_pack(src, tmp / "m.zip", include_cloud=True)
        check("background.js 的 importScripts('llm.js') 對不到 → 拒絕", err and "llm.js" in err, err)
        src = fixture(tmp / "missing2")
        (src / "icons" / "icon48.png").unlink()
        r, err = try_pack(src, tmp / "m2.zip", include_cloud=True)
        check("manifest 的圖示對不到 → 拒絕", err and "icon48.png" in err, err)
        src = fixture(tmp / "missing3")
        (src / "data" / "wordlist.json").unlink()
        r, err = try_pack(src, tmp / "m3.zip", include_cloud=True)
        check("沒有 wordlist.json → 拒絕", err and "wordlist.json" in err, err)

        print("版本對不上")
        src = fixture(tmp / "ver")
        r, err = try_pack(src, tmp / "v.zip", include_cloud=True, expect_version="9.9.9")
        check("manifest 跟 content.js 不一致 → 拒絕", err and "build_userscript" in err, err)

    print(f"\n{failed} 項失敗" if failed else "\n全部通過")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
