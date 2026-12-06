// 驗證「刪除全部」之後，YouTube 頁面那一側的清理（content.js 的 checkWipe / wipePageData）。
//
//     node tools/test_wipe_page.js
//
// 設定、選段、用量住在 youtube.com 的 localStorage，service worker 碰不到，只能由
// 頁面自己清。這裡守兩件事：
//   1. 清得掉：echoloop- 開頭的鍵全部消失，別人的鍵不動，舊的 IndexedDB 一併刪掉
//   2. 清完不會再寫回去：這一頁記憶體裡還有刪除前的設定與詞義，重新整理之前
//      存設定、寫快取、排同步一律不做 —— 否則剛刪的東西幾秒後就回到雲端
//
// 做法跟 test_native_bridge.js 一樣：假的 window / document 把 content.js 真的跑起來，
// 再假扮 bridge.js 回覆 postMessage。

const fs = require('fs');

const llmSrc = fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8');
const contentSrc = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

function stubEl() {
  return {
    style: {}, dataset: {}, children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild: (c) => c, append() {}, remove() {}, replaceChildren() {},
    addEventListener() {}, removeEventListener() {}, setAttribute() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
    querySelector: () => null, querySelectorAll: () => [], closest: () => null,
    insertBefore: (c) => c, contains: () => false, focus() {}, blur() {},
  };
}

// bridge 的回覆由 respond(payload) 決定；回 undefined 就是不回（讓它逾時）
function makeEnv({ stored = {}, respond }) {
  const store = new Map(Object.entries(stored));
  const sent = [];             // 真的送進 bridge 的 payload
  const listeners = [];
  const deletedDbs = [];

  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    key: (i) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  };

  const win = {
    __echoloopLoaded: false,
    innerWidth: 1280, innerHeight: 800,
    location: { hostname: 'www.youtube.com', href: 'https://www.youtube.com/watch?v=x',
                pathname: '/watch', origin: 'https://www.youtube.com', search: '?v=x' },
    localStorage,
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    removeEventListener() {},
    postMessage: (msg) => {
      if (!msg || msg.type !== 'echoloop-gloss-req') return;
      sent.push(msg.payload);
      const res = respond(msg.payload);
      if (res === undefined) return;
      setTimeout(() => listeners.forEach(fn => fn({
        source: win, data: { type: 'echoloop-gloss-res', reqId: msg.reqId, payload: res },
      })), 0);
    },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    getComputedStyle: () => ({}),
    ResizeObserver: class { observe() {} disconnect() {} },
    history: {},
    webkit: undefined,
  };

  const doc = {
    documentElement: stubEl(), head: stubEl(), body: stubEl(),
    createElement: () => stubEl(), createTextNode: () => ({}),
    createDocumentFragment: () => stubEl(),
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}, elementFromPoint: () => null,
  };

  const llmScope = {};
  new Function('self', llmSrc)(llmScope);

  new Function('window', 'document', 'localStorage', 'location', 'navigator',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver',
    'getComputedStyle', 'console', 'MutationObserver', 'XMLHttpRequest', 'fetch',
    'indexedDB', 'history', 'EchoLoopLLM', contentSrc)(
    win, doc, localStorage, win.location, { userAgent: 'node' },
    win.setTimeout, win.clearTimeout, win.setInterval, win.clearInterval,
    win.requestAnimationFrame, win.cancelAnimationFrame, win.ResizeObserver,
    win.getComputedStyle, { ...console, log() {}, info() {}, warn() {}, error() {} },
    class { observe() {} disconnect() {} },
    class { open() {} send() {} addEventListener() {} setRequestHeader() {} },
    async () => ({ ok: false, status: 404, text: async () => '' }),
    { open: () => ({ addEventListener() {} }), deleteDatabase: (n) => deletedDbs.push(n) },
    { pushState() {}, replaceState() {} },
    llmScope.EchoLoopLLM);

  const dispatch = (data) => listeners.forEach(fn => fn({ source: win, data }));
  return { el: win.__echoloop, store, sent, deletedDbs, dispatch };
}

const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

const OLD = {
  'echoloop-settings': JSON.stringify({ speed: 0.75 }),
  'echoloop-settings-at': '123',
  'echoloop-loops': JSON.stringify({ abc: { loops: [{ id: 1, start: 1, end: 2 }] } }),
  'echoloop-gloss-usage': JSON.stringify({ calls: 5 }),
  'echoloop-cloud-seeded': '1',
  'yt-player-volume': '{"volume":100}',     // YouTube 自己的，不能碰
};

const epochIs = (epoch) => (p) => {
  if (p.type === 'wipeEpoch') return { ok: true, epoch };
  if (p.type === 'getKeyState') return { ok: true, hasKey: true, store: true };
  return { ok: true };
};

(async () => {
  console.log('有比頁面更新的刪除：清掉');
  {
    const env = makeEnv({ stored: OLD, respond: epochIs(1000) });
    const wiped = await env.el.checkWipe();
    check('回報清了', wiped === true);
    const left = [...env.store.keys()].sort();
    check('echoloop- 開頭的全清掉，只留清除時間',
      JSON.stringify(left) === JSON.stringify(['echoloop-wipe-seen', 'yt-player-volume']), left);
    check('記下這次的刪除時間', env.store.get('echoloop-wipe-seen') === '1000');
    check('YouTube 自己的鍵沒動', env.store.get('yt-player-volume') === OLD['yt-player-volume']);
    check('舊的 IndexedDB 一併刪掉', env.deletedDbs.includes('echoloop'), env.deletedDbs);
    check('這一頁進入「不寫」狀態', env.el.pageWiped === true);

    console.log('清完之後到重新整理之前：什麼都不寫');
    env.el.state.speed = 2;
    env.el.saveSettings();
    check('存設定不會寫回 localStorage', !env.store.has('echoloop-settings'), [...env.store.keys()]);
    env.el.recordUsage({ input_tokens: 10, output_tokens: 10 }, null, { feature: 'gloss' });
    check('記用量不會寫回 localStorage', !env.store.has('echoloop-gloss-usage'));
    const before = env.sent.length;
    for (const type of ['cachePut', 'videoPut', 'transPut', 'askCachePut', 'syncPush', 'cacheImport']) {
      const r = await env.el.callBridge({ type }, 100);
      check(`${type} 不送出，回 wiped`, r && r.code === 'wiped', r);
    }
    check('上面那些一則都沒送進 bridge', env.sent.length === before, env.sent.slice(before));
    const r = await env.el.callBridge({ type: 'cacheGet', words: ['x'] }, 100);
    check('讀取照常送出（查字還是能用）',
      r && r.ok && env.sent.slice(before).some(p => p.type === 'cacheGet'), env.sent.slice(before));

    console.log('同一次刪除不會清第二次');
    env.store.set('echoloop-settings', '{"speed":1.25}');   // 假裝重新整理後又存了一次
    check('checkWipe 回 false', (await env.el.checkWipe()) === false);
    check('新存的設定還在', env.store.get('echoloop-settings') === '{"speed":1.25}');
  }

  console.log('頁面已經清過這次的刪除：不動');
  {
    const env = makeEnv({ stored: { ...OLD, 'echoloop-wipe-seen': '1000' }, respond: epochIs(1000) });
    check('checkWipe 回 false', (await env.el.checkWipe()) === false);
    check('設定還在', env.store.has('echoloop-settings'));
    check('照常可以寫', env.el.pageWiped === false);
  }

  console.log('從來沒有刪過（epoch = 0）：不動');
  {
    const env = makeEnv({ stored: OLD, respond: epochIs(0) });
    check('checkWipe 回 false', (await env.el.checkWipe()) === false);
    check('設定還在', env.store.has('echoloop-settings'));
  }

  console.log('舊版擴充功能不認得 wipeEpoch（不回）：不動，也不卡住');
  {
    const env = makeEnv({ stored: OLD, respond: (p) => (p.type === 'wipeEpoch' ? { ok: false, code: 'badreq' } : { ok: true }) });
    check('checkWipe 回 false', (await env.el.checkWipe()) === false);
    check('設定還在', env.store.has('echoloop-settings'));
  }

  console.log('分頁開著的時候按了刪除：bridge 轉告 echoloop-wiped');
  {
    const env = makeEnv({ stored: OLD, respond: epochIs(2000) });
    env.dispatch({ type: 'echoloop-wiped' });
    await tick(30);
    check('清掉了', !env.store.has('echoloop-settings') && env.el.pageWiped === true, [...env.store.keys()]);
  }

  console.log('開頁時探測橋接：先比對刪除時間，才宣告橋接可用');
  {
    const env = makeEnv({ stored: OLD, respond: epochIs(3000) });
    // 開頁時 content.js 可能已經自己探測過；重設成「還沒探測」再走一次
    env.el.glossState.hasBridge = null;
    const ok = await env.el.probeBridge();
    check('探測成功', ok === true);
    check('探測完成時舊資料已經清掉', !env.store.has('echoloop-settings') && env.el.pageWiped === true);
    check('探測過程中問了 wipeEpoch', env.sent.some(p => p.type === 'wipeEpoch'));
  }

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
