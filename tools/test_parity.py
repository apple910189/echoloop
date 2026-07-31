#!/usr/bin/env python3
"""比對 extension/content.js 與 tools/echoloop_text.py 的文字處理規則是否一致。

    python3 tools/test_parity.py .tmp/*.json

兩邊分岔的話，tools/measure_funnel.py 量出來的成本就不成立 ——
量測用的是 Python 這份，實際跑的是 JS 那份。
"""

import json
import pathlib
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from echoloop_text import (  # noqa: E402
    STOPWORDS, lemma_candidates, normalize, tokenize,
)

HERE = pathlib.Path(__file__).parent
PROBES = ["crossed", "running", "making", "studies", "Alice’s",
          "well-known", "don't", "bed", "happiest", "quickly"]


def py_side(cues):
    first_seen, total = {}, 0
    for cue in cues:
        for word, _s, _e in tokenize(cue["text"]):
            total += 1
            first_seen.setdefault(normalize(word), 1)

    distinct = list(first_seen)
    targets = [w for w in distinct if w not in STOPWORDS]

    return {
        "total": total,
        "distinct": sorted(distinct),
        "targets": sorted(targets),
        "lemmas": {w: lemma_candidates(w) for w in PROBES},
    }


def main():
    files = sys.argv[1:]
    if not files:
        sys.exit("用法： python3 tools/test_parity.py <cues.json> [...]")

    failures = 0
    for path in files:
        cues = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
        proc = subprocess.run(
            ["node", str(HERE / "test_parity.js"), path],
            capture_output=True, text=True)
        if proc.returncode != 0:
            print(f"✗ {path}: node 失敗\n{proc.stderr}")
            failures += 1
            continue

        js = json.loads(proc.stdout)
        py = py_side(cues)

        name = pathlib.Path(path).name
        for field in ["total", "distinct", "targets", "lemmas"]:
            if js[field] != py[field]:
                failures += 1
                print(f"✗ {name}: 欄位 {field} 不一致")
                if isinstance(py[field], list):
                    only_py = sorted(set(py[field]) - set(js[field]))
                    only_js = sorted(set(js[field]) - set(py[field]))
                    print(f"    只有 Python 有：{only_py[:10]}")
                    print(f"    只有 JS 有：    {only_js[:10]}")
                else:
                    for k in py[field]:
                        if py[field][k] != js[field].get(k):
                            print(f"    {k}: py={py[field][k]} js={js[field].get(k)}")
                break
        else:
            print(f"✓ {name}: 兩邊一致"
                  f"（{py['total']} 字 → {len(py['distinct'])} 不重複 → "
                  f"{len(py['targets'])} 送查）")

    if failures:
        print(f"\n{failures} 項不一致 —— 修正後 measure_funnel.py 的成本數字才成立。")
        sys.exit(1)
    print("\n全部一致。")


if __name__ == "__main__":
    main()
