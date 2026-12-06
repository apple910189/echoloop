// 驗證 background.js 的「整包匯出」。
//
//     node tools/test_export.js
//
// 匯出最怕的是**不完整卻看起來完整**：用戶拿到一個檔、以為備份了全部，真的要用
// 的時候才發現少了一半。這種錯不會報錯，只能靠測試抓。守的是：
//   1. 超過伺服器 max-rows 的表要翻頁翻完 —— 包括 max-rows 比我們要的還小的情況
//   2. 排序欄是主鍵（對 supabase/schema.sql），否則 offset 分頁會重複或漏列
//   3. 九張表一張不少；任何一張讀失敗就整份失敗，不產生缺表的檔
//   4. 檔案裡沒有登入 token 與 API 金鑰
//   5. YouTube 頁面（經 bridge 來的訊息）拿不到匯出
//
// 做法跟 test_delete.js 一樣：假的 chrome.storage 加上假的 EchoLoopSupabase，
// 這次的假 Supabase 會照 PostgREST 的規則處理 order / limit / offset 與 max-rows。

const fs = require('fs');

const bgSrc = fs.readFileSync(__dirname + '/../extension/background.js', 'utf8');
const schema = fs.readFileSync(__dirname + '/../supabase/schema.sql', 'utf8');
const EchoLoopLLM = (() => {
  const scope = {};
  new Function('self', fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8'))(scope);
  return scope.EchoLoopLLM;
})();

const BASE = 'chrome-extension://echoloop/';
const OPTIONS = { url: BASE + 'options.html' };
const YOUTUBE = { url: 'https://www.youtube.com/watch?v=abc', tab: { id: 1 } };
const UID = 'aaaaaaaa-0000-0000-0000-000000000001';
const OTHER = 'bbbbbbbb-0000-0000-0000-000000000002';
const ALL_TABLES = ['ask_sessions', 'ask_messages', 'usage_events', 'gloss_global',
  'gloss_video', 'translations', 'ask_answers', 'loops', 'settings'];

const ACCESS = 'eyJ-ACCESS-TOKEN-SECRET';
const REFRESH = 'REFRESH-TOKEN-SECRET';
const USER_KEY = 'sk-ant-api03-USERUSERUSER-usr2';

// 主鍵，從 schema.sql 讀（不是抄一份）：`id uuid primary key` 或 `primary key (…)`
function schemaPks() {
  const pks = {};
  const re = /create table if not exists (\w+) \(([\s\S]*?)\n\);/g;
  let m;
  while ((m = re.exec(schema))) {
    const [, table, body] = m;
    const composite = body.match(/primary key \(([^)]+)\)/);
    if (composite) {
      pks[table] = composite[1].split(',').map(s => s.trim()).filter(c => c !== 'user_id');
    } else {
      const inline = body.match(/^\s*(\w+)\s+[^\n]*primary key/m);
      if (inline) pks[table] = inline[1] === 'user_id' ? ['user_id'] : [inline[1]];
    }
  }
  return pks;
}

// 假的 PostgREST：照 order 排、套 offset、取 min(limit, maxRows)
function fakeServer(tables, { maxRows = 1000, failTable = null, ignoreOffset = false } = {}) {
  const requests = [];
  async function get(path) {
    const [table, qs] = path.split('?');
    const p = new URLSearchParams(qs);
    requests.push({ table, params: Object.fromEntries(p) });
    if (table === failTable) return { ok: false, code: 'http', status: 500, error: 'boom' };
    const uid = (p.get('user_id') || '').replace(/^eq\./, '');
    let rows = (tables[table] || []).filter(r => r.user_id === uid);
    const order = (p.get('order') || '').split(',').filter(Boolean);
    if (order.length) {
      rows = [...rows].sort((a, b) => {
        for (const c of order) {
          const x = String(a[c]); const y = String(b[c]);
          if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
      });
    }
    const offset = ignoreOffset ? 0 : Number(p.get('offset') || 0);
    const limit = Math.min(Number(p.get('limit') || Infinity), maxRows);
    return { ok: true, data: rows.slice(offset, offset + limit) };
  }
  return { get, requests };
}

function boot({ signedIn = true, stored = {}, server = fakeServer({}) } = {}) {
  const store = new Map(Object.entries(stored));
  let listener = null;
  const session = signedIn ? { user: { id: UID, email: 'a@example.com' } } : null;

  const sb = {
    async loadConfig() { return { url: 'https://example.supabase.co' }; },
    async getSession() { return session; },
    async sbFetch(path, opts) {
      const method = (opts && opts.method) || 'GET';
      if (method !== 'GET') throw new Error(`匯出不該送 ${method}：${path}`);
      return server.get(path);
    },
  };

  const chrome = {
    action: { onClicked: { addListener() {} } },
    scripting: { executeScript: async () => [] },
    tabs: { query: async () => [] },
    runtime: {
      getURL: (p) => BASE + p,
      getManifest: () => ({ version: '9.8.7' }),
      onMessage: { addListener: (fn) => { listener = fn; } },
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
      },
    },
  };

  const fetch = async () => ({ ok: false, status: 404 });
  new Function('chrome', 'fetch', 'console', 'self', 'EchoLoopLLM', bgSrc)(
    chrome, fetch, { ...console, info() {}, warn() {} }, { EchoLoopSupabase: sb }, EchoLoopLLM);

  const send = (msg, sender = OPTIONS) => new Promise((resolve) => {
    if (!listener(msg, sender, resolve)) resolve(undefined);
  });
  return { send, store };
}

const LOCAL = {
  sbSession: { access_token: ACCESS, refresh_token: REFRESH, user: { email: 'a@example.com' } },
  userApiKey: USER_KEY,
  'g:bank': { g: '銀行', v: 3 },
  'tr:abc|en': { sents: { h: '譯文' } },
  syncQueue: [{ id: 'x', table: 'gloss_global', row: { user_id: UID, word: 'bank' } }],
  wipeEpoch: 0,
  // v0.59.0 起設定、選段、用量也在這裡（以前在 youtube.com 的 localStorage）
  'echoloop-settings': { speed: 0.75 },
  'echoloop-loops': { abc: { loops: [{ id: 1, start: 1, end: 2 }] } },
  'echoloop-gloss-usage': { totalUsd: 1.5 },
};

// 每張表幾列。usage_events 故意超過一頁好幾倍，而且不是頁大小的整數倍
function makeTables(n = { usage_events: 2345 }) {
  const t = {};
  for (const table of ALL_TABLES) t[table] = [];
  for (let i = 0; i < (n.usage_events || 0); i++) {
    t.usage_events.push({ user_id: UID, client_id: `u-${String(i).padStart(5, '0')}`, cost_usd: 0.001 });
  }
  t.ask_sessions.push({ user_id: UID, id: 's1', video_title: 'T', ctx_text: '圈選的字幕' });
  t.ask_messages.push({ user_id: UID, client_id: 'm1', session_id: 's1', text: '我問的問題' });
  t.gloss_global.push({ user_id: UID, word: 'bank', gloss: '銀行' });
  t.gloss_video.push({ user_id: UID, video_id: 'abc', lang: 'en', word: 'run', gloss: '經營' });
  t.translations.push({ user_id: UID, video_id: 'abc', lang: 'en', sent_hash: 'h', text: '譯文' });
  t.ask_answers.push({ user_id: UID, video_id: 'abc', lang: 'en', req_hash: 'r', answer: '回答' });
  t.loops.push({ user_id: UID, video_id: 'abc', client_id: 1, start_s: 1, end_s: 2 });
  t.settings.push({ user_id: UID, data: { speed: 0.75 } });
  // 別人的資料：RLS 本來就擋，這裡確定請求有帶 user_id 條件
  t.gloss_global.push({ user_id: OTHER, word: 'secret', gloss: '別人的' });
  return t;
}

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : '');
}

(async () => {
  console.log('YouTube 頁面拿不到匯出');
  {
    const server = fakeServer(makeTables());
    const bg = boot({ stored: LOCAL, server });
    const r = await bg.send({ type: 'exportAll' }, YOUTUBE);
    check('經 bridge 被拒', r && r.ok === false && r.code === 'forbidden', r);
    check('沒有任何雲端請求', server.requests.length === 0, server.requests.length);
    const none = await bg.send({ type: 'exportAll' }, {});
    check('沒有 sender.url 也被拒', none && none.ok === false, none);
  }

  console.log('已登入：雲端九張表 + 本地');
  {
    const tables = makeTables();
    const server = fakeServer(tables);
    const bg = boot({ stored: LOCAL, server });
    const r = await bg.send({ type: 'exportAll' });
    check('成功', r && r.ok, r && r.error);
    const d = r.data;
    check('格式標記與版本', d.format === 'echoloop-export' && d.format_version === 1
      && d.app_version === '9.8.7', { format: d.format, v: d.app_version });
    check('帶帳號 id 與 email', d.account && d.account.id === UID && d.account.email === 'a@example.com', d.account);
    check('九張表一張不少', JSON.stringify(Object.keys(d.cloud.tables).sort()) === JSON.stringify([...ALL_TABLES].sort()),
      Object.keys(d.cloud.tables));
    check('usage_events 2345 列全部拿到（超過 max-rows 也翻完）',
      d.cloud.tables.usage_events.length === 2345, d.cloud.tables.usage_events.length);
    const ids = new Set(d.cloud.tables.usage_events.map(x => x.client_id));
    check('沒有重複列', ids.size === 2345, ids.size);
    check('counts 跟實際列數一致',
      ALL_TABLES.every(t => d.cloud.counts[t] === d.cloud.tables[t].length), d.cloud.counts);
    check('用戶打的問題、圈選的字幕都在', d.cloud.tables.ask_messages[0].text === '我問的問題'
      && d.cloud.tables.ask_sessions[0].ctx_text === '圈選的字幕');
    check('別人的資料不在（請求帶了 user_id 條件）',
      !JSON.stringify(d).includes('別人的'));
    check('每個請求都帶 user_id=eq.<自己>',
      server.requests.every(q => q.params.user_id === `eq.${UID}`), server.requests.slice(0, 3));
    check('每個請求都是 select=*（不漏欄位）', server.requests.every(q => q.params.select === '*'));

    const local = d.local['chrome.storage.local'];
    check('設定、選段、用量都在本地那一段（沒登入也匯得出來）',
      local['echoloop-settings'] && local['echoloop-loops'] && local['echoloop-gloss-usage'], Object.keys(local));
    check('本地詞義、譯文、待同步佇列都在',
      local['g:bank'] && local['tr:abc|en'] && Array.isArray(local.syncQueue), Object.keys(local));
    const text = JSON.stringify(d);
    check('沒有登入 token', !text.includes(ACCESS) && !text.includes(REFRESH) && !('sbSession' in local));
    check('沒有 API 金鑰', !text.includes(USER_KEY) && !('userApiKey' in local));
    check('檔案裡寫明沒包含什麼', Array.isArray(d.not_included) && d.not_included.length >= 3, d.not_included);
    check('匯出不動本地資料', bg.store.get('userApiKey') === USER_KEY && bg.store.has('sbSession'));
  }

  console.log('排序欄就是 schema.sql 的主鍵（offset 分頁才不會重複或漏列）');
  {
    const server = fakeServer(makeTables());
    const bg = boot({ stored: LOCAL, server });
    await bg.send({ type: 'exportAll' });
    const pks = schemaPks();
    check('schema.sql 裡讀得到九張表的主鍵', ALL_TABLES.every(t => pks[t] && pks[t].length), pks);
    for (const t of ALL_TABLES) {
      const q = server.requests.find(x => x.table === t);
      const order = q ? q.params.order : null;
      check(`${t} 依 ${(pks[t] || []).join(',')} 排序`, order === (pks[t] || []).join(','), order);
    }
  }

  console.log('伺服器的 max-rows 比我們要的還小');
  {
    const server = fakeServer(makeTables(), { maxRows: 300 });
    const bg = boot({ stored: LOCAL, server });
    const r = await bg.send({ type: 'exportAll' });
    check('照樣全部拿到（不是看到短頁就停）', r.ok && r.data.cloud.tables.usage_events.length === 2345,
      r.ok && r.data.cloud.tables.usage_events.length);
    const offs = server.requests.filter(q => q.table === 'usage_events').map(q => Number(q.params.offset));
    check('offset 依實際收到的列數前進', offs.slice(0, 3).join(',') === '0,300,600', offs.slice(0, 5));
  }

  console.log('剛好是頁大小的整數倍');
  {
    const server = fakeServer(makeTables({ usage_events: 2000 }));
    const bg = boot({ stored: LOCAL, server });
    const r = await bg.send({ type: 'exportAll' });
    check('2000 列不多不少', r.ok && r.data.cloud.tables.usage_events.length === 2000,
      r.ok && r.data.cloud.tables.usage_events.length);
  }

  console.log('有一張表讀不到');
  {
    const server = fakeServer(makeTables(), { failTable: 'ask_messages' });
    const bg = boot({ stored: LOCAL, server });
    const r = await bg.send({ type: 'exportAll' });
    check('整份失敗', r && r.ok === false, r);
    check('沒有附上缺表的資料', r && r.data === undefined);
    check('講出是哪張表', r && r.table === 'ask_messages' && /ask_messages/.test(r.error), r);
  }

  console.log('伺服器不理 offset（每頁都回同一批）：不會無限跑下去');
  {
    const server = fakeServer(makeTables(), { ignoreOffset: true });
    const bg = boot({ stored: LOCAL, server });
    const r = await bg.send({ type: 'exportAll' });
    check('失敗而不是卡住', r && r.ok === false, r && r.code);
  }

  console.log('沒有登入：只匯出本地，並講明');
  {
    const server = fakeServer(makeTables());
    const bg = boot({ signedIn: false, stored: LOCAL, server });
    const r = await bg.send({ type: 'exportAll' });
    check('成功', r && r.ok, r);
    check('cloud 與 account 是 null', r.data.cloud === null && r.data.account === null);
    check('回報 signedIn = false、counts = null', r.signedIn === false && r.counts === null, r);
    check('沒有任何雲端請求', server.requests.length === 0);
    check('本地照樣在', r.data.local['chrome.storage.local']['g:bank']);
    check('本地也沒有金鑰', !JSON.stringify(r.data).includes(USER_KEY));
  }

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
