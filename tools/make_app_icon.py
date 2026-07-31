#!/usr/bin/env python3
"""產生 iOS app icon（1024x1024 PNG）。

設計：深色底 + 品牌藍（#3ea6ff，同面板標題色）循環箭頭 + 白色播放三角，
呼應「循環精聽」。2 倍尺寸繪製再縮小做抗鋸齒。

用法（需 Pillow，系統 Python 受管理，用 venv）：
  python3 -m venv .tmp/venv && .tmp/venv/bin/pip install Pillow
  .tmp/venv/bin/python tools/make_app_icon.py
輸出：
  ios/EchoLoop/Assets.xcassets/AppIcon.appiconset/AppIcon.png（1024，iOS app）
  extension/icons/icon{16,32,48,128}.png（Chrome 外掛工具列與商店用）
"""

import math
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "ios/EchoLoop/Assets.xcassets/AppIcon.appiconset/AppIcon.png"

S = 2048          # 繪製尺寸（最後縮到 1024）
C = S // 2        # 中心
R = 660           # 循環環半徑
W = 170           # 環粗細
BLUE = (62, 166, 255, 255)
WHITE = (242, 245, 248, 255)


def arrowhead(draw, angle_deg, length=250, half_width=165):
    """在環上 angle_deg 處沿行進方向（角度遞增）畫箭頭三角。"""
    th = math.radians(angle_deg)
    px, py = C + R * math.cos(th), C + R * math.sin(th)
    tx, ty = -math.sin(th), math.cos(th)      # 切線（行進方向）
    nx, ny = math.cos(th), math.sin(th)       # 徑向
    tip = (px + tx * length, py + ty * length)
    b1 = (px + nx * half_width, py + ny * half_width)
    b2 = (px - nx * half_width, py - ny * half_width)
    draw.polygon([tip, b1, b2], fill=BLUE)


def main():
    img = Image.new("RGBA", (S, S))
    draw = ImageDraw.Draw(img)

    # 背景：由上而下的深色漸層
    top, bottom = (16, 21, 26), (30, 42, 56)
    for y in range(S):
        t = y / S
        draw.line(
            [(0, y), (S, y)],
            fill=tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)),
        )

    # 循環環：兩段弧 + 兩個箭頭（repeat 圖示語彙）
    bbox = [C - R, C - R, C + R, C + R]
    draw.arc(bbox, 205, 335, fill=BLUE, width=W)
    draw.arc(bbox, 25, 155, fill=BLUE, width=W)
    arrowhead(draw, 335)
    arrowhead(draw, 155)

    # 中央播放三角（稍微右移做視覺置中）
    t_h = 470   # 高
    t_w = 430   # 寬
    ox = 60
    draw.polygon(
        [
            (C - t_w // 2 + ox, C - t_h // 2),
            (C - t_w // 2 + ox, C + t_h // 2),
            (C + t_w // 2 + ox, C),
        ],
        fill=WHITE,
    )

    OUT.parent.mkdir(parents=True, exist_ok=True)
    img.resize((1024, 1024), Image.LANCZOS).convert("RGB").save(OUT, "PNG")
    print(f"OK: {OUT.relative_to(ROOT)}")

    # Chrome 外掛 icon（保留透明度不轉 RGB；小尺寸一樣從 2048 原圖縮，最清晰）
    ext_icons = ROOT / "extension/icons"
    ext_icons.mkdir(parents=True, exist_ok=True)
    for size in (16, 32, 48, 128):
        p = ext_icons / f"icon{size}.png"
        img.resize((size, size), Image.LANCZOS).save(p, "PNG")
        print(f"OK: {p.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
