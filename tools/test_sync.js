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

  console.log();
  if (failed) {
    console.log(`✗ ${failed} 項失敗`);
    process.exit(1);
  }
  console.log('✓ 全部通過');
})();
