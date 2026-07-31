"""EchoLoop 詞義功能的共用文字處理邏輯。

⚠️ 這支模組必須與 extension/content.js 裡的對應函式**行為一致**。
量測腳本（measure_funnel.py）算出來的成本，只有在切詞與過濾規則跟正式版
完全相同時才有意義。任何一邊改了規則，另一邊要同步改。

對應關係：
    WORD_RE          ↔ content.js  WORD_RE
    STOPWORDS        ↔ content.js  STOPWORDS
    tokenize()       ↔ content.js  tokenize()
    lemma_candidates ↔ content.js  lemmaCandidates()
"""

import re

# 只處理拉丁字母（英文字幕）。刻意不用 \p{L}：Python 的 re 不支援，
# 而 JS 那邊若用 \p{L} 兩邊行為就會分岔。撇號與連字號只能出現在字中間，
# 這樣 "don't"、"well-known" 是一個字，句尾的 "word." 不會把句點吃進來。
_L = r"A-Za-zÀ-ÖØ-öø-ÿ"
WORD_RE = re.compile(rf"[{_L}]+(?:['’‑-][{_L}]+)*")

# 功能詞。這些字既不需要查詞義，彈窗跳出來也只會干擾閱讀。
STOPWORDS = frozenset("""
a about above after again against all also am an and any are aren't as at
be because been before being below between both but by
can can't cannot could couldn't
did didn't do does doesn't doing don't down during
each
few for from further
had hadn't has hasn't have haven't having he her here hers herself him himself
his how however
i if in into is isn't it its itself i'm i've i'll i'd
just
let's
me more most mustn't my myself
no nor not now
of off on once only or other ought our ours ourselves out over own
same shan't she should shouldn't so some such
than that that's the their theirs them themselves then there there's these they
they're they'll they've this those though through to too
under until up upon us
very
was wasn't we we're we've well were weren't what what's when where which while
who whom why will with won't would wouldn't
you you're you've you'll your yours yourself yourselves
""".split())

# lemma 還原後的最短長度。低於這個長度多半是砍過頭的殘骸（bed → b），
# 拿去比對詞表會誤判成「認識」。
MIN_LEMMA_LEN = 3


def tokenize(text):
    """切出 (word, start, end)。start/end 是在原字串中的位置，
    讓 content.js 可以重建含標點的節點。"""
    return [(m.group(0), m.start(), m.end()) for m in WORD_RE.finditer(text)]


def normalize(word):
    """統一小寫、撇號，並去掉所有格 's —— "Alice's" 與 "Alice" 視為同一個字。"""
    w = word.lower().replace("’", "'").replace("‑", "-")
    if w.endswith("'s") and len(w) > 3:
        w = w[:-2]
    elif w.endswith("'") and len(w) > 2:
        w = w[:-1]
    return w


def lemma_candidates(word):
    """回傳這個字可能的原形，依序嘗試。保守處理：只做常見的規則變化。

    比對邏輯是「任一候選在詞表裡就算認識」。這個方向會偏向「判定為認識」，
    代價是少問幾個字（省錢但可能漏掉生字），而不是給出錯誤的詞義 ——
    因為 -s/-ed/-ing 這類屈折變化不改變字義。
    """
    w = normalize(word)
    out = [w]

    def add(s):
        if len(s) >= MIN_LEMMA_LEN and s not in out:
            out.append(s)

    # 複數 / 三單現
    if w.endswith("ies") and len(w) > 4:
        add(w[:-3] + "y")
    if w.endswith("es") and len(w) > 3:
        add(w[:-2])
    if w.endswith("s") and not w.endswith("ss"):
        add(w[:-1])

    # 過去式 / 過去分詞
    if w.endswith("ied") and len(w) > 4:
        add(w[:-3] + "y")
    if w.endswith("ed") and len(w) > 3:
        add(w[:-2])              # crossed → cross
        if not w.endswith("eed"):
            add(w[:-1])          # used → use，但擋掉 seed→see / feed→fee / deed→dee
        if len(w) > 4 and w[-3] == w[-4]:
            add(w[:-3])          # stopped → stop

    # 現在分詞 / 動名詞
    if w.endswith("ing") and len(w) > 4:
        add(w[:-3])          # crossing → cross
        add(w[:-3] + "e")    # making   → make
        if len(w) > 5 and w[-4] == w[-5]:
            add(w[:-4])      # running  → run

    # 刻意「不」處理 -ly / -er / -est。
    #
    # 上面幾條是「屈折」變化：cross/crossed/crossing 的字義相同，套用原形的詞義
    # 一定安全。-ly / -er / -est 則是「派生」，會改變甚至反轉字義：
    #   hardly ≠ hard（幾乎不 vs 困難）   barely ≠ bare
    #   corner ≠ corn                     forest ≠ for      honest ≠ hon
    # 而且加了也沒好處 —— quickly / bigger / biggest / better / easier 這些
    # 常見的派生字本來就落在前 10000 的詞頻表內，會直接命中自己。
    # 依「寧可多問幾個字，也不要給錯詞義」的原則，這裡不做。

    return out


def is_known(word, wordlist):
    """word 或它的任一原形是否落在已知詞表裡。"""
    return any(c in wordlist for c in lemma_candidates(word))


def load_wordlist(path):
    """讀一行一個字的純文字詞表，回傳小寫 set。忽略空行與 # 註解。"""
    words = set()
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip().lower()
            if line and not line.startswith("#"):
                words.add(line)
    return words
