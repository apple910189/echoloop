// 驗證 extension/supabase.js 的 session 行為。
//
// 這一層決定「使用者會不會莫名其妙被登出」與「離線時外掛還能不能用」。
// 兩者都不會報錯，只會讓人覺得這東西不可靠，所以要有測試守著。
//
//     node tools/test_sync.js
//
// 做法跟 test_cache.js 一致：用假的 chrome.storage 與假的 fetch 把真正的
// supabase.js 跑起來，走它真正的介面下指令。不複製一份邏輯來測。

const fs = require('fs');

const src = fs.readFileSync(__dirname + '/../extension/supabase.js', 'utf8');
// background.js 在真的 service worker 裡是用 importScripts('llm.js') 把 LLM 請求層
// 載進同一個全域範圍的。這裡沒有 importScripts，所以自己載一次再當參數傳進去 ——
// 少了這一步，background.js 會退回 code:'nollm' 的樁，而測試看起來只是「回傳怪怪的」。
const EchoLoopLLM = (() => {
  const scope = {};
  new Function('self', fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8'))(scope);
  return scope.EchoLoopLLM;
})();

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}${extra ? '：' + extra : ''}`);
}

// ---------- 環境替身 ----------

function makeEnv({ config = { url: 'https://p.supabase.co', anonKey: 'anon-key' } } = {}) {
  const store = new Map();
  const calls = [];
  let routes = [];

  const chrome = {
    runtime: { getURL: (p) => `ext://${p}` },
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
        async set(obj) { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        async remove(keys) {
          for (const k of (Array.isArray(keys) ? keys : [keys])) store.delete(k);
        },
      },
    },
  };

  const json = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  });

  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url === 'ext://data/supabase.json') {
      if (!config) return { ok: false, status: 404, async json() { return {}; } };
      return json(200, config);
    }
    for (const r of routes) {
      if (url.includes(r.match)) {
        if (typeof r.reply === 'function') return await r.reply(url, init, calls.length);
        return json(r.status, r.body);
      }
    }
    throw new Error(`沒有替身路由：${url}`);
  };

  const sandbox = {};
  new Function('chrome', 'fetch', 'console', 'self', src)(
    chrome, fetch, { ...console, warn() {}, info() {} }, sandbox,
  );

  return {
    sb: sandbox.EchoLoopSupabase,
    store, calls,
    route(list) { routes = list; },
    countCalls: (needle) => calls.filter(c => c.url.includes(needle)).length,
  };
}

const nowS = () => Math.floor(Date.now() / 1000);
const session = (over = {}) => Object.assign({
  access_token: 'at-1',
  refresh_token: 'rt-1',
  expires_at: nowS() + 3600,
  user: { id: 'u1', email: 'a@example.com' },
}, over);

// ---------- 測試 ----------

(async () => {

  console.log('\n沒設定 Supabase 時，整個同步層安靜地不做事');
  {
    const env = makeEnv({ config: null });
    const st = await env.sb.authState();
    check('authState 回 configured:false', st.configured === false && st.signedIn === false,
          JSON.stringify(st));
    const r = await env.sb.sbFetch('ask_sessions');
    check('sbFetch 回 noconfig 而不是拋例外', r.ok === false && r.code === 'noconfig',
          JSON.stringify(r));
    const si = await env.sb.signIn('a@b.c', 'pw');
    check('signIn 回 noconfig', si.ok === false && si.code === 'noconfig');
  }

  console.log('\n登入');
  {
    const env = makeEnv();
    env.route([{ match: 'grant_type=password', status: 200, body: {
      access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600,
      user: { id: 'u1', email: 'a@example.com' },
    } }]);
    const r = await env.sb.signIn('a@example.com', 'pw');
    check('成功', r.ok === true && r.user.email === 'a@example.com', JSON.stringify(r));
    const saved = env.store.get('sbSession');
    check('session 存進 chrome.storage.local', Boolean(saved && saved.access_token === 'at-1'));
    check('expires_in 換算成絕對時間', saved.expires_at > nowS() + 3500,
          String(saved && saved.expires_at));
    const body = JSON.parse(env.calls.find(c => c.url.includes('password')).init.body);
    check('密碼有送出、但沒有寫進 storage',
          body.password === 'pw' && !JSON.stringify([...env.store]).includes('"pw"'));
  }

  console.log('\n登入失敗');
  {
    const env = makeEnv();
    env.route([{ match: 'grant_type=password', status: 400,
                 body: { error_description: 'Invalid login credentials' } }]);
    const r = await env.sb.signIn('a@example.com', 'wrong');
    check('回 code:auth', r.ok === false && r.code === 'auth', JSON.stringify(r));
    check('把伺服器的說法帶出來', /Invalid login credentials/.test(r.error || ''), r.error);
    check('沒有留下半個 session', !env.store.has('sbSession'));
  }

  console.log('\ntoken 快過期時自動換發');
  {
    const env = makeEnv();
    env.store.set('sbSession', session({ expires_at: nowS() + 10 }));   // 10 秒後過期
    env.route([{ match: 'grant_type=refresh_token', status: 200, body: {
      access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600,
      user: { id: 'u1', email: 'a@example.com' },
    } }]);
    const s = await env.sb.getSession();
    check('拿到新 token', s && s.access_token === 'at-2', JSON.stringify(s));
    check('新的 refresh token 也存起來', env.store.get('sbSession').refresh_token === 'rt-2');
  }

  console.log('\n沒過期就不要換發（省一次往返）');
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    env.route([{ match: 'grant_type=refresh_token', status: 200, body: {} }]);
    await env.sb.getSession();
    check('完全沒打換發端點', env.countCalls('refresh_token') === 0);
  }

  console.log('\n併發換發只送一次（refresh token 是用一次就換一張的）');
  {
    const env = makeEnv();
    env.store.set('sbSession', session({ expires_at: nowS() - 1 }));
    let n = 0;
    env.route([{ match: 'grant_type=refresh_token', reply: async () => {
      n++;
      await new Promise(r => setTimeout(r, 20));   // 讓其他呼叫有機會擠進來
      return { ok: true, status: 200, async json() {
        return { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 };
      } };
    } }]);
    const rs = await Promise.all([
      env.sb.getSession(), env.sb.getSession(), env.sb.getSession(),
      env.sb.getSession(), env.sb.getSession(),
    ]);
    check('5 個並發呼叫只換發一次', n === 1, `實際 ${n} 次`);
    check('每一個都拿到同一張新 token',
          rs.every(s => s && s.access_token === 'at-2'));
  }

  console.log('\n換發被拒（refresh token 已失效）');
  {
    const env = makeEnv();
    env.store.set('sbSession', session({ expires_at: nowS() - 1 }));
    env.route([{ match: 'grant_type=refresh_token', status: 400,
                 body: { error: 'invalid_grant' } }]);
    const s = await env.sb.getSession();
    check('回 null', s === null);
    // 留著死掉的 session 只會讓之後每一次呼叫都再撞一次同一面牆
    check('把死掉的 session 清乾淨', !env.store.has('sbSession'));
  }

  console.log('\n換發遇到伺服器錯誤 / 斷網 —— session 要留著');
  {
    const env = makeEnv();
    env.store.set('sbSession', session({ expires_at: nowS() - 1 }));
    env.route([{ match: 'grant_type=refresh_token', status: 500, body: { msg: 'boom' } }]);
    const s = await env.sb.getSession();
    check('這次拿不到 session', s === null);
    check('但 session 沒被清掉（下次還能再試）', env.store.has('sbSession'));
  }
  {
    const env = makeEnv();
    env.store.set('sbSession', session({ expires_at: nowS() - 1 }));
    env.route([{ match: 'grant_type=refresh_token',
                 reply: async () => { throw new Error('offline'); } }]);
    const s = await env.sb.getSession();
    check('斷網時不拋例外，回 null', s === null);
    check('斷網不會把人登出', env.store.has('sbSession'));
  }

  console.log('\nsbFetch');
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    env.route([{ match: '/rest/v1/ask_sessions', status: 200, body: [{ id: 'x' }] }]);
    const r = await env.sb.sbFetch('ask_sessions?select=*');
    check('帶回資料', r.ok === true && r.data[0].id === 'x', JSON.stringify(r));
    const call = env.calls.find(c => c.url.includes('/rest/v1/'));
    check('帶了 apikey 與使用者的 Bearer token',
          call.init.headers.apikey === 'anon-key' &&
          call.init.headers.Authorization === 'Bearer at-1');
  }
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    let hits = 0;
    env.route([
      { match: 'grant_type=refresh_token', status: 200, body: {
        access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 } },
      { match: '/rest/v1/', reply: async (url, init) => {
        hits++;
        // 第一次用舊 token 打回 401，換發後帶新 token 才放行
        const bearer = init.headers.Authorization;
        if (bearer === 'Bearer at-1') return { ok: false, status: 401, async text() { return ''; } };
        return { ok: true, status: 200, async json() { return [{ id: 'ok' }]; } };
      } },
    ]);
    const r = await env.sb.sbFetch('ask_sessions');
    check('401 時換發後自動重試一次', r.ok === true && r.data[0].id === 'ok', JSON.stringify(r));
    check('只重試一次', hits === 2, `實際打了 ${hits} 次`);
  }
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    env.route([
      { match: 'grant_type=refresh_token', status: 200, body: {
        access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 } },
      { match: '/rest/v1/', status: 401, body: {} },
    ]);
    const r = await env.sb.sbFetch('ask_sessions');
    check('重試後還是 401 就回 signedout，不無限重試',
          r.ok === false && r.code === 'signedout', JSON.stringify(r));
  }
  {
    const env = makeEnv();
    env.route([]);
    const r = await env.sb.sbFetch('ask_sessions');
    check('沒登入時回 signedout', r.ok === false && r.code === 'signedout');
  }
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    env.route([{ match: '/rest/v1/', reply: async () => { throw new Error('offline'); } }]);
    const r = await env.sb.sbFetch('ask_sessions');
    check('斷網回 code:network，不拋例外', r.ok === false && r.code === 'network');
  }
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    env.route([{ match: '/rest/v1/', reply: async () => ({ ok: true, status: 204 }) }]);
    const r = await env.sb.sbFetch('usage_events', { method: 'POST', body: { a: 1 } });
    check('204 沒有 body 也算成功', r.ok === true && r.data === null, JSON.stringify(r));
  }

  console.log('\n登出');
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    env.route([{ match: '/auth/v1/logout', status: 204, body: {} }]);
    await env.sb.signOut();
    check('本地 session 清掉', !env.store.has('sbSession'));
    check('有通知伺服器撤銷', env.countCalls('/auth/v1/logout') === 1);
  }
  {
    const env = makeEnv();
    env.store.set('sbSession', session());
    env.route([{ match: '/auth/v1/logout',
                 reply: async () => { throw new Error('offline'); } }]);
    const r = await env.sb.signOut();
    // 使用者按登出的意思是「這台機器上別再有我的東西」，那件事一定做得到
    check('斷網也一定登得出去', r.ok === true && !env.store.has('sbSession'));
  }

  // ================= 同步佇列（extension/background.js） =================
  //
  // 這一層決定「查過的東西會不會上傳」與「重送會不會把錢算成兩倍」。
  // 一樣把真正的 background.js 跑起來，走它真正的 onMessage 介面下指令。

  const bgSrc = fs.readFileSync(__dirname + '/../extension/background.js', 'utf8');

  function makeBg({ signedIn = true } = {}) {
    const store = new Map();
    const calls = [];
    let routes = [];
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

    const fetch = async (url, init) => {
      calls.push({ url, init });
      if (url === 'ext://data/supabase.json') {
        return { ok: true, status: 200,
                 async json() { return { url: 'https://p.supabase.co', anonKey: 'anon-key' }; } };
      }
      if (url.includes('dev-key.json') || url.includes('wordlist.json')) {
        return { ok: false, status: 404, async json() { return {}; } };
      }
      for (const r of routes) {
        if (url.includes(r.match)) {
          if (typeof r.reply === 'function') return await r.reply(url, init);
          return { ok: r.status >= 200 && r.status < 300, status: r.status,
                   async json() { return r.body; }, async text() { return JSON.stringify(r.body); } };
        }
      }
      throw new Error(`沒有替身路由：${url}`);
    };

    const sandbox = {};
    const quiet = { ...console, warn() {}, info() {} };
    // supabase.js 先跑，把 EchoLoopSupabase 掛上 sandbox；background.js 的
    // importScripts 在 node 底下是 undefined，所以它會跳過載入而直接用這一份。
    new Function('chrome', 'fetch', 'console', 'self', src)(chrome, fetch, quiet, sandbox);
    new Function('chrome', 'fetch', 'console', 'self', 'EchoLoopLLM', bgSrc)(chrome, fetch, quiet, sandbox, EchoLoopLLM);

    if (signedIn) store.set('sbSession', session());

    return {
      store, calls,
      route(list) { routes = list; },
      queue: () => store.get('syncQueue') || [],
      send: (m) => new Promise((resolve) => {
        if (!listener(m, {}, resolve)) resolve(undefined);
      }),
      posts: (table) => calls.filter(c => c.url.includes(`/rest/v1/${table}`)
                                       && c.init && c.init.method === 'POST'),
    };
  }

  const ok204 = (match) => ({ match, reply: async () => ({ ok: true, status: 204 }) });

  console.log('\n未登入時照樣成功，只是不排隊');
  {
    const bg = makeBg({ signedIn: false });
    bg.route([]);
    const r = await bg.send({ type: 'syncPush', items: [
      { id: 'u1', table: 'usage_events', row: { client_id: 'c1', feature: 'ask',
                                                model: 'claude-sonnet-5', cost_usd: 0.01 } },
    ] });
    check('回 ok', r && r.ok === true, JSON.stringify(r));
    check('佇列是空的', bg.queue().length === 0);
    check('沒有打任何 REST', bg.posts('usage_events').length === 0);
  }

  console.log('\n登入後排隊並送出');
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/usage_events')]);
    const r = await bg.send({ type: 'syncPush', items: [
      { id: 'u1', table: 'usage_events', row: { client_id: 'c1', feature: 'ask',
                                                model: 'claude-sonnet-5', cost_usd: 0.01 } },
    ] });
    check('回報排了 1 筆', r.ok === true && r.queued === 1, JSON.stringify(r));
    await bg.send({ type: 'syncFlush' });
    check('送出後佇列清空', bg.queue().length === 0, JSON.stringify(bg.queue()));
    const post = bg.posts('usage_events')[0];
    const body = JSON.parse(post.init.body);
    check('body 是陣列（批送）', Array.isArray(body) && body.length === 1);
    check('user_id 被蓋章上去', body[0].user_id === 'u1');
  }

  console.log('\n衝突策略：重送不能把錢算成兩倍');
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/usage_events'), ok204('/rest/v1/settings')]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'a', table: 'usage_events', row: { client_id: 'c1', cost_usd: 1 } },
      { id: 'b', table: 'settings', row: { data: { speed: 1 } } },
    ] });
    await bg.send({ type: 'syncFlush' });
    const usage = bg.posts('usage_events')[0].init.headers.Prefer;
    const settings = bg.posts('settings')[0].init.headers.Prefer;
    check('usage_events 用 ignore-duplicates（重送不重複計費）',
          /resolution=ignore-duplicates/.test(usage), usage);
    check('settings 用 merge-duplicates（後寫贏）',
          /resolution=merge-duplicates/.test(settings), settings);
    check('都要 return=minimal（不用回傳資料）', /return=minimal/.test(usage));
  }
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/translations'), ok204('/rest/v1/ask_messages')]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'a', table: 'translations', row: { video_id: 'v', sent_hash: 'h', text: '譯' } },
      { id: 'b', table: 'ask_messages', row: { client_id: 'm1', role: 'user', text: 'q' } },
    ] });
    await bg.send({ type: 'syncFlush' });
    // 對應本地 transPut 的 Object.assign({}, 舊, 新)：已有的優先
    check('translations 是「有就不覆蓋」',
          /ignore-duplicates/.test(bg.posts('translations')[0].init.headers.Prefer));
    check('ask_messages 是 append-only',
          /ignore-duplicates/.test(bg.posts('ask_messages')[0].init.headers.Prefer));
  }
  {
    // 提問回答走的規則要跟譯文一模一樣 —— 它們是同一種東西（付過錢的結果），
    // 只是一個以句子雜湊為鍵、一個以整包請求的雜湊為鍵
    const bg = makeBg();
    bg.route([ok204('/rest/v1/ask_answers')]);
    await bg.send({ type: 'askCachePut', key: 'dQw4w9WgXcQ|en',
                    answers: { '7.aaa.bbb': '這是俚語' }, model: 'claude-sonnet-5' });
    await bg.send({ type: 'syncFlush' });
    const row = JSON.parse(bg.posts('ask_answers')[0].init.body)[0];
    check('提問回答的影片與字幕軌切得對',
          row.video_id === 'dQw4w9WgXcQ' && row.lang === 'en', JSON.stringify(row));
    check('req_hash 與回答原封不動',
          row.req_hash === '7.aaa.bbb' && row.answer === '這是俚語', JSON.stringify(row));
    check('帶著模型（那一列自己要說得出是誰答的）',
          row.model === 'claude-sonnet-5', row.model);
    check('ask_answers 是「有就不覆蓋」',
          /ignore-duplicates/.test(bg.posts('ask_answers')[0].init.headers.Prefer));
  }

  console.log('\n送不出去的要留著');
  {
    const bg = makeBg();
    bg.route([{ match: '/rest/v1/usage_events',
                reply: async () => { throw new Error('offline'); } }]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'a', table: 'usage_events', row: { client_id: 'c1', cost_usd: 1 } },
    ] });
    const r = await bg.send({ type: 'syncFlush' });
    check('回報失敗', r.ok === false, JSON.stringify(r));
    check('項目留在佇列裡', bg.queue().length === 1, JSON.stringify(bg.queue()));
    // 網路回來以後要能自己補送
    bg.route([ok204('/rest/v1/usage_events')]);
    const r2 = await bg.send({ type: 'syncFlush' });
    check('網路回來後補送成功', r2.ok === true && r2.sent === 1, JSON.stringify(r2));
    check('補送後佇列清空', bg.queue().length === 0);
  }

  console.log('\n同一批的欄位要對齊（PostgREST 要求每個物件的 key 一致）');
  {
    // 一問一答就是欄位數不同的兩列（回答多帶 model 與 token、花費）。
    // 沒對齊的話 PostgREST 整批回 400 PGRST102，而 400 會被當成「資料本身有
    // 問題」丟掉 —— 症狀是「這場對話沒有留下訊息」，看起來像沒存到。
    const bg = makeBg();
    bg.route([ok204('/rest/v1/ask_messages')]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'm1', table: 'ask_messages',
        row: { client_id: 'c1', role: 'user', text: '問題' } },
      { id: 'm2', table: 'ask_messages',
        row: { client_id: 'c2', role: 'assistant', text: '回答',
               model: 'claude-sonnet-5', in_tok: 100, out_tok: 20, cost_usd: 0.0006 } },
    ] });
    await bg.send({ type: 'syncFlush' });
    const body = JSON.parse(bg.posts('ask_messages')[0].init.body);
    const sig = (r) => Object.keys(r).sort().join(',');
    check('兩列的欄位一模一樣', sig(body[0]) === sig(body[1]),
          `${sig(body[0])}\n         vs ${sig(body[1])}`);
    check('缺的補 null 而不是省略',
          body[0].model === null && body[0].cost_usd === null, JSON.stringify(body[0]));
    check('原本就有的值沒被動到',
          body[1].model === 'claude-sonnet-5' && body[1].cost_usd === 0.0006);
  }
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/settings')]);
    await bg.send({ type: 'syncPush',
                    items: [{ id: 's', table: 'settings', row: { data: { speed: 1 } } }] });
    await bg.send({ type: 'syncFlush' });
    const body = JSON.parse(bg.posts('settings')[0].init.body);
    check('只有一列時原封不動', body.length === 1 && !('null' in body[0]),
          JSON.stringify(body));
  }

  console.log('\n伺服器說這批資料本身有問題 —— 丟掉，但要留下看得見的痕跡');
  {
    const bg = makeBg();
    bg.route([{ match: '/rest/v1/usage_events', status: 400,
                body: { message: 'column "nope" does not exist' } }]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'a', table: 'usage_events', row: { nope: 1 } },
    ] });
    await bg.send({ type: 'syncFlush' });
    // 留著只會每次重送、每次被拒，而且擋住排在後面的東西
    check('400 的項目被丟棄', bg.queue().length === 0, JSON.stringify(bg.queue()));

    // 只寫 console 的話沒人會看到，而「紀錄少了幾筆」看起來像根本沒存到
    const err = bg.store.get('lastSyncError');
    check('有記下來給設定頁顯示', Boolean(err), JSON.stringify(err));
    check('記了是哪張表、幾筆、什麼狀態',
          err && err.table === 'usage_events' && err.count === 1 && err.status === 400,
          JSON.stringify(err));
    check('記了欄位名（欄位對不上時一眼看得出來）',
          err && /nope/.test(err.columns || '') && /user_id/.test(err.columns || ''),
          JSON.stringify(err && err.columns));
    check('記了伺服器的原話', err && /does not exist/.test(err.error || ''),
          JSON.stringify(err && err.error));
  }
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/usage_events')]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'a', table: 'usage_events', row: { client_id: 'c1' } },
    ] });
    await bg.send({ type: 'syncFlush' });
    check('一切正常時不會留下錯誤紀錄', !bg.store.has('lastSyncError'));
  }

  console.log('\n同一個 id 重排只留最後一筆');
  {
    // syncPush 排完就會自動沖，所以要驗「累積在佇列裡的樣子」得先讓沖不出去。
    // 這正是離線時的實際情形：設定連改兩次，只該送最後的狀態。
    const bg = makeBg();
    const offline = [{ match: '/rest/v1/', reply: async () => { throw new Error('offline'); } }];
    bg.route(offline);
    await bg.send({ type: 'syncPush',
                    items: [{ id: 'settings', table: 'settings', row: { data: { speed: 1 } } }] });
    await bg.send({ type: 'syncPush',
                    items: [{ id: 'settings', table: 'settings', row: { data: { speed: 2 } } }] });
    const q = bg.queue();
    check('佇列裡只有一筆', q.length === 1, JSON.stringify(q));
    check('留的是最後那筆', q[0] && q[0].row.data.speed === 2, JSON.stringify(q[0]));

    bg.route([ok204('/rest/v1/settings')]);
    await bg.send({ type: 'syncFlush' });
    // 取最後一次 —— 前面那幾次是離線時打不出去的嘗試，也會被替身記下來
    const posts = bg.posts('settings');
    const body = JSON.parse(posts[posts.length - 1].init.body);
    check('連上線後只送出最後的狀態', body.length === 1 && body[0].data.speed === 2,
          JSON.stringify(body));
  }

  console.log('\n上傳途中同一筆又被改了一次 —— 新的那次不能被一起清掉');
  {
    // 這是最難自己發現的一種資料遺失：上傳成功後要把送出去的東西從佇列拿掉，
    // 但如果只認 id，就會連「網路往返期間才排進來的新版本」一起刪掉 ——
    // 那一版從沒送出去過，而且不會有任何錯誤訊息。
    const bg = makeBg();
    let release;
    const held = new Promise(r => { release = r; });
    let posted = [];
    bg.route([{ match: '/rest/v1/settings', reply: async (url, init) => {
      posted.push(JSON.parse(init.body));
      await held;                       // 卡在網路往返中間
      return { ok: true, status: 204 }; // 然後成功
    } }]);

    await bg.send({ type: 'syncPush',
                    items: [{ id: 'settings', table: 'settings', row: { data: { speed: 1 } } }] });
    // 上一次的 POST 還卡著，此時使用者又改了一次設定
    await bg.send({ type: 'syncPush',
                    items: [{ id: 'settings', table: 'settings', row: { data: { speed: 2 } } }] });
    release();
    await new Promise(r => setTimeout(r, 30));   // 讓那次沖跑完並寫回佇列

    await bg.send({ type: 'syncFlush' });
    const last = posted[posted.length - 1];
    check('速度 2 那一版最後有送出去', last && last[0].data.speed === 2,
          JSON.stringify(posted));
    check('佇列最後是空的', bg.queue().length === 0, JSON.stringify(bg.queue()));
  }

  console.log('\n換帳號：離線期間累積的東西不能記到下一個人頭上');
  {
    const bg = makeBg();
    bg.route([{ match: '/rest/v1/', reply: async () => { throw new Error('offline'); } }]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'a', table: 'usage_events', row: { client_id: 'c1', cost_usd: 1 } },
    ] });
    // syncPush 觸發的那次沖是不等待的，先把它等完再換帳號，
    // 不然驗到的是「換帳號的瞬間剛好有一次沖在飛」那個競態，而不是這裡要驗的事
    await bg.send({ type: 'syncFlush' });
    check('排隊時蓋的是當時那個人', bg.queue()[0].row.user_id === 'u1', JSON.stringify(bg.queue()));

    // 還沒送出去就換人登入
    const before = bg.posts('usage_events').length;   // 離線期間的失敗嘗試也算在內
    bg.store.set('sbSession', session({ user: { id: 'u2', email: 'b@example.com' } }));
    bg.route([ok204('/rest/v1/usage_events')]);
    const r = await bg.send({ type: 'syncFlush' });

    check('前一個帳號的東西不會記到新帳號頭上',
          bg.posts('usage_events').length === before,
          `換帳號後又送了 ${bg.posts('usage_events').length - before} 次`);
    check('而且從佇列裡清掉', bg.queue().length === 0, JSON.stringify(bg.queue()));
    check('回報成功（沒有東西要送）', r.ok === true && r.sent === 0, JSON.stringify(r));
  }

  console.log('\n併發 flush 只跑一次');
  {
    const bg = makeBg();
    let n = 0;
    bg.route([{ match: '/rest/v1/usage_events', reply: async () => {
      n++;
      await new Promise(r => setTimeout(r, 20));
      return { ok: true, status: 204 };
    } }]);
    await bg.send({ type: 'syncPush', items: [
      { id: 'a', table: 'usage_events', row: { client_id: 'c1' } },
    ] });
    await Promise.all([
      bg.send({ type: 'syncFlush' }), bg.send({ type: 'syncFlush' }),
      bg.send({ type: 'syncFlush' }), bg.send({ type: 'syncFlush' }),
    ]);
    check('沒有把同一批送兩次', n === 1, `實際送了 ${n} 次`);
  }

  console.log('\n不認識的表不排隊（bridge 是無差別轉送的）');
  {
    const bg = makeBg();
    bg.route([]);
    const r = await bg.send({ type: 'syncPush', items: [
      { id: 'x', table: 'auth.users', row: { id: 'anything' } },
      { id: 'y', table: 'pg_catalog.pg_tables', row: { a: 1 } },
    ] });
    check('通通擋下', r.ok === true && r.queued === 0, JSON.stringify(r));
    check('佇列是空的', bg.queue().length === 0);
  }

  console.log('\n讀取端點');
  {
    const bg = makeBg();
    bg.route([{ match: '/rest/v1/ask_messages', status: 200, body: [{ role: 'user', text: 'q' }] }]);
    const bad = await bg.send({ type: 'askMessages', sessionId: '../../auth/users?select=*' });
    check('非 uuid 的 sessionId 被擋下', bad.ok === false && bad.code === 'badreq',
          JSON.stringify(bad));
    const good = await bg.send({ type: 'askMessages',
                                 sessionId: '11111111-2222-3333-4444-555555555555' });
    check('合法 uuid 過得去', good.ok === true && good.data[0].text === 'q', JSON.stringify(good));
  }
  {
    const bg = makeBg();
    bg.route([{ match: '/rest/v1/ask_sessions', status: 200, body: [] }]);
    await bg.send({ type: 'askHistory', videoId: 'dQw4w9WgXcQ', limit: 9999 });
    const url = bg.calls.find(c => c.url.includes('ask_sessions')).url;
    check('limit 有上限，不會被要求一次拉全部', /limit=100(&|$)/.test(url), url);
    check('依影片過濾', /video_id=eq\.dQw4w9WgXcQ/.test(url), url);
  }

  // ================= Phase 2：詞義／翻譯／設定的同步 =================

  console.log('\n寫進本地的東西會自己排隊');
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/gloss_global')]);
    await bg.send({ type: 'cachePut', entries: [
      { word: 'ubiquitous', g: '無所不在', v: 3 },
      { word: 'nuance', g: '細微差別', v: 3 },
    ] });
    await bg.send({ type: 'syncFlush' });
    const body = JSON.parse(bg.posts('gloss_global')[0].init.body);
    check('全域詞義推上去了', body.length === 2, JSON.stringify(body));
    check('欄位對得上 schema',
          body[0].word === 'ubiquitous' && body[0].gloss === '無所不在' && body[0].v === 3,
          JSON.stringify(body[0]));
  }
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/translations')]);
    await bg.send({ type: 'transPut', key: 'dQw4w9WgXcQ|en',
                    sents: { '9.abc.def': '絕不會放棄你' } });
    await bg.send({ type: 'syncFlush' });
    const row = JSON.parse(bg.posts('translations')[0].init.body)[0];
    check('翻譯的影片與字幕軌切得對',
          row.video_id === 'dQw4w9WgXcQ' && row.lang === 'en', JSON.stringify(row));
    check('sent_hash 原封不動（換軌重切句之後還找得回來）',
          row.sent_hash === '9.abc.def' && row.text === '絕不會放棄你');
  }

  console.log('\n單片詞義只推「這次真的變動的」');
  {
    // content.js 每次傳的是整份 words，不是這次新增的那幾個。全部排進去的話，
    // 每查一個新字就等於重送整部影片的詞庫 —— 一部片幾百個字，佇列很快就滿。
    const bg = makeBg();
    bg.route([ok204('/rest/v1/gloss_video')]);
    await bg.send({ type: 'videoPut', key: 'vid1|en', v: 3,
                    words: { alpha: '甲', beta: '乙', gamma: '丙' } });
    await bg.send({ type: 'syncFlush' });
    const first = JSON.parse(bg.posts('gloss_video')[0].init.body);
    check('第一次三個字都推', first.length === 3, JSON.stringify(first.map(r => r.word)));

    // 再查到一個新字，content.js 會把四個字整份送進來
    await bg.send({ type: 'videoPut', key: 'vid1|en', v: 3,
                    words: { alpha: '甲', beta: '乙', gamma: '丙', delta: '丁' } });
    await bg.send({ type: 'syncFlush' });
    const second = JSON.parse(bg.posts('gloss_video')[1].init.body);
    check('第二次只推新的那一個', second.length === 1 && second[0].word === 'delta',
          JSON.stringify(second.map(r => r.word)));

    // 詞義被更新（換了更好的譯法）也算變動
    await bg.send({ type: 'videoPut', key: 'vid1|en', v: 3,
                    words: { alpha: '甲甲', beta: '乙', gamma: '丙', delta: '丁' } });
    await bg.send({ type: 'syncFlush' });
    const third = JSON.parse(bg.posts('gloss_video')[2].init.body);
    check('改過的字會重推', third.length === 1 && third[0].gloss === '甲甲',
          JSON.stringify(third));

    // 完全沒變就不該有第四次請求
    const before = bg.posts('gloss_video').length;
    await bg.send({ type: 'videoPut', key: 'vid1|en', v: 3,
                    words: { alpha: '甲甲', beta: '乙', gamma: '丙', delta: '丁' } });
    await bg.send({ type: 'syncFlush' });
    check('沒有變動就完全不送', bg.posts('gloss_video').length === before,
          `又送了 ${bg.posts('gloss_video').length - before} 次`);
  }

  console.log('\n從雲端回填：只補本地完全沒有的');
  {
    const bg = makeBg();
    // 本地已經有 vid1 的譯文（使用者正在用），vid2 完全沒有
    bg.store.set('tr:vid1|en', { sents: { h1: '本地的譯文' }, ts: Date.now() });
    bg.store.set('ask:vid1|en', { answers: { k1: '本地的回答' }, ts: Date.now() });
    bg.store.set('g:alpha', { g: '本地的字義', v: 3, ts: Date.now() });
    bg.route([
      { match: '/rest/v1/gloss_global', status: 200, body: [
        { word: 'alpha', gloss: '雲端的字義', v: 3 },
        { word: 'omega', gloss: '雲端才有的字', v: 3 },
      ] },
      { match: '/rest/v1/gloss_video', status: 200, body: [
        { video_id: 'vid2', lang: 'en', word: 'zeta', gloss: '雲端的', v: 3 },
      ] },
      { match: '/rest/v1/translations', status: 200, body: [
        { video_id: 'vid1', lang: 'en', sent_hash: 'h2', text: '雲端的譯文（不該進來）' },
        { video_id: 'vid2', lang: 'en', sent_hash: 'h9', text: '雲端才有的譯文' },
      ] },
      { match: '/rest/v1/ask_answers', status: 200, body: [
        { video_id: 'vid1', lang: 'en', req_hash: 'k2', answer: '雲端的回答（不該進來）' },
        { video_id: 'vid2', lang: 'en', req_hash: 'k9', answer: '雲端才有的回答' },
      ] },
      { match: '/rest/v1/settings', status: 200, body: [
        { data: { speed: 0.75 }, updated_at: '2026-08-03T00:00:00Z' } ] },
      { match: '/rest/v1/loops', status: 200, body: [] },
    ]);
    const r = await bg.send({ type: 'syncPull' });
    check('回報成功', r.ok === true, JSON.stringify(r));

    check('本地已有的字不被覆蓋',
          bg.store.get('g:alpha').g === '本地的字義', bg.store.get('g:alpha').g);
    check('本地沒有的字補進來',
          bg.store.get('g:omega') && bg.store.get('g:omega').g === '雲端才有的字');
    check('只算真的補進去的那些', r.words === 1, `回報 ${r.words}`);

    // 這一條是整個回填規則的重點：使用者手動清掉某部影片的譯文（想重翻），
    // 回填不能把它救回來
    check('本地有譯文的影片整部跳過',
          JSON.stringify(bg.store.get('tr:vid1|en').sents) === JSON.stringify({ h1: '本地的譯文' }),
          JSON.stringify(bg.store.get('tr:vid1|en').sents));
    check('本地沒有的影片整部補進來',
          bg.store.get('tr:vid2|en') && bg.store.get('tr:vid2|en').sents.h9 === '雲端才有的譯文');
    check('提問回答同一套規則（本地有的整部跳過）',
          JSON.stringify(bg.store.get('ask:vid1|en').answers) === JSON.stringify({ k1: '本地的回答' }),
          JSON.stringify(bg.store.get('ask:vid1|en').answers));
    check('提問回答同一套規則（本地沒有的補進來）',
          bg.store.get('ask:vid2|en') && bg.store.get('ask:vid2|en').answers.k9 === '雲端才有的回答');
    check('單片詞義同一套規則',
          bg.store.get('vid:vid2|en') && bg.store.get('vid:vid2|en').words.zeta === '雲端的');

    // 設定與選段住在頁面的 localStorage，SW 碰不到，只能先放中繼區
    const pulled = bg.store.get('pulledState');
    check('設定放進中繼區等 content.js 來拿',
          pulled && pulled.settings && pulled.settings.data.speed === 0.75,
          JSON.stringify(pulled && pulled.settings));
    const got = await bg.send({ type: 'pulledState' });
    check('content.js 拿得到', got.ok && got.state.settings.data.speed === 0.75);
  }
  {
    const bg = makeBg({ signedIn: false });
    bg.route([]);
    const r = await bg.send({ type: 'syncPull' });
    check('未登入時回 signedout，不噴例外', r.ok === false && r.code === 'signedout',
          JSON.stringify(r));
  }

  console.log('\n整份上傳：接上同步之前累積的東西也要送得上去');
  {
    // 同步是「往前看」的：cachePut 只在 API 回了新字時才觸發，而本地已經有的字
    // 不會再打 API。所以接上雲端之前的整份詞庫永遠不會自己上去 ——
    // 使用者看到「詞庫是空的」，而同步其實正常在跑。
    const bg = makeBg();
    bg.store.set('g:ubiquitous', { g: '無所不在', v: 3, ts: 1 });
    bg.store.set('g:nuance', { g: '細微差別', v: 3, ts: 1 });
    bg.store.set('vid:vidA|en', { words: { run: '經營', right: '權利' }, v: 3, ts: 1 });
    bg.store.set('tr:vidA|en', { sents: { h1: '第一句', h2: '第二句' }, ts: 1 });
    bg.store.set('ask:vidA|en', { answers: { k1: '第一則回答' }, ts: 1 });
    // 這幾個不是資料，不能被當成資料送上去
    bg.store.set('vidIndex', ['vid:vidA|en']);
    bg.store.set('syncQueue', []);

    bg.route([ok204('/rest/v1/gloss_global'), ok204('/rest/v1/gloss_video'),
              ok204('/rest/v1/translations'), ok204('/rest/v1/ask_answers')]);
    const r = await bg.send({ type: 'syncPushAll' });
    check('回報各層的筆數',
          r.ok && r.words === 2 && r.videoWords === 2 && r.sents === 2 && r.answers === 1,
          JSON.stringify(r));
    const aa = JSON.parse(bg.posts('ask_answers')[0].init.body);
    check('提問回答切得出影片與字幕軌',
          aa[0].video_id === 'vidA' && aa[0].lang === 'en' && aa[0].req_hash === 'k1',
          JSON.stringify(aa[0]));

    const gg = JSON.parse(bg.posts('gloss_global')[0].init.body);
    check('全域詞義的 word 有把前綴切掉',
          gg.some(x => x.word === 'ubiquitous') && !gg.some(x => String(x.word).startsWith('g:')),
          JSON.stringify(gg.map(x => x.word)));
    const gv = JSON.parse(bg.posts('gloss_video')[0].init.body);
    check('單片詞義切得出影片與字幕軌',
          gv[0].video_id === 'vidA' && gv[0].lang === 'en', JSON.stringify(gv[0]));
    check('LRU 索引之類的內部鍵沒有被當成資料送上去',
          !gg.some(x => x.word === 'ndex') && gg.length === 2, JSON.stringify(gg));

    const prefer = bg.posts('gloss_global')[0].init.headers.Prefer;
    check('用 ignore-duplicates（重複按不會變成第二筆）',
          /resolution=ignore-duplicates/.test(prefer), prefer);
  }
  {
    const bg = makeBg();
    bg.store.set('g:alpha', { g: '甲', v: 3, ts: 1 });
    bg.route([{ match: '/rest/v1/gloss_global', status: 500, body: { msg: 'boom' } }]);
    const r = await bg.send({ type: 'syncPushAll' });
    check('中途失敗會回報進度，不假裝成功', r.ok === false && r.words === 0,
          JSON.stringify(r));
  }
  {
    const bg = makeBg({ signedIn: false });
    bg.route([]);
    const r = await bg.send({ type: 'syncPushAll' });
    check('未登入時回 signedout', r.ok === false && r.code === 'signedout', JSON.stringify(r));
  }

  console.log('\n回填不能把本地既有的擠掉（LRU 只有 60 格，伺服器可能有幾百部）');
  {
    const bg = makeBg();
    // 使用者正在看的那一部，已經查了一堆字
    bg.route([ok204('/rest/v1/gloss_video')]);
    await bg.send({ type: 'videoPut', key: 'WATCHING|en', v: 3,
                    words: { hello: '哈囉', world: '世界' } });

    const cloud = [];
    for (let i = 0; i < 100; i++) {
      cloud.push({ video_id: 'other' + i, lang: 'en', word: 'w' + i, gloss: 'g' + i, v: 3 });
    }
    bg.route([
      { match: '/rest/v1/gloss_video', status: 200, body: cloud },
      { match: '/rest/v1/gloss_global', status: 200, body: [] },
      { match: '/rest/v1/translations', status: 200, body: [] },
      { match: '/rest/v1/ask_answers', status: 200, body: [] },
      { match: '/rest/v1/settings', status: 200, body: [] },
      { match: '/rest/v1/loops', status: 200, body: [] },
    ]);
    const r = await bg.send({ type: 'syncPull' });

    // 那些字是已經付過錢的，被回填擠掉的話下次滑過去又要再付一次
    check('正在看的那部沒有被擠掉', bg.store.has('vid:WATCHING|en'),
          '竟然被刪了');
    check('只填到滿為止', r.videos === 59, `補了 ${r.videos} 部`);
    check('沒空位的有回報', r.videosSkipped === 41, `略過 ${r.videosSkipped} 部`);
    check('LRU 佇列沒有超過上限', (bg.store.get('vidIndex') || []).length === 60,
          String((bg.store.get('vidIndex') || []).length));
  }

  console.log('\n還沒重跑 schema.sql 的人，其他東西照樣同步');
  {
    // ask_answers 是後來才加的表，而 schema 是使用者自己貼進 Supabase SQL Editor
    // 執行的。少了它就整趟失敗的話，等於「加了一個新功能，把舊功能弄壞了」——
    // 而使用者看到的只是「還原失敗」，猜不到要去重跑 SQL。
    const bg = makeBg();
    bg.route([
      { match: '/rest/v1/gloss_global', status: 200, body: [
        { word: 'alpha', gloss: '甲', v: 3 } ] },
      { match: '/rest/v1/gloss_video', status: 200, body: [] },
      { match: '/rest/v1/translations', status: 200, body: [] },
      { match: '/rest/v1/ask_answers', status: 404, body: { message: 'Could not find the table' } },
      { match: '/rest/v1/settings', status: 200, body: [] },
      { match: '/rest/v1/loops', status: 200, body: [] },
    ]);
    const r = await bg.send({ type: 'syncPull' });
    check('整趟還是成功', r.ok === true, JSON.stringify(r));
    check('詞義照樣還原得回來', r.words === 1 && bg.store.has('g:alpha'), JSON.stringify(r));
    check('回報 askErr（設定頁要據此提示重跑 schema）', Boolean(r.askErr), JSON.stringify(r));
  }
  {
    const bg = makeBg();
    bg.store.set('g:alpha', { g: '甲', v: 3, ts: 1 });
    bg.store.set('ask:vidA|en', { answers: { k1: '回答' }, ts: 1 });
    bg.route([
      ok204('/rest/v1/gloss_global'), ok204('/rest/v1/gloss_video'),
      ok204('/rest/v1/translations'),
      { match: '/rest/v1/ask_answers', status: 404, body: { message: 'Could not find the table' } },
    ]);
    const r = await bg.send({ type: 'syncPushAll' });
    check('整份上傳不因此失敗', r.ok === true && r.words === 1, JSON.stringify(r));
    check('但有回報 askErr', Boolean(r.askErr), JSON.stringify(r));
  }

  console.log('\n被汰換掉的影片，重看時自己從雲端補回來');
  {
    // 這是「只留最近 60 部」這個上限的解藥 —— 沒有它，重看一部舊影片就得
    // 把整批詞義重查一次，而那是已經付過的錢。
    const bg = makeBg();
    bg.route([
      { match: '/rest/v1/gloss_video', status: 200, body: [
        { word: 'ephemeral', gloss: '短暫的', v: 3 },
        { word: 'liminal', gloss: '過渡的', v: 3 },
      ] },
      { match: '/rest/v1/translations', status: 200, body: [
        { sent_hash: 'h1', text: '雲端補回來的譯文' },
      ] },
      { match: '/rest/v1/ask_answers', status: 200, body: [
        { req_hash: 'k1', answer: '雲端補回來的回答' },
      ] },
    ]);
    const got = await bg.send({ type: 'videoGet', key: 'OLD|en' });
    check('本地沒有時去雲端要', got.ok && got.entry && got.entry.words.ephemeral === '短暫的',
          JSON.stringify(got));
    check('補回來的也寫進本地（下次不用再問雲端）',
          bg.store.has('vid:OLD|en'), '沒有寫進本地');

    const tr = await bg.send({ type: 'transGet', key: 'OLD|en' });
    check('譯文同一套', tr.ok && tr.entry && tr.entry.sents.h1 === '雲端補回來的譯文',
          JSON.stringify(tr));

    const ak = await bg.send({ type: 'askCacheGet', key: 'OLD|en' });
    check('提問回答同一套', ak.ok && ak.entry && ak.entry.answers.k1 === '雲端補回來的回答',
          JSON.stringify(ak));
    check('補回來的回答也寫進本地', bg.store.has('ask:OLD|en'), '沒有寫進本地');

    const url = bg.calls.find(c => c.url.includes('gloss_video') && c.url.includes('OLD')).url;
    check('只要這一部，不是整批拉下來',
          /video_id=eq\.OLD/.test(url) && /lang=eq\.en/.test(url), url);
  }
  {
    const bg = makeBg();
    bg.route([ok204('/rest/v1/gloss_video')]);
    await bg.send({ type: 'videoPut', key: 'HAVE|en', v: 3, words: { a: '甲' } });
    const before = bg.calls.length;
    const got = await bg.send({ type: 'videoGet', key: 'HAVE|en' });
    check('本地有就完全不碰網路', bg.calls.length === before && got.entry.words.a === '甲',
          `多打了 ${bg.calls.length - before} 次`);
  }
  {
    const bg = makeBg({ signedIn: false });
    bg.route([]);
    const got = await bg.send({ type: 'videoGet', key: 'OLD|en' });
    check('未登入時安靜地回 null（呼叫端照舊走 API）',
          got.ok === true && got.entry === null, JSON.stringify(got));
  }
  {
    const bg = makeBg();
    bg.route([{ match: '/rest/v1/', reply: async () => { throw new Error('offline'); } }]);
    const got = await bg.send({ type: 'videoGet', key: 'OLD|en' });
    check('斷網時也是安靜地回 null，不噴例外',
          got.ok === true && got.entry === null, JSON.stringify(got));
  }

  console.log('\n未登入時讀取端點不會噴例外');
  {
    const bg = makeBg({ signedIn: false });
    bg.route([]);
    const r = await bg.send({ type: 'askHistory' });
    check('回 signedout', r.ok === false && r.code === 'signedout', JSON.stringify(r));
    const st = await bg.send({ type: 'authState' });
    check('authState 回 signedIn:false', st.signedIn === false, JSON.stringify(st));
    check('authState 不回傳任何 token', !JSON.stringify(st).includes('at-1'), JSON.stringify(st));
  }

  console.log();
  if (failed) {
    console.log(`✗ ${failed} 項失敗`);
    process.exit(1);
  }
  console.log('✓ 全部通過');
})();
