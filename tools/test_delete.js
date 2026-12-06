// 驗證 background.js 的「刪除全部資料」與「刪除帳號」。
//
//     node tools/test_delete.js
//
// 刪除最怕的不是刪不掉，是**刪完又長回來**：佇列裡還沒送的、刪除當下正在飛的那次
// 沖佇列、刪除途中新排進來的 —— 任何一條漏了，剛刪掉的資料會在幾秒後默默回到雲端，
// 而設定頁上顯示的是「已刪除」。這支測試把每一條都走一次。
//
// 也守著另一個方向：YouTube 頁面（經 bridge 轉來的訊息）不能觸發刪除。
//
// 做法：假的 chrome.storage 加上假的 EchoLoopSupabase（記下每一個請求與先後順序），
// 把 background.js 真的跑起來，走它的 onMessage 介面。

const fs = require('fs');

const bgSrc = fs.readFileSync(__dirname + '/../extension/background.js', 'utf8');
const bridgeSrc = fs.readFileSync(__dirname + '/../extension/bridge.js', 'utf8');
const EchoLoopLLM = (() => {
  const scope = {};
  new Function('self', fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8'))(scope);
  return scope.EchoLoopLLM;
})();

const BASE = 'chrome-extension://echoloop/';
const OPTIONS = { url: BASE + 'options.html' };
const YOUTUBE = { url: 'https://www.youtube.com/watch?v=abc', tab: { id: 1 } };
const UID = 'aaaaaaaa-0000-0000-0000-000000000001';
const ALL_TABLES = ['ask_sessions', 'ask_messages', 'usage_events', 'gloss_global',
  'gloss_video', 'translations', 'ask_answers', 'loops', 'settings'];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function boot({ signedIn = true, stored = {}, failTable = null, rpcStatus = 200,
                postDelay = 0, deleteDelay = 0 } = {}) {
  const store = new Map(Object.entries(stored));
  let listener = null;
  const log = [];     // 依時間順序記下每一個雲端請求
  let session = signedIn ? { user: { id: UID, email: 'a@example.com' } } : null;

  const sb = {
    async loadConfig() { return { url: 'https://example.supabase.co' }; },
    async getSession() { return store.has('sbSession') || session ? session : null; },
    async signOut() { log.push('signOut'); session = null; store.delete('sbSession'); return { ok: true }; },
    async sbFetch(path, opts) {
      const method = (opts && opts.method) || 'GET';
      const table = path.split('?')[0];
      if (method === 'POST' && table !== 'rpc/delete_my_account') {
        log.push(`POST-start ${table}`);
        await sleep(postDelay);
        log.push(`POST-end ${table}`);
        return { ok: true, data: null };
      }
      if (method === 'DELETE') {
        await sleep(deleteDelay);
        log.push(`DELETE ${path}`);
        if (table === failTable) return { ok: false, code: 'http', status: 500, error: 'boom' };
        return { ok: true, data: null };
      }
      if (table === 'rpc/delete_my_account') {
        log.push('RPC delete_my_account');
        if (rpcStatus !== 200) return { ok: false, code: 'http', status: rpcStatus, error: 'nope' };
        return { ok: true, data: 1 };
      }
      return { ok: true, data: [] };
    },
  };

  const chrome = {
    action: { onClicked: { addListener() {} } },
    scripting: { executeScript: async () => [] },
    tabs: { query: async () => [] },
    runtime: {
      getURL: (p) => BASE + p,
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
  return { send, store, log };
}

// 一份「什麼都有」的本地狀態
const FULL = {
  sbSession: { access_token: 't', refresh_token: 'r' },
  userApiKey: 'sk-ant-api03-USERUSERUSER-usr2',
  'g:bank': { g: '銀行', v: 3 },
  'vid:abc|en': { words: { run: '經營' } },
  vidIndex: ['vid:abc|en'],
  'tr:abc|en': { sents: { h: '譯文' } },
  trIndex: ['tr:abc|en'],
  'ask:abc|en': { answers: { h: '回答' } },
  askIndex: ['ask:abc|en'],
  syncQueue: [{ id: 'x', rev: '1', table: 'gloss_global', row: { user_id: UID, word: 'bank' } }],
  lastSyncError: { at: 'x' },
  pulledState: { settings: {} },
  // v0.59.0 起從 youtube.com 的 localStorage 搬過來的那幾樣
  'echoloop-settings': { speed: 0.75 },
  'echoloop-loops': { abc: { loops: [] } },
  'echoloop-gloss-usage': { totalUsd: 1 },
};

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

(async () => {
  console.log('YouTube 頁面不能觸發刪除');
  {
    const bg = boot({ stored: FULL });
    for (const type of ['wipeAll', 'deleteAccount']) {
      const r = await bg.send({ type }, YOUTUBE);
      check(`${type} 經 bridge 被拒`, r && r.ok === false && r.code === 'forbidden', r);
    }
    check('雲端一個請求都沒有', bg.log.length === 0, bg.log);
    check('本地一個鍵都沒少', bg.store.size === Object.keys(FULL).length, [...bg.store.keys()]);
  }

  console.log('刪除全部（已登入）');
  {
    const bg = boot({ stored: FULL });
    const r = await bg.send({ type: 'wipeAll' });
    check('成功，回報雲端已刪', r && r.ok && r.cloud === 'deleted', r);
    const deleted = bg.log.filter(x => x.startsWith('DELETE')).map(x => x.split(' ')[1].split('?')[0]);
    check('九張表都刪了', ALL_TABLES.every(t => deleted.includes(t)) && deleted.length === 9, deleted);
    check('每個 DELETE 都帶 user_id 條件（Supabase 擋沒有 where 的 DELETE）',
      bg.log.filter(x => x.startsWith('DELETE')).every(x => x.includes(`user_id=eq.${UID}`)), bg.log);
    check('ask_messages 先於 ask_sessions', deleted.indexOf('ask_messages') < deleted.indexOf('ask_sessions'), deleted);
    const left = [...bg.store.keys()].sort();
    check('本地只留登入狀態、API 金鑰與刪除時間',
      JSON.stringify(left) === JSON.stringify(['sbSession', 'userApiKey', 'wipeEpoch']), left);
    const ep = await bg.send({ type: 'wipeEpoch' }, YOUTUBE);
    check('wipeEpoch 誰都問得到，而且是剛才的時間', ep.ok && Date.now() - ep.epoch < 5000, ep);
  }

  console.log('雲端有一張表刪失敗');
  {
    const bg = boot({ stored: FULL, failTable: 'translations' });
    const r = await bg.send({ type: 'wipeAll' });
    check('回報失敗並指出哪張表', r && !r.ok && r.code === 'cloud' && r.error.includes('translations'), r);
    check('本地的詞庫沒動（重按一次會從頭再來）', bg.store.has('g:bank') && bg.store.has('tr:abc|en'));
    check('沒有寫下 wipeEpoch（YouTube 分頁不該以為已經刪了）', !bg.store.has('wipeEpoch'));
    const q = await bg.send({ type: 'syncPush', items: [{ id: 'n', table: 'gloss_global', row: { word: 'new', gloss: '新' } }] }, YOUTUBE);
    check('失敗之後同步恢復正常（wiping 旗標放下了）', q && q.queued === 1, q);
  }

  console.log('沒有登入：只刪本地');
  {
    const stored = { ...FULL };
    delete stored.sbSession;
    const bg = boot({ signedIn: false, stored });
    const r = await bg.send({ type: 'wipeAll' });
    check('成功，回報雲端沒動', r && r.ok && r.cloud === 'none', r);
    check('雲端一個請求都沒有', bg.log.length === 0, bg.log);
    check('本地清掉了', !bg.store.has('g:bank') && !bg.store.has('syncQueue'));
  }

  console.log('刪除當下正在飛的沖佇列：要等它落地才開始刪');
  {
    const bg = boot({ stored: FULL, postDelay: 60 });
    const flushing = bg.send({ type: 'syncFlush' }, YOUTUBE);
    await sleep(10);   // 讓沖佇列先送出去
    const r = await bg.send({ type: 'wipeAll' });
    await flushing;
    const firstDelete = bg.log.findIndex(x => x.startsWith('DELETE'));
    const postEnd = bg.log.indexOf('POST-end gloss_global');
    check('先有上傳，而且上傳在第一個 DELETE 之前落地', postEnd >= 0 && postEnd < firstDelete, bg.log);
    check('刪除成功', r && r.ok, r);
  }

  console.log('刪除途中新排進來的：直接丟掉');
  {
    const bg = boot({ stored: FULL, deleteDelay: 20 });
    const wiping = bg.send({ type: 'wipeAll' });
    await sleep(30);   // 刪到一半
    const q = await bg.send({ type: 'syncPush', items: [{ id: 'late', table: 'settings', row: { data: {} } }] }, YOUTUBE);
    await wiping;
    check('排隊被拒收（queued = 0）', q && q.queued === 0, q);
    check('刪完之後佇列是空的', !bg.store.has('syncQueue') || bg.store.get('syncQueue').length === 0, bg.store.get('syncQueue'));
    check('之後也沒有任何上傳', !bg.log.some(x => x.startsWith('POST-start')), bg.log);
    const push = await bg.send({ type: 'syncPushAll' }, OPTIONS);
    check('刪完之後「整份上傳」照常可用（不是永遠卡在 wiping）', !(push && push.code === 'wiping'), push);
  }

  console.log('刪除帳號');
  {
    const bg = boot({ stored: FULL });
    const r = await bg.send({ type: 'deleteAccount' });
    check('成功', r && r.ok, r);
    check('呼叫了 delete_my_account', bg.log.includes('RPC delete_my_account'), bg.log);
    check('沒有逐表 DELETE（交給 cascade）', !bg.log.some(x => x.startsWith('DELETE')), bg.log);
    check('有登出', bg.log.includes('signOut'), bg.log);
    const left = [...bg.store.keys()].sort();
    check('本地只留 API 金鑰與刪除時間（登入狀態也清掉）',
      JSON.stringify(left) === JSON.stringify(['userApiKey', 'wipeEpoch']), left);
  }

  console.log('刪除帳號：雲端還沒有那個函式');
  {
    const bg = boot({ stored: FULL, rpcStatus: 404 });
    const r = await bg.send({ type: 'deleteAccount' });
    check('回報 noschema，並說要重跑 schema.sql', r && r.code === 'noschema' && r.error.includes('schema.sql'), r);
    check('本地沒動、也沒登出', bg.store.has('g:bank') && bg.store.has('sbSession') && !bg.log.includes('signOut'));
  }

  console.log('刪除帳號：沒有登入');
  {
    const stored = { ...FULL };
    delete stored.sbSession;
    const bg = boot({ signedIn: false, stored });
    const r = await bg.send({ type: 'deleteAccount' });
    check('回報 signedout，什麼都沒動', r && r.code === 'signedout' && bg.store.has('g:bank'), r);
  }

  console.log('bridge.js：刪除後通知 MAIN world');
  {
    const posted = [];
    let onChanged = null;
    const w = { location: { origin: 'https://www.youtube.com' }, addEventListener() {},
                postMessage: (d) => posted.push(d) };
    new Function('window', 'chrome', bridgeSrc)(w, {
      runtime: { sendMessage() {} },
      storage: { onChanged: { addListener: (fn) => { onChanged = fn; } } },
    });
    posted.length = 0;
    onChanged({ wipeEpoch: { newValue: Date.now() } }, 'local');
    check('wipeEpoch 寫下 → 送出 echoloop-wiped', posted.length === 1 && posted[0].type === 'echoloop-wiped', posted);
    onChanged({ wipeEpoch: { oldValue: 1 } }, 'local');
    check('wipeEpoch 被移除不算刪除', posted.length === 1, posted);
  }

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
