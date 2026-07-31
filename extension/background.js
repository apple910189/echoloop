// 點工具列圖示 → 開關頁面上的 EchoLoop 面板（DarkMode 式一鍵切換）
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id || !tab.url || !tab.url.includes('youtube.com')) return;
  chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: () => {
      if (window.__echoloopTogglePanel) window.__echoloopTogglePanel();
    },
  });
});

// ---------- 詞義查詢：唯一接觸 API key 的地方 ----------
//
// 金鑰只有 service worker 讀得到；content.js（MAIN world）與 YouTube 頁面本身
// 都拿不到。SW 的 fetch 不受頁面 CSP 限制，但**仍需要**
// anthropic-dangerous-direct-browser-access header（見 requestGloss 裡的說明）。

// 清掉舊版面板按鈕可能留在 storage 裡的金鑰。留著不會被讀到，但清掉比較乾淨。
chrome.storage?.local?.remove('anthropicApiKey').catch(() => {});

const API_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-haiku-4-5';

// 每個生字約 10 個 output tokens；上限抓寬一點以免長清單被截斷。
const MAX_TOKENS = 4000;

const SYSTEM_PROMPT =
  '你是英語學習輔助工具。使用者會給你一份清單，每行是「索引 TAB 單字 TAB 該字出現的句子」。' +
  '針對每個單字，依照所附句子的語境給出最貼切的繁體中文詞義。規則：\n' +
  '(1) 大小寫是重要線索。出現在句中（非句首）的大寫字通常是專有名詞，這時不要給字典義。\n' +
  '    但也**不要只回一個籠統的類別**：「人名」「公司名」這種答案對學習者沒有幫助。\n' +
  '    請回「慣用中文譯名（若有）＋ 這是什麼」，10 個字以內。例如：\n' +
  '      Musk    → 馬斯克（人名）\n' +
  '      SpaceX  → SpaceX 航太公司\n' +
  '      Grok    → Grok 聊天機器人\n' +
  '      Insider → Insider 財經媒體\n' +
  '      Tesla   → 特斯拉（電動車廠）\n' +
  '    特別注意：專有名詞**不一定是人名**。公司、產品、AI 模型、節目、地名、品牌都很常見，\n' +
  '    請依語境判斷正確的類別，不要一律當成人名。\n' +
  '(2) 一般單字給簡短的中文詞義，盡量不超過 6 個字。\n' +
  '(3) 不要解釋、不要詞性標註、不要例句。\n' +
  '(4) 使用台灣慣用的繁體中文詞彙。\n' +
  '(5) 若該字在這個語境下明顯有多種可能意思，把 amb 設為 true，否則設為 false。';

const GLOSS_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          i: { type: 'integer' },
          g: { type: 'string' },
          amb: { type: 'boolean' },
        },
        required: ['i', 'g', 'amb'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
};

// 金鑰只有一個來源：data/dev-key.json，由 tools/sync_key.py 從 .env 產生。
// .env 是唯一真相（CLAUDE.md 的規範），該檔案已列入 .gitignore。
//
// 先前還會先讀 chrome.storage.local（面板按鈕存的），那是個陷阱：一旦存過
// 一把錯的金鑰，它就永久遮蔽 .env，重跑 sync_key.py 也沒有任何效果。
// 面板按鈕已移除，這條路徑也一併拿掉。
async function getKey() {
  try {
    const res = await fetch(chrome.runtime.getURL('data/dev-key.json'));
    if (!res.ok) {
      console.warn('[EchoLoop] 讀不到 data/dev-key.json（HTTP ' + res.status +
                   '）。請執行： python3 tools/sync_key.py');
      return null;
    }
    const key = (await res.json())?.key;
    if (!key || !key.trim()) {
      console.warn('[EchoLoop] dev-key.json 裡沒有金鑰。');
      return null;
    }
    const k = key.trim();
    // 印出指紋（不印完整金鑰），讓你能確認正在用的到底是哪一把
    console.info(`[EchoLoop] 使用 .env 金鑰：長度 ${k.length}，` +
                 `開頭 ${k.slice(0, 12)}…，結尾 …${k.slice(-4)}`);
    return k;
  } catch (e) {
    console.warn('[EchoLoop] 讀取 dev-key.json 失敗：', e.message);
    return null;
  }
}

// 打包進擴充功能的本地常用字詞義表。SW 讀自己的封裝檔不需要
// web_accessible_resources，也不會被 YouTube 頁面的 CSP 擋。
// SW 會被回收，所以每次冷啟動重讀一次（讀本地檔，成本可忽略）。
let wordlistCache = null;

async function getWordlist() {
  if (wordlistCache) return wordlistCache;
  try {
    const res = await fetch(chrome.runtime.getURL('data/wordlist.json'));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    wordlistCache = await res.json();
  } catch (e) {
    // 詞表還沒產生（見 tools/build_wordlist.py）也不該讓功能整個掛掉，
    // 只是每個字都得走 LLM 路徑。
    console.warn('[EchoLoop] wordlist.json 讀取失敗：', e.message);
    wordlistCache = {};
  }
  return wordlistCache;
}

// entries: [{ i, word, ctx }]
async function requestGloss(entries) {
  const key = await getKey();
  if (!key) return { ok: false, code: 'nokey' };

  const payload = entries
    .map(e => `${e.i}\t${e.word}\t${(e.ctx || '').slice(0, 200)}`)
    .join('\n');

  let res;
  try {
    res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        // 必要。service worker 的 fetch 仍會帶上 Origin: chrome-extension://…，
        // Anthropic 對帶有瀏覽器 Origin 的請求預設拒絕（回 401），必須明確 opt-in。
        // 同一把金鑰用 curl / urllib 可以、從這裡卻 401，原因就在這個 header。
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        // 保證回傳可解析的 JSON —— 省掉格式壞掉時的重試成本
        output_config: { format: { type: 'json_schema', schema: GLOSS_SCHEMA } },
        messages: [{ role: 'user', content: payload }],
      }),
    });
  } catch (e) {
    return { ok: false, code: 'net', error: String(e && e.message || e) };
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    // 把真正的錯誤印出來。先前只回一句「API Key 無效」，把 API 自己的說明
    // （金鑰錯誤 / 額度不足 / 權限不足）全吞掉了，根本無法診斷。
    console.error(`[EchoLoop] Anthropic API ${res.status}:`, body.slice(0, 500));
    if (res.status === 401 || res.status === 403) {
      let detail = '';
      try { detail = JSON.parse(body)?.error?.message || ''; } catch (e) { /* 非 JSON */ }
      return { ok: false, code: 'auth', status: res.status, error: detail || body.slice(0, 300) };
    }
    if (res.status === 429) {
      return {
        ok: false, code: 'rate', status: res.status,
        retryAfter: Number(res.headers.get('retry-after')) || 30,
      };
    }
    return { ok: false, code: 'net', status: res.status, error: body.slice(0, 300) };
  }

  const data = await res.json().catch(() => null);
  if (!data) return { ok: false, code: 'net', error: 'bad json' };

  // 安全網：output_config.format 已保證是 JSON，但仍檢查 refusal 與空內容
  if (data.stop_reason === 'refusal') {
    return { ok: false, code: 'refusal' };
  }
  const text = (data.content || []).find(b => b.type === 'text')?.text;
  if (!text) return { ok: false, code: 'net', error: 'no text block' };

  let items;
  try {
    items = JSON.parse(text).items;
  } catch (e) {
    return { ok: false, code: 'parse', error: String(e && e.message || e) };
  }
  if (!Array.isArray(items)) return { ok: false, code: 'parse', error: 'items not array' };

  return {
    ok: true,
    items,
    usage: data.usage || null,
    truncated: data.stop_reason === 'max_tokens',
  };
}

// ---------- 詞義快取：存在擴充功能自己的空間 ----------
//
// 快取原本放在 content.js 的 IndexedDB，那是 youtube.com 的 origin storage：
// 清除 YouTube 網站資料、開無痕視窗、瀏覽器空間不足時的驅逐，都會讓累積的
// 查詢成果消失 —— 等於把已經付過的錢再付一次。搬到 chrome.storage.local 之後
// 只有解除安裝擴充功能才會清掉，也不受頁面那側影響。
//
// 版面配置：
//   g:<word>          → { g, v, ts }              全域字義，跨影片共用（只收非多義字）
//   vid:<id>|<lang>   → { words: {w:g}, v, ts }   單片字義，含多義字（語境＝這部影片）
//   vidIndex          → [key, …]                  依最近使用排序，超量時汰換最舊的
//
// 多義字（mean / run / right）之所以不能進全域層：它們的意思會隨影片改變，
// 存進去就會在別部影片給出錯的語境義。但同一部影片裡語境不變，所以放進單片層
// 完全安全 —— 重看同一部影片因此不需要再打任何 API。
const CACHE_PREFIX = 'g:';
const VIDEO_PREFIX = 'vid:';
const VIDEO_INDEX_KEY = 'vidIndex';
const MAX_VIDEOS = 60;      // 一部影片約 10KB，60 部遠低於 local 的 10MB 上限

function newer(a, b) {
  const av = a.v || 0;
  const bv = b.v || 0;
  if (av !== bv) return av > bv;
  return (a.ts || 0) > (b.ts || 0);
}

async function cacheGet(words) {
  const got = await chrome.storage.local.get(words.map(w => CACHE_PREFIX + w));
  const hits = {};
  for (const w of words) {
    const r = got[CACHE_PREFIX + w];
    if (r && r.g) hits[w] = { g: r.g, v: r.v || 0 };
  }
  return hits;
}

async function cachePut(entries) {
  const obj = {};
  const ts = Date.now();
  for (const e of entries) {
    if (!e || !e.word || !e.g) continue;
    obj[CACHE_PREFIX + e.word] = { g: e.g, v: e.v || 0, ts };
  }
  const n = Object.keys(obj).length;
  if (n) await chrome.storage.local.set(obj);
  return n;
}

// 讀寫都算「用過」。只看寫入的話，反覆重看的影片會因為不再寫入而被汰換掉，
// 那正好是最該留著的那些。
async function touchVideo(key) {
  const stored = await chrome.storage.local.get(VIDEO_INDEX_KEY);
  const idx = Array.isArray(stored[VIDEO_INDEX_KEY]) ? stored[VIDEO_INDEX_KEY] : [];
  const next = [key, ...idx.filter(k => k !== key)];
  const drop = next.slice(MAX_VIDEOS);
  if (drop.length) await chrome.storage.local.remove(drop);
  await chrome.storage.local.set({ [VIDEO_INDEX_KEY]: next.slice(0, MAX_VIDEOS) });
}

async function videoGet(key) {
  const k = VIDEO_PREFIX + key;
  const got = await chrome.storage.local.get(k);
  const entry = got[k];
  if (!entry || !entry.words) return null;
  touchVideo(k);
  return entry;
}

async function videoPut(key, words, v) {
  const k = VIDEO_PREFIX + key;
  await chrome.storage.local.set({ [k]: { words, v: v || 0, ts: Date.now() } });
  await touchVideo(k);
  return Object.keys(words).length;
}

async function cacheExport() {
  const all = await chrome.storage.local.get(null);
  const words = {};
  const videos = {};
  for (const [k, val] of Object.entries(all)) {
    if (k.startsWith(CACHE_PREFIX)) {
      if (val && val.g) words[k.slice(CACHE_PREFIX.length)] = { g: val.g, v: val.v || 0, ts: val.ts || 0 };
    } else if (k.startsWith(VIDEO_PREFIX)) {
      if (val && val.words) videos[k.slice(VIDEO_PREFIX.length)] = val;
    }
  }
  return { words, videos };
}

// 合併而非覆蓋 —— 匯入別人的詞庫不該弄丟自己已經查過的字。
// 同一個字兩邊都有時，取 prompt 版本較新的；版本相同則取時間較新的。
async function cacheImport(data) {
  const words = (data && data.words) || {};
  const videos = (data && data.videos) || {};
  let added = 0;
  let updated = 0;
  let skipped = 0;

  const names = Object.keys(words);
  for (let i = 0; i < names.length; i += 500) {
    const batch = names.slice(i, i + 500);
    const existing = await chrome.storage.local.get(batch.map(w => CACHE_PREFIX + w));
    const obj = {};
    for (const w of batch) {
      const incoming = words[w];
      if (!incoming || !incoming.g) continue;
      const k = CACHE_PREFIX + w;
      const cur = existing[k];
      const val = { g: incoming.g, v: incoming.v || 0, ts: incoming.ts || Date.now() };
      if (!cur) { obj[k] = val; added++; }
      else if (newer(val, cur)) { obj[k] = val; updated++; }
      else skipped++;
    }
    if (Object.keys(obj).length) await chrome.storage.local.set(obj);
  }

  for (const [key, entry] of Object.entries(videos)) {
    if (!entry || !entry.words) continue;
    const k = VIDEO_PREFIX + key;
    const got = await chrome.storage.local.get(k);
    if (got[k] && !newer(entry, got[k])) continue;
    await chrome.storage.local.set({ [k]: entry });
    await touchVideo(k);
  }

  return { added, updated, skipped };
}

async function cacheStats() {
  // 每次載入字幕都會問一次，所以盡量不要把整個詞庫倒出來。
  // getKeys 是 Chrome 130+ 才有的，舊版退回 get(null)。
  const keys = typeof chrome.storage.local.getKeys === 'function'
    ? await chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
  let words = 0;
  let videos = 0;
  for (const k of keys) {
    if (k.startsWith(CACHE_PREFIX)) words++;
    else if (k.startsWith(VIDEO_PREFIX)) videos++;
  }
  let bytes = 0;
  try { bytes = await chrome.storage.local.getBytesInUse(null); } catch (e) { /* 非必要 */ }
  return { words, videos, bytes };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  if (msg.type === 'gloss') {
    if (!Array.isArray(msg.entries) || !msg.entries.length) {
      sendResponse({ ok: false, code: 'badreq' });
      return false;
    }
    requestGloss(msg.entries).then(sendResponse);
    return true;   // 非同步回覆
  }

  if (msg.type === 'wordlist') {
    getWordlist().then(w => sendResponse({ ok: true, wordlist: w }));
    return true;
  }

  if (msg.type === 'getKeyState') {
    // 只回報有沒有設定，永遠不回傳 key 本身
    getKey().then(k => sendResponse({ ok: true, hasKey: Boolean(k) }));
    return true;
  }

  // 快取操作一律包 catch：storage 失敗不該讓查詢功能整個掛掉，
  // content.js 收到 ok:false 會自己退回 IndexedDB。
  const fail = (e) => ({ ok: false, code: 'storage', error: String(e && e.message || e) });

  if (msg.type === 'cacheGet') {
    const words = Array.isArray(msg.words) ? msg.words : [];
    if (!words.length) { sendResponse({ ok: true, hits: {} }); return false; }
    cacheGet(words).then(hits => sendResponse({ ok: true, hits })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'cachePut') {
    const entries = Array.isArray(msg.entries) ? msg.entries : [];
    cachePut(entries).then(n => sendResponse({ ok: true, count: n })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'videoGet') {
    if (typeof msg.key !== 'string') { sendResponse({ ok: false, code: 'badreq' }); return false; }
    videoGet(msg.key).then(entry => sendResponse({ ok: true, entry })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'videoPut') {
    if (typeof msg.key !== 'string' || !msg.words) { sendResponse({ ok: false, code: 'badreq' }); return false; }
    videoPut(msg.key, msg.words, msg.v).then(n => sendResponse({ ok: true, count: n })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'cacheExport') {
    cacheExport().then(r => sendResponse({ ok: true, ...r })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'cacheImport') {
    cacheImport(msg.data).then(r => sendResponse({ ok: true, ...r })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'cacheStats') {
    cacheStats().then(r => sendResponse({ ok: true, ...r })).catch(e => sendResponse(fail(e)));
    return true;
  }

  return false;
});
