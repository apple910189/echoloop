// 驗證 iOS 原生橋接的網頁那一半。
//
// 這條路徑的另一半在 Swift 裡，開發機上跑不到（沒有實機，Simulator 也登不了
// YouTube）。所以網頁這半必須自己測得起來 —— 否則整條路唯一的驗證方式就是
// 「裝到手機上看它動不動」，而那在壞掉時完全指不出是哪一段。
//
// 測的是三件事：
//   1. 有原生 handler 時，LLM 請求真的從那裡出去（而不是 postMessage 進黑洞）
//   2. 儲存／雲端訊息**不會**送給 Swift，直接回 nostore ——
//      讓它們去等逾時的話，每個動作都會莫名其妙卡好幾秒，而呼叫端不看回傳值
//   3. store:false 之後快取留在 IndexedDB，雲端同步整條關掉
//
//     node tools/test_native_bridge.js

const fs = require('fs');

const llmSrc = fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8');
const contentSrc = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

// ---------- 假 DOM：只要夠 content.js 在 top-level 跑完 ----------

function stubEl() {
  const node = {
    style: {}, dataset: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild: (c) => c, append() {}, remove() {}, replaceChildren() {},
    addEventListener() {}, removeEventListener() {}, setAttribute() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
    querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    insertBefore: (c) => c, contains: () => false, focus() {}, blur() {},
  };
  return node;
}

function makeEnv({ withNative }) {
  const store = new Map();
  const posted = [];        // 送給 Swift 的每一則訊息
  const pagePosted = [];    // 送給 bridge.js 的（擴充功能那條路）

  const win = {
    __echoloopLoaded: false,
    innerWidth: 390, innerHeight: 844,
    location: { hostname: 'm.youtube.com', href: 'https://m.youtube.com/watch?v=x',
                pathname: '/watch', origin: 'https://m.youtube.com', search: '?v=x' },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    addEventListener() {}, removeEventListener() {},
    postMessage: (msg) => pagePosted.push(msg),
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    getComputedStyle: () => ({}),
    ResizeObserver: class { observe() {} disconnect() {} },
    history: {},
  };
  if (withNative) {
    win.webkit = { messageHandlers: { echoloop: { postMessage: (m) => posted.push(m) } } };
  } else {
    // iOS Safari 裡 window.webkit 也在，只是沒有我們註冊的 handler
    win.webkit = { messageHandlers: {} };
  }

  const doc = {
    documentElement: stubEl(), head: stubEl(), body: stubEl(),
    createElement: () => stubEl(), createTextNode: () => ({}),
    createDocumentFragment: () => stubEl(),
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}, elementFromPoint: () => null,
  };

  class FakeXHR { open() {} send() {} addEventListener() {} setRequestHeader() {} }

  // llm.js 掛在 self 上；content.js 用裸識別字讀它，所以當參數傳進去
  const llmScope = {};
  new Function('self', llmSrc)(llmScope);

  new Function('window', 'document', 'localStorage', 'location', 'navigator',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver',
    'getComputedStyle', 'console', 'MutationObserver', 'XMLHttpRequest', 'fetch',
    'indexedDB', 'history', 'EchoLoopLLM', contentSrc)(
    win, doc, win.localStorage, win.location, { userAgent: 'node' },
    win.setTimeout, win.clearTimeout, win.setInterval, win.clearInterval,
    win.requestAnimationFrame, win.cancelAnimationFrame, win.ResizeObserver,
    win.getComputedStyle, { ...console, log() {}, info() {}, warn() {}, error() {} },
    class { observe() {} disconnect() {} },
    FakeXHR, async () => ({ ok: false, status: 404, text: async () => '' }),
    { open: () => ({ addEventListener() {} }) },
    { pushState() {}, replaceState() {} },
    llmScope.EchoLoopLLM);

  return { win, posted, pagePosted, el: win.__echoloop };
}

// Swift 回覆：照訊息裡的 reqId 回呼
const reply = (win, msg, res) => win.__echoloopNative.resolve(msg.reqId, res);
const fail = (win, msg, m, code) => win.__echoloopNative.reject(msg.reqId, m, code);
const tick = () => new Promise(r => setTimeout(r, 5));
const anthropicOk = (payload) => ({
  status: 200,
  text: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(payload) }],
                         usage: { input_tokens: 5, output_tokens: 5 }, stop_reason: 'end_turn' }),
});

(async () => {
  console.log('沒有原生 handler（iOS Safari、桌面）：一切照舊走 postMessage');
  {
    const { el, posted, pagePosted } = makeEnv({ withNative: false });
    await tick();   // 開頁的探測排在設定讀完之後（microtask），先讓它送出去
    check('沒有掛上原生橋', el.nativeBridge === false, el.nativeBridge);
    el.callBridge({ type: 'gloss', entries: [] }, 50);
    await tick();
    // 開頁時 content.js 自己會先探測一次，所以這裡不是第一則 —— 看最後一則就好
    const sent = pagePosted[pagePosted.length - 1];
    check('請求走 window.postMessage', Boolean(sent) && sent.payload.type === 'gloss', sent);
    check('沒有東西送給 Swift', posted.length === 0, posted.length);
  }

  const { win, el, posted, pagePosted } = makeEnv({ withNative: true });
  const last = () => posted[posted.length - 1];
  await tick();   // 同上：讓開頁那次探測先送出

  console.log('有原生 handler：探測金鑰狀態');
  check('掛上了原生橋', el.nativeBridge === true);
  {
    const p = el.probeBridge();
    await tick();
    check('問的是 keyState', last() && last().type === 'keyState', last());
    reply(win, last(), { hasKey: true });
    check('探測成功', (await p) === true);
    check('hasBridge = true', el.glossState.hasBridge === true);
    check('hasKey 帶回來了', el.glossState.hasKey === true);
    check('但沒有儲存層', el.glossState.bridgeStore === false);
  }

  console.log('能力回報的後果：快取留在 IndexedDB，雲端整條關掉');
  check('cacheBackend 是 idb', el.cacheBackend() === 'idb', el.cacheBackend());
  check('hasCloud 是 false', el.hasCloud() === false);

  console.log('詞義：請求真的從 Swift 那條路出去');
  {
    const p = el.callBridge({ type: 'gloss', entries: [{ i: 0, word: 'endorse', ctx: 'he endorsed' }] });
    await tick();
    const m = last();
    check('type 是 anthropic', m.type === 'anthropic', m.type);
    check('body 是組好的 Messages API 請求', Boolean(m.body && m.body.model && m.body.messages), Object.keys(m.body || {}));
    check('body 裡沒有金鑰', !JSON.stringify(m.body).match(/api[-_]?key|sk-ant/i));
    reply(win, m, anthropicOk({ items: [{ i: 0, g: '背書', amb: false }] }));
    const res = await p;
    check('解析後的 items 回得來', res.ok && res.items[0].g === '背書', res);
  }

  console.log('提問：模型與 effort 照樣送出去');
  {
    const p = el.callBridge({ type: 'ask', model: 'claude-sonnet-5', context: 'ctx',
                              messages: [{ role: 'user', text: '這句什麼意思' }] });
    await tick();
    const m = last();
    check('用了指定的模型', m.body.model === 'claude-sonnet-5', m.body.model);
    check('帶 effort', m.body.output_config && m.body.output_config.effort === 'low', m.body.output_config);
    reply(win, m, { status: 200, text: JSON.stringify({
      content: [{ type: 'text', text: '是公開表態支持。' }],
      usage: { input_tokens: 9, output_tokens: 4 }, stop_reason: 'end_turn' }) });
    const res = await p;
    check('回純文字', res.ok && res.text.includes('公開表態'), res);
  }

  console.log('Swift 回報失敗：code 要原樣帶出來，不能一律變成網路錯誤');
  {
    const p = el.callBridge({ type: 'gloss', entries: [{ i: 0, word: 'a', ctx: '' }] });
    await tick();
    fail(win, last(), '沒有設定金鑰', 'nokey');
    const res = await p;
    check('code 是 nokey', !res.ok && res.code === 'nokey', res);
  }
  {
    const p = el.callBridge({ type: 'gloss', entries: [{ i: 0, word: 'a', ctx: '' }] });
    await tick();
    reply(win, last(), { status: 401, text: '{"error":{"message":"bad key"}}' });
    const res = await p;
    check('HTTP 401 仍然對應成 auth', res.code === 'auth', res);
  }

  console.log('儲存與雲端訊息：不送給 Swift，也不等逾時');
  {
    const before = posted.length;
    const t0 = Date.now();
    const results = await Promise.all(['cacheGet', 'cachePut', 'transGet', 'transPut',
                                       'videoGet', 'syncPush', 'pulledState', 'askHistory']
      .map(type => el.callBridge({ type })));
    check('一則都沒送出去', posted.length === before, posted.length - before);
    check('全部回 nostore', results.every(r => !r.ok && r.code === 'nostore'),
      results.map(r => r.code));
    check('立刻回，不是等到逾時', Date.now() - t0 < 1000, Date.now() - t0);
  }

  console.log('原生橋在的時候，不該再有東西掉進 postMessage 那條路');
  check('pagePosted 全程是空的', pagePosted.length === 0, pagePosted.length);

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
