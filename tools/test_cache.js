// 驗證 extension/background.js 的詞義快取行為。
//
// 這一層決定「已經花錢查過的字會不會再被查一次」，所以合併規則、版本比較、
// 影片汰換都必須有測試守著 —— 它們一旦壞掉，症狀是帳單默默變貴，不會報錯。
//
//     node tools/test_cache.js
//
// 做法：用假的 chrome.storage.local 把 background.js 跑起來，再走它真正的
// onMessage 介面下指令。不複製一份邏輯來測（複製品會跟本體悄悄分岔）。

const fs = require('fs');

const src = fs.readFileSync(__dirname + '/../extension/background.js', 'utf8');
// background.js 在真的 service worker 裡是用 importScripts('llm.js') 把 LLM 請求層
// 載進同一個全域範圍的。這裡沒有 importScripts，所以自己載一次再當參數傳進去 ——
// 少了這一步，background.js 會退回 code:'nollm' 的樁，而測試看起來只是「回傳怪怪的」。
const EchoLoopLLM = (() => {
  const scope = {};
  new Function('self', fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8'))(scope);
  return scope.EchoLoopLLM;
})();

const store = new Map();
let listener = null;

const chrome = {
  action: { onClicked: { addListener() {} } },
  scripting: { executeScript: async () => [] },
  tabs: { query: async () => [] },
  runtime: {
    getURL: (p) => p,
    onMessage: { addListener: (fn) => { listener = fn; } },
    // 重載後自動重新注入 bridge 用的（見 background.js 的 reinjectBridge）。
    // 這支測試不驗那條路徑，但少了樁 background.js 會在 top-level 就掛掉。
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
  },
  storage: {
    local: {
      async get(keys) {
        if (keys === null) return Object.fromEntries(store);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (store.has(k)) out[k] = store.get(k);
        return out;
      },
      async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
      async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) store.delete(k); },
      async getBytesInUse() { return JSON.stringify(Object.fromEntries(store)).length; },
    },
  },
};

// background.js 開頭會讀 dev-key.json；測試不碰網路也不碰金鑰。
new Function('chrome', 'fetch', 'console', 'EchoLoopLLM', src)(
  chrome,
  async () => ({ ok: false, status: 404 }),
  { ...console, info() {}, warn() {} },
);

const send = (msg) => new Promise((resolve) => {
  if (!listener(msg, {}, resolve)) resolve(undefined);
});

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

(async () => {
  console.log('全域字義：寫入與讀取');
  await send({ type: 'cachePut', entries: [{ word: 'crossed', g: '越過', v: 3 }, { word: 'bank', g: '銀行', v: 3 }] });
  let r = await send({ type: 'cacheGet', words: ['crossed', 'bank', 'nope'] });
  check('命中已寫入的字', r.hits.crossed.g === '越過' && r.hits.bank.g === '銀行', r.hits);
  check('沒寫過的字不回傳', !r.hits.nope);
  check('帶回 prompt 版本（供惰性汰換判斷）', r.hits.crossed.v === 3, r.hits.crossed);

  console.log('單片字義：含多義字，重看同一部不必重查');
  await send({ type: 'videoPut', key: 'abc123|en', words: { mean: '刻薄', run: '經營' }, v: 3 });
  r = await send({ type: 'videoGet', key: 'abc123|en' });
  check('讀回整包', r.entry.words.mean === '刻薄' && r.entry.words.run === '經營', r.entry);
  check('不同影片互不干擾', (await send({ type: 'videoGet', key: 'zzz|en' })).entry === null);

  console.log('整句翻譯：一次只翻一句，寫入必須是併入');
  await send({ type: 'transPut', key: 'abc123|en', sents: { h1: '第一句' } });
  await send({ type: 'transPut', key: 'abc123|en', sents: { h2: '第二句' } });
  r = await send({ type: 'transGet', key: 'abc123|en' });
  check('後寫入不蓋掉先前翻過的句子', r.entry.sents.h1 === '第一句' && r.entry.sents.h2 === '第二句', r.entry);
  check('沒翻過的影片回 null', (await send({ type: 'transGet', key: 'zzz|en' })).entry === null);

  // 清除是唯一會讓使用者重付一次錢的操作，所以範圍不能溢出：只有指定的那一部，
  // 而且鍵要從 LRU 佇列拿掉 —— 留著的話佇列會有一個指向空白的名字，白佔 60 部的額度
  console.log('清除單一影片的譯文');
  await send({ type: 'transPut', key: 'other|en', sents: { h9: '別部影片' } });
  const del = await send({ type: 'transDel', key: 'abc123|en' });
  check('回報清掉幾句', del.count === 2, del);
  check('這部影片的譯文沒了', (await send({ type: 'transGet', key: 'abc123|en' })).entry === null);
  check('別部影片不受影響',
    (await send({ type: 'transGet', key: 'other|en' })).entry.sents.h9 === '別部影片');
  check('鍵一併從 LRU 佇列移除',
    !(store.get('trIndex') || []).includes('tr:abc123|en'), store.get('trIndex'));
  check('清掉之後還能重新翻回來',
    (await send({ type: 'transPut', key: 'abc123|en', sents: { h1: '第一句' } })).count === 1);
  await send({ type: 'transPut', key: 'abc123|en', sents: { h2: '第二句' } });
  await send({ type: 'transDel', key: 'other|en' });   // 收掉這一段用的 fixture

  // 提問回答跟翻譯一樣是「一次一則」寫進來的，覆蓋式寫入會把同一部影片先前
  // 問過的其他句子全部弄丟 —— 每一則都是分開付過錢的。
  console.log('提問快取：一次寫一則，寫入必須是併入');
  await send({ type: 'askCachePut', key: 'abc123|en', answers: { k1: '第一則回答' } });
  await send({ type: 'askCachePut', key: 'abc123|en', answers: { k2: '第二則回答' } });
  r = await send({ type: 'askCacheGet', key: 'abc123|en' });
  check('後寫入不蓋掉先前的回答',
    r.entry.answers.k1 === '第一則回答' && r.entry.answers.k2 === '第二則回答', r.entry);
  check('沒問過的影片回 null', (await send({ type: 'askCacheGet', key: 'zzz|en' })).entry === null);
  check('提問走自己的 LRU 佇列（不跟翻譯／字義搶 60 部的額度）',
    (store.get('askIndex') || []).includes('ask:abc123|en'), store.get('askIndex'));

  console.log('匯入：合併而非覆蓋');
  const imp1 = await send({
    type: 'cacheImport',
    data: {
      words: {
        crossed: { g: '舊譯', v: 2, ts: 9e12 },   // 版本較舊 → 略過（即使時間較新）
        bank: { g: '河岸', v: 3, ts: 9e12 },       // 同版本、時間較新 → 更新
        novel: { g: '小說', v: 3, ts: 1 },         // 新字 → 新增
      },
      videos: {},
    },
  });
  check('回報 新增1／更新1／略過1', imp1.added === 1 && imp1.updated === 1 && imp1.skipped === 1, imp1);
  r = await send({ type: 'cacheGet', words: ['crossed', 'bank', 'novel'] });
  check('舊版本不覆蓋新版本', r.hits.crossed.g === '越過', r.hits.crossed);
  check('同版本取較新者', r.hits.bank.g === '河岸', r.hits.bank);
  check('新字被加入', r.hits.novel.g === '小說', r.hits.novel);

  const imp2 = await send({ type: 'cacheImport', data: { words: { fresh: { g: '新鮮', v: 3, ts: 2 } }, videos: {} } });
  check('重複匯入不會重算既有的字', imp2.added === 1 && imp2.updated === 0, imp2);

  const imp3 = await send({
    type: 'cacheImport',
    data: {
      words: {},
      videos: {},
      trans: { 'abc123|en': { sents: { h1: '別的版本', h3: '第三句' }, ts: 9e12 } },
    },
  });
  check('匯入翻譯：只補沒有的句子', imp3.sents === 1, imp3);
  r = await send({ type: 'transGet', key: 'abc123|en' });
  check('自己翻過的句子不被匯入蓋掉', r.entry.sents.h1 === '第一句', r.entry);
  check('匯入補上缺的句子', r.entry.sents.h3 === '第三句', r.entry);

  // 提問回答不排進同步佇列，也就不會從雲端補回來 —— 匯出檔是它唯一的備援
  const imp4 = await send({
    type: 'cacheImport',
    data: {
      words: {},
      videos: {},
      ask: { 'abc123|en': { answers: { k1: '別的版本', k3: '第三則回答' }, ts: 9e12 } },
    },
  });
  check('匯入回答：只補沒有的那幾則', imp4.answers === 1, imp4);
  r = await send({ type: 'askCacheGet', key: 'abc123|en' });
  check('自己問過的回答不被匯入蓋掉', r.entry.answers.k1 === '第一則回答', r.entry);
  check('匯入補上缺的回答', r.entry.answers.k3 === '第三則回答', r.entry);
  const imp5 = await send({ type: 'cacheImport', data: { words: {}, videos: {} } });
  check('舊版匯出檔沒有 ask 這一欄也不會炸', imp5.answers === 0, imp5);

  console.log('匯出');
  const exp = await send({ type: 'cacheExport' });
  check('匯出全部全域字', Object.keys(exp.words).length === 4, Object.keys(exp.words));
  check('匯出單片字', Object.keys(exp.videos).length === 1, Object.keys(exp.videos));
  check('匯出翻譯', Object.keys(exp.trans['abc123|en'].sents).length === 3, exp.trans);
  check('匯出提問回答', Object.keys(exp.ask['abc123|en'].answers).length === 3, exp.ask);
  check('vidIndex 這類內部鍵不混進詞庫', !exp.words.vidIndex && !exp.videos.vidIndex);

  console.log('單片快取汰換：上限 60 部');
  for (let i = 0; i < 65; i++) {
    await send({ type: 'videoPut', key: `v${i}|en`, words: { a: '甲' }, v: 3 });
  }
  const stats = await send({ type: 'cacheStats' });
  check('影片數不超過上限', stats.videos === 60, stats);
  check('最舊的被汰換', (await send({ type: 'videoGet', key: 'v0|en' })).entry === null);
  check('最新的還在', (await send({ type: 'videoGet', key: 'v64|en' })).entry !== null);
  check('全域字義不受影片汰換影響', stats.words === 4, stats);
  check('字義汰換不影響翻譯（兩條佇列分開）',
    (await send({ type: 'transGet', key: 'abc123|en' })).entry !== null);
  check('統計回報已翻句數', stats.sents === 3, stats);

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
