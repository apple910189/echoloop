// 驗證 BYOK：金鑰從哪裡來、誰能問到什麼。
//
//     node tools/test_byok.js
//
// 守的是三件一旦做錯就不會報錯、只會默默出事的事：
//   1. 優先順序：有 dev-key.json 就用它，沒有才用用戶存的那把。反過來的話，
//      存進 storage 的一把錯金鑰會永久遮蔽 .env（這個陷阱以前真的踩過）
//   2. 實際送出去的 x-api-key 就是設定頁說的那一把
//   3. YouTube 頁面（經 bridge 轉來的訊息）只問得到「有沒有」，問不到指紋與來源
//
// 做法跟 test_cache.js 一樣：用假的 chrome 與 fetch 把 background.js 與 bridge.js
// 真的跑起來，走它們真正的介面，不複製邏輯。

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

const DEV = 'sk-ant-api03-DEVDEVDEVDEV-dev1';
const USER = 'sk-ant-api03-USERUSERUSER-usr2';

// 每個情境一個乾淨的 background：dev-key.json 有沒有、storage 裡有什麼
function boot({ devKey = null, stored = {} } = {}) {
  const store = new Map(Object.entries(stored));
  let listener = null;
  const apiCalls = [];
  let optionsOpened = 0;

  const chrome = {
    action: { onClicked: { addListener() {} } },
    scripting: { executeScript: async () => [] },
    tabs: { query: async () => [] },
    runtime: {
      getURL: (p) => BASE + p,
      onMessage: { addListener: (fn) => { listener = fn; } },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      openOptionsPage: (cb) => { optionsOpened++; cb && cb(); },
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

  const fetch = async (url, init) => {
    if (url === BASE + 'data/dev-key.json') {
      return devKey === null
        ? { ok: false, status: 404 }
        : { ok: true, status: 200, json: async () => ({ key: devKey }) };
    }
    if (String(url).startsWith('https://api.anthropic.com/')) {
      apiCalls.push({ url, key: init.headers['x-api-key'] });
      const body = JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify({ items: [{ i: 0, g: '測試' }] }) }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
      return { ok: true, status: 200, text: async () => body, headers: { get: () => null } };
    }
    return { ok: false, status: 404 };
  };

  new Function('chrome', 'fetch', 'console', 'EchoLoopLLM', bgSrc)(
    chrome, fetch, { ...console, info() {}, warn() {} }, EchoLoopLLM);

  const send = (msg, sender = YOUTUBE) => new Promise((resolve) => {
    if (!listener(msg, sender, resolve)) resolve(undefined);
  });
  return { send, store, apiCalls, opened: () => optionsOpened };
}

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

const glossReq = { type: 'gloss', entries: [{ i: 0, word: 'crossed', ctx: 'he crossed the road' }] };

(async () => {
  console.log('沒有任何金鑰');
  {
    const bg = boot();
    const st = await bg.send({ type: 'getKeyState' });
    check('getKeyState 回報沒有金鑰', st.ok && st.hasKey === false, st);
    const info = await bg.send({ type: 'keyInfo' }, OPTIONS);
    check('設定頁看到 source = null', info.ok && info.source === null && info.fingerprint === '', info);
    const r = await bg.send(glossReq);
    check('查詢回 nokey，而且沒有打 API', r && r.code === 'nokey' && bg.apiCalls.length === 0, r);
  }

  console.log('只有用戶的金鑰（上架版的正常情況）');
  {
    const bg = boot({ stored: { userApiKey: USER } });
    const st = await bg.send({ type: 'getKeyState' });
    check('getKeyState 回報有金鑰', st.hasKey === true, st);
    check('getKeyState 不帶金鑰本身', !JSON.stringify(st).includes('USER'), st);
    const info = await bg.send({ type: 'keyInfo' }, OPTIONS);
    check('設定頁看到 source = user', info.source === 'user', info);
    check('指紋只露頭尾', info.fingerprint === 'sk-ant-api03…usr2', info.fingerprint);
    await bg.send(glossReq);
    check('送出去的 x-api-key 就是用戶的那把', bg.apiCalls.length === 1 && bg.apiCalls[0].key === USER, bg.apiCalls);
  }

  console.log('開發者金鑰與用戶金鑰都有：開發者優先');
  {
    const bg = boot({ devKey: DEV, stored: { userApiKey: USER } });
    const info = await bg.send({ type: 'keyInfo' }, OPTIONS);
    check('source = dev', info.source === 'dev', info);
    check('仍回報用戶存的那把（設定頁要講「沒被使用」）', info.userFingerprint === 'sk-ant-api03…usr2', info);
    await bg.send(glossReq);
    check('送出去的是開發者金鑰', bg.apiCalls[0] && bg.apiCalls[0].key === DEV, bg.apiCalls);
  }

  console.log('金鑰前後的空白');
  {
    const bg = boot({ stored: { userApiKey: `  ${USER}\n` } });
    await bg.send(glossReq);
    check('送出前去掉空白', bg.apiCalls[0] && bg.apiCalls[0].key === USER, bg.apiCalls);
    const blank = boot({ stored: { userApiKey: '   ' } });
    const st = await blank.send({ type: 'getKeyState' });
    check('只有空白等於沒有金鑰', st.hasKey === false, st);
  }

  console.log('舊版的 anthropicApiKey 不會被當成用戶金鑰');
  {
    const bg = boot({ stored: { anthropicApiKey: USER } });
    const st = await bg.send({ type: 'getKeyState' });
    check('getKeyState 回報沒有金鑰', st.hasKey === false, st);
    await new Promise(r => setTimeout(r, 0));
    check('而且啟動時就被清掉', !bg.store.has('anthropicApiKey'));
  }

  console.log('YouTube 頁面問不到細節');
  {
    const bg = boot({ stored: { userApiKey: USER } });
    const info = await bg.send({ type: 'keyInfo' }, YOUTUBE);
    check('經 bridge 來的 keyInfo 被拒', info && info.ok === false && info.code === 'forbidden', info);
    const none = await bg.send({ type: 'keyInfo' }, {});
    check('沒有 sender.url 也被拒', none && none.ok === false, none);
    const r = await bg.send({ type: 'openOptions' }, YOUTUBE);
    check('面板的「設定」鈕可以開設定頁', r && r.ok && bg.opened() === 1, r);
  }

  console.log('bridge.js：金鑰變了要通知 MAIN world');
  {
    const posted = [];
    let onChanged = null;
    const w = {
      location: { origin: 'https://www.youtube.com' },
      addEventListener() {},
      postMessage: (data) => posted.push(data),
    };
    const chrome = {
      runtime: { sendMessage() {} },
      storage: { onChanged: { addListener: (fn) => { onChanged = fn; } } },
    };
    new Function('window', 'chrome', bridgeSrc)(w, chrome);
    posted.length = 0;   // 丟掉載入時的 ready 廣播
    onChanged({ userApiKey: { newValue: USER } }, 'local');
    check('userApiKey 變了 → 送出 echoloop-key-changed', posted.length === 1 && posted[0].type === 'echoloop-key-changed', posted);
    check('通知裡不帶金鑰', !JSON.stringify(posted).includes('USER'), posted);
    onChanged({ syncQueue: { newValue: [] } }, 'local');
    onChanged({ userApiKey: { newValue: USER } }, 'sync');
    check('其他鍵、其他 storage area 不通知', posted.length === 1, posted);

    // 沒有 storage 權限的環境（test_bridge.js 的假 chrome 就是）不能讓 bridge 起不來
    const w2 = { ...w, postMessage: (d) => posted.push(d) };
    let threw = false;
    try { new Function('window', 'chrome', bridgeSrc)(w2, { runtime: { sendMessage() {} } }); } catch (e) { threw = true; }
    check('沒有 chrome.storage 也照樣載入', !threw);
  }

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
