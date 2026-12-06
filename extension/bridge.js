// EchoLoop 詞義查詢橋接（ISOLATED world）
//
// content.js 跑在 MAIN world，那裡拿不到 chrome.*，而且它的 fetch 受 YouTube
// 頁面的 CSP 管轄、也不享有擴充功能的 host permissions。更重要的是：API key
// 若存在 MAIN world，YouTube 頁面自己的 JS 讀得到。
//
// 這支只做轉發：MAIN world 的 postMessage ←→ service worker 的 sendMessage。
// 不碰 DOM，也永遠不經手 API key（key 只存在 service worker 那側）。
(() => {
  'use strict';

  const REQ = 'echoloop-gloss-req';
  const RES = 'echoloop-gloss-res';

  // 擴充功能重載後，background.js 會把這支重新注入已開的分頁（見 reinjectBridge）。
  // 麻煩在於舊的那份可能還掛在同一個 ISOLATED world 的 window 上 —— 它的
  // chrome.runtime 已經失效，卻會搶先回一個失敗，把新的那份蓋掉。用世代編號讓
  // 舊實例自己退場：每次注入都 +1，閉包裡看到編號對不上就什麼都不做。
  //
  // （Chrome 若在重載時直接拆掉整個 isolated world，編號會從頭算起、舊 listener
  // 也一併消失 —— 那條路徑本來就沒問題，這裡兩種情況都蓋到。）
  //
  // 判斷只看世代、不看 chrome.runtime.id：孤兒若是現場唯一一份（重新注入失敗），
  // 就該讓它照原路回 code:'bridge'，使用者才知道是擴充功能失效、不是沒載入。
  const GEN = (window.__echoloopBridgeGen = (window.__echoloopBridgeGen || 0) + 1);
  const stale = () => GEN !== window.__echoloopBridgeGen;

  window.addEventListener('message', (event) => {
    if (stale()) return;
    // 只收本頁自己發出的訊息；別的 frame 或外部網站發來的一律忽略
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== REQ || typeof msg.reqId !== 'string') return;

    let replied = false;
    const reply = (payload) => {
      if (replied) return;
      replied = true;
      window.postMessage({ type: RES, reqId: msg.reqId, payload }, window.location.origin);
    };

    try {
      chrome.runtime.sendMessage(msg.payload, (response) => {
        // 擴充功能重新載入 / service worker 被回收時會走到這裡
        if (chrome.runtime.lastError) {
          reply({ ok: false, code: 'bridge', error: chrome.runtime.lastError.message });
          return;
        }
        reply(response || { ok: false, code: 'bridge', error: 'empty response' });
      });
    } catch (e) {
      reply({ ok: false, code: 'bridge', error: String(e && e.message || e) });
    }
  });

  // ---------- 頁面資料：設定、選段、用量 ----------
  //
  // 這幾樣以前住在 youtube.com 的 localStorage：清網站資料就一起消失、停用或移除
  // 擴充功能之後還留在 YouTube 的 origin 裡、設定頁的匯出與刪除也碰不到。現在存進
  // chrome.storage.local，由這支直接讀寫 —— 不經過 service worker，開頁時不必等它醒來。
  //
  // **只開放這幾個鍵。** 任何 YouTube 頁面腳本都能送這則訊息；同一個 storage 裡還有
  // 登入 token（sbSession）與用戶的 API 金鑰，鍵名不在白名單就一律拒絕，讀也一樣。
  const KV_REQ = 'echoloop-kv-req';
  const KV_RES = 'echoloop-kv-res';
  const PAGE_KEYS = new Set(['echoloop-settings', 'echoloop-settings-at', 'echoloop-loops',
    'echoloop-gloss-usage', 'echoloop-cloud-seeded']);

  window.addEventListener('message', async (event) => {
    if (stale()) return;
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== KV_REQ || typeof msg.reqId !== 'string') return;
    const reply = (p) => window.postMessage({ type: KV_RES, reqId: msg.reqId, ...p }, window.location.origin);
    try {
      if (msg.op === 'get') {
        // wipeEpoch 一起回：content.js 要拿它判斷 localStorage 裡的舊資料是不是在
        // 「刪除全部」之前留下的 —— 那種不能搬進來，搬了等於把刪掉的資料救回來
        const got = await chrome.storage.local.get([...PAGE_KEYS, 'wipeEpoch']);
        const values = {};
        for (const k of PAGE_KEYS) if (k in got) values[k] = got[k];
        reply({ ok: true, values, wipeEpoch: Number(got.wipeEpoch) || 0 });
      } else if (msg.op === 'set') {
        const items = msg.items;
        const keys = items && typeof items === 'object' ? Object.keys(items) : [];
        if (!keys.length) { reply({ ok: false, code: 'badreq' }); return; }
        if (keys.some(k => !PAGE_KEYS.has(k))) { reply({ ok: false, code: 'badkey' }); return; }
        await chrome.storage.local.set(items);
        reply({ ok: true });
      } else {
        reply({ ok: false, code: 'badreq' });
      }
    } catch (e) {
      // 擴充功能重載後，舊的這份 chrome.* 已經失效
      reply({ ok: false, code: 'bridge', error: String(e && e.message || e) });
    }
  });

  // 用戶在設定頁存了或清掉金鑰 → 通知 MAIN world 重新問一次 getKeyState。
  // 刪除全部資料 → 通知 MAIN world 清自己的 localStorage。
  // 只送「變了」這件事，不帶任何內容：金鑰本身不能進 MAIN world，連「有沒有」
  // 也該由 service worker 回答（開發者金鑰優先，光看這一個鍵判斷不出來）。
  // 少了這一則，用戶在設定頁貼完金鑰回到 YouTube，得重新整理分頁才會生效。
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (stale()) return;
      if (area !== 'local') return;
      if (changes.userApiKey) {
        window.postMessage({ type: 'echoloop-key-changed' }, window.location.origin);
      }
      // 設定頁按了「刪除全部」。頁面 localStorage 裡的設定、選段與用量 service
      // worker 碰不到，只能請 content.js 自己清（見 content.js 的 wipePageData）
      if (changes.wipeEpoch && changes.wipeEpoch.newValue) {
        window.postMessage({ type: 'echoloop-wiped' }, window.location.origin);
      }
      // 別的分頁改了頁面資料 → 這一頁的記憶體副本跟著更新。用量最需要：兩個分頁
      // 各拿一份舊的計數往上加、再整份寫回去，後寫的會把先寫的那幾次吃掉，
      // 每日上限就擋不住了。
      const kv = {};
      let any = false;
      for (const k of PAGE_KEYS) {
        if (!changes[k]) continue;
        kv[k] = 'newValue' in changes[k] ? changes[k].newValue : null;
        any = true;
      }
      if (any) window.postMessage({ type: 'echoloop-kv-changed', changes: kv }, window.location.origin);
    });
  } catch (e) { /* 沒有 storage 權限就只是要重新整理分頁才生效 */ }

  // 讓 MAIN world 知道橋接就緒 —— content.js 收到會把「探測不到 bridge」的結論
  // 作廢並重新探測。重載擴充功能後不必重新整理分頁，靠的就是這一則廣播。
  // userscript（iOS）沒有這支，那邊 LLM 查詢維持關閉、只用本地詞表。
  window.postMessage({ type: 'echoloop-gloss-ready' }, window.location.origin);
})();
