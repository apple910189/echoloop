// EchoLoop 的 Supabase 用戶端 —— session 管理與帶授權的 REST 呼叫。
//
// 沒有用官方的 supabase-js：MV3 禁止遠端程式碼，要用就得把一包壓縮檔 vendoring
// 進來，而這個專案至今零依賴、零 build system。Supabase 的 Auth 與 PostgREST
// 都是純 REST，background.js 本來就在用原生 fetch 打 Anthropic，多打一個 host
// 是同一套寫法。
//
// 同一份檔案被兩個地方載入：
//   service worker —— importScripts('supabase.js')，負責同步
//   options.html   —— <script src="supabase.js">，負責登入
// 所以這裡只掛一個全域物件，不用任何模組語法。
//
// ⚠️ 這支永遠不碰 Anthropic 金鑰。那是 background.js 的 getKey() 的事，
//    兩者刻意分開：雲端同步壞掉不該讓查詢功能跟著壞。

(() => {
  'use strict';

  const CONFIG_PATH = 'data/supabase.json';
  const SESSION_KEY = 'sbSession';

  // access token 的壽命是一小時。提早 60 秒換掉，免得「檢查時還沒過期、
  // 送到伺服器時已經過期」—— 那個競態在網路慢的時候真的會發生。
  const REFRESH_MARGIN_S = 60;

  let configCache = null;

  // refresh token 是**用一次就換一張**的。兩個請求同時發現快過期、各自拿同一張
  // refresh token 去換，先到的那個會讓另一張當場失效，使用者就莫名其妙被登出。
  // 所以整個 worker 只允許一個換發動作在飛，其他人排隊等它的結果。
  let refreshInFlight = null;

  const now = () => Math.floor(Date.now() / 1000);

  // ---------- 設定 ----------

  async function loadConfig() {
    if (configCache !== null) return configCache;
    try {
      const res = await fetch(chrome.runtime.getURL(CONFIG_PATH));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const conf = await res.json();
      const url = (conf.url || '').replace(/\/+$/, '');
      const anonKey = (conf.anonKey || '').trim();
      configCache = (url && anonKey) ? { url, anonKey } : false;
    } catch (e) {
      // 沒設定不是錯誤，是「這台機器還沒接雲端」。整個同步層會安靜地不做事，
      // 外掛其他功能完全照舊 —— 這是刻意的：雲端是加分項，不是前提。
      configCache = false;
    }
    return configCache;
  }

  function headers(conf, token, extra) {
    return Object.assign({
      'apikey': conf.anonKey,
      'Authorization': `Bearer ${token || conf.anonKey}`,
      'Content-Type': 'application/json',
    }, extra || {});
  }

  // ---------- session 的存放 ----------
  //
  // 放 chrome.storage.local 而不是頁面的 localStorage：content.js 跑在 MAIN world，
  // YouTube 上任何頁面腳本都讀得到那裡的東西，token 不能放。

  async function readSession() {
    try {
      const got = await chrome.storage.local.get(SESSION_KEY);
      const s = got[SESSION_KEY];
      return (s && s.access_token && s.refresh_token) ? s : null;
    } catch (e) {
      return null;
    }
  }

  async function writeSession(s) {
    await chrome.storage.local.set({ [SESSION_KEY]: s });
  }

  async function clearSession() {
    try { await chrome.storage.local.remove(SESSION_KEY); } catch (e) { /* 清不掉也只能算了 */ }
  }

  // Supabase 的 token 回應帶 expires_in，有時也帶 expires_at。統一算成絕對時間 ——
  // 存相對秒數的話，service worker 睡一覺醒來就不知道從哪一刻起算。
  function normalize(data) {
    if (!data || !data.access_token) return null;
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at || (now() + (data.expires_in || 3600)),
      user: data.user ? { id: data.user.id, email: data.user.email } : null,
    };
  }

  function stale(session, margin) {
    if (!session) return true;
    return (session.expires_at || 0) - (margin == null ? REFRESH_MARGIN_S : margin) <= now();
  }

  // ---------- 登入 / 登出 ----------

  async function signIn(email, password) {
    const conf = await loadConfig();
    if (!conf) return { ok: false, code: 'noconfig' };

    let res, data;
    try {
      res = await fetch(`${conf.url}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: headers(conf, null),
        body: JSON.stringify({ email, password }),
      });
      data = await res.json().catch(() => ({}));
    } catch (e) {
      return { ok: false, code: 'network', error: String(e && e.message || e) };
    }

    if (!res.ok) {
      return {
        ok: false,
        code: res.status === 400 || res.status === 401 ? 'auth' : 'http',
        status: res.status,
        error: data.error_description || data.msg || data.message || `HTTP ${res.status}`,
      };
    }

    const session = normalize(data);
    if (!session) return { ok: false, code: 'auth', error: '回應裡沒有 access_token' };
    await writeSession(session);
    return { ok: true, user: session.user };
  }

  async function signOut() {
    const conf = await loadConfig();
    const session = await readSession();
    // 先清本地。撤銷失敗（沒網路、token 已過期）不該讓使用者卡在登入狀態 ——
    // 使用者按登出的意思是「這台機器上不要再有我的東西」，那件事一定做得到。
    await clearSession();
    if (conf && session) {
      try {
        await fetch(`${conf.url}/auth/v1/logout`, {
          method: 'POST',
          headers: headers(conf, session.access_token),
        });
      } catch (e) { /* 撤銷失敗就算了，本地已經清掉 */ }
    }
    return { ok: true };
  }

  // ---------- 換發 ----------

  async function doRefresh(session) {
    const conf = await loadConfig();
    if (!conf) return null;
    try {
      const res = await fetch(`${conf.url}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: headers(conf, null),
        body: JSON.stringify({ refresh_token: session.refresh_token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // 400 = refresh token 被用過或撤銷了，這個 session 救不回來。
        // 清掉它，否則每一次呼叫都會再撞一次同一面牆。
        // 其他狀態（500、網路波動）留著 session，下次再試。
        if (res.status === 400 || res.status === 401) await clearSession();
        return null;
      }
      const next = normalize(data);
      if (!next) return null;
      // Supabase 換發時不一定回新的 refresh_token，沒回就沿用舊的
      if (!next.refresh_token) next.refresh_token = session.refresh_token;
      await writeSession(next);
      return next;
    } catch (e) {
      return null;   // 網路問題，session 留著
    }
  }

  function refresh(session) {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = doRefresh(session).finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  }

  // 拿一個現在能用的 session；沒登入或換發失敗就回 null。
  // 每次呼叫都檢查過期，不靠計時器 —— service worker 隨時會被回收，
  // 排好的 timer 跟著一起消失，醒來後拿著過期 token 打就是一連串 401。
  async function getSession() {
    const session = await readSession();
    if (!session) return null;
    if (!stale(session)) return session;
    return await refresh(session);
  }

  async function authState() {
    const conf = await loadConfig();
    if (!conf) return { ok: true, configured: false, signedIn: false };
    const session = await getSession();
    return {
      ok: true,
      configured: true,
      signedIn: Boolean(session),
      user: session ? session.user : null,
    };
  }

  // ---------- 帶授權的 REST ----------
  //
  // 回傳形狀跟 background.js 其他地方一致：{ok, ...} / {ok:false, code}，
  // 呼叫端不必分別處理例外與錯誤回應。

  async function sbFetch(path, opts) {
    const o = opts || {};
    const conf = await loadConfig();
    if (!conf) return { ok: false, code: 'noconfig' };

    let session = await getSession();
    if (!session) return { ok: false, code: 'signedout' };

    const send = async (token) => {
      const init = {
        method: o.method || 'GET',
        headers: headers(conf, token, o.headers),
      };
      if (o.body !== undefined) init.body = JSON.stringify(o.body);
      return await fetch(`${conf.url}/rest/v1/${path}`, init);
    };

    let res;
    try {
      res = await send(session.access_token);
      // token 剛好在路上過期（或伺服器時鐘跟我們差一點）—— 換一張再試一次。
      // 只重試一次：第二次還 401 就是真的沒有權限，再試下去只是把錯誤放大。
      if (res.status === 401) {
        session = await refresh(session);
        if (!session) return { ok: false, code: 'signedout' };
        res = await send(session.access_token);
      }
    } catch (e) {
      return { ok: false, code: 'network', error: String(e && e.message || e) };
    }

    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch (e) { /* 讀不到就算了 */ }
      return { ok: false, code: res.status === 401 || res.status === 403 ? 'signedout' : 'http',
               status: res.status, error: detail };
    }

    // Prefer: return=minimal 會回 204 沒有 body
    if (res.status === 204) return { ok: true, data: null };
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { ok: true, data };
  }

  const api = {
    loadConfig, getSession, authState, signIn, signOut, sbFetch, clearSession,
    // 測試用：讓 tools/test_sync.js 能直接驗過期判斷與 session 正規化，
    // 不必為了測這兩個純函式去偽造一整輪 HTTP 往返。
    _internals: { normalize, stale, readSession, writeSession },
  };

  if (typeof self !== 'undefined') self.EchoLoopSupabase = api;
  else if (typeof globalThis !== 'undefined') globalThis.EchoLoopSupabase = api;
})();
