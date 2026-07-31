#!/usr/bin/env python3
"""Phase 0：把成本估計值換成實測值。不呼叫 Messages API，不花錢。

    python3 tools/measure_funnel.py .tmp/*.json

對每支影片印出真實漏斗：

    總字數 → 不重複 → 扣停用詞 → 扣詞表 → 剩餘生字

並用實際會送出的 payload 估算成本。加上 --count-tokens 會呼叫
count_tokens（免費）取得精確的 input token 數，需要 ANTHROPIC_API_KEY。

輸入格式（自動判斷）：
  1. YouTube json3 原始檔        {"events": [...]}
  2. EchoLoop 倒出來的 cue 陣列   [{"start":..,"end":..,"text":".."}]

要取得第 2 種：在有開字幕側欄的 YouTube 分頁 console 執行
    copy(JSON.stringify(__echoloop.state.cues))
再貼進 .tmp/影片名.json。
"""

import argparse
import json
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from echoloop_text import STOPWORDS, normalize, tokenize  # noqa: E402

DEFAULT_WORDLIST = pathlib.Path(__file__).parent / "data" / "en_top_frequency.txt"

# claude-haiku-4-5，$ per token
PRICE_IN = 1.00 / 1_000_000
PRICE_OUT = 5.00 / 1_000_000

# count_tokens 量不到 output_config.format 的 schema，這裡用固定值補上。
# 換 schema 就要重估。
SCHEMA_TOKENS = 60
# 每個生字的預期輸出：索引 + 中文詞義 + amb 旗標的 JSON 開銷
OUT_TOKENS_PER_WORD = 10


def load_cues(path):
    """讀 json3 或倒出來的 cue 陣列，統一回傳 [{'text': ...}]。"""
    data = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))

    if isinstance(data, dict) and "events" in data:
        return parse_json3(data)
    if isinstance(data, list):
        return [c for c in data if isinstance(c, dict) and c.get("text")]
    raise ValueError(f"{path}: 認不得的格式")


def parse_json3(data):
    """對應 content.js 的 parseJson3()：跳過滾動字幕的重複片段，合併 segs。"""
    cues = []
    for ev in data.get("events") or []:
        if ev.get("aAppend"):
            continue
        segs = ev.get("segs") or []
        text = re.sub(r"\s+", " ", "".join(s.get("utf8", "") for s in segs)).strip()
        if text:
            cues.append({"text": text})
    return cues


def funnel(cues):
    """跑一遍過濾漏斗。回傳字數與要送查的實詞清單。"""
    total = 0
    first_seen = {}          # 正規化後的字 → 第一次出現的 cue index（當語境用）

    for idx, cue in enumerate(cues):
        for word, _s, _e in tokenize(cue["text"]):
            total += 1
            key = normalize(word)
            if key not in first_seen:
                first_seen[key] = idx

    # 只扣停用詞。其餘實詞全部帶語境送查 —— 本地詞表與專有名詞判斷都不再
    # 拿來過濾（理由見 content.js 的 buildFunnel 註解）。
    distinct = list(first_seen)
    targets = [w for w in distinct if w not in STOPWORDS]

    return {
        "total": total,
        "distinct": len(distinct),
        "unknown": targets,
        "first_seen": first_seen,
    }


def build_payload(unknown, first_seen, cues):
    """組出實際會送給模型的 user content —— 量測必須用真的 payload，
    不然 token 數沒有意義。"""
    lines = []
    for i, w in enumerate(sorted(unknown)):
        ctx = cues[first_seen[w]]["text"]
        lines.append(f"{i}\t{w}\t{ctx}")
    return "\n".join(lines)


SYSTEM_PROMPT = (
    "你是英語學習輔助工具。使用者會給你一份清單，每行是「索引 TAB 單字 TAB 該字出現的句子」。"
    "針對每個單字，依照所附句子的語境給出最貼切的繁體中文詞義，每個詞義不超過 6 個字，"
    "不要解釋、不要詞性標註。若該字在這個語境下明顯有多種可能意思，把 amb 設為 true。"
)


def count_tokens_api(payload, model):
    try:
        import anthropic
    except ImportError:
        sys.exit("--count-tokens 需要： pip install anthropic")
    client = anthropic.Anthropic()
    resp = client.messages.count_tokens(
        model=model,
        system=SYSTEM_PROMPT,
        messages=[{"role": "user", "content": payload}],
    )
    return resp.input_tokens


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="+", type=pathlib.Path)
    ap.add_argument("--count-tokens", action="store_true",
                    help="呼叫 count_tokens 取得精確 input token 數（免費，需 API key）")
    ap.add_argument("--model", default="claude-haiku-4-5")
    args = ap.parse_args()

    print(f"模型：{args.model}   input ${PRICE_IN*1e6:.2f}/MTok   "
          f"output ${PRICE_OUT*1e6:.2f}/MTok")
    print("漏斗：總字數 → 去重 → 扣停用詞 → 全部帶語境送查")
    print()

    agg = {"total": 0, "distinct": 0, "targets": 0,
           "tok_in": 0, "tok_out": 0, "cost": 0.0, "n": 0}

    for path in args.files:
        cues = load_cues(path)
        f = funnel(cues)
        payload = build_payload(f["unknown"], f["first_seen"], cues)

        if args.count_tokens:
            tok_in = count_tokens_api(payload, args.model) + SCHEMA_TOKENS
            src = "實測"
        else:
            tok_in = len(payload) // 4 + 90 + SCHEMA_TOKENS
            src = "粗估"
        tok_out = len(f["unknown"]) * OUT_TOKENS_PER_WORD
        cost = tok_in * PRICE_IN + tok_out * PRICE_OUT

        print(f"{path.stem}   （{len(cues)} 句）")
        print(f"  總字數        {f['total']:>6}")
        print(f"  去重          {f['distinct']:>6}")
        print(f"  扣停用詞      {len(f['unknown']):>6}   ← 全部帶語境送查")
        print(f"  input tokens  {tok_in:>6}   ({src})")
        print(f"  output tokens {tok_out:>6}   (估計)")
        print(f"  成本          ${cost:.4f}")
        print()

        agg["total"] += f["total"]
        agg["distinct"] += f["distinct"]
        agg["targets"] += len(f["unknown"])
        agg["tok_in"] += tok_in
        agg["tok_out"] += tok_out
        agg["cost"] += cost
        agg["n"] += 1

    n = max(agg["n"], 1)
    print("=" * 60)
    print(f"平均（{agg['n']} 支影片）")
    print("=" * 60)
    print(f"  總字數 {agg['total']//n} → 去重 {agg['distinct']//n} → "
          f"送查 {agg['targets']//n}")
    print(f"  每支影片成本   ${agg['cost']/n:.4f}")
    print(f"  100 支影片     ${agg['cost']/n*100:.2f}")
    print()
    print("注意：未計入 IndexedDB 跨影片快取。實際使用時第二支之後的影片會")
    print("命中先前查過的字（多義字除外），成本會再往下掉。")


if __name__ == "__main__":
    main()
