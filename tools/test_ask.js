// 驗證 AI 提問這條路徑：送出去的請求長什麼樣，以及花費怎麼記帳。
//
// 兩件事壞掉都不會報錯，只會默默出事：
//   - 上下文沒送到 → 模型給的是字典義，而字典義正是使用者已經有的東西
//   - 帳目算錯     → 帳單默默變貴（Opus 的 output token 是 Haiku 的五倍價）
//
//     node tools/test_ask.js
//
// 做法跟 test_cache.js / test_bridge.js 一樣：餵假的 chrome / DOM 把真正的
// background.js 與 content.js 跑起來，走它們自己的介面。不複製一份邏輯來測。

const fs = require('fs');

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`);
  if (extra !== undefined) console.log('     ', extra);
}

// ---------- 第一段：background.js 送出去的請求 ----------

const bgSrc = fs.readFileSync(__dirname + '/../extension/background.js', 'utf8');
// background.js 在真的 service worker 裡是用 importScripts('llm.js') 把 LLM 請求層
// 載進同一個全域範圍的。這裡沒有 importScripts，所以自己載一次再當參數傳進去 ——
// 少了這一步，background.js 會退回 code:'nollm' 的樁，而測試看起來只是「回傳怪怪的」。
const EchoLoopLLM = (() => {
  const scope = {};
  new Function('self', fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8'))(scope);
  return scope.EchoLoopLLM;
})();

const sent = [];      // 每一次打到 API 的 body
const extStore = new Map();   // 假的 chrome.storage.local（提問快取住在這裡）
let listener = null;
let fetchGate = null;         // 見 fakeFetch

const chrome = {
  action: { onClicked: { addListener() {} } },
  scripting: { executeScript: async () => [] },
  tabs: { query: async () => [] },
  runtime: {
    getURL: (p) => p,
    onMessage: { addListener: (fn) => { listener = fn; } },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
  },
  // 這個替身以前是空殼（get 永遠回 {}）。提問快取就住在這裡，空殼會讓
  // 「第二次不打 API」永遠測不出來 —— 替身比本體寬鬆的地方，就是測不到的地方。
  storage: {
    local: {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(extStore);
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (extStore.has(k)) out[k] = extStore.get(k);
        return out;
      },
      async set(obj) { for (const [k, v] of Object.entries(obj)) extStore.set(k, v); },
      async remove(keys) { for (const k of (Array.isArray(keys) ? keys : [keys])) extStore.delete(k); },
      async getBytesInUse() { return JSON.stringify(Object.fromEntries(extStore)).length; },
    },
  },
};

// 假的金鑰檔 + 假的 API。回傳形狀照著真的 Messages API：thinking 區塊排在
// text 前面（Sonnet 5 / Opus 5 開了 adaptive thinking 就是這樣），順便驗
// callClaude 有沒有正確地挑出 text 而不是抓 content[0]。
const fakeFetch = async (url, opts) => {
  if (String(url).endsWith('dev-key.json')) {
    return { ok: true, json: async () => ({ key: 'sk-ant-test-0123456789abcdef' }) };
  }
  const body = JSON.parse(opts.body);
  sent.push(body);
  // 設成 promise 就能把某一次回覆卡在半路，用來測「答案回來時使用者已經走開了」。
  // 靠數 tick 猜時機是不可靠的：快取載入、探測橋接各要幾個 tick，改一行就會漂掉。
  if (fetchGate) await fetchGate;
  const payload = {
    content: [
      { type: 'thinking', thinking: '' },
      { type: 'text', text: '這裡的 "cook" 是俚語，指做得很好。' },
    ],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1200, output_tokens: 80 },
  };
  // text() 與 json() 都要有。真的 Response 兩個都給，而 background.js 的
  // sendToAnthropic 讀的是 text()（llm.js 那側才 JSON.parse）—— 替身少一個方法，
  // 症狀是「提問回 code:'net'」，看起來完全像是網路出問題。
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  };
};

new Function('chrome', 'fetch', 'console', 'EchoLoopLLM', bgSrc)(
  chrome, fakeFetch, { ...console, info() {}, warn() {}, error() {} }, EchoLoopLLM,
);

const send = (msg) => new Promise((resolve) => {
  if (!listener(msg, {}, resolve)) resolve(undefined);
});

const askMsg = (model) => ({
  type: 'ask',
  model,
  context: '影片標題：How I Built This\n所選內容（01:02–01:05）：they really cooked',
  messages: [{ role: 'user', text: '請解釋所選內容的意思。' }],
});

(async () => {
  console.log('AI 提問：送出去的請求');

  const res = await send(askMsg('claude-sonnet-5'));
  const body = sent[sent.length - 1];
  check('回得到純文字（不是 items）', res.ok && res.text === '這裡的 "cook" 是俚語，指做得很好。', res);
  check('usage 有帶回來（記帳要用）', res.usage && res.usage.output_tokens === 80, res.usage);
  check('用了指定的模型', body.model === 'claude-sonnet-5', body.model);
  check('提問不套 json_schema', !body.output_config || !body.output_config.format, body.output_config);
  check('Sonnet 5 帶 effort: low', body.output_config && body.output_config.effort === 'low', body.output_config);
  check('影片背景進了 system', body.system.includes('所選內容（01:02–01:05）：they really cooked'));
  check('system 也留著提問的規則', body.system.includes('依照影片的背景與上下文回答'));
  check('對話內容照原樣送出', body.messages[0].content === '請解釋所選內容的意思。', body.messages);
  check('role 正規化成 user/assistant', body.messages[0].role === 'user');

  await send(askMsg('claude-haiku-4-5'));
  const haiku = sent[sent.length - 1];
  // haiku-4-5 這一代不吃 effort，傳了會直接 400 —— 那個 400 看起來像金鑰問題，很難查
  check('Haiku 4.5 不帶 effort', !haiku.output_config, haiku.output_config);

  await send(askMsg('claude-opus-5'));
  check('Opus 5 帶 effort: low', sent[sent.length - 1].output_config.effort === 'low');

  // 白名單：模型字串亂傳會 404，而 404 的訊息看起來也像金鑰問題
  await send(askMsg('gpt-5-turbo'));
  check('不認得的模型退回 Haiku', sent[sent.length - 1].model === 'claude-haiku-4-5',
    sent[sent.length - 1].model);

  const bad = await send({ type: 'ask', model: 'claude-sonnet-5', messages: [] });
  check('空對話直接擋掉，不打 API', bad && bad.ok === false && bad.code === 'badreq', bad);

  // 迴歸：callClaude 被改成 schema 可選之後，詞義那條路徑必須照舊送 json_schema
  const before = sent.length;
  await send({ type: 'gloss', entries: [{ i: 0, word: 'cook', ctx: 'they really cooked' }] });
  const gloss = sent[sent.length - 1];
  check('詞義路徑仍然套 json_schema',
    sent.length === before + 1 && gloss.output_config.format.type === 'json_schema',
    gloss.output_config);
  check('詞義路徑仍然用 Haiku', gloss.model === 'claude-haiku-4-5', gloss.model);

  // ---------- 第二段：content.js 的記帳與上下文 ----------

  console.log('');
  console.log('AI 提問：記帳與影片背景');

  const store = new Map();
  const msgListeners = [];
  const stubEl = () => {
    const node = {
      style: {}, dataset: {}, children: [], textContent: '', title: '',
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      append() {}, appendChild() {}, replaceChildren() {}, remove() {},
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
      closest: () => null, focus() {},
    };
    return node;
  };
  const win = {
    __echoloopLoaded: false,
    location: { hostname: 'www.youtube.com', pathname: '/watch', origin: 'https://www.youtube.com',
      search: '?v=abc123' },
    innerWidth: 1440, innerHeight: 900,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    // 假的 bridge.js：把 content.js 丟到 window 上的請求轉給 background.js
    // 的 onMessage，再把回覆送回去。以前這兩支在測試裡是斷開的（postMessage
    // 空實作），所以任何「查了快取才決定要不要打 API」的行為都測不到。
    addEventListener(type, fn) { if (type === 'message') msgListeners.push(fn); },
    removeEventListener() {},
    postMessage(msg) {
      if (!msg || msg.type !== 'echoloop-gloss-req') return;
      send(msg.payload).then((payload) => {
        for (const fn of msgListeners) {
          fn({ source: win, data: { type: 'echoloop-gloss-res', reqId: msg.reqId, payload } });
        }
      });
    },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ position: 'static' }),
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  };
  win.window = win;
  const doc = {
    title: 'How I Built This - YouTube',
    body: stubEl(), documentElement: stubEl(),
    createElement: () => stubEl(),
    createTextNode: () => ({}), createDocumentFragment: () => stubEl(),
    getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    elementFromPoint: () => null,
  };

  // content.js 會攔 XHR / fetch 來偷字幕（installNetworkHooks），所以這兩個
  // 一定要有樁，否則它在 top-level 就掛掉。indexedDB 是詞義快取的備援路徑。
  class FakeXHR {
    open() {} send() {} addEventListener() {} setRequestHeader() {}
  }
  const contentSrc = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');
  new Function('window', 'document', 'localStorage', 'location', 'navigator',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver',
    'getComputedStyle', 'console', 'MutationObserver', 'XMLHttpRequest', 'fetch',
    'indexedDB', contentSrc)(
    win, doc, win.localStorage, win.location, { userAgent: 'node' },
    win.setTimeout, win.clearTimeout, win.setInterval, win.clearInterval,
    win.requestAnimationFrame, win.cancelAnimationFrame, win.ResizeObserver,
    win.getComputedStyle, { ...console, log() {}, info() {}, warn() {}, error() {} },
    class { observe() {} disconnect() {} },
    FakeXHR, async () => ({ ok: false, status: 404, text: async () => '' }),
    { open: () => ({ addEventListener() {} }) },
  );

  const el = win.__echoloop;
  check('content.js 跑得起來並掛出除錯介面', Boolean(el && el.readUsage), Object.keys(el || {}));

  const USAGE_KEY = 'echoloop-gloss-usage';
  const today = new Date().toISOString().slice(0, 10);

  // 單價表要跟 background.js 的白名單對得起來，否則會有模型算不出錢
  check('每個可選模型都有單價', el.ASK_MODELS.every(m => el.PRICES[m.id]),
    el.ASK_MODELS.map(m => m.id));

  store.clear();
  el.recordUsage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, 'claude-haiku-4-5');
  let u = el.readUsage();
  check('Haiku 1M in + 1M out = $6', Math.abs(u.totalUsd - 6) < 1e-9, u.totalUsd);

  el.recordUsage({ input_tokens: 1_000_000, output_tokens: 1_000_000 }, 'claude-opus-5');
  u = el.readUsage();
  check('再加一次 Opus 5（$30）＝ $36', Math.abs(u.totalUsd - 36) < 1e-9, u.totalUsd);
  check('今日金額同步累加', Math.abs(u.todayUsd - 36) < 1e-9, u.todayUsd);
  check('累計次數有記', u.totalCalls === 2 && u.calls === 2, [u.totalCalls, u.calls]);

  // 換日：今日歸零（每日上限要生效），累計不能跟著歸零
  store.set(USAGE_KEY, JSON.stringify({
    date: '2020-01-01', calls: 99, inTok: 5, outTok: 5, todayUsd: 12,
    totalUsd: 36, totalCalls: 2,
  }));
  u = el.readUsage();
  check('換日後今日歸零', u.calls === 0 && u.todayUsd === 0 && u.date === today, u);
  check('換日後累計留著', u.totalUsd === 36 && u.totalCalls === 2, u);

  // 升級相容：舊版記錄沒有 todayUsd（那時只有 Haiku 一種價），要能補算回來
  store.set(USAGE_KEY, JSON.stringify({ date: today, calls: 3, inTok: 2_000_000, outTok: 1_000_000 }));
  u = el.readUsage();
  check('舊記錄用 Haiku 單價補算今日金額', Math.abs(u.todayUsd - 7) < 1e-9, u.todayUsd);
  check('舊記錄沒有累計就從 0 起算', u.totalUsd === 0, u.totalUsd);

  // 上下文：前後各幾句一起送，並標出所選範圍落在哪幾行
  el.state.cues = [
    { start: 0, end: 2, text: 'line zero' },
    { start: 2, end: 4, text: 'line one' },
    { start: 4, end: 6, text: 'they really cooked' },
    { start: 6, end: 8, text: 'line three' },
  ];
  el.state.tracks = [];
  el.state.trackIndex = -1;
  el.askState.ctx = { text: 'they really cooked', start: 4, end: 6, ci: 2, cj: 2 };
  const ctxBlock = el.askContextBlock();
  check('背景帶了影片標題', ctxBlock.includes('How I Built This'), ctxBlock);
  check('背景帶了所選內容', ctxBlock.includes('所選內容（0:04–0:06）：they really cooked'), ctxBlock);
  check('背景帶了前一句', ctxBlock.includes('line one'), ctxBlock);
  check('背景帶了後一句', ctxBlock.includes('line three'), ctxBlock);
  check('所選那幾行有標記',
    ctxBlock.split('\n').some(l => l.startsWith('>') && l.includes('they really cooked')), ctxBlock);

  el.askState.ctx = null;
  check('沒選內容時也組得出背景', el.askContextBlock().includes('沒有框選'), el.askContextBlock());

  // ---------- 第三段：字幕列的「問」鈕 ----------
  //
  // 一鍵提問繞過了挑字流程，所選範圍是程式自己填的 —— 填錯（差一列、或只取到
  // 半句）不會報錯，模型照樣會回答，只是在解釋別句話。那種錯只有讀答案的人
  // 察覺得到，所以這裡守住「按哪一列就問哪一列」。

  console.log('');
  console.log('AI 提問：字幕列一鍵提問');

  el.askState.ctx = null;
  el.askState.messages = [];
  el.askCue(2);

  const ctx = el.askState.ctx;
  check('所選範圍就是那一列整句',
    ctx && ctx.text === 'they really cooked' && ctx.start === 4 && ctx.end === 6, ctx);
  check('起訖列都指向自己（前後文才抓得對）', ctx && ctx.ci === 2 && ctx.cj === 2, ctx);
  // 不等 await 就檢查：sendAsk 在第一個 await 之前就把問句推進對話，
  // 而假環境沒有橋接，await 之後的東西永遠不會來
  check('直接送出解釋問句，不必再打字',
    el.askState.messages.length === 1 &&
    el.askState.messages[0].role === 'user' &&
    el.askState.messages[0].text === '請解釋所選內容的意思。', el.askState.messages);
  check('送出後標記為忙碌（避免連點兩次問兩次）', el.askState.busy === true);

  el.askState.ctx = null;
  el.askState.messages = [];
  el.askCue(99);
  check('列不存在時什麼都不做', el.askState.ctx === null && !el.askState.messages.length);

  // ---------- 第四段：提問快取 ----------
  //
  // 「問」鈕送的是固定問句＋固定背景，同一句點兩次就是同一個請求。第二次還去
  // 打 API 的話，付的錢買到的是完全一樣的一段話。這一段用真正的 background.js
  // 當後端（假的 chrome.storage.local），所以測到的是完整那條路，不是替身。

  console.log('');
  console.log('AI 提問：同樣的東西不再付第二次錢');

  // 讓事情跑完：橋接是 promise 串起來的，沒有真的 timer 要等
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };

  el.state.trackIndex = 0;
  el.state.tracks = [{ languageCode: 'en', name: 'English', kind: '' }];
  // 第三段留了一次還在路上的請求（它刻意不等回覆，用來驗 busy）。先讓它收尾，
  // 再把它順手寫進去的那筆快取清掉，這一段才是從零開始數。
  await settle();
  for (const k of [...extStore.keys()]) if (k.startsWith('ask:')) extStore.delete(k);
  el.askCacheState.map.clear();
  el.askCacheState.vkey = '';
  el.askCacheState.loading = null;
  await el.loadAskCache();

  let n0 = sent.length;
  el.askCue(2);
  await settle();
  check('第一次真的打了 API', sent.length === n0 + 1, sent.length - n0);
  check('答案進了對話', el.askState.messages[1]
    && el.askState.messages[1].text === '這裡的 "cook" 是俚語，指做得很好。', el.askState.messages);
  check('第一次不標快取', !el.askState.messages[1].cached);

  n0 = sent.length;
  el.askCue(2);
  await settle();
  check('第二次完全沒打 API', sent.length === n0, sent.length - n0);
  check('第二次拿到同一段答案',
    el.askState.messages[1].text === '這裡的 "cook" 是俚語，指做得很好。', el.askState.messages);
  check('第二次標成快取（否則使用者會以為計費壞了）', el.askState.messages[1].cached === true);
  check('快取那一輪排隊等著補推雲端', el.askState.pending.length === 1, el.askState.pending);
  check('問排在答前面（同毫秒的話讀回來順序未定義）',
    el.askState.pending[0] && Date.parse(el.askState.pending[0].answeredAt)
      > Date.parse(el.askState.pending[0].askedAt), el.askState.pending[0]);

  // 重新整理分頁＝記憶體那份沒了。真正該守的是「答案有沒有落到 storage」，
  // 只清 map 再讀一次就分得出來。
  el.askCacheState.map.clear();
  el.askCacheState.vkey = '';
  await el.loadAskCache();
  n0 = sent.length;
  el.askCue(2);
  await settle();
  check('重新載入後仍然命中（答案有落到 storage）', sent.length === n0, sent.length - n0);

  // 換模型＝換一個請求。這是使用者唯一的「我要聽別的說法」出口，不能被快取吃掉。
  el.state.askModel = 'claude-haiku-4-5';
  n0 = sent.length;
  el.askCue(2);
  await settle();
  check('換模型會重新問', sent.length === n0 + 1, sent.length - n0);
  check('重新問的那次用了新模型', sent[sent.length - 1].model === 'claude-haiku-4-5',
    sent[sent.length - 1].model);
  el.state.askModel = 'claude-sonnet-5';

  // 換一列＝背景不同（前後 4 句都跟著移動），本來就該重新問
  n0 = sent.length;
  el.askCue(1);
  await settle();
  check('換一句會重新問', sent.length === n0 + 1, sent.length - n0);

  // ---------- 第五段：重複點「問」的每一種走法 ----------
  //
  // 快取只擋得住「已經問完、答案在手上」的那一次。真正會重複付錢的是**還沒答完**
  // 的那幾種：連點兩下、答案回來前換去問別句。它們都不會報錯，只會多一筆帳。

  console.log('');
  console.log('AI 提問：還沒答完就再點一次');

  // 第二下要落在「第一次已經送出去、還沒回來」的那段時間裡 —— 那才是真的連點。
  // 兩下寫在一起（中間沒有 await）測不到東西：第一次還沒走到送出請求就被
  // seq 判斷擋掉了，看起來也是一次呼叫，但擋住它的不是忙碌檢查。
  let hold;
  fetchGate = new Promise((r) => { hold = r; });
  n0 = sent.length;
  el.askCue(3);
  await settle();          // 第一次卡在回覆上，使用者看到的是「思考中…」
  el.askCue(3);            // 以為沒反應，又點一次
  await settle();
  check('連點兩下只送一次請求', sent.length === n0 + 1, sent.length - n0);
  hold();
  fetchGate = null;
  await settle();

  // 答案回來時使用者已經跑去問別句 —— 錢在 API 回來的那一刻就花掉了，
  // 跟他還在不在那場對話無關。從帳上消失的花費比帳上多一筆更難查。
  const cuesUsed = el.state.cues.length;
  el.state.cues = el.state.cues.concat([{ start: 8, end: 10, text: 'line four is fresh' }]);
  const usage0 = el.readUsage();
  let release;
  fetchGate = new Promise((r) => { release = r; });
  n0 = sent.length;
  el.askCue(cuesUsed);
  await settle();          // 請求已經送出去，卡在回覆
  check('丟掉的那次仍然打了 API（前提）', sent.length === n0 + 1, sent.length - n0);
  // 使用者又選了別段。這兩行就是 setAskContext 做的事（清 busy、換 seq）——
  // 真實路徑一定是成對的，只動 seq 會留下一個永遠卡住的 busy，那是測試自己造的假象
  el.askState.busy = false;
  el.askState.seq++;
  release();
  fetchGate = null;
  await settle();
  check('丟掉的那次仍然記進累計花費', el.readUsage().calls === usage0.calls + 1,
    [usage0.calls, el.readUsage().calls]);

  n0 = sent.length;
  el.askCue(cuesUsed);
  await settle();
  check('丟掉的那次仍然進了快取（再問同一句不用再付）', sent.length === n0, sent.length - n0);

  // 開影片就馬上點「問」：快取還在從 storage 載入的路上。等不到它就等於沒有快取。
  el.askCacheState.map.clear();
  el.askCacheState.vkey = '';
  el.askCacheState.loading = null;
  n0 = sent.length;
  el.askCue(cuesUsed);     // 不先 await loadAskCache
  await settle();
  check('快取還沒載完就點，也不會重問', sent.length === n0, sent.length - n0);

  // 另一個分頁在看同一部影片時問過了。記憶體那份是開影片當下的快照，不會知道
  // 這件事 —— 所以在確定要花錢之前要再讀一次 storage。一次本機讀取換掉一次
  // API 呼叫，這筆交易怎麼算都划算。
  el.askCacheState.map.clear();          // 只清記憶體，storage 那份留著（＝別的分頁寫的）
  n0 = sent.length;
  el.askCue(cuesUsed);
  await settle();
  check('別的分頁問過的，這裡也不再問一次', sent.length === n0, sent.length - n0);

  console.log('');
  console.log(failed ? `${failed} 項失敗` : '全部通過');
  process.exit(failed ? 1 : 0);
})();
