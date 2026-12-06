// 驗證舊版 IndexedDB 詞義快取：搬進擴充功能儲存之後整個刪掉。
//
//     node tools/test_idb_cleanup.js
//
// 早期版本把詞義存在 youtube.com 的 IndexedDB。搬家以前只立旗標不刪，用戶的詞義就
// 一直留在 YouTube 的 origin 裡，匯出與刪除都看不到。守的是：
//   1. 搬完才刪；寫進擴充功能失敗就不刪（那些是付過錢的詞義）
//   2. 不靠舊旗標：旗標說搬過了、資料庫卻還有東西時（儲存出錯時退回寫 IndexedDB），
//      照樣搬
//   3. 資料庫不在就不碰它 —— 不能為了檢查而建出一個空的
//   4. 自己握著的連線要先關，否則 deleteDatabase 永遠卡在 blocked
//   5. iOS（沒有擴充功能儲存）的 IndexedDB 是正本，一個字都不能動
//
// 假的 indexedDB 照真的規則：open 非同步、deleteDatabase 在還有連線開著時 blocked。

const fs = require('fs');

const llmSrc = fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8');
const contentSrc = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

function fakeIDB(initial) {
  // initial: null = 資料庫不存在；陣列 = 存在且有這些列
  const dbs = new Map();
  if (initial) dbs.set('echoloop', new Map(initial.map(r => [r.word, r])));
  const open = new Set();
  const log = [];
  const later = (fn) => setTimeout(fn, 0);
  const api = {
    async databases() { return [...dbs.keys()].map(name => ({ name, version: 1 })); },
    open(name) {
      log.push('open');
      const req = {};
      later(() => {
        const created = !dbs.has(name);
        if (created) dbs.set(name, new Map());
        const rows = dbs.get(name);
        const db = {
          objectStoreNames: { contains: () => !created },
          createObjectStore() {},
          close() { open.delete(db); log.push('close'); },
          transaction() {
            const tx = {
              objectStore: () => ({
                getAll() {
                  const r = {};
                  later(() => { r.result = [...rows.values()]; r.onsuccess && r.onsuccess(); });
                  return r;
                },
                get(w) {
                  const r = {};
                  later(() => { r.result = rows.get(w); r.onsuccess && r.onsuccess(); });
                  return r;
                },
                put(v) { rows.set(v.word, v); },
              }),
            };
            return tx;
          },
        };
        open.add(db);
        req.result = db;
        if (created && req.onupgradeneeded) req.onupgradeneeded();
        req.onsuccess && req.onsuccess();
      });
      return req;
    },
    deleteDatabase(name) {
      log.push('delete');
      const req = {};
      later(() => {
        if (open.size) { req.onblocked && req.onblocked(); return; }
        dbs.delete(name);
        req.onsuccess && req.onsuccess();
      });
      return req;
    },
  };
  return { api, dbs, open, log };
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

// store：bridge 有沒有附帶儲存層（擴充功能 = true，iOS 原生橋那種 = false）
function makeEnv({ idb, legacy = {}, store = true, putOk = true }) {
  const ls = new Map(Object.entries(legacy));
  const listeners = [];
  const puts = [];
  const localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
    key: (i) => [...ls.keys()][i] ?? null,
    get length() { return ls.size; },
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
      const p = msg.payload;
      let res = { ok: true };
      if (p.type === 'getKeyState') res = { ok: true, hasKey: true, store };
      if (p.type === 'wipeEpoch') res = { ok: true, epoch: 0 };
      if (p.type === 'cachePut') { puts.push(p.entries); res = putOk ? { ok: true } : { ok: false, code: 'storage' }; }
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
    idb.api,
    { pushState() {}, replaceState() {} },
    llmScope.EchoLoopLLM);
  return { el: win.__echoloop, ls, puts };
}

const ROWS = [
  { word: 'bank', g: '銀行', v: 3 },
  { word: 'run', g: '經營', v: 2 },
  { word: 'crossed', g: '越過', v: 3 },
];

(async () => {
  console.log('擴充功能裡、舊資料庫還在：搬過去，然後刪掉');
  {
    const idb = fakeIDB(ROWS);
    const env = makeEnv({ idb, legacy: { 'echoloop-gloss-migrated': '1' } });
    await env.el.probeBridge();
    await env.el.migrateIdbOnce();
    await tick();
    check('三個字都送進擴充功能儲存', env.puts.length === 1 && env.puts[0].length === 3, env.puts);
    check('詞義內容正確', env.puts[0] && env.puts[0].find(r => r.word === 'bank').g === '銀行');
    check('資料庫刪掉了', !idb.dbs.has('echoloop'), [...idb.dbs.keys()]);
    check('先關自己的連線才刪（否則會卡在 blocked）',
      idb.log.indexOf('close') >= 0 && idb.log.indexOf('close') < idb.log.lastIndexOf('delete'), idb.log);
    check('舊旗標清掉了', !env.ls.has('echoloop-gloss-migrated'));
  }

  console.log('寫進擴充功能失敗：不刪，下次再搬');
  {
    const idb = fakeIDB(ROWS);
    const env = makeEnv({ idb, putOk: false });
    await env.el.probeBridge();
    await env.el.migrateIdbOnce();
    await tick();
    check('資料庫還在', idb.dbs.has('echoloop') && idb.dbs.get('echoloop').size === 3);
    check('沒有送出刪除', !idb.log.includes('delete'), idb.log);
  }

  console.log('資料庫不在：不碰它，也不建出一個空的');
  {
    const idb = fakeIDB(null);
    const env = makeEnv({ idb });
    await env.el.probeBridge();
    await env.el.migrateIdbOnce();
    await tick();
    check('沒有打開', !idb.log.includes('open'), idb.log);
    check('沒有建出資料庫', !idb.dbs.has('echoloop'));
    check('沒有送任何東西', env.puts.length === 0);
  }

  console.log('資料庫在但是空的：直接刪');
  {
    const idb = fakeIDB([]);
    const env = makeEnv({ idb });
    await env.el.probeBridge();
    await env.el.migrateIdbOnce();
    await tick();
    check('刪掉了', !idb.dbs.has('echoloop'));
    check('沒有送空的 cachePut', env.puts.length === 0, env.puts);
  }

  console.log('沒有擴充功能儲存（iOS）：IndexedDB 是正本，不動');
  {
    const idb = fakeIDB(ROWS);
    const env = makeEnv({ idb, store: false });
    await env.el.probeBridge();
    await env.el.migrateIdbOnce();
    await tick();
    check('資料庫還在、三個字都在', idb.dbs.has('echoloop') && idb.dbs.get('echoloop').size === 3);
    check('沒有送出刪除', !idb.log.includes('delete'), idb.log);
  }

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
