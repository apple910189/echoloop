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

  window.addEventListener('message', (event) => {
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

  // 讓 MAIN world 知道橋接就緒。userscript（iOS）沒有這支，
  // content.js 會據此把 LLM 查詢關掉、只用本地詞表。
  window.postMessage({ type: 'echoloop-gloss-ready' }, window.location.origin);
})();
