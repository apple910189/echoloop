#!/usr/bin/env python3
"""產生英文詞頻表 → tools/data/en_top_frequency.txt

一次性腳本。需要 wordfreq（約 56MB，只有跑這支才需要）：

    python3 -m venv .tmp/venv
    .tmp/venv/bin/pip install wordfreq
    .tmp/venv/bin/python tools/fetch_wordlist.py

產出的純文字檔會 check 進 repo，所以其他人 / 之後的量測都不需要裝 wordfreq。
輸出依詞頻由高到低排序 —— measure_funnel.py 靠這個順序來掃描不同的詞表大小。
"""

import argparse
import pathlib
import sys

OUT = pathlib.Path(__file__).parent / "data" / "en_top_frequency.txt"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-n", type=int, default=10000,
                    help="取前 N 個字（預設 10000，讓量測可以掃描不同表大小）")
    ap.add_argument("-o", type=pathlib.Path, default=OUT)
    args = ap.parse_args()

    try:
        from wordfreq import top_n_list
    except ImportError:
        sys.exit("需要 wordfreq。見本檔頂端的安裝說明。")

    # wordfreq 的清單含單字母與純數字，先濾掉；長度 < 2 的留不住資訊。
    words = [w for w in top_n_list("en", args.n * 2)
             if len(w) >= 2 and w.isalpha()][:args.n]

    args.o.parent.mkdir(parents=True, exist_ok=True)
    with args.o.open("w", encoding="utf-8") as fh:
        fh.write("# 英文詞頻表，由 tools/fetch_wordlist.py 產生（來源：wordfreq）\n")
        fh.write("# 依詞頻由高到低排序。一行一個字。\n")
        fh.write(f"# 共 {len(words)} 字\n")
        for w in words:
            fh.write(w + "\n")

    print(f"寫入 {args.o} （{len(words)} 字）")
    print("前 20：", " ".join(words[:20]))


if __name__ == "__main__":
    main()
