// 驗證設定、選段、用量從 youtube.com 的 localStorage 搬進 chrome.storage.local。
//
//     node tools/test_page_store.js
//
// 真的 content.js 加上真的 bridge.js，共用一個假 window（postMessage 非同步送達，
// 跟瀏覽器一樣）與一個假 chrome.storage（onChanged 會通知每一個分頁的 bridge）。
// 守的是幾件做錯了不會報錯、只會默默掉資料的事：
//   1. 搬家：舊資料搬得過來；已經有的不被舊的蓋掉；確定寫進去之前不刪 localStorage；
//      「刪除全部」之前留下的舊資料不能搬（搬了等於把刪掉的救回來）
//   2. 開頁時還沒讀到存放處那一份之前，不能寫上去 —— 那是拿預設值蓋掉用戶的設定
//   3. 兩個分頁同時記用量，次數不能互相吃掉
//   4. bridge 的白名單：YouTube 頁面腳本讀不到、也寫不了登入 token 與 API 金鑰
//   5. 擴充功能裡不再往 localStorage 寫這幾樣

const fs = require('fs');

const llmSrc = fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8');
const contentSrc = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');
const bridgeSrc = fs.readFileSync(__dirname + '/../extension/bridge.js', 'utf8');

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

const SECRET_SESSION = { access_token: 'ACCESS-SECRET', refresh_token: 'REFRESH-SECRET' };
const SECRET_KEY = 'sk-ant-api03-SECRETSECRET-key1';

// 擴充功能那一側：一份 chrome.storage.local，所有分頁的 bridge 共用
// slowEcho：onChanged 依序越來越晚送達（順序不變）。真的 Chrome 也不保證它多快到，
// 拉開來才看得到「第一筆的回聲在第二筆寫完之後才到」那一瞬間
function makeExtension(initial = {}, { failSetFor = null, slowEcho = false } = {}) {
  let echoN = 0;
  const store = new Map(Object.entries(clone(initial)));
  const changeListeners = [];
  const local = {
    async get(keys) {
      if (keys === null) return clone(Object.fromEntries(store));
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (store.has(k)) out[k] = clone(store.get(k));
      return out;
    },
    async set(obj) {
      if (failSetFor && Object.keys(obj).some(k => failSetFor.has(k))) throw new Error('QUOTA_BYTES quota exceeded');
      const changes = {};
      for (const [k, v] of Object.entries(obj)) {
        changes[k] = { oldValue: clone(store.get(k)), newValue: clone(v) };
        store.set(k, clone(v));
      }
      const delay = slowEcho ? 10 + 20 * echoN++ : 0;
      setTimeout(() => changeListeners.forEach(fn => fn(changes, 'local')), delay);
    },
    async remove(keys) {
      const changes = {};
      for (const k of (Array.isArray(keys) ? keys : [keys])) {
        if (!store.has(k)) continue;
        changes[k] = { oldValue: store.get(k) };
        store.delete(k);
      }
      setTimeout(() => changeListeners.forEach(fn => fn(changes, 'local')), 0);
    },
  };
  // service worker 的替身：只回 content.js 開頁時會問的幾種
  const sendMessage = (payload, cb) => {
    setTimeout(async () => {
      if (payload.type === 'getKeyState') return cb({ ok: true, hasKey: true, store: true });
      if (payload.type === 'wipeEpoch') {
        return cb({ ok: true, epoch: Number(store.get('wipeEpoch')) || 0 });
      }
      if (payload.type === 'pulledState') return cb({ ok: true, state: null });
      return cb({ ok: true });
    }, 1);
  };
  const chrome = {
    runtime: { sendMessage, lastError: undefined },
    storage: { local, onChanged: { addListener: (fn) => changeListeners.push(fn) } },
  };
  return { store, chrome, local };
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

// 一個 YouTube 分頁。ext = null 表示沒有擴充功能（userscript）
function makeTab({ ext, legacy = {}, isExt = true, withBridge = true }) {
  const ls = new Map(Object.entries(legacy));
  const listeners = [];
  const localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
    key: (i) => [...ls.keys()][i] ?? null,
    get length() { return ls.size; },
  };
  const posted = [];
  const win = {
    __echoloopLoaded: false,
    __echoloopExt: isExt ? true : undefined,
    innerWidth: 1280, innerHeight: 800,
    location: { hostname: 'www.youtube.com', href: 'https://www.youtube.com/watch?v=x',
                pathname: '/watch', origin: 'https://www.youtube.com', search: '?v=x' },
    localStorage,
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    removeEventListener() {},
    postMessage: (msg) => {
      posted.push(clone(msg));
      const data = clone(msg);
      setTimeout(() => listeners.slice().forEach(fn => fn({ source: win, data })), 0);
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

  const loadBridge = () => new Function('window', 'chrome', bridgeSrc)(win, ext.chrome);
  if (withBridge && ext) loadBridge();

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
    { open: () => ({ addEventListener() {} }), deleteDatabase() {} },
    { pushState() {}, replaceState() {} },
    llmScope.EchoLoopLLM);

  // 假扮 YouTube 自己的頁面腳本：直接對 bridge 送 kv 請求
  const pageScript = (req) => new Promise((resolve) => {
    const reqId = 'evil-' + Math.random();
    const fn = (e) => {
      if (e.data && e.data.type === 'echoloop-kv-res' && e.data.reqId === reqId) resolve(e.data);
    };
    listeners.push(fn);
    win.postMessage({ type: 'echoloop-kv-req', reqId, ...req });
  });

  return { el: win.__echoloop, ls, win, posted, loadBridge, pageScript };
}

const LEGACY = {
  'echoloop-settings': JSON.stringify({ speed: 0.75, seekSec: 3 }),
  'echoloop-settings-at': '1700000000000',
  'echoloop-loops': JSON.stringify({ abc: { ts: 1, loops: [{ id: 1, start: 1, end: 2, text: 'hi' }] } }),
  'echoloop-gloss-usage': JSON.stringify({ date: '2020-01-01', calls: 3, totalUsd: 1.5, totalCalls: 40 }),
  'echoloop-cloud-seeded': '1',
  'echoloop-gloss-migrated': '1',       // 這個描述的是 youtube.com 的 IndexedDB，留在原地
  'yt-player-volume': '{"volume":100}', // YouTube 自己的，不能碰
};
const PAGE_KEYS = ['echoloop-settings', 'echoloop-settings-at', 'echoloop-loops',
  'echoloop-gloss-usage', 'echoloop-cloud-seeded'];

(async () => {
  console.log('第一次開頁：舊資料從 localStorage 搬進擴充功能儲存');
  {
    const ext = makeExtension({ sbSession: SECRET_SESSION });
    const tab = makeTab({ ext, legacy: LEGACY });
    check('讀得到', (await tab.el.pageStoreLoaded) === true);
    await tick();
    check('設定生效（速度 0.75）', tab.el.state.speed === 0.75, tab.el.state.speed);
    check('設定搬進去了，而且是物件不是字串',
      ext.store.get('echoloop-settings') && ext.store.get('echoloop-settings').speed === 0.75,
      ext.store.get('echoloop-settings'));
    check('五個鍵都搬了', PAGE_KEYS.every(k => ext.store.has(k)), [...ext.store.keys()]);
    check('時間戳是數字', ext.store.get('echoloop-settings-at') === 1700000000000);
    check('累計花費帶過來了', ext.store.get('echoloop-gloss-usage').totalUsd === 1.5);
    check('localStorage 裡的那五個刪掉了', PAGE_KEYS.every(k => !tab.ls.has(k)), [...tab.ls.keys()]);
    check('YouTube 自己的鍵沒動', tab.ls.get('yt-player-volume') === LEGACY['yt-player-volume']);
    check('IndexedDB 搬家旗標留在原地', tab.ls.get('echoloop-gloss-migrated') === '1');
    check('選段讀得到', tab.el.readAllSegs().abc && tab.el.readAllSegs().abc.loops.length === 1);

    console.log('之後的寫入：只進擴充功能儲存，不再碰 localStorage');
    tab.el.state.speed = 1.5;
    tab.el.saveSettings();
    await tick();
    check('存進擴充功能儲存', ext.store.get('echoloop-settings').speed === 1.5, ext.store.get('echoloop-settings'));
    check('localStorage 沒有被寫回', !tab.ls.has('echoloop-settings') && !tab.ls.has('echoloop-settings-at'));
    tab.el.recordUsage({ input_tokens: 10, output_tokens: 10 }, null, { feature: 'gloss' });
    await tick();
    check('用量進擴充功能儲存', ext.store.get('echoloop-gloss-usage').totalCalls === 41,
      ext.store.get('echoloop-gloss-usage'));
    check('用量沒寫回 localStorage', !tab.ls.has('echoloop-gloss-usage'));
  }

  console.log('擴充功能儲存已經有了：以它為準，localStorage 的舊副本丟掉');
  {
    const ext = makeExtension({ 'echoloop-settings': { speed: 2 }, 'echoloop-settings-at': 5 });
    const tab = makeTab({ ext, legacy: LEGACY });
    await tab.el.pageStoreLoaded; await tick();
    check('用的是擴充功能那份', tab.el.state.speed === 2, tab.el.state.speed);
    check('沒被舊的蓋掉', ext.store.get('echoloop-settings').speed === 2);
    check('沒有的鍵照樣從舊的補', ext.store.get('echoloop-loops') && ext.store.get('echoloop-loops').abc);
    check('localStorage 清乾淨', PAGE_KEYS.every(k => !tab.ls.has(k)), [...tab.ls.keys()]);
  }

  console.log('「刪除全部」之前留下的舊資料：不搬');
  {
    const ext = makeExtension({ wipeEpoch: 2000 });
    const tab = makeTab({ ext, legacy: { ...LEGACY, 'echoloop-wipe-seen': '1000' } });
    await tab.el.pageStoreLoaded; await tick(50);
    // echoloop-cloud-seeded 會在開頁同步時重新寫上（它是旗標，不是用戶資料），不看它
    check('一個都沒搬進去', PAGE_KEYS.filter(k => k !== 'echoloop-cloud-seeded').every(k => !ext.store.has(k)),
      [...ext.store.keys()]);
    check('localStorage 那份也刪了', PAGE_KEYS.every(k => !tab.ls.has(k)), [...tab.ls.keys()]);
    check('用的是預設值', tab.el.state.speed === 1, tab.el.state.speed);
    check('記下這次刪除', tab.ls.get('echoloop-wipe-seen') === '2000');
    check('這是新開的頁，照常可以寫', tab.el.pageWiped === false);
    tab.el.state.speed = 1.25;
    tab.el.saveSettings();
    await tick();
    check('寫得進去', ext.store.get('echoloop-settings') && ext.store.get('echoloop-settings').speed === 1.25);
  }

  console.log('刪除之後才寫的舊資料（例如還沒更新前的另一個分頁）：照搬');
  {
    const ext = makeExtension({ wipeEpoch: 2000 });
    const tab = makeTab({ ext, legacy: { ...LEGACY, 'echoloop-wipe-seen': '2000' } });
    await tab.el.pageStoreLoaded; await tick();
    check('搬進去了', ext.store.get('echoloop-settings') && ext.store.get('echoloop-settings').speed === 0.75);
  }

  console.log('搬家寫入失敗：localStorage 那份留著，下次再搬');
  {
    const ext = makeExtension({}, { failSetFor: new Set(['echoloop-settings']) });
    const tab = makeTab({ ext, legacy: LEGACY });
    await tab.el.pageStoreLoaded; await tick(50);
    check('localStorage 的設定還在', tab.ls.get('echoloop-settings') === LEGACY['echoloop-settings'], [...tab.ls.keys()]);
    check('這一頁照樣用舊設定', tab.el.state.speed === 0.75);
  }

  console.log('bridge 晚到（content script 的順序沒有保證）：等它上線再讀');
  {
    const ext = makeExtension({ 'echoloop-settings': { speed: 3 }, 'echoloop-settings-at': 9 });
    const tab = makeTab({ ext, withBridge: false });
    // 還沒讀到之前存一次設定 —— 不能把預設值寫上去
    tab.el.saveSettings();
    await tick(100);
    const t0 = Date.now();
    tab.loadBridge();   // bridge.js 會廣播 echoloop-gloss-ready
    const ok = await tab.el.pageStoreLoaded;
    const waited = Date.now() - t0;
    await tick();
    check('讀到了', ok === true);
    check('bridge 一上線就重讀，不等逾時', waited < 500, waited);
    check('用戶的設定沒被預設值蓋掉', ext.store.get('echoloop-settings').speed === 3, ext.store.get('echoloop-settings'));
    check('這一頁用的是用戶的設定', tab.el.state.speed === 3, tab.el.state.speed);
  }

  console.log('bridge 在，但開頁讀取還沒回來就先存了一次設定');
  {
    const ext = makeExtension({ 'echoloop-settings': { speed: 3 }, 'echoloop-settings-at': 9 });
    const tab = makeTab({ ext });
    tab.el.state.speed = 1;
    tab.el.saveSettings();   // 同步呼叫：讀取的請求還在路上
    await tab.el.pageStoreLoaded; await tick(50);
    check('用戶的設定沒被預設值蓋掉', ext.store.get('echoloop-settings').speed === 3, ext.store.get('echoloop-settings'));
  }

  console.log('bridge 一直不在：這一頁什麼都不寫，也不寫到 localStorage');
  {
    const ext = makeExtension({});
    const tab = makeTab({ ext, withBridge: false });
    const ok = await tab.el.pageStoreLoaded;
    check('回報讀不到', ok === false);
    tab.el.state.speed = 2;
    tab.el.saveSettings();
    await tick();
    check('沒有寫到 localStorage', !tab.ls.has('echoloop-settings'), [...tab.ls.keys()]);
  }

  console.log('兩個分頁同時記用量：次數不會互相吃掉');
  {
    const ext = makeExtension({ 'echoloop-gloss-usage': { date: new Date().toISOString().slice(0, 10), calls: 0, totalCalls: 0, totalUsd: 0 } });
    const a = makeTab({ ext });
    const b = makeTab({ ext });
    await a.el.pageStoreLoaded; await b.el.pageStoreLoaded; await tick();
    for (let i = 0; i < 3; i++) {
      a.el.recordUsage({ input_tokens: 1, output_tokens: 1 }, null, { feature: 'gloss' });
      await tick();
      b.el.recordUsage({ input_tokens: 1, output_tokens: 1 }, null, { feature: 'gloss' });
      await tick();
    }
    check('六次都算到', ext.store.get('echoloop-gloss-usage').calls === 6, ext.store.get('echoloop-gloss-usage'));
    check('兩個分頁看到的今日次數一致', a.el.readUsage().calls === 6 && b.el.readUsage().calls === 6,
      [a.el.readUsage().calls, b.el.readUsage().calls]);
  }

  console.log('自己連續寫兩次：回聲不會把記憶體倒回舊值');
  {
    const ext = makeExtension({}, { slowEcho: true });
    const tab = makeTab({ ext });
    await tab.el.pageStoreLoaded; await tick();
    tab.el.state.speed = 1.1; tab.el.saveSettings();
    tab.el.state.speed = 1.2; tab.el.saveSettings();
    // 每一輪事件迴圈都看一次：第一筆的回聲晚到時，副本會短暫倒回 1.1 ——
    // 那一瞬間記的用量、存的設定就是建立在舊值上
    const seen = [];
    for (let i = 0; i < 40; i++) { await tick(3); seen.push(tab.el.storeGet('echoloop-settings').speed); }
    check('中途從來沒有倒回 1.1', !seen.includes(1.1), seen.join(','));
    check('記憶體是最後那個值', tab.el.storeGet('echoloop-settings').speed === 1.2, tab.el.storeGet('echoloop-settings'));
    check('儲存也是', ext.store.get('echoloop-settings').speed === 1.2);
  }

  console.log('YouTube 頁面腳本拿不到憑證');
  {
    const ext = makeExtension({ sbSession: SECRET_SESSION, userApiKey: SECRET_KEY, 'echoloop-settings': { speed: 1 } });
    const tab = makeTab({ ext });
    await tab.el.pageStoreLoaded; await tick();
    const got = await tab.pageScript({ op: 'get' });
    check('get 只回白名單裡的鍵', got.ok && Object.keys(got.values).every(k => PAGE_KEYS.includes(k)), got.values);
    check('回覆裡沒有 token 與金鑰',
      !JSON.stringify(got).includes('SECRET') && !tab.posted.some(m => JSON.stringify(m).includes('SECRET')));
    const w1 = await tab.pageScript({ op: 'set', items: { sbSession: { access_token: 'evil' } } });
    check('寫 sbSession 被拒', w1.ok === false && w1.code === 'badkey', w1);
    const w2 = await tab.pageScript({ op: 'set', items: { userApiKey: 'sk-ant-evil', 'echoloop-settings': {} } });
    check('混一個合法鍵也整批拒絕', w2.ok === false && w2.code === 'badkey', w2);
    const w3 = await tab.pageScript({ op: 'get', keys: ['sbSession'] });
    check('get 指定鍵名也沒用', !JSON.stringify(w3).includes('SECRET'), w3);
    await tick();
    check('token 與金鑰原封不動', ext.store.get('sbSession').access_token === 'ACCESS-SECRET'
      && ext.store.get('userApiKey') === SECRET_KEY);
    check('設定沒被那一批改到', JSON.stringify(ext.store.get('echoloop-settings')) === '{"speed":1}');
  }

  console.log('分頁開著時按了「刪除全部」：記憶體那份不會寫回去');
  {
    const ext = makeExtension({ 'echoloop-settings': { speed: 0.5 } });
    const tab = makeTab({ ext });
    await tab.el.pageStoreLoaded; await tick();
    // background 的 wipeLocal：刪光、寫 wipeEpoch
    await ext.local.remove([...ext.store.keys()]);
    await ext.local.set({ wipeEpoch: Date.now() });
    await tick(50);
    check('這一頁進入不寫狀態', tab.el.pageWiped === true);
    check('記憶體副本清空', tab.el.storeGet('echoloop-settings') === null);
    tab.el.saveSettings();
    tab.el.recordUsage({ input_tokens: 1, output_tokens: 1 }, null, { feature: 'gloss' });
    await tick();
    check('沒有寫回擴充功能儲存', PAGE_KEYS.every(k => !ext.store.has(k)), [...ext.store.keys()]);
  }

  console.log('沒有擴充功能（userscript）：照舊用 localStorage');
  {
    const tab = makeTab({ ext: null, isExt: false, legacy: { 'echoloop-settings': JSON.stringify({ speed: 0.6 }) } });
    check('立刻就緒', (await tab.el.pageStoreLoaded) !== false || tab.el.pageStore.ready === true);
    check('讀 localStorage', tab.el.state.speed === 0.6, tab.el.state.speed);
    tab.el.state.speed = 0.9;
    tab.el.saveSettings();
    check('寫 localStorage', JSON.parse(tab.ls.get('echoloop-settings')).speed === 0.9);
    check('沒有送任何 kv 請求', !tab.posted.some(m => m.type === 'echoloop-kv-req'));
  }

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
