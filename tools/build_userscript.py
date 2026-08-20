#!/usr/bin/env python3
"""把 extension/ 的 llm.js + content.js + content.css 打包成 dist/echoloop.user.js。

用途：iPhone（Safari + Userscripts app）與其他 userscript 管理器（Tampermonkey）安裝。
單一程式碼源：不改寫 content.js 本身，只加 metadata 頭並把 CSS 以 <style> 注入
（取代 manifest.json 的 css 欄位）。

用法：python3 tools/build_userscript.py
"""

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
DIST = ROOT / "dist"


def main():
    manifest = json.loads((EXT / "manifest.json").read_text(encoding="utf-8"))
    content_js = (EXT / "content.js").read_text(encoding="utf-8")
    content_css = (EXT / "content.css").read_text(encoding="utf-8")
    # LLM 請求層。擴充功能是 service worker 用 importScripts 載它；這裡沒有
    # service worker，所以直接接在 content.js 前面 —— 它會把 EchoLoopLLM 掛上
    # window，content.js 的原生橋接（iOS）就拿得到。少了這一段，手機版的翻譯與
    # 提問會靜靜地退回「沒有橋」的路徑。
    llm_js = (EXT / "llm.js").read_text(encoding="utf-8")

    # 版本號單一來源：content.js 的 ECHOLOOP_VERSION，同步回 manifest.json
    m = re.search(r"ECHOLOOP_VERSION = '([\d.]+)'", content_js)
    if not m:
        raise SystemExit("content.js 裡找不到 ECHOLOOP_VERSION")
    version = m.group(1)
    if manifest["version"] != version:
        manifest["version"] = version
        (EXT / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(f"manifest.json 版本同步為 {version}")

    header = f"""// ==UserScript==
// @name         {manifest["name"]}
// @namespace    echoloop
// @version      {version}
// @description  {manifest["description"]}
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @run-at       document-idle
// @inject-into  page
// @grant        none
// ==/UserScript==
"""

    # CSS 用 JSON 字串內嵌，避免內容中的引號/反斜線破壞語法
    css_inject = f"""
// 注入樣式（extension 版由 manifest 的 css 欄位載入，userscript 版在此注入）
(() => {{
  if (document.getElementById('echoloop-style')) return;
  const style = document.createElement('style');
  style.id = 'echoloop-style';
  style.textContent = {json.dumps(content_css)};
  (document.head || document.documentElement).appendChild(style);
}})();
"""

    DIST.mkdir(exist_ok=True)
    out = DIST / "echoloop.user.js"
    out.write_text(header + css_inject + "\n" + llm_js + "\n" + content_js, encoding="utf-8")
    print(f"OK: {out.relative_to(ROOT)} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
