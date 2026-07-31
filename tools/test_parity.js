// 驗證 content.js 與 tools/echoloop_text.py 的切詞 / lemma / 專有名詞規則一致。
//
// 兩邊分岔 = tools/measure_funnel.py 量出來的成本不成立，所以這支測試是
// 那份成本數字的前提。用法：
//     node tools/test_parity.js <cues.json>
// 輸出 JSON 到 stdout，由 tools/test_parity.py 比對。

const fs = require('fs');

// 直接從 content.js 原始碼取出這幾段，而不是另外複製一份 ——
// 複製品會跟本體悄悄分岔，那正是這支測試要防的事。
const src = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');

// 取兩段：常數（WORD_RE / STOPWORDS）與切詞函式。中間的 bridge / IndexedDB
// 程式碼會用到 window 與 indexedDB，node 底下不存在，所以跳過。
function slice(fromAnchor, toAnchor) {
  const a = src.indexOf(fromAnchor);
  const b = src.indexOf(toAnchor, a + 1);
  if (a < 0 || b < 0) {
    console.error(`找不到擷取錨點：${a < 0 ? fromAnchor : toAnchor}\n` +
                  'content.js 的結構變了，請更新這支測試。');
    process.exit(2);
  }
  return src.slice(a, b);
}

const consts = slice('const WORD_RE =', 'const glossState = {');
const funcs = slice('// ---------- 切詞與過濾', '// ---------- 預跑');

// const/let 在 eval 裡是區塊作用域，不會外洩，所以包成函式再回傳需要的符號。
// glossState 由外部注入（這幾支函式只用到 .wordlist，測試給個空殼即可）。
const { WORD_RE, STOPWORDS, normalizeWord, lemmaCandidates } =
  new Function('glossState', `
    ${consts}
    ${funcs}
    return { WORD_RE, STOPWORDS, normalizeWord, lemmaCandidates };
  `)({ wordlist: {} });

const cues = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

const firstSeen = new Map();
let total = 0;
for (const cue of cues) {
  for (const m of cue.text.matchAll(WORD_RE)) {
    total++;
    const k = normalizeWord(m[0]);
    if (!firstSeen.has(k)) firstSeen.set(k, 1);
  }
}
const distinct = [...firstSeen.keys()];
const targets = distinct.filter(w => !STOPWORDS.has(w));

const probes = ['crossed', 'running', 'making', 'studies', 'Alice’s',
                'well-known', "don't", 'bed', 'happiest', 'quickly'];

process.stdout.write(JSON.stringify({
  total,
  distinct: distinct.sort(),
  targets: targets.sort(),
  lemmas: Object.fromEntries(probes.map(w => [w, lemmaCandidates(w)])),
}));
