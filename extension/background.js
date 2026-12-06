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
// anthropic-dangerous-direct-browser-access header（見下面 sendToAnthropic 裡的說明）。

// 清掉舊版面板按鈕可能留在 storage 裡的金鑰。留著不會被讀到，但清掉比較乾淨。
//
// 包一層 try：`a?.b?.c().catch()` 的 ?. 只保護到 b，保護不到後面那個 .catch ——
// 少了 storage 權限時整串會短路成 undefined，然後在 top-level 拋 TypeError，
// service worker 直接起不來。症狀是所有查詢都回「此環境不支援查詢」，而且看不出
// 跟這一行有關。這裡的東西壞掉不該波及任何人。
try {
  chrome.storage?.local?.remove('anthropicApiKey')?.catch(() => {});
} catch (e) {
  console.warn('[EchoLoop] 清理舊金鑰失敗（不影響功能）', e);
}

// ---------- 擴充功能重載後，把 bridge 補回已開的分頁 ----------
//
// 重載會讓分頁裡那份 bridge.js 變成孤兒：它還在、還收得到 postMessage，但
// chrome.runtime 已失效，於是每次查詢都回 {ok:false, code:'bridge'}。以前只能
// 靠重新整理分頁救回來。這裡改成主動重新注入 —— content.js 跑在 MAIN world，
// 重載殺不到它，只要把另外半座橋補上就通了。新的 bridge 一上線會廣播 ready，
// content.js 收到就重新探測。
async function reinjectBridge() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: '*://www.youtube.com/*' });
  } catch (e) {
    return;   // 查不到分頁就算了，使用者重新整理一樣能用
  }
  for (const tab of tabs) {
    if (!tab.id) continue;
    // 分頁可能已關、或處在注入不了的狀態（錯誤頁等）—— 失敗就跳過這一個
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['bridge.js'],
      world: 'ISOLATED',
    }).catch(() => {});
  }
}

// onInstalled 在「首次安裝」和「按下重新載入」都會觸發；onStartup 補開機那次。
// 用 ?. 掛：這是 top-level，少了任何一個事件就整個 service worker 起不來，
// 而它換來的只是「自動重連沒了」—— 不值得拿整支擴充功能去賭。
chrome.runtime.onInstalled?.addListener(reinjectBridge);
chrome.runtime.onStartup?.addListener(reinjectBridge);

// Supabase 用戶端（session 管理與帶授權的 REST）。掛在 self.EchoLoopSupabase。
//
// 包 typeof 判斷是因為 tools/test_cache.js 用 new Function 把這支載進 node 測，
// 那裡沒有 importScripts。少了它，測試環境會在 top-level 就拋錯 —— 而那支測試
// 守的是「已經花錢查過的字會不會再被查一次」，不該被雲端功能拖累。
//
// 檔案不存在時 importScripts 會拋，一樣包起來：沒接雲端的人一切照舊。
try {
  if (typeof importScripts === 'function') importScripts('supabase.js');
} catch (e) {
  console.warn('[EchoLoop] 載入 supabase.js 失敗，雲端同步停用（其他功能不受影響）：', e.message);
}

try {
  if (typeof importScripts === 'function') importScripts('llm.js');
} catch (e) {
  console.error('[EchoLoop] 載入 llm.js 失敗，詞義／翻譯／提問全部停用：', e.message);
}

// ---------- 金鑰：開發者金鑰優先，其次是用戶自己的（BYOK） ----------
//
// 兩個來源，依序：
//   1. data/dev-key.json —— tools/sync_key.py 從 .env 產生，只存在開發者的機器上
//      （gitignore）。上架的安裝檔裡**不能有這個檔案**，否則任何人解開都拿得到。
//   2. chrome.storage.local 的 userApiKey —— 用戶在設定頁（options.html）貼上的。
//      只存在這台裝置，不上雲、不進同步佇列；YouTube 頁面只能經由 getKeyState
//      知道「有沒有」，拿不到金鑰本身。
//
// **為什麼開發者金鑰優先。** 以前面板上有一顆存金鑰的按鈕，存進 storage 的那把
// 會永久遮蔽 .env —— 存錯一次，重跑 sync_key.py 也沒有任何效果，而且看不出來。
// 反過來排就沒有這個陷阱：有 dev-key.json 的只會是開發者自己的機器，.env 照舊是
// 唯一真相；沒有它的（上架版）才輪到用戶的金鑰。設定頁會明講現在用的是哪一把，
// 所以「我填了金鑰卻沒生效」不會變成猜謎。
//
// 名字刻意不用 anthropicApiKey：那是舊版面板按鈕用的鍵，檔案開頭每次啟動都會清掉它。
const USER_KEY = 'userApiKey';

async function readDevKey() {
  try {
    const res = await fetch(chrome.runtime.getURL('data/dev-key.json'));
    if (!res.ok) return null;   // 上架版本來就沒有這個檔案，不是錯誤
    const key = (await res.json())?.key;
    return (typeof key === 'string' && key.trim()) ? key.trim() : null;
  } catch (e) {
    return null;
  }
}

async function readUserKey() {
  try {
    const got = await chrome.storage.local.get(USER_KEY);
    const key = got[USER_KEY];
    return (typeof key === 'string' && key.trim()) ? key.trim() : null;
  } catch (e) {
    return null;
  }
}

// 指紋：開頭 12 字（sk-ant-api03 這段是固定前綴，看得出是哪一類金鑰）加結尾 4 字。
// 足夠分辨是哪一把，又還原不回金鑰。
function keyFingerprint(k) {
  return k ? `${k.slice(0, 12)}…${k.slice(-4)}` : '';
}

// 回傳 { key, source }，source 是 'dev' | 'user' | null。
async function resolveKey() {
  const dev = await readDevKey();
  if (dev) return { key: dev, source: 'dev' };
  const user = await readUserKey();
  if (user) return { key: user, source: 'user' };
  return { key: null, source: null };
}

let lastLoggedKey = '';
async function getKey() {
  const { key, source } = await resolveKey();
  if (!key) {
    console.warn('[EchoLoop] 沒有 API 金鑰。到 EchoLoop 設定頁輸入你的 Anthropic 金鑰'
      + '（開發者也可以在 .env 設 ANTHROPIC_API_KEY 再跑 tools/sync_key.py）');
    return null;
  }
  // 印出指紋（不印完整金鑰），讓你能確認正在用的到底是哪一把。換了才印，
  // 否則每個請求都印一行，console 會被洗掉
  if (key !== lastLoggedKey) {
    lastLoggedKey = key;
    console.info(`[EchoLoop] 使用${source === 'dev' ? '開發者金鑰（dev-key.json）' : '你在設定頁輸入的金鑰'}：`
      + keyFingerprint(key));
  }
  return key;
}

// 只有擴充功能自己的頁面（設定頁）能問金鑰的細節。YouTube 頁面經由 bridge 送來的
// 訊息，sender.url 是 youtube.com —— 那一側只該知道 getKeyState 的「有沒有」。
function fromExtensionPage(sender) {
  const base = chrome.runtime.getURL('');
  return Boolean(sender && typeof sender.url === 'string' && base && sender.url.startsWith(base));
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

// 詞義、翻譯、提問共用同一條請求路徑 —— 錯誤處理（401 的真正原因、429 的
// retry-after、refusal、JSON 解析）只該有一份。
//
// 兩種回傳形態：給了 schema 就走 JSON 模式並解析出 items（詞義／翻譯），
// 沒給就把純文字原封不動回傳（提問）。

// 擴充功能這一側的 send()：唯一碰得到 API key 的地方。
async function sendToAnthropic(body) {
  const key = await getKey();
  if (!key) {
    const e = new Error('沒有 API 金鑰');
    e.code = 'nokey';
    throw e;
  }
  const res = await fetch(EchoLoopLLM.API_URL, {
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
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    text: await res.text(),
    retryAfter: Number(res.headers.get('retry-after')) || 0,
  };
}

// llm.js 載入失敗時不要讓整支 background 掛掉：快取、雲端同步、工具列圖示都跟
// LLM 無關，沒理由陪葬。跟上面 supabase.js 的處理方式一致。
const noLlm = async () => ({ ok: false, code: 'nollm' });
const llm = (typeof EchoLoopLLM !== 'undefined')
  ? EchoLoopLLM.createLlm(sendToAnthropic)
  : { requestGloss: noLlm, requestTranslate: noLlm, requestParagraphs: noLlm, requestAsk: noLlm };
const requestGloss = llm.requestGloss;
const requestTranslate = llm.requestTranslate;
const requestAsk = llm.requestAsk;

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
//   tr:<id>|<lang>    → { sents: {hash:譯文}, ts } 單片整句翻譯（使用者點過的那些句子）
//   trIndex           → [key, …]                  同上，翻譯自己的汰換佇列
//   ask:<id>|<lang>   → { answers: {hash:回答}, ts } 單片提問回答（見下方「提問快取」）
//   askIndex          → [key, …]                  同上，提問自己的汰換佇列
//
// 多義字（mean / run / right）之所以不能進全域層：它們的意思會隨影片改變，
// 存進去就會在別部影片給出錯的語境義。但同一部影片裡語境不變，所以放進單片層
// 完全安全 —— 重看同一部影片因此不需要再打任何 API。
const CACHE_PREFIX = 'g:';
const VIDEO_PREFIX = 'vid:';
const VIDEO_INDEX_KEY = 'vidIndex';
const TRANS_PREFIX = 'tr:';
const TRANS_INDEX_KEY = 'trIndex';
const ASK_PREFIX = 'ask:';
const ASK_INDEX_KEY = 'askIndex';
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

  // 本地寫完才排隊。**排隊要等**（那只是一次 storage 寫入），沖出去不等 ——
  // 不等排隊的話，service worker 若在這一瞬間被回收，這批東西就從沒進過佇列，
  // 之後任何一次補送都救不回來。
  await syncEnqueueAndFlush(entries
    .filter(e => e && e.word && e.g)
    .map(e => ({
      id: `gg:${e.word}`,
      table: 'gloss_global',
      row: { word: e.word, gloss: e.g, v: e.v || 0, updated_at: new Date(ts).toISOString() },
    })));
  return n;
}

// 本地的快取鍵是 `${videoId}|${languageCode}`（見 content.js 的 videoCacheKey）。
// videoId 不含 '|'，所以切第一個就對。
function splitVideoKey(key) {
  const i = String(key).indexOf('|');
  return i < 0
    ? { video_id: String(key), lang: '' }
    : { video_id: key.slice(0, i), lang: key.slice(i + 1) };
}

// 讀寫都算「用過」。只看寫入的話，反覆重看的影片會因為不再寫入而被汰換掉，
// 那正好是最該留著的那些。
//
// 字義與翻譯各有一條佇列（indexKey 不同）：兩者混在同一條的話，翻譯多的人
// 會把字義擠掉，反之亦然，而它們是分開計費的兩筆錢。
async function touchLru(indexKey, key) {
  const stored = await chrome.storage.local.get(indexKey);
  const idx = Array.isArray(stored[indexKey]) ? stored[indexKey] : [];
  const next = [key, ...idx.filter(k => k !== key)];
  const drop = next.slice(MAX_VIDEOS);
  if (drop.length) await chrome.storage.local.remove(drop);
  await chrome.storage.local.set({ [indexKey]: next.slice(0, MAX_VIDEOS) });
}

async function lruLength(indexKey) {
  const stored = await chrome.storage.local.get(indexKey);
  return Array.isArray(stored[indexKey]) ? stored[indexKey].length : 0;
}

function touchVideo(key) {
  return touchLru(VIDEO_INDEX_KEY, key);
}

// 本地沒有這一部時，去雲端要它回來。
//
// 這是「只留最近 60 部」這個上限的解藥：被汰換掉的影片重看時會自己補回來，
// 使用者感覺不到上限存在。沒有這一段的話，重看一部舊影片就得把整批詞義
// 重新查一次 —— 那是已經付過的錢。
//
// 只在**本地沒有**時才走這條，所以命中的路徑一格都沒有變慢；而未命中的
// 替代方案是打 API 付錢，跟它比起來一次雲端查詢便宜得多。
// 沒設定、沒登入、斷網一律安靜地回 null，呼叫端照舊走 API。
async function restoreFromCloud(kind, key) {
  const sb = supa();
  if (!sb) return null;
  const conf = await sb.loadConfig();
  if (!conf) return null;
  const session = await sb.getSession();
  if (!session) return null;

  const { video_id, lang } = splitVideoKey(key);
  const where = `video_id=eq.${encodeURIComponent(video_id)}`
              + `&lang=eq.${encodeURIComponent(lang)}`;
  try {
    if (kind === 'gloss') {
      const res = await sb.sbFetch(`gloss_video?select=word,gloss,v&${where}&limit=2000`);
      if (!res.ok || !(res.data || []).length) return null;
      const words = {};
      let v = 0;
      for (const r of res.data) { words[r.word] = r.gloss; v = Math.max(v, r.v || 0); }
      const k = VIDEO_PREFIX + key;
      await chrome.storage.local.set({ [k]: { words, v, ts: Date.now() } });
      await touchVideo(k);
      console.info(`[EchoLoop] 從雲端補回 ${video_id} 的 ${Object.keys(words).length} 個詞義`);
      return { words, v };
    }
    if (kind === 'ask') {
      const res = await sb.sbFetch(`ask_answers?select=req_hash,answer&${where}&limit=2000`);
      if (!res.ok || !(res.data || []).length) return null;
      const answers = {};
      for (const r of res.data) answers[r.req_hash] = r.answer;
      const k = ASK_PREFIX + key;
      await chrome.storage.local.set({ [k]: { answers, ts: Date.now() } });
      await touchLru(ASK_INDEX_KEY, k);
      console.info(`[EchoLoop] 從雲端補回 ${video_id} 的 ${Object.keys(answers).length} 則回答`);
      return { answers };
    }
    const res = await sb.sbFetch(`translations?select=sent_hash,text&${where}&limit=5000`);
    if (!res.ok || !(res.data || []).length) return null;
    const sents = {};
    for (const r of res.data) sents[r.sent_hash] = r.text;
    const k = TRANS_PREFIX + key;
    await chrome.storage.local.set({ [k]: { sents, ts: Date.now() } });
    await touchLru(TRANS_INDEX_KEY, k);
    console.info(`[EchoLoop] 從雲端補回 ${video_id} 的 ${Object.keys(sents).length} 句譯文`);
    return { sents };
  } catch (e) {
    return null;   // 雲端這條路失敗就當沒有，照舊走 API
  }
}

async function videoGet(key) {
  const k = VIDEO_PREFIX + key;
  const got = await chrome.storage.local.get(k);
  const entry = got[k];
  if (!entry || !entry.words) return await restoreFromCloud('gloss', key);
  touchVideo(k);
  return entry;
}

async function videoPut(key, words, v) {
  const k = VIDEO_PREFIX + key;
  // content.js 每次傳的是整份 words，不是這次新增的那幾個。全部排進佇列的話，
  // 每查一個新字就等於重送整部影片的詞庫 —— 一部片幾百個字，佇列很快就滿。
  // 所以先讀舊的比對，只送真正變動的。
  const got = await chrome.storage.local.get(k);
  const before = (got[k] && got[k].words) || {};
  const ts = Date.now();
  await chrome.storage.local.set({ [k]: { words, v: v || 0, ts } });
  await touchVideo(k);

  const { video_id, lang } = splitVideoKey(key);
  const iso = new Date(ts).toISOString();
  const items = [];
  for (const [word, gloss] of Object.entries(words)) {
    if (!gloss || before[word] === gloss) continue;
    items.push({
      id: `gv:${key}:${word}`,
      table: 'gloss_video',
      row: { video_id, lang, word, gloss, v: v || 0, updated_at: iso },
    });
  }
  await syncEnqueueAndFlush(items);
  return Object.keys(words).length;
}

// ---------- 整句翻譯快取 ----------
//
// 一次只翻一句（使用者點哪句翻哪句），所以寫入一律是「併入」而不是覆蓋 ——
// 覆蓋會把同一部影片先前翻過的句子全部弄丟，等於重付一次錢。

async function transGet(key) {
  const k = TRANS_PREFIX + key;
  const got = await chrome.storage.local.get(k);
  const entry = got[k];
  // 被汰換掉的譯文重看時自己補回來，理由同 videoGet
  if (!entry || !entry.sents) return await restoreFromCloud('trans', key);
  touchLru(TRANS_INDEX_KEY, k);
  return entry;
}

async function transPut(key, sents) {
  const k = TRANS_PREFIX + key;
  const got = await chrome.storage.local.get(k);
  const merged = Object.assign({}, got[k]?.sents || {}, sents);
  const ts = Date.now();
  await chrome.storage.local.set({ [k]: { sents: merged, ts } });
  await touchLru(TRANS_INDEX_KEY, k);

  // sents 本身就是這次新翻的那幾句（單句一則、批次一次 25 則），
  // 不像 videoPut 會收到整份，所以直接排隊不必比對
  const { video_id, lang } = splitVideoKey(key);
  const iso = new Date(ts).toISOString();
  await syncEnqueueAndFlush(Object.entries(sents)
    .filter(([, text]) => text)
    .map(([sent_hash, text]) => ({
      id: `tr:${key}:${sent_hash}`,
      table: 'translations',
      row: { video_id, lang, sent_hash, text, created_at: iso },
    })));
  return Object.keys(merged).length;
}

// ---------- 提問快取 ----------
//
// 鍵是「整包送出去的東西」的雜湊（模型＋影片背景＋整串對話，見 content.js 的
// askCacheKey），所以命中就代表「這個請求上次送出去過，答案在這裡」。字幕列的
// 「問」鈕送的是固定問句、固定背景，同一句點第二次必定命中。
//
// 這一層跟翻譯長得一模一樣，那是刻意的：併入而非覆蓋（同一部影片問過的其他句子
// 不能被洗掉）、自己一條 LRU 佇列、排進同步佇列、被汰換掉再從雲端補回來。
//
// 曾經只有這一層不上雲，理由是「回答已經以 ask_messages 的形式在那裡了」。那個
// 理由講的是資料重複，但代價是使用者要面對三條規則不同的快取：換一台電腦，詞義
// 和譯文都在，只有問過的答案要重付。省下的那份重複（一則約 1KB）遠不值這個不一致。
async function askCacheGet(key) {
  const k = ASK_PREFIX + key;
  const got = await chrome.storage.local.get(k);
  const entry = got[k];
  // 被汰換掉的回答重看時自己補回來，理由同 videoGet
  if (!entry || !entry.answers) return await restoreFromCloud('ask', key);
  touchLru(ASK_INDEX_KEY, k);
  return entry;
}

async function askCachePut(key, answers, model) {
  const k = ASK_PREFIX + key;
  const got = await chrome.storage.local.get(k);
  const merged = Object.assign({}, got[k]?.answers || {}, answers);
  const ts = Date.now();
  await chrome.storage.local.set({ [k]: { answers: merged, ts } });
  await touchLru(ASK_INDEX_KEY, k);

  const { video_id, lang } = splitVideoKey(key);
  const iso = new Date(ts).toISOString();
  await syncEnqueueAndFlush(Object.entries(answers)
    .filter(([, answer]) => answer)
    .map(([req_hash, answer]) => ({
      id: `ask:${key}:${req_hash}`,
      table: 'ask_answers',
      row: { video_id, lang, req_hash, answer, model: model || null, created_at: iso },
    })));
  return Object.keys(merged).length;
}

// 只清一部影片的譯文。整批刪除是唯一會讓使用者「重付一次錢」的操作，所以
// 範圍刻意收到最窄：不碰其他影片、不碰詞庫（那是分開計費的另一筆）。
// 一併把鍵從 LRU 佇列裡拿掉，否則佇列會留著一個指向空白的名字，佔掉 60 部的額度。
async function transDel(key) {
  const k = TRANS_PREFIX + key;
  const got = await chrome.storage.local.get([k, TRANS_INDEX_KEY]);
  const n = Object.keys(got[k]?.sents || {}).length;
  await chrome.storage.local.remove(k);
  const idx = Array.isArray(got[TRANS_INDEX_KEY]) ? got[TRANS_INDEX_KEY] : [];
  if (idx.includes(k)) {
    await chrome.storage.local.set({ [TRANS_INDEX_KEY]: idx.filter(x => x !== k) });
  }
  return n;
}

async function cacheExport() {
  const all = await chrome.storage.local.get(null);
  const words = {};
  const videos = {};
  const trans = {};
  const ask = {};
  for (const [k, val] of Object.entries(all)) {
    if (k.startsWith(CACHE_PREFIX)) {
      if (val && val.g) words[k.slice(CACHE_PREFIX.length)] = { g: val.g, v: val.v || 0, ts: val.ts || 0 };
    } else if (k.startsWith(VIDEO_PREFIX)) {
      if (val && val.words) videos[k.slice(VIDEO_PREFIX.length)] = val;
    } else if (k.startsWith(TRANS_PREFIX)) {
      if (val && val.sents) trans[k.slice(TRANS_PREFIX.length)] = val;
    } else if (k.startsWith(ASK_PREFIX)) {
      // 提問回答不會從雲端補回來（見 askCacheGet 的說明），匯出檔是它唯一的
      // 備援。舊版匯出檔沒有這一欄，匯入時當空的處理即可。
      if (val && val.answers) ask[k.slice(ASK_PREFIX.length)] = val;
    }
  }
  return { words, videos, trans, ask };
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

  // 翻譯以「句子」為單位合併：整包比新舊會讓句數少的那邊整包消失，
  // 而每一句都是分開付過錢的。已經有的句子保留自己的版本。
  const trans = (data && data.trans) || {};
  let sents = 0;
  for (const [key, entry] of Object.entries(trans)) {
    if (!entry || !entry.sents) continue;
    const k = TRANS_PREFIX + key;
    const got = await chrome.storage.local.get(k);
    const cur = got[k]?.sents || {};
    const merged = Object.assign({}, entry.sents, cur);   // 已有的優先
    const gain = Object.keys(merged).length - Object.keys(cur).length;
    if (!gain) continue;
    await chrome.storage.local.set({ [k]: { sents: merged, ts: Date.now() } });
    await touchLru(TRANS_INDEX_KEY, k);
    sents += gain;
  }

  // 提問回答同樣以「單筆」為單位合併，理由與翻譯一模一樣：每一則都是分開
  // 付過錢的，整包比新舊會讓筆數少的那邊整包消失。
  const ask = (data && data.ask) || {};
  let answers = 0;
  for (const [key, entry] of Object.entries(ask)) {
    if (!entry || !entry.answers) continue;
    const k = ASK_PREFIX + key;
    const got = await chrome.storage.local.get(k);
    const cur = got[k]?.answers || {};
    const merged = Object.assign({}, entry.answers, cur);   // 已有的優先
    const gain = Object.keys(merged).length - Object.keys(cur).length;
    if (!gain) continue;
    await chrome.storage.local.set({ [k]: { answers: merged, ts: Date.now() } });
    await touchLru(ASK_INDEX_KEY, k);
    answers += gain;
  }

  return { added, updated, skipped, sents, answers };
}

async function cacheStats() {
  // 每次載入字幕都會問一次，所以盡量不要把整個詞庫倒出來。
  // getKeys 是 Chrome 130+ 才有的，舊版退回 get(null)。
  const keys = typeof chrome.storage.local.getKeys === 'function'
    ? await chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
  let words = 0;
  let videos = 0;
  const transKeys = [];
  for (const k of keys) {
    if (k.startsWith(CACHE_PREFIX)) words++;
    else if (k.startsWith(VIDEO_PREFIX)) videos++;
    else if (k.startsWith(TRANS_PREFIX)) transKeys.push(k);
  }
  // 翻譯只數句數（最多 60 個鍵，讀值不貴），因為那才是「已經付過錢的量」
  let sents = 0;
  if (transKeys.length) {
    const got = await chrome.storage.local.get(transKeys);
    for (const k of transKeys) sents += Object.keys(got[k]?.sents || {}).length;
  }
  let bytes = 0;
  try { bytes = await chrome.storage.local.getBytesInUse(null); } catch (e) { /* 非必要 */ }
  return { words, videos, sents, bytes };
}

// ---------- 雲端同步：寫在本地，背景補送 ----------
//
// 讀永遠先讀本地，一格都不能慢，也不能因為斷網或沒登入就不能用。寫則是本地
// 照寫，另外丟一筆進佇列，service worker 有機會就沖出去，失敗就留著下次再試。
//
// 佇列本身也放 chrome.storage.local：SW 隨時會被回收，放在記憶體裡的東西
// 會跟著消失，而那正是「查了一整部影片的詞，關掉分頁就沒上傳」的原因。
//
// ⚠️ bridge.js 是無差別轉送的 —— YouTube 頁面上任何腳本都能對 SW 送訊息。
//    所以這裡不開放「帶任意查詢字串去讀資料庫」的端點，只開放具名的操作。
//    RLS 已經把範圍限在使用者自己的資料，這是第二道。

const SYNC_QUEUE_KEY = 'syncQueue';
const MAX_QUEUE = 2000;      // 一筆約 200–800 bytes，2000 筆仍遠低於 local 的上限

// PostgREST 的衝突策略。這一欄決定「重送會不會把錢算成兩倍」，所以每張表
// 都要想清楚，不能一律用同一個：
//
//   ignore —— on conflict do nothing。append-only 與「有就不覆蓋」的表用這個。
//             usage_events 尤其重要：重送若變成第二筆，花費就直接翻倍。
//             translations／gloss 沿用本地既有的語意（background.js 的 transPut
//             是 Object.assign({}, 舊, 新) ——「已有的優先」）。
//   merge  —— 真的要覆蓋的表：settings 後寫贏，ask_sessions 的 updated_at 會變，
//             loops 可以被改。
const SYNC_TABLES = {
  ask_sessions: 'merge',
  ask_messages: 'ignore',
  usage_events: 'ignore',
  gloss_global: 'ignore',
  gloss_video: 'ignore',
  translations: 'ignore',
  ask_answers: 'ignore',
  loops: 'merge',
  settings: 'merge',
};

function supa() {
  // 測試環境（tools/test_cache.js）用 new Function 載入這支，那裡沒有 self，
  // 也沒有 importScripts —— 少了這層判斷，整個 service worker 在 top-level 就掛掉。
  return (typeof self !== 'undefined' && self.EchoLoopSupabase) || null;
}

async function readQueue() {
  try {
    const got = await chrome.storage.local.get(SYNC_QUEUE_KEY);
    return Array.isArray(got[SYNC_QUEUE_KEY]) ? got[SYNC_QUEUE_KEY] : [];
  } catch (e) {
    return [];
  }
}

async function writeQueue(q) {
  try {
    await chrome.storage.local.set({ [SYNC_QUEUE_KEY]: q });
  } catch (e) {
    console.warn('[EchoLoop] 同步佇列寫入失敗：', e.message);
  }
}

// 佇列的每一次「讀→改→寫」都要排隊做。chrome.storage 沒有交易，而排隊與
// 沖佇列是同時在跑的：沖到一半時使用者又查了一個字，如果兩邊各自讀一份、
// 各自寫回去，後寫的那個會把先寫的蓋掉 —— 症狀是「查了一整部影片的詞，
// 有幾個沒上傳」，而且完全不會報錯。
//
// 網路 I/O 一定要留在鎖外面，否則沒訊號時整條查詢流程會被卡住等逾時。
let queueLock = Promise.resolve();

function withQueue(fn) {
  const next = queueLock.then(fn, fn);
  queueLock = next.then(() => {}, () => {});
  return next;
}

// 排隊。沒設定雲端或沒登入就直接不排 —— 呼叫端一律當成成功，
// 因為對使用者來說「這台機器沒接雲端」不是錯誤，本地該做的事都做完了。
async function syncEnqueue(items) {
  if (wiping) return { ok: true, queued: 0 };   // 刪除進行中：排進來的會被刪掉，乾脆不收
  const sb = supa();
  if (!sb) return { ok: true, queued: 0 };
  const conf = await sb.loadConfig();
  if (!conf) return { ok: true, queued: 0 };
  const session = await sb.getSession();
  if (!session || !session.user) return { ok: true, queued: 0 };

  const valid = [];
  for (const it of (items || [])) {
    if (!it || !SYNC_TABLES[it.table] || !it.row || typeof it.row !== 'object') continue;
    valid.push({
      id: String(it.id || `${it.table}:${Math.random().toString(36).slice(2)}`),
      // 同一個 id 每次重排都換一個 rev。沖佇列若只認 id，就會發生這件事：
      // 舊版本正在上傳的途中使用者又改了一次，上傳完成後依 id 刪除，
      // 把還沒送出去的**新版本**一起刪掉 —— 那次修改就這樣無聲消失。
      rev: Math.random().toString(36).slice(2) + Date.now().toString(36),
      table: it.table,
      // user_id 在排隊當下就蓋章，不是等沖出去才蓋。中間若換了帳號登入，
      // 這幾筆屬於前一個人，沖的時候會被丟掉而不是記到新帳號頭上。
      row: Object.assign({}, it.row, { user_id: session.user.id }),
    });
  }
  if (!valid.length) return { ok: true, queued: 0 };

  await withQueue(async () => {
    const q = await readQueue();
    // 同一個 id 重複排隊就換掉舊的那筆（例如設定連改兩次，只要送最後的狀態）
    const byId = new Map(q.map(x => [x.id, x]));
    for (const it of valid) byId.set(it.id, it);
    let next = [...byId.values()];

    if (next.length > MAX_QUEUE) {
      const dropped = next.length - MAX_QUEUE;
      next = next.slice(-MAX_QUEUE);   // 留新的，丟最舊的
      console.warn(`[EchoLoop] 同步佇列滿了，丟掉最舊的 ${dropped} 筆。` +
                   '通常代表已經很久沒連上雲端。');
    }
    await writeQueue(next);
  });
  return { ok: true, queued: valid.length };
}

// PostgREST 的批次寫入要求陣列裡**每個物件的 key 完全一致**，不一致整批回 400
// （PGRST102 "All object keys must match"）。這件事很容易踩到而且症狀會騙人：
// 一問一答就是欄位數不同的兩列（回答多帶 model 與 token、花費），送出去整批被拒，
// 而被拒之後佇列會把它當「資料本身有問題」丟掉 —— 使用者看到的是
// 「這場對話沒有留下訊息」，看起來像沒存到，其實是存了又被丟掉。
//
// 所以送出前先把一批裡所有出現過的欄位取聯集，缺的補 null。補 null 而不是省略，
// 是因為 PostgREST 是照第一列的 key 決定要寫哪些欄位的。
function alignRows(rows) {
  if (rows.length < 2) return rows;
  const keys = new Set();
  for (const r of rows) for (const k of Object.keys(r)) keys.add(k);
  return rows.map(r => {
    const out = {};
    for (const k of keys) out[k] = (k in r) ? r[k] : null;
    return out;
  });
}

// 同一時間只允許一個沖佇列的動作。兩個並行會把同一批東西送兩次，
// 而且回寫佇列時互相覆蓋，結果是有些項目永遠送不出去也永遠不消失。
let flushInFlight = null;

async function doFlush() {
  if (wiping) return { ok: true, sent: 0 };
  const sb = supa();
  if (!sb) return { ok: true, sent: 0 };

  const q = await readQueue();
  if (!q.length) return { ok: true, sent: 0 };

  const session = await sb.getSession();
  if (!session || !session.user) return { ok: false, code: 'signedout', sent: 0 };

  // 佇列項目的身分是 id + rev，不是只有 id —— 見 syncEnqueue 裡對 rev 的說明
  const tag = (it) => `${it.id}|${it.rev}`;

  // 換過帳號的話，舊帳號的東西不該記到現在這個人頭上
  const mine = q.filter(it => it.row && it.row.user_id === session.user.id);
  const foreign = new Set(q.filter(it => !mine.includes(it)).map(tag));
  if (foreign.size) {
    console.warn(`[EchoLoop] 丟掉 ${foreign.size} 筆屬於其他帳號的待同步項目。`);
  }

  // 依表分組批送。PostgREST 的 POST 吃陣列，一張表一次往返就夠，
  // 不必一筆一個請求 —— 查一部影片的詞義動輒上百筆。
  const groups = new Map();
  for (const it of mine) {
    if (!groups.has(it.table)) groups.set(it.table, []);
    groups.get(it.table).push(it);
  }

  const done = new Set();
  let firstError = null;

  for (const [table, items] of groups) {
    const mode = SYNC_TABLES[table];
    const res = await sb.sbFetch(table, {
      method: 'POST',
      body: alignRows(items.map(it => it.row)),
      headers: {
        'Prefer': `resolution=${mode === 'merge' ? 'merge' : 'ignore'}-duplicates,return=minimal`,
      },
    });
    if (res.ok) {
      for (const it of items) done.add(tag(it));
      continue;
    }
    if (!firstError) firstError = res;
    // 400 是這批資料本身有問題（欄位對不上、違反 check），重送幾次都一樣，
    // 只會讓佇列永遠塞著、後面的東西也跟著送不出去。丟掉並留下紀錄。
    // 其他錯誤（斷網、5xx、沒登入）留著下次再試。
    if (res.status === 400 || res.status === 409 || res.status === 422) {
      for (const it of items) done.add(tag(it));
      console.warn(`[EchoLoop] ${table} 有 ${items.length} 筆被伺服器拒絕，已丟棄：`,
                   res.error);
      // 留一份在 storage 給設定頁顯示。只寫 console 的話沒人會看到 ——
      // 而「被丟棄」的症狀（紀錄少了幾筆）看起來像根本沒存到，
      // 那是最難查的一種：使用者以為功能壞了，log 裡卻只有一行早就捲掉的警告。
      try {
        await chrome.storage.local.set({
          lastSyncError: {
            at: new Date().toISOString(),
            table,
            count: items.length,
            status: res.status,
            error: String(res.error || '').slice(0, 300),
            // 欄位名有助於一眼看出是不是欄位對不上（PGRST102 那一類）
            columns: Object.keys(items[0].row || {}).join(', '),
          },
        });
      } catch (e) { /* 記不下來也不能讓同步停擺 */ }
    }
  }

  // 只從**當下**的佇列裡拿掉我們確實處理掉的那些 id，不是把上面那份快照
  // 過濾後整包寫回去。網路往返期間使用者可能又查了幾個字，寫回快照會把
  // 那些新項目連同它們代表的花費一起抹掉。
  let left = [];
  await withQueue(async () => {
    const cur = await readQueue();
    left = cur.filter(it => !done.has(tag(it)) && !foreign.has(tag(it)));
    await writeQueue(left);
  });

  const sent = done.size;
  if (firstError && left.length) {
    return { ok: false, code: firstError.code, error: firstError.error, sent };
  }
  return { ok: true, sent };
}

// 已經有一次在飛時**不能**直接把它的結果回給新的呼叫者。那一次在開始時就
// 把佇列拍成快照了，之後才排進來的東西不在裡面 —— 直接共用結果的話，那些
// 東西要等到下一個不相干的觸發（重開瀏覽器、手動同步）才會被送出去，
// 而呼叫端還會收到「成功」。
//
// 所以改成安排一次後續，而且最多只安排一次：十個並發的呼叫者不該變成十輪往返。
let flushPending = null;

function syncFlush() {
  if (!flushInFlight) {
    flushInFlight = doFlush()
      .catch(e => ({ ok: false, code: 'internal', error: String(e && e.message || e), sent: 0 }))
      .finally(() => { flushInFlight = null; });
    return flushInFlight;
  }
  if (!flushPending) {
    flushPending = flushInFlight
      .catch(() => {})
      .then(() => { flushPending = null; return syncFlush(); });
  }
  return flushPending;
}

// 排完就試著送。不等它 —— 呼叫端要的是「本地已經寫好了」，
// 上傳成不成功是背景的事，讓查詢流程停下來等網路是本末倒置。
function syncEnqueueAndFlush(items) {
  return syncEnqueue(items).then(r => {
    if (r.queued) syncFlush();
    return r;
  });
}

// SW 冷啟動時補送上次沒送完的。這是「關掉分頁就沒上傳」的主要補救點：
// 佇列存在 storage 裡，所以重開瀏覽器之後那些東西還在。
chrome.runtime.onStartup?.addListener(() => { syncFlush(); });
chrome.runtime.onInstalled?.addListener(() => { syncFlush(); });

// ---------- 把本地既有的整份推上去 ----------
//
// 同步是「往前看」的：cachePut 只在 API 真的回了新字時才觸發，而已經在本地
// 快取裡的字不會再打 API —— 所以接上同步**之前**累積的整份詞庫，永遠不會
// 自己上去。使用者看到的是「詞庫與譯文是空的」，而同步其實正常在跑。
//
// 這一支補的就是那一半。不走佇列（佇列上限 2000，一份成熟的詞庫遠超過），
// 直接分批 POST；失敗就停在那裡並回報已經送出多少，重跑會接著做 ——
// 所有表都是 ignore-duplicates，重送安全。
const PUSH_CHUNK = 500;

async function syncPushAll() {
  if (wiping) return { ok: false, code: 'wiping', error: '正在刪除資料，稍後再試' };
  const sb = supa();
  if (!sb) return { ok: false, code: 'noconfig' };
  const session = await sb.getSession();
  if (!session || !session.user) return { ok: false, code: 'signedout' };
  const uid = session.user.id;

  const all = await chrome.storage.local.get(null);
  const iso = new Date().toISOString();
  const rows = { gloss_global: [], gloss_video: [], translations: [], ask_answers: [] };

  for (const [k, val] of Object.entries(all)) {
    if (!val || typeof val !== 'object') continue;
    if (k.startsWith(CACHE_PREFIX) && val.g) {
      rows.gloss_global.push({
        user_id: uid, word: k.slice(CACHE_PREFIX.length),
        gloss: val.g, v: val.v || 0, updated_at: iso,
      });
    } else if (k.startsWith(VIDEO_PREFIX) && val.words) {
      const { video_id, lang } = splitVideoKey(k.slice(VIDEO_PREFIX.length));
      for (const [word, gloss] of Object.entries(val.words)) {
        if (gloss) {
          rows.gloss_video.push({
            user_id: uid, video_id, lang, word, gloss, v: val.v || 0, updated_at: iso,
          });
        }
      }
    } else if (k.startsWith(TRANS_PREFIX) && val.sents) {
      const { video_id, lang } = splitVideoKey(k.slice(TRANS_PREFIX.length));
      for (const [sent_hash, text] of Object.entries(val.sents)) {
        if (text) {
          rows.translations.push({ user_id: uid, video_id, lang, sent_hash, text, created_at: iso });
        }
      }
    } else if (k.startsWith(ASK_PREFIX) && val.answers) {
      // 本地存的是 hash → 回答，沒有留當初用的模型。這裡補不回來，所以 model
      // 是 null —— 那一欄本來就只是給人看的，不參與比對（見 schema.sql）。
      const { video_id, lang } = splitVideoKey(k.slice(ASK_PREFIX.length));
      for (const [req_hash, answer] of Object.entries(val.answers)) {
        if (answer) {
          rows.ask_answers.push({ user_id: uid, video_id, lang, req_hash, answer,
            model: null, created_at: iso });
        }
      }
    }
  }

  const sent = { words: 0, videoWords: 0, sents: 0, answers: 0 };
  const label = { gloss_global: 'words', gloss_video: 'videoWords', translations: 'sents',
                  ask_answers: 'answers' };

  for (const [table, list] of Object.entries(rows)) {
    for (let i = 0; i < list.length; i += PUSH_CHUNK) {
      const chunk = list.slice(i, i + PUSH_CHUNK);
      const res = await sb.sbFetch(table, {
        method: 'POST',
        body: alignRows(chunk),
        headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      });
      if (!res.ok) {
        // ask_answers 是後來才加的表，還沒重跑 schema.sql 的人這裡會 404。
        // 那不該讓已經送上去的詞庫與譯文被回報成失敗（理由同 syncPull）。
        if (table === 'ask_answers') {
          sent.askErr = res.code || (res.status ? `http${res.status}` : 'unknown');
          break;
        }
        return { ok: false, code: res.code, status: res.status, error: res.error, table, ...sent };
      }
      sent[label[table]] += chunk.length;
    }
  }
  return { ok: true, ...sent };
}

// ---------- 從雲端回填 ----------
//
// 用途只有兩個：換一台新裝置，以及被 LRU 汰換掉的影片（本地只留 60 部，
// 伺服器留全部）。
//
// 合併規則刻意保守：**只補完全空的那部影片**，已經有本地資料的一律不動。
// 逐列合併聽起來更聰明，但那樣「手動清掉某部影片的譯文」（transDel，使用者的
// 意思是想重翻）下次回填就會把它救回來。要正確處理那件事得做墓碑機制，
// 而墓碑要能同步、要能過期，複雜度遠超過它換來的東西。
//
// 全域詞義沒有這個問題（沒有任何刪除路徑），所以逐字合併，本地優先。

const PULL_LIMIT = 5000;

async function syncPull() {
  if (wiping) return { ok: false, code: 'wiping', error: '正在刪除資料，稍後再試' };
  const sb = supa();
  if (!sb) return { ok: false, code: 'noconfig' };
  const session = await sb.getSession();
  if (!session) return { ok: false, code: 'signedout' };

  const stats = { words: 0, videos: 0, videoWords: 0, transVideos: 0, sents: 0,
                  askVideos: 0, answers: 0,
                  videosSkipped: 0, transSkipped: 0, askSkipped: 0 };

  // ---- 全域詞義：逐字合併，本地已有的不覆蓋 ----
  const gg = await sb.sbFetch(`gloss_global?select=word,gloss,v&limit=${PULL_LIMIT}`);
  if (!gg.ok) return gg;
  const rows = gg.data || [];
  if (rows.length) {
    const keys = rows.map(r => CACHE_PREFIX + r.word);
    const have = await chrome.storage.local.get(keys);
    const obj = {};
    const ts = Date.now();
    for (const r of rows) {
      const k = CACHE_PREFIX + r.word;
      if (have[k] && have[k].g) continue;          // 本地已有 → 不動
      if (!r.word || !r.gloss) continue;
      obj[k] = { g: r.gloss, v: r.v || 0, ts };
    }
    stats.words = Object.keys(obj).length;
    if (stats.words) await chrome.storage.local.set(obj);
  }

  // ---- 單片詞義：整部影片為單位 ----
  const gv = await sb.sbFetch('gloss_video?select=video_id,lang,word,gloss,v'
    + `&order=updated_at.desc&limit=${PULL_LIMIT}`);
  if (!gv.ok) return gv;
  const byVideo = new Map();
  for (const r of (gv.data || [])) {
    const key = `${r.video_id}|${r.lang || ''}`;
    if (!byVideo.has(key)) byVideo.set(key, { words: {}, v: r.v || 0 });
    byVideo.get(key).words[r.word] = r.gloss;
  }
  // 回填**不能把本地既有的擠掉**。LRU 只有 60 格，而伺服器可能有幾百部；
  // 一路 touchLru 下去會把使用者正在看的那部推出佇列然後刪掉 —— 那些字是
  // 已經付過錢的，刪掉下次滑過去又要再付一次。所以只填空位，填滿就停。
  let freeVideos = MAX_VIDEOS - await lruLength(VIDEO_INDEX_KEY);
  for (const [key, rec] of byVideo) {
    if (freeVideos <= 0) { stats.videosSkipped += 1; continue; }
    const k = VIDEO_PREFIX + key;
    const got = await chrome.storage.local.get(k);
    if (got[k] && got[k].words && Object.keys(got[k].words).length) continue;   // 有就跳過
    await chrome.storage.local.set({ [k]: { words: rec.words, v: rec.v, ts: Date.now() } });
    await touchVideo(k);
    freeVideos -= 1;
    stats.videos += 1;
    stats.videoWords += Object.keys(rec.words).length;
  }

  // ---- 翻譯：同上 ----
  const tr = await sb.sbFetch('translations?select=video_id,lang,sent_hash,text'
    + `&order=created_at.desc&limit=${PULL_LIMIT}`);
  if (!tr.ok) return tr;
  const transByVideo = new Map();
  for (const r of (tr.data || [])) {
    const key = `${r.video_id}|${r.lang || ''}`;
    if (!transByVideo.has(key)) transByVideo.set(key, {});
    transByVideo.get(key)[r.sent_hash] = r.text;
  }
  let freeTrans = MAX_VIDEOS - await lruLength(TRANS_INDEX_KEY);
  for (const [key, sents] of transByVideo) {
    if (freeTrans <= 0) { stats.transSkipped += 1; continue; }
    const k = TRANS_PREFIX + key;
    const got = await chrome.storage.local.get(k);
    if (got[k] && got[k].sents && Object.keys(got[k].sents).length) continue;
    await chrome.storage.local.set({ [k]: { sents, ts: Date.now() } });
    await touchLru(TRANS_INDEX_KEY, k);
    freeTrans -= 1;
    stats.transVideos += 1;
    stats.sents += Object.keys(sents).length;
  }

  // ---- 提問回答：同上，但失敗不中止整趟 ----
  //
  // ask_answers 是後來才加的表，而 schema 是使用者自己貼進 Supabase SQL Editor
  // 執行的 —— 還沒重跑的人這裡會拿到 404。上面兩段照舊中止（那些表從第一天就在，
  // 失敗代表真的出事了），但不能讓一張新表把「詞義和譯文都還原得回來」也一起擋掉。
  // 錯誤記在 askErr 裡由設定頁顯示，不是安靜吞掉。
  const aa = await sb.sbFetch('ask_answers?select=video_id,lang,req_hash,answer'
    + `&order=created_at.desc&limit=${PULL_LIMIT}`);
  if (!aa.ok) {
    stats.askErr = aa.code || (aa.status ? `http${aa.status}` : 'unknown');
  } else {
    const askByVideo = new Map();
    for (const r of (aa.data || [])) {
      const key = `${r.video_id}|${r.lang || ''}`;
      if (!askByVideo.has(key)) askByVideo.set(key, {});
      askByVideo.get(key)[r.req_hash] = r.answer;
    }
    let freeAsk = MAX_VIDEOS - await lruLength(ASK_INDEX_KEY);
    for (const [key, answers] of askByVideo) {
      if (freeAsk <= 0) { stats.askSkipped += 1; continue; }
      const k = ASK_PREFIX + key;
      const got = await chrome.storage.local.get(k);
      if (got[k] && got[k].answers && Object.keys(got[k].answers).length) continue;
      await chrome.storage.local.set({ [k]: { answers, ts: Date.now() } });
      await touchLru(ASK_INDEX_KEY, k);
      freeAsk -= 1;
      stats.askVideos += 1;
      stats.answers += Object.keys(answers).length;
    }
  }

  // ---- 設定與選段：存在中繼區，等 content.js 來拿 ----
  //
  // 這裡只負責拉下來放著，實際的合併由 content.js 在載入時決定（見 pullLocalState）。
  // 當初是因為它們住在 youtube.com 的 localStorage、這裡碰不到；搬進
  // chrome.storage.local 之後（v0.59.0）合併可以移到這裡，但頁面那側還留著一份
  // 記憶體副本，在這裡改了還得通知它重讀 —— 沒有換到什麼，就維持原樣。
  const [settings, loops] = await Promise.all([
    sb.sbFetch('settings?select=data,updated_at&limit=1'),
    sb.sbFetch('loops?select=video_id,client_id,start_s,end_s,text&limit=2000'),
  ]);
  await chrome.storage.local.set({
    pulledState: {
      at: new Date().toISOString(),
      settings: (settings.ok && (settings.data || [])[0]) || null,
      loops: (loops.ok && loops.data) || [],
    },
  });

  return { ok: true, ...stats };
}

// ---------- 刪除：全部資料、整個帳號 ----------
//
// 只能從擴充功能自己的頁面（設定頁）觸發 —— 這兩條要是 YouTube 頁面經 bridge
// 就叫得到，任何一段頁面腳本都能把用戶的資料整個抹掉。
//
// **最大的風險不是刪不掉，是刪完又長回來。** 三條路會把剛刪掉的東西送回雲端：
//   1. 同步佇列裡還沒送出的項目
//   2. 刪除當下正在飛的那一次沖佇列（它在開始時就拍了快照）
//   3. 「整份上傳」把本地快取整包推上去
// 所以順序是：先舉起 wiping 旗標（新的排隊直接丟掉、新的沖佇列直接返回）→ 等正在飛
// 的那次落地 → 清空佇列 → 刪雲端 → 刪本地。雲端刪失敗就停在那裡、不動本地，
// 重按一次會從頭再來（DELETE 是冪等的）；反過來先清本地的話，雲端失敗時用戶手上
// 就只剩一份「以為刪了其實還在」的雲端資料，連自己有什麼都看不到。
//
// 設定、選段、用量現在也在 chrome.storage.local（echoloop-* 那幾個鍵），wipeLocal 一併
// 刪掉。頁面那側還有兩樣要它自己處理：記憶體副本不能再寫回來，以及 iOS／userscript
// 或還沒搬家的舊資料在 youtube.com 的 localStorage。這裡寫下 wipeEpoch，bridge.js
// 轉告頁面 —— 見 content.js 的 wipePageData 與 loadPageStore。

let wiping = false;
const WIPE_EPOCH_KEY = 'wipeEpoch';

// 雲端逐表刪。順序只影響 ask_messages（它也會被 ask_sessions 的 cascade 帶走）；
// 先刪子表，萬一中途失敗，留下的至少不是一堆指向不存在場次的訊息。
// SYNC_TABLES 的 key 就是全部九張表 —— 用它而不是另抄一份清單，新加一張表時
// 不會漏刪（test_delete.js 會比對兩者）。
const DELETE_ORDER = ['ask_messages', ...Object.keys(SYNC_TABLES).filter(t => t !== 'ask_messages')];

async function quiesceSync() {
  wiping = true;
  // 等正在飛的那次（以及它排好的下一輪）落地。它們看到 wiping 會早早返回，
  // 但已經送出去的請求收不回來 —— 所以一定要等，雲端的刪除才會是最後一個寫入。
  try { await flushInFlight; } catch (e) { /* 失敗也算落地了 */ }
  try { await flushPending; } catch (e) { /* 同上 */ }
  await withQueue(async () => { await writeQueue([]); });
}

async function deleteCloudRows(sb, uid) {
  const failed = [];
  for (const t of DELETE_ORDER) {
    // 一定要帶 user_id 條件：Supabase 開了 pg-safeupdate，沒有 where 的 DELETE
    // 直接被拒。RLS 本來就只讓你刪自己的，這個條件只是讓意圖寫在請求裡。
    const res = await sb.sbFetch(`${t}?user_id=eq.${encodeURIComponent(uid)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    });
    if (!res.ok) failed.push({ table: t, code: res.code, status: res.status, error: res.error });
  }
  return failed;
}

// 清掉本地的一切，只留 keep 裡的鍵。留哪些由呼叫端決定：刪資料要留登入狀態，
// 刪帳號不留；用戶自己的 API 金鑰兩種都留 —— 它是這台裝置的設定，不是用戶的
// 紀錄，刪掉只會讓用戶回頭再貼一次。
async function wipeLocal(keep) {
  const all = await chrome.storage.local.get(null);
  const drop = Object.keys(all).filter(k => !keep.has(k));
  if (drop.length) await chrome.storage.local.remove(drop);
  await chrome.storage.local.set({ [WIPE_EPOCH_KEY]: Date.now() });
  return drop.length;
}

async function wipeAll() {
  await quiesceSync();
  try {
    const sb = supa();
    const conf = sb ? await sb.loadConfig() : null;
    const session = conf ? await sb.getSession() : null;
    let cloud = 'none';   // none = 沒接雲端或沒登入，只清本地
    if (session && session.user) {
      const failed = await deleteCloudRows(sb, session.user.id);
      if (failed.length) {
        return { ok: false, code: 'cloud', failed,
                 error: `${failed.length} 張表沒刪成功：${failed.map(f => f.table).join('、')}` };
      }
      cloud = 'deleted';
    }
    const keys = await wipeLocal(new Set(['sbSession', USER_KEY, WIPE_EPOCH_KEY]));
    return { ok: true, cloud, localKeys: keys };
  } finally {
    wiping = false;
  }
}

async function deleteAccount() {
  const sb = supa();
  if (!sb || !(await sb.loadConfig())) return { ok: false, code: 'noconfig' };
  const session = await sb.getSession();
  if (!session || !session.user) return { ok: false, code: 'signedout' };

  await quiesceSync();
  try {
    // 每張表都 on delete cascade，刪掉 auth.users 那一列就全部帶走 —— 不必先逐表刪。
    const res = await sb.sbFetch('rpc/delete_my_account', { method: 'POST', body: {} });
    if (!res.ok) {
      // 404 = 函式不存在：schema.sql 新增的這段還沒貼到 Supabase 上跑過
      if (res.status === 404) {
        return { ok: false, code: 'noschema',
                 error: '雲端還沒有 delete_my_account。請到 Supabase SQL Editor 重跑一次 supabase/schema.sql' };
      }
      return res;
    }
    if (res.data !== 1) {
      return { ok: false, code: 'notfound', error: `伺服器回報刪掉 ${res.data} 個帳號（預期 1）` };
    }
    const keys = await wipeLocal(new Set([USER_KEY, WIPE_EPOCH_KEY]));
    // 本地的 session 上面已經清掉了；這裡再走一次登出，是為了讓 supabase.js 的
    // 狀態（以及撤銷 refresh token 的嘗試）跟「登出」完全一致。失敗無所謂。
    try { await sb.signOut(); } catch (e) { /* 帳號都沒了，撤銷失敗是預期中的 */ }
    return { ok: true, localKeys: keys };
  } finally {
    wiping = false;
  }
}

// ---------- 整包匯出 ----------
//
// 一個檔涵蓋「這個用戶在 EchoLoop 留下的一切」：雲端九張表的每一列，加上這台
// 裝置的擴充功能儲存。給用戶自己留存或帶走用，也是上架後回應「我要我的資料」
// 的那個按鈕。
//
// **最怕的是不完整卻看起來完整。** Supabase 的 PostgREST 有 max-rows（預設 1000），
// 要求 limit=10000 只會拿到 1000 列，而且不報錯 —— 儀表板的匯出就是這樣。所以：
//   1. 一律分頁，以主鍵排序（排序欄不唯一的話，offset 分頁會重複或漏列）
//   2. 拿到「空的一頁」才停，不是「比要求的少」就停：伺服器的 max-rows 比我們要的
//      小時，每一頁都「比要求的少」，看到短頁就停等於只拿第一頁
//   3. 任何一張表失敗就整份失敗，不產生缺表的檔案
//
// 本地只匯出擴充功能的 chrome.storage.local，而且**拿掉憑證**：sbSession 是登入
// token（拿到檔案的人就能以你的身分讀寫雲端），userApiKey 是你的 Anthropic 金鑰。
// 匯出檔會被存進下載資料夾、傳給別人、貼到 issue，不能帶著這兩樣。
//
// 設定、選段、今日用量（echoloop-* 那幾個鍵）從 v0.59.0 起也在 chrome.storage.local，
// 會跟著本地那一段匯出。例外是升級後還沒開過 YouTube 的情況：那份還在 youtube.com
// 的 localStorage，要等第一次開頁才搬過來。

// 每張表的主鍵（不含 user_id，篩選已經限定在同一個用戶）。test_export.js 會拿它對
// supabase/schema.sql 的 primary key，也會檢查跟 SYNC_TABLES 是同一組表。
const EXPORT_ORDER = {
  ask_sessions: 'id',
  ask_messages: 'client_id',
  usage_events: 'client_id',
  gloss_global: 'word',
  gloss_video: 'video_id,lang,word',
  translations: 'video_id,lang,sent_hash',
  ask_answers: 'video_id,lang,req_hash',
  loops: 'video_id,client_id',
  settings: 'user_id',
};
const EXPORT_PAGE = 1000;
// 一張表最多翻幾頁。正常用不到；擋的是「伺服器不理 offset、每頁都回同一批」
// 這種情況讓匯出永遠跑不完。
const EXPORT_MAX_PAGES = 1000;
const EXPORT_SECRET_KEYS = new Set(['sbSession', USER_KEY]);

async function exportTable(sb, uid, table) {
  const rows = [];
  for (let page = 0; page < EXPORT_MAX_PAGES; page++) {
    const res = await sb.sbFetch(`${table}?select=*&user_id=eq.${encodeURIComponent(uid)}`
      + `&order=${EXPORT_ORDER[table]}&limit=${EXPORT_PAGE}&offset=${rows.length}`);
    if (!res.ok) return res;
    const got = Array.isArray(res.data) ? res.data : [];
    if (!got.length) return { ok: true, rows };
    rows.push(...got);
  }
  return { ok: false, code: 'toolarge', error: `${table} 超過 ${EXPORT_MAX_PAGES} 頁` };
}

async function exportAll() {
  let appVersion = '';
  try { appVersion = chrome.runtime.getManifest().version; } catch (e) { /* 測試環境沒有 */ }
  const out = {
    format: 'echoloop-export',
    format_version: 1,
    app_version: appVersion,
    exported_at: new Date().toISOString(),
    account: null,
    cloud: null,
    local: null,
    not_included: [
      '升級後還沒開過 YouTube 時，留在 youtube.com localStorage 的舊設定與選段（開一次 YouTube 就會搬進來）',
      '其他裝置上的本地快取',
      '登入 token 與 Anthropic API 金鑰（刻意排除）',
    ],
  };

  const sb = supa();
  const conf = sb ? await sb.loadConfig() : null;
  const session = conf ? await sb.getSession() : null;
  if (session && session.user) {
    const uid = session.user.id;
    out.account = { id: uid, email: session.user.email || null, project: conf.url || null };
    const tables = {};
    const counts = {};
    for (const t of Object.keys(EXPORT_ORDER)) {
      const r = await exportTable(sb, uid, t);
      if (!r.ok) {
        return { ok: false, code: r.code || 'cloud', table: t,
                 error: `${t} 讀取失敗：${r.error || r.code || r.status || ''}` };
      }
      tables[t] = r.rows;
      counts[t] = r.rows.length;
    }
    out.cloud = { tables, counts };
  }

  const all = await chrome.storage.local.get(null);
  const local = {};
  for (const [k, v] of Object.entries(all)) if (!EXPORT_SECRET_KEYS.has(k)) local[k] = v;
  out.local = { 'chrome.storage.local': local };

  return { ok: true, data: out, signedIn: Boolean(out.account),
           counts: out.cloud ? out.cloud.counts : null, localKeys: Object.keys(local).length };
}

// ---------- 提問紀錄的讀取 ----------
//
// 只開放這兩個具名操作，不開放任意查詢（見本節開頭的說明）。

async function askHistory(videoId, limit) {
  const sb = supa();
  if (!sb) return { ok: false, code: 'noconfig' };
  const n = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 100);
  let path = 'ask_sessions?select=id,video_id,lang,video_title,ctx_text,ctx_start,'
           + 'ctx_end,model,created_at&order=created_at.desc&limit=' + n;
  if (videoId) path += `&video_id=eq.${encodeURIComponent(String(videoId))}`;
  return await sb.sbFetch(path);
}

const MSG_COLS = 'session_id,role,text,is_error,model,in_tok,out_tok,cost_usd,created_at';
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

async function askMessages(sessionId) {
  const sb = supa();
  if (!sb) return { ok: false, code: 'noconfig' };
  if (!UUID_RE.test(String(sessionId || ''))) return { ok: false, code: 'badreq' };
  return await sb.sbFetch(`ask_messages?select=${MSG_COLS}`
    + `&session_id=eq.${sessionId}&order=created_at.asc,role.desc`);
}

// 一次把多場對話的訊息全部拿回來。歷史清單要**直接看得到問與答** ——
// 只列出「當初圈了哪句字幕」對「我上次問到什麼結論」完全沒有幫助，
// 而那個結論正是使用者不想再花一次錢問的東西。
//
// 一場一個請求的話，50 場就是 50 次往返；用 in.() 一次要完。
async function askMessagesBulk(sessionIds) {
  const sb = supa();
  if (!sb) return { ok: false, code: 'noconfig' };
  const ids = (Array.isArray(sessionIds) ? sessionIds : [])
    .map(String).filter(id => UUID_RE.test(id)).slice(0, 100);
  if (!ids.length) return { ok: true, data: [] };
  return await sb.sbFetch(`ask_messages?select=${MSG_COLS}`
    + `&session_id=in.(${ids.join(',')})&order=created_at.asc,role.desc`);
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

  if (msg.type === 'translate') {
    if (!Array.isArray(msg.items) || !msg.items.length) {
      sendResponse({ ok: false, code: 'badreq' });
      return false;
    }
    requestTranslate(msg.items).then(sendResponse);
    return true;
  }

  if (msg.type === 'paragraph') {
    if (!Array.isArray(msg.items) || !msg.items.length) {
      sendResponse({ ok: false, code: 'badreq' });
      return false;
    }
    llm.requestParagraphs(msg.items).then(sendResponse);
    return true;
  }

  if (msg.type === 'ask') {
    if (!Array.isArray(msg.messages) || !msg.messages.length) {
      sendResponse({ ok: false, code: 'badreq' });
      return false;
    }
    requestAsk(msg).then(sendResponse);
    return true;
  }

  if (msg.type === 'wordlist') {
    getWordlist().then(w => sendResponse({ ok: true, wordlist: w }));
    return true;
  }

  if (msg.type === 'getKeyState') {
    // 只回報有沒有設定，永遠不回傳 key 本身。
    // store 是給 content.js 判斷「這座橋有沒有附帶儲存層」用的：擴充功能這側有
    // chrome.storage 與雲端同步，iOS 的原生橋只做 LLM 請求，那邊會回 false，
    // content.js 就把快取留在 IndexedDB、不去呼叫根本沒人接的儲存訊息。
    getKey().then(k => sendResponse({ ok: true, hasKey: Boolean(k), store: true }));
    return true;
  }

  if (msg.type === 'keyInfo') {
    // 設定頁用：現在用的是哪一把、指紋，以及用戶自己存的那把（開發者金鑰優先時，
    // 用戶的那把存在但沒被用 —— 設定頁要能把這件事講出來）
    if (!fromExtensionPage(_sender)) {
      sendResponse({ ok: false, code: 'forbidden' });
      return false;
    }
    Promise.all([resolveKey(), readUserKey()]).then(([active, user]) => sendResponse({
      ok: true,
      source: active.source,
      fingerprint: keyFingerprint(active.key),
      userFingerprint: keyFingerprint(user),
    }));
    return true;
  }

  if (msg.type === 'openOptions') {
    // 面板上的「金鑰 設定」鈕。content.js 在 MAIN world 開不了擴充功能的頁面，
    // 只能請 service worker 代開。最壞的情況是被 YouTube 頁面濫用來多開一個分頁。
    try {
      chrome.runtime.openOptionsPage(() => sendResponse({ ok: true }));
    } catch (e) {
      sendResponse({ ok: false, error: String(e && e.message || e) });
      return false;
    }
    return true;
  }

  // ---------- 雲端同步 ----------
  //
  // 這幾條會被 YouTube 頁面經由 bridge 呼叫到，所以一律不回傳 token、
  // 不接受任意查詢字串。authState 只回「登入了沒」與 email，跟 getKeyState
  // 只回布林是同一個原則。

  if (msg.type === 'wipeAll' || msg.type === 'deleteAccount') {
    if (!fromExtensionPage(_sender)) {
      sendResponse({ ok: false, code: 'forbidden' });
      return false;
    }
    (msg.type === 'wipeAll' ? wipeAll() : deleteAccount()).then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  // 匯出檔裡是整份觀看紀錄與問過的每一個問題 —— 跟刪除一樣，只讓擴充功能自己的
  // 頁面要。YouTube 上的任何頁面腳本都能經 bridge 送訊息過來。
  if (msg.type === 'exportAll') {
    if (!fromExtensionPage(_sender)) {
      sendResponse({ ok: false, code: 'forbidden' });
      return false;
    }
    exportAll().then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  // content.js 啟動時比對：頁面上的資料是不是在上一次「刪除全部」之前寫的。
  // 只回一個時間戳，誰問都無妨。
  if (msg.type === 'wipeEpoch') {
    chrome.storage.local.get(WIPE_EPOCH_KEY)
      .then(got => sendResponse({ ok: true, epoch: Number(got[WIPE_EPOCH_KEY]) || 0 }))
      .catch(() => sendResponse({ ok: true, epoch: 0 }));
    return true;
  }

  if (msg.type === 'authState') {
    const sb = supa();
    if (!sb) { sendResponse({ ok: true, configured: false, signedIn: false }); return false; }
    sb.authState().then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  if (msg.type === 'syncPush') {
    if (!Array.isArray(msg.items) || !msg.items.length) {
      sendResponse({ ok: false, code: 'badreq' });
      return false;
    }
    // 排進佇列就算成功。上傳是背景的事 —— 讓查詢或提問停下來等網路是本末倒置，
    // 而且沒登入時本來就不排隊，那也不該讓呼叫端看起來像失敗。
    syncEnqueueAndFlush(msg.items)
      .then(r => sendResponse(r))
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  if (msg.type === 'syncFlush') {
    syncFlush().then(sendResponse);
    return true;
  }

  if (msg.type === 'syncPushAll') {
    syncPushAll().then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  if (msg.type === 'syncPull') {
    syncPull().then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  // content.js 來拿 syncPull 放在中繼區的設定與選段（合併在頁面那側做，理由見 syncPull）
  if (msg.type === 'pulledState') {
    chrome.storage.local.get('pulledState')
      .then(got => sendResponse({ ok: true, state: got.pulledState || null }))
      .catch(e => sendResponse({ ok: false, code: 'storage', error: String(e && e.message || e) }));
    return true;
  }

  if (msg.type === 'askHistory') {
    askHistory(msg.videoId, msg.limit).then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  if (msg.type === 'askMessages') {
    askMessages(msg.sessionId).then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
    return true;
  }

  if (msg.type === 'askMessagesBulk') {
    askMessagesBulk(msg.sessionIds).then(sendResponse)
      .catch(e => sendResponse({ ok: false, code: 'internal', error: String(e && e.message || e) }));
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

  if (msg.type === 'transGet') {
    if (typeof msg.key !== 'string') { sendResponse({ ok: false, code: 'badreq' }); return false; }
    transGet(msg.key).then(entry => sendResponse({ ok: true, entry })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'transPut') {
    if (typeof msg.key !== 'string' || !msg.sents) { sendResponse({ ok: false, code: 'badreq' }); return false; }
    transPut(msg.key, msg.sents).then(n => sendResponse({ ok: true, count: n })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'transDel') {
    if (typeof msg.key !== 'string') { sendResponse({ ok: false, code: 'badreq' }); return false; }
    transDel(msg.key).then(n => sendResponse({ ok: true, count: n })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'askCacheGet') {
    if (typeof msg.key !== 'string') { sendResponse({ ok: false, code: 'badreq' }); return false; }
    askCacheGet(msg.key).then(entry => sendResponse({ ok: true, entry })).catch(e => sendResponse(fail(e)));
    return true;
  }

  if (msg.type === 'askCachePut') {
    if (typeof msg.key !== 'string' || !msg.answers) { sendResponse({ ok: false, code: 'badreq' }); return false; }
    askCachePut(msg.key, msg.answers, msg.model).then(n => sendResponse({ ok: true, count: n })).catch(e => sendResponse(fail(e)));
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
