#!/usr/bin/env python3
"""開啟 EchoLoop 的紀錄儀表板。不需要部署，也不需要裝任何套件。

    python3 tools/dashboard.py

為什麼要起一個伺服器，不能直接點開 web/index.html：

  1. file:// 的 origin 是 null，打 Supabase 會被 CORS 擋掉
  2. 設定要從 .env 帶進去，而 file:// 底下 fetch 讀不到同目錄的檔案

所以這支起一個只聽本機的小伺服器：服務 web/ 底下的靜態檔，另外動態提供
/config.js（內容從 .env 讀）。設定因此不會落地成檔案，也就不會有「改了 .env
忘記重跑同步」的老問題。

只綁 127.0.0.1 —— 同一個網路裡的其他人連不到。按 Ctrl+C 結束。
"""

import http.server
import json
import pathlib
import socket
import sys
import threading
import webbrowser

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from sync_supabase import check_key, read_env  # noqa: E402

ROOT = pathlib.Path(__file__).parent.parent
ENV = ROOT / ".env"
WEB = ROOT / "web"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def make_handler(config_js):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(WEB), **kw)

        def do_GET(self):
            if self.path.split("?")[0] == "/config.js":
                body = config_js.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                # 設定裡有 anon key —— 不該被瀏覽器或中間層快取下來
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            super().do_GET()

        def log_message(self, fmt, *args):
            pass   # 靜音：這是給人看的工具，不是伺服器

    return Handler


def main():
    if not WEB.exists():
        sys.exit(f"找不到 {WEB}")

    url = (read_env(ENV, "SUPABASE_URL") or "").rstrip("/")
    key = (read_env(ENV, "SUPABASE_ANON_KEY") or "").strip()
    if not url or not key:
        sys.exit(
            f"在 {ENV} 找不到 SUPABASE_URL / SUPABASE_ANON_KEY。\n"
            "先照 README 的「帳號與雲端紀錄」一節設定，再跑這支。")

    # 跟 sync_supabase.py 同一道把關：service_role 金鑰繞過所有 RLS，
    # 而這一頁是要在瀏覽器裡跑的
    err = check_key(key)
    if err:
        sys.exit(f"✗ SUPABASE_ANON_KEY 有問題：{err}")

    config_js = ("window.ECHOLOOP_CONFIG = "
                 + json.dumps({"url": url, "anonKey": key}, ensure_ascii=False) + ";\n")

    port = free_port()
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), make_handler(config_js))
    page = f"http://127.0.0.1:{port}/"

    print(f"儀表板：{page}")
    print(f"專案　：{url}")
    print("只綁 127.0.0.1，同網路的其他人連不到。按 Ctrl+C 結束。")

    # --no-open 給自動化與遠端用：那些情境下彈出瀏覽器沒有意義，
    # 而在別人的桌面上突然開一個視窗更不該發生
    if "--no-open" not in sys.argv:
        threading.Timer(0.5, lambda: webbrowser.open(page)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已結束。")
        server.shutdown()


if __name__ == "__main__":
    main()
