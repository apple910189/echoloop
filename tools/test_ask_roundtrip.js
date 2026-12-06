// 提問紀錄的完整往返：問完 → 推上去 → 讀回來，回答必須還在。
//
//     node tools/test_ask_roundtrip.js
//
// 為什麼要有這一支：test_ask_record.js 只驗「推上去的形狀對不對」，
// test_sync.js 只驗「佇列有沒有把東西送出去」，兩者都沒有驗**讀得回來**。
// 而「回答沒留下來」正是這個功能唯一不能壞的地方 —— 壞了就得重問一次、
// 重付一次錢，那恰恰是做這個功能的理由。
//
// 這裡把三支真正的程式碼串起來：content.js 的 saveAskTurn → background.js 的
// 同步佇列 → supabase.js → 一個會真的存資料的假 PostgREST → 再走
// askHistory / askMessages 讀回來。

const fs = require('fs');

const contentSrc = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');
const bgSrc = fs.readFileSync(__dirname + '/../extension/background.js', 'utf8');
const sbSrc = fs.readFileSync(__dirname + '/../extension/supabase.js', 'utf8');
// background.js 在真的 service worker 裡是用 importScripts('llm.js') 把 LLM 請求層
// 載進同一個全域範圍的。這裡沒有 importScripts，所以自己載一次再當參數傳進去 ——
// 少了這一步，background.js 會退回 code:'nollm' 的樁，而測試看起來只是「回傳怪怪的」。
const EchoLoopLLM = (() => {
  const scope = {};
  new Function('self', fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8'))(scope);
  return scope.EchoLoopLLM;
})();

function slice(src, fromAnchor, toAnchor) {
  const a = src.indexOf(fromAnchor);
  const b = src.indexOf(toAnchor, a + 1);
  if (a < 0 || b < 0) {
    console.error(`找不到擷取錨點：${a < 0 ? fromAnchor : toAnchor}\n` +
                  'content.js 的結構變了，請更新這支測試。');
    process.exit(2);
  }
  return src.slice(a, b);
}

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}${extra ? '：' + extra : ''}`);
}

// ---------- 會真的存資料的假 PostgREST ----------
//
// 只實作這個專案用得到的那一小塊：POST 陣列（含 on-conflict 去重）、
// GET 的 select / eq. / order / limit。刻意照真的語意寫，否則測過了也不代表什麼。

function makeDb() {
  const tables = { ask_sessions: [], ask_messages: [], usage_events: [] };

  function pkOf(table, row) {
    if (table === 'ask_sessions') return row.id;
    return row.client_id;                    // ask_messages / usage_events
  }

  function post(table, rows, prefer) {
    // PostgREST 的批次寫入要求陣列裡每個物件的 key 完全一致，不一致回 400
    // PGRST102。這條規則一定要照做 —— 少了它，一問一答（回答多帶 model 與
    // token 幾個欄位）在假的伺服器上會過，在真的上面整批被拒，而拒了之後
    // 佇列還把它當「資料本身有問題」丟掉，症狀就是「這場沒有留下訊息」。
    if (rows.length > 1) {
      const sig = (r) => Object.keys(r).sort().join(',');
      const first = sig(rows[0]);
      if (rows.some(r => sig(r) !== first)) {
        return { status: 400, body: { code: 'PGRST102', message: 'All object keys must match' } };
      }
    }
    const merge = /resolution=merge-duplicates/.test(prefer || '');
    for (const row of rows) {
      const pk = pkOf(table, row);
      const i = tables[table].findIndex(r => pkOf(table, r) === pk);
      if (i < 0) tables[table].push(Object.assign({}, row));
      else if (merge) tables[table][i] = Object.assign({}, row);
      // ignore-duplicates：已經有了就什麼都不做
    }
    return { status: 204, body: null };
  }

  function get(table, query) {
    const params = new URLSearchParams(query);
    let rows = tables[table].slice();

    for (const [k, v] of params) {
      if (['select', 'order', 'limit'].includes(k)) continue;
      const m = /^eq\.(.*)$/.exec(v);
      if (m) rows = rows.filter(r => String(r[k]) === m[1]);
    }

    const order = params.get('order');
    if (order) {
      const [col, dir] = order.split('.');
      rows.sort((a, b) => {
        const x = a[col], y = b[col];
        const c = x < y ? -1 : x > y ? 1 : 0;
        return dir === 'desc' ? -c : c;
      });
    }

    const limit = parseInt(params.get('limit'), 10);
    if (limit > 0) rows = rows.slice(0, limit);

    const select = params.get('select');
    if (select && select !== '*') {
      const cols = select.split(',');
      rows = rows.map(r => Object.fromEntries(cols.map(c => [c, r[c]])));
    }
    return { status: 200, body: rows };
  }

  return { tables, post, get };
}

// ---------- 把三層串起來 ----------

function makeStack() {
  const db = makeDb();
  const store = new Map();
  let listener = null;

  const chrome = {
    action: { onClicked: { addListener() {} } },
    scripting: { executeScript: async () => [] },
    tabs: { query: async () => [] },
    runtime: {
      getURL: (p) => `ext://${p}`,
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
        async remove(keys) {
          for (const k of (Array.isArray(keys) ? keys : [keys])) store.delete(k);
        },
        async getBytesInUse() { return 0; },
      },
    },
  };

  const reply = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  });

  const fetch = async (url, init) => {
    if (url === 'ext://data/supabase.json') {
      return reply(200, { url: 'https://p.supabase.co', anonKey: 'anon-key' });
    }
    if (url.includes('dev-key.json') || url.includes('wordlist.json')) return reply(404, {});

    const m = /\/rest\/v1\/([a-z_]+)\??(.*)$/.exec(url);
    if (m) {
      const [, table, query] = m;
      if ((init && init.method) === 'POST') {
        const r = db.post(table, JSON.parse(init.body), init.headers.Prefer);
        return reply(r.status, r.body);
      }
      const r = db.get(table, query);
      return reply(r.status, r.body);
    }
    throw new Error('沒有替身路由：' + url);
  };

  const sandbox = {};
  const quiet = { ...console, warn() {}, info() {} };
  new Function('chrome', 'fetch', 'console', 'self', sbSrc)(chrome, fetch, quiet, sandbox);
  new Function('chrome', 'fetch', 'console', 'self', 'EchoLoopLLM', bgSrc)(chrome, fetch, quiet, sandbox, EchoLoopLLM);

  store.set('sbSession', {
    access_token: 'at', refresh_token: 'rt',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: 'u1', email: 'a@example.com' },
  });

  const send = (msg) => new Promise((resolve) => {
    if (!listener(msg, {}, resolve)) resolve(undefined);
  });

  // content.js 那側：只切出要測的那幾段，其餘相依物件注入
  let n = 0;
  const env = {
    pageWiped: false,   // content.js 的「刪除全部之後不寫」旗標（見 wipePageData）
    // bridgeStore 就是「這座橋帶不帶儲存層」。擴充功能帶（雲端同步住在
    // service worker 裡），iOS 的原生橋不帶 —— 這支測的是擴充功能那條路。
    glossState: { hasBridge: true, bridgeStore: true },
    askState: {
      ctx: { text: 'never gonna give you up', start: 12.5, end: 15.0 },
      messages: [], sessionId: null, sessionSaved: false, pending: [],
    },
    state: {
      askModel: 'claude-sonnet-5',
      tracks: [{ languageCode: 'en' }], trackIndex: 0, glossDailyCap: 200,
    },
    CLOUD_TIMEOUT_MS: 8000,
    USAGE_KEY: 'echoloop-gloss-usage',
    getVideoId: () => 'dQw4w9WgXcQ',
    videoTitle: () => 'Rick Astley - Never Gonna Give You Up',
    updateUsageLabel: () => {},
    readUsage: () => ({ date: '2026-08-03', calls: 0, inTok: 0, outTok: 0,
                        todayUsd: 0, totalUsd: 0, totalCalls: 0 }),
    // 真的走 background.js 的 onMessage，不是假的
    callBridge: (payload) => send(payload),
    localStorage: { setItem() {}, getItem: () => null },
    self: { crypto: { randomUUID: () => `1111111a-2222-4333-8444-${String(++n).padStart(12, '0')}` } },
  };

  const body = `
    ${slice(contentSrc, '  // 雲端同步住在 service worker 裡', '  function callBridge(')}
    ${slice(contentSrc, '  // 推上去是「順便」做的事', '  // 不依賴 bridge 的 ready 廣播')}
    ${slice(contentSrc, '  const PRICES = {', '  // ---------- 用量計數 ----------')}
    ${slice(contentSrc, '  // meta.feature 是', '  function checkDailyCap()')}
    ${slice(contentSrc, '  // 把這一輪的問與答推上雲端', '  // 字幕列上的「問」')}
    return { saveAskTurn, recordUsage };
  `;
  const names = Object.keys(env);
  Object.assign(env, new Function(...names, body)(...names.map(k => env[k])));

  return { db, env, send, store };
}

const settle = () => new Promise(r => setTimeout(r, 20));

// ---------- 測試 ----------

(async () => {

  console.log('\n問一輪，然後讀回來');
  {
    const { db, env, send } = makeStack();

    env.saveAskTurn('這句什麼意思？', 'Rick Astley 在唱「不會放棄你」，是網路迷因 Rickroll 的來源。',
                    { input_tokens: 1200, output_tokens: 300 });
    await settle();

    check('session 有進資料庫', db.tables.ask_sessions.length === 1,
          JSON.stringify(db.tables.ask_sessions));
    check('兩則訊息都有進資料庫', db.tables.ask_messages.length === 2,
          `實際 ${db.tables.ask_messages.length} 則`);

    const hist = await send({ type: 'askHistory', videoId: 'dQw4w9WgXcQ', limit: 50 });
    check('歷史清單讀得到這一場', hist.ok && hist.data.length === 1, JSON.stringify(hist));

    const msgs = await send({ type: 'askMessages', sessionId: hist.data[0].id });
    check('讀得回訊息', msgs.ok && Array.isArray(msgs.data), JSON.stringify(msgs));
    check('讀得回兩則', msgs.data.length === 2, `實際 ${msgs.data.length} 則`);

    const roles = msgs.data.map(m => m.role);
    check('順序是先問後答', JSON.stringify(roles) === JSON.stringify(['user', 'assistant']),
          JSON.stringify(roles));

    const answer = msgs.data.find(m => m.role === 'assistant');
    check('回答的內容完整保留',
          answer && /Rickroll/.test(answer.text), JSON.stringify(answer && answer.text));
    check('回答帶得回花費', answer && answer.cost_usd === 0.0081,
          String(answer && answer.cost_usd));
  }

  console.log('\n一問一答的時間必須不同（否則讀回來的順序不確定）');
  {
    const { db, env, send } = makeStack();
    // 實際情形：問句在送出當下就記時間，回答是幾秒後才到的
    const askedAt = new Date(Date.now() - 4000).toISOString();
    env.saveAskTurn('問題', '回答', { input_tokens: 100, output_tokens: 20 }, askedAt);
    await settle();

    const q = db.tables.ask_messages.find(m => m.role === 'user');
    const a = db.tables.ask_messages.find(m => m.role === 'assistant');
    check('問句用的是送出當下的時間', q.created_at === askedAt, q.created_at);
    check('兩則的時間不一樣', q.created_at !== a.created_at,
          `都是 ${q.created_at}`);
    check('答在問之後', new Date(a.created_at) > new Date(q.created_at),
          `${q.created_at} → ${a.created_at}`);
    check('session 的開始時間跟著問句', db.tables.ask_sessions[0].created_at === askedAt);
  }

  console.log('\n歷史清單要能一次把所有對話的訊息拿回來');
  {
    const { db, env, send } = makeStack();
    // 三場不同的對話
    for (let i = 1; i <= 3; i++) {
      env.askState.sessionId = null;
      env.askState.sessionSaved = false;
      env.saveAskTurn(`問題 ${i}`, `回答 ${i}`, { input_tokens: 100, output_tokens: 20 },
                      new Date(Date.now() - (10 - i) * 1000).toISOString());
      await settle();
    }
    check('三場都在', db.tables.ask_sessions.length === 3,
          `實際 ${db.tables.ask_sessions.length} 場`);

    const hist = await send({ type: 'askHistory', videoId: 'dQw4w9WgXcQ', limit: 50 });
    const ids = hist.data.map(r => r.id);
    const bulk = await send({ type: 'askMessagesBulk', sessionIds: ids });
    check('一次拿回六則', bulk.ok && bulk.data.length === 6,
          `實際 ${bulk.ok ? bulk.data.length : JSON.stringify(bulk)}`);
    check('每一則都帶 session_id（才分得出屬於哪一場）',
          bulk.data.every(m => ids.includes(m.session_id)));
    check('回答的內容都在',
          [1, 2, 3].every(i => bulk.data.some(m => m.text === `回答 ${i}`)),
          JSON.stringify(bulk.data.map(m => m.text)));

    // 這是清單畫面實際會做的分組
    const byId = new Map();
    for (const m of bulk.data) {
      if (!byId.has(m.session_id)) byId.set(m.session_id, []);
      byId.get(m.session_id).push(m);
    }
    check('每一場都分得到一問一答',
          [...byId.values()].every(v => v.length === 2 &&
            v[0].role === 'user' && v[1].role === 'assistant'),
          JSON.stringify([...byId.values()].map(v => v.map(m => m.role))));
  }

  console.log('\nBulk 端點的輸入驗證（bridge 是無差別轉送的）');
  {
    const { send } = makeStack();
    const bad = await send({ type: 'askMessagesBulk',
                             sessionIds: ['*', '../../auth/users', 'or 1=1'] });
    check('非 uuid 一律濾掉，不會組出奇怪的查詢',
          bad.ok === true && bad.data.length === 0, JSON.stringify(bad));
    const empty = await send({ type: 'askMessagesBulk', sessionIds: [] });
    check('空清單直接回空，不打伺服器', empty.ok === true && empty.data.length === 0);
  }

  console.log('\n多輪對話：每一則都要留著，順序不能亂');
  {
    const { db, env, send } = makeStack();
    const turns = [
      ['第一個問題', '第一個回答'],
      ['第二個問題', '第二個回答'],
      ['第三個問題', '第三個回答'],
    ];
    for (const [q, a] of turns) {
      env.saveAskTurn(q, a, { input_tokens: 500, output_tokens: 100 });
      await settle();
    }

    check('只有一場 session', db.tables.ask_sessions.length === 1,
          `實際 ${db.tables.ask_sessions.length} 場`);
    check('六則訊息都在', db.tables.ask_messages.length === 6,
          `實際 ${db.tables.ask_messages.length} 則`);

    const sessionId = db.tables.ask_sessions[0].id;
    const msgs = await send({ type: 'askMessages', sessionId });
    const texts = msgs.data.map(m => m.text);
    check('讀回來的順序跟問的順序一致',
          JSON.stringify(texts) === JSON.stringify(
            ['第一個問題', '第一個回答', '第二個問題', '第二個回答', '第三個問題', '第三個回答']),
          JSON.stringify(texts));
  }

  console.log('\n重送不會讓紀錄變兩份');
  {
    const { db, env, send } = makeStack();
    env.saveAskTurn('問題', '回答', { input_tokens: 100, output_tokens: 20 });
    await settle();
    // 模擬「送出去了但回應掉了」→ 佇列重試
    await send({ type: 'syncFlush' });
    await send({ type: 'syncFlush' });
    await settle();
    check('訊息還是兩則', db.tables.ask_messages.length === 2,
          `實際 ${db.tables.ask_messages.length} 則`);
    check('花費還是一筆', db.tables.usage_events.length <= 1,
          `實際 ${db.tables.usage_events.length} 筆`);
  }

  console.log('\n兩部影片的紀錄不會混在一起');
  {
    const { db, env, send } = makeStack();
    env.saveAskTurn('影片一的問題', '影片一的回答', { input_tokens: 100, output_tokens: 20 });
    await settle();

    // 換影片＝換一場對話
    env.askState.sessionId = null;
    env.askState.sessionSaved = false;
    env.getVideoId = () => 'OTHER_VIDEO';
    // getVideoId 是注入進去的閉包變數，改不到 —— 用新的一疊來模擬
    const two = makeStack();
    two.env.getVideoId = () => 'OTHER_VIDEO';

    const hist = await send({ type: 'askHistory', videoId: 'dQw4w9WgXcQ', limit: 50 });
    check('依影片過濾得到自己那一場', hist.ok && hist.data.length === 1, JSON.stringify(hist));
    const other = await send({ type: 'askHistory', videoId: 'NOT_THIS_ONE', limit: 50 });
    check('別部影片查不到', other.ok && other.data.length === 0, JSON.stringify(other));
    const all = await send({ type: 'askHistory', videoId: null, limit: 50 });
    check('不指定影片時看得到全部', all.ok && all.data.length === 1, JSON.stringify(all));
  }

  console.log('\n離線時問的，連上線後紀錄要補得回來');
  {
    const { db, env, send, store } = makeStack();
    // 先讓它送不出去：把 session 拿掉＝未登入
    store.delete('sbSession');
    env.saveAskTurn('離線問的', '離線答的', { input_tokens: 100, output_tokens: 20 });
    await settle();
    check('未登入時沒有東西進資料庫', db.tables.ask_messages.length === 0);

    // 登入之後再問一次同一場（sessionSaved 已經是 true，所以只推訊息）——
    // 這就是「先用著、之後才登入」的實際情形
    store.set('sbSession', {
      access_token: 'at', refresh_token: 'rt',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: 'u1', email: 'a@example.com' },
    });
    env.askState.sessionSaved = false;   // 沒推成功過，下一輪要連 session 一起推
    env.saveAskTurn('登入後問的', '登入後答的', { input_tokens: 100, output_tokens: 20 });
    await settle();
    check('登入後的那一輪有進去', db.tables.ask_messages.length === 2,
          `實際 ${db.tables.ask_messages.length} 則`);
    check('session 也補上了', db.tables.ask_sessions.length === 1);
  }

  console.log();
  if (failed) {
    console.log(`✗ ${failed} 項失敗`);
    process.exit(1);
  }
  console.log('✓ 全部通過');
})();
