#!/usr/bin/env python3
"""產生 extension/data/wordlist.json —— 打包進擴充功能的本地詞義表。

一次性腳本。用 **Batch API**（半價）把 tools/data/en_top_frequency.txt 的
前 N 個常用字翻成繁體中文詞義。10000 字約 $0.26，之後所有使用者永久免費、
0ms、離線可用。

    export ANTHROPIC_API_KEY=sk-ant-...
    pip install anthropic

    python3 tools/build_wordlist.py            # 建立 batch 並輪詢到完成
    python3 tools/build_wordlist.py --resume   # 之後再回來收結果

Batch 最長可能跑 24 小時（通常 1 小時內）。batch id 會存在 .tmp/wordlist_batch.json，
中途關掉終端機也不會掉。

注意：這裡的詞義是**沒有語境**的通用詞義 —— 這正是常用字該有的樣子。
語境相依的判斷由執行期的 LLM 路徑負責（見計畫中的 amb 旗標）。
一字多義的常用字會回傳最多兩個主要義項，用「／」分隔（例：bank → 銀行／河岸）。
"""

import argparse
import json
import pathlib
import sys
import time

ROOT = pathlib.Path(__file__).parent.parent
FREQ = ROOT / "tools" / "data" / "en_top_frequency.txt"
OUT = ROOT / "extension" / "data" / "wordlist.json"
STATE = ROOT / ".tmp" / "wordlist_batch.json"

MODEL = "claude-haiku-4-5"
CHUNK = 100          # 每個 batch request 處理幾個字。太小 → system prompt 開銷佔比高

SYSTEM = (
    "你是英漢辭典編纂者。使用者會給你一份英文單字清單，每行是「索引 TAB 單字」。"
    "針對每個單字，給出最核心的繁體中文詞義。規則："
    "(1) 每個義項不超過 6 個字；"
    "(2) 若該字有兩個常見且明顯不同的意思，給兩個義項並用「／」分隔，最多兩個；"
    "(3) 只給詞義本身，不要解釋、不要詞性標註、不要例句；"
    "(4) 使用台灣慣用的繁體中文詞彙。"
)

SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "i": {"type": "integer"},
                    "g": {"type": "string"},
                },
                "required": ["i", "g"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["items"],
    "additionalProperties": False,
}


def load_words(n):
    words = [w.strip() for w in FREQ.read_text(encoding="utf-8").splitlines()
             if w.strip() and not w.startswith("#")]
    return words[:n]


def make_requests(words):
    from anthropic.types.message_create_params import MessageCreateParamsNonStreaming
    from anthropic.types.messages.batch_create_params import Request

    reqs = []
    for start in range(0, len(words), CHUNK):
        chunk = words[start:start + CHUNK]
        payload = "\n".join(f"{i}\t{w}" for i, w in enumerate(chunk))
        reqs.append(Request(
            custom_id=f"chunk-{start}",
            params=MessageCreateParamsNonStreaming(
                model=MODEL,
                max_tokens=4000,
                system=SYSTEM,
                output_config={"format": {"type": "json_schema", "schema": SCHEMA}},
                messages=[{"role": "user", "content": payload}],
            ),
        ))
    return reqs


def collect(client, batch_id, words):
    """把 batch 結果收成 {word: gloss}。結果順序不保證，一律用 custom_id 對應。"""
    glosses, failed = {}, []
    for result in client.messages.batches.results(batch_id):
        start = int(result.custom_id.split("-")[1])
        chunk = words[start:start + CHUNK]

        if result.result.type != "succeeded":
            failed.append((result.custom_id, result.result.type))
            continue

        text = next((b.text for b in result.result.message.content
                     if b.type == "text"), None)
        if not text:
            failed.append((result.custom_id, "no-text"))
            continue
        try:
            items = json.loads(text)["items"]
        except (json.JSONDecodeError, KeyError) as e:
            failed.append((result.custom_id, f"parse: {e}"))
            continue

        for item in items:
            idx = item.get("i")
            gloss = (item.get("g") or "").strip()
            if isinstance(idx, int) and 0 <= idx < len(chunk) and gloss:
                glosses[chunk[idx]] = gloss

    return glosses, failed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-n", type=int, default=10000, help="要翻幾個字（預設 10000）")
    ap.add_argument("--resume", action="store_true", help="收取先前建立的 batch 結果")
    ap.add_argument("--poll", type=int, default=60, help="輪詢間隔秒數")
    args = ap.parse_args()

    try:
        import anthropic
    except ImportError:
        sys.exit("需要： pip install anthropic")

    client = anthropic.Anthropic()
    words = load_words(args.n)

    if args.resume:
        if not STATE.exists():
            sys.exit(f"找不到 {STATE}，沒有可以續收的 batch。")
        batch_id = json.loads(STATE.read_text())["batch_id"]
        print(f"續收 batch {batch_id}")
    else:
        reqs = make_requests(words)
        print(f"{len(words)} 個字 → {len(reqs)} 個 batch requests（每個 {CHUNK} 字）")
        print("Batch API 為標準價的 50%。預估總成本約 $0.26。")
        if input("要送出嗎？[y/N] ").strip().lower() != "y":
            sys.exit("已取消。")
        batch = client.messages.batches.create(requests=reqs)
        batch_id = batch.id
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps({"batch_id": batch_id, "n": args.n}))
        print(f"已建立 batch {batch_id}（已存進 {STATE}，可隨時 --resume）")

    while True:
        batch = client.messages.batches.retrieve(batch_id)
        if batch.processing_status == "ended":
            break
        c = batch.request_counts
        print(f"  {batch.processing_status}  processing={c.processing} "
              f"succeeded={c.succeeded} errored={c.errored}")
        time.sleep(args.poll)

    glosses, failed = collect(client, batch_id, words)

    OUT.parent.mkdir(parents=True, exist_ok=True)
    # 排序 + 無多餘空白，讓 diff 可讀、檔案最小
    OUT.write_text(
        json.dumps(dict(sorted(glosses.items())), ensure_ascii=False,
                   separators=(",", ":")),
        encoding="utf-8")

    print(f"\n寫入 {OUT}")
    print(f"  {len(glosses)} / {len(words)} 個字有詞義（{OUT.stat().st_size // 1024} KB）")
    if failed:
        print(f"  {len(failed)} 個 chunk 失敗：{failed[:5]}")
        print("  重跑 --resume 只會重收同一批；要補失敗的字請重新建立 batch。")
    missing = [w for w in words if w not in glosses]
    if missing:
        print(f"  漏掉的字樣本：{' '.join(missing[:15])}")


if __name__ == "__main__":
    main()
