// 驗證 content.js 把提問紀錄與花費推上雲端的形狀。
//
//     node tools/test_ask_record.js
//
// 為什麼要單獨測這一段：花費的歸屬只有這裡決定。掛錯一則、或重送時沒有去重，
// 症狀都是 dashboard 上的數字不對 —— 而那種錯不會報警，只會讓人以為自己
// 花得比較多（或比較少）。
//
// 做法沿用 tools/test_parity.js：直接從 content.js 原始碼切出要測的函式，
// 而不是另外複製一份。複製品會跟本體悄悄分岔，那正是這種測試要防的事。
// content.js 跑在瀏覽器裡、依賴 DOM，所以只切這一小段並把相依的東西注入進去。

const fs = require('fs');

const src = fs.readFileSync(__dirname + '/../extension/content.js', 'utf8');

function slice(fromAnchor, toAnchor) {
  const a = src.indexOf(fromAnchor);
  const b = src.indexOf(toAnchor, a + 1);
  if (a < 0 || b < 0) {
    console.error(`找不到擷取錨點：${a < 0 ? fromAnchor : toAnchor}\n` +
                  'content.js 的結構變了，請更新這支測試。');
    process.exit(2);
  }
  return src.slice(a, b);
}

const saveAskTurnSrc = slice('  // 把這一輪的問與答推上雲端', '  // 字幕列上的「問」');
// 價目表與換算也從原始碼切，不要在測試裡另抄一份 —— 抄的那份改不到，
// 而「金額算錯」正是這支測試要抓的東西。
const pricesSrc = slice('  const PRICES = {', '  // ---------- 用量計數 ----------');
const recordUsageSrc = slice('  // meta.feature 是', '  function checkDailyCap()');
const cloudPushSrc = slice('  // 推上去是「順便」做的事', '  // 不依賴 bridge 的 ready 廣播');
// cloudPush 現在問的是 hasCloud()（有沒有儲存層），不是「有沒有橋」——
// iOS 的原生橋有橋卻沒有雲端。它一起切進來，不要在這裡另外寫一份。
const hasCloudSrc = slice('  // 雲端同步住在 service worker 裡', '  function callBridge(');

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}${extra ? '：' + extra : ''}`);
}

// ---------- 環境替身 ----------

function makeEnv({ hasBridge = true, bridgeStore = hasBridge } = {}) {
  const pushed = [];
  const storage = new Map();

  const env = {
    glossState: { hasBridge, bridgeStore },
    askState: {
      ctx: { text: 'never gonna give you up', start: 12.5, end: 15.0 },
      messages: [],
      sessionId: null,
      sessionSaved: false,
      // 替身要跟本體一樣完整。少一個欄位，測到的就是一個比真的寬鬆的 askState，
      // 而 saveAskTurn 會從這裡讀「快取命中但還沒推上去」的那幾輪。
      pending: [],
    },
    state: {
      askModel: 'claude-sonnet-5',
      tracks: [{ languageCode: 'en', name: 'English' }],
      trackIndex: 0,
      glossDailyCap: 200,
    },
    CLOUD_TIMEOUT_MS: 8000,
    pageWiped: false,   // content.js 的「刪除全部之後不寫」旗標（見 wipePageData）
    USAGE_KEY: 'echoloop-gloss-usage',
    getVideoId: () => 'dQw4w9WgXcQ',
    videoTitle: () => 'Rick Astley - Never Gonna Give You Up',
    updateUsageLabel: () => {},
    readUsage: () => ({ date: '2026-08-03', calls: 0, inTok: 0, outTok: 0,
                        todayUsd: 0, totalUsd: 0, totalCalls: 0 }),
    callBridge: (payload) => {
      if (payload && payload.type === 'syncPush') pushed.push(...payload.items);
      return Promise.resolve({ ok: true });
    },
    localStorage: {
      setItem: (k, v) => storage.set(k, v),
      getItem: (k) => storage.get(k) || null,
    },
    // content.js 的頁面資料存放處（iOS／userscript 那一支：localStorage + JSON）
    storeSet: (k, v) => storage.set(k, JSON.stringify(v)),
    self: { crypto: { randomUUID: () => 'uuid-' + (env._n = (env._n || 0) + 1) } },
    pushed,
  };

  const names = Object.keys(env);
  const body = `
    ${hasCloudSrc}
    ${cloudPushSrc}
    ${pricesSrc}
    ${recordUsageSrc}
    ${saveAskTurnSrc}
    return { cloudPush, newId, recordUsage, saveAskTurn };
  `;
  Object.assign(env, new Function(...names, body)(...names.map(n => env[n])));
  return env;
}

// ---------- 測試 ----------

console.log('\n沒有橋接時整層靜靜地不做事（iOS 的 userscript 就是這個情況）');
{
  const env = makeEnv({ hasBridge: false });
  env.saveAskTurn('這句什麼意思？', '就是不會放棄你。', { input_tokens: 100, output_tokens: 20 });
  check('沒有推任何東西', env.pushed.length === 0, JSON.stringify(env.pushed));
  // 但本地記帳還是要照做 —— 錢已經花掉了
  env.recordUsage({ input_tokens: 100, output_tokens: 20 }, 'claude-sonnet-5', { feature: 'ask' });
  check('本地記帳不受影響（有寫進 localStorage）',
        Boolean(env.localStorage.getItem('echoloop-gloss-usage')));
}

console.log('\n一輪問答推上去的東西');
{
  const env = makeEnv();
  env.saveAskTurn('這句什麼意思？', '就是不會放棄你。', { input_tokens: 1200, output_tokens: 300 });
  const tables = env.pushed.map(p => p.table);
  check('三筆：session + 問 + 答',
        JSON.stringify(tables) === JSON.stringify(['ask_sessions', 'ask_messages', 'ask_messages']),
        JSON.stringify(tables));

  const sess = env.pushed[0].row;
  check('session 帶影片與框選範圍',
        sess.video_id === 'dQw4w9WgXcQ' && sess.ctx_text === 'never gonna give you up'
        && sess.ctx_start === 12.5 && sess.ctx_end === 15.0, JSON.stringify(sess));
  check('session 帶字幕軌與模型',
        sess.lang === 'en' && sess.model === 'claude-sonnet-5', JSON.stringify(sess));

  const [q, a] = [env.pushed[1].row, env.pushed[2].row];
  check('問句沒有 token 與花費（那是回答那一則的事）',
        q.role === 'user' && q.in_tok === undefined && q.cost_usd === undefined,
        JSON.stringify(q));
  check('回答帶 token', a.role === 'assistant' && a.in_tok === 1200 && a.out_tok === 300,
        JSON.stringify(a));
  // sonnet：1200 * $3/M + 300 * $15/M = 0.0036 + 0.0045 = 0.0081
  check('回答帶依當次模型算好的花費', a.cost_usd === 0.0081, String(a.cost_usd));
  check('兩則都掛在同一場對話上',
        q.session_id === a.session_id && q.session_id === sess.id, JSON.stringify([q, a]));
  check('每一則各有自己的 client_id（重送才去得掉重）',
        Boolean(q.client_id) && Boolean(a.client_id) && q.client_id !== a.client_id);
}

console.log('\n第二輪只推訊息，不再推一次 session');
{
  const env = makeEnv();
  env.saveAskTurn('問題一', '回答一', { input_tokens: 100, output_tokens: 10 });
  const first = env.pushed.length;
  env.saveAskTurn('問題二', '回答二', { input_tokens: 300, output_tokens: 20 });
  const second = env.pushed.slice(first);
  check('第二輪只有兩筆訊息',
        second.length === 2 && second.every(p => p.table === 'ask_messages'),
        JSON.stringify(second.map(p => p.table)));
  check('沿用同一個 sessionId',
        second[0].row.session_id === env.pushed[0].row.id);
  // 每一輪都整包重送，所以 in_tok 本來就會愈來愈大 —— 這正是「愈問愈貴」的來源
  check('第二輪的 in_tok 比第一輪大',
        second[1].row.in_tok > env.pushed[2].row.in_tok);
}

console.log('\n快取命中的那一輪，等到有人追問才補推上去');
{
  // 快取命中沒有打 API，所以當下什麼都不推（那則問答上次就進雲端了）。
  // 但追問是整包重送的 —— 使用者這次付的錢包含前面那一輪，紀錄裡少了它，
  // 追問就變成一句沒有前文的話。
  const env = makeEnv();
  env.askState.pending = [{
    question: '請解釋所選內容的意思。',
    answer: '就是不會放棄你。',
    askedAt: '2026-08-03T10:00:00.000Z',
    answeredAt: '2026-08-03T10:00:00.001Z',
  }];
  env.saveAskTurn('那 give up 是片語嗎？', '是。', { input_tokens: 900, output_tokens: 40 },
    '2026-08-03T10:05:00.000Z');

  const tables = env.pushed.map(p => p.table);
  check('五筆：session + 快取那一輪的問答 + 這一輪的問答',
        JSON.stringify(tables) === JSON.stringify(
          ['ask_sessions', 'ask_messages', 'ask_messages', 'ask_messages', 'ask_messages']),
        JSON.stringify(tables));
  check('快取那一輪排在前面',
        env.pushed[1].row.text === '請解釋所選內容的意思。'
        && env.pushed[2].row.text === '就是不會放棄你。',
        JSON.stringify(env.pushed.slice(1, 3).map(p => p.row.text)));
  check('快取那一則不記 token 與花費（它沒花錢）',
        env.pushed[2].row.in_tok === undefined && env.pushed[2].row.cost_usd === undefined,
        JSON.stringify(env.pushed[2].row));
  check('付錢的是這一輪的回答',
        env.pushed[4].row.in_tok === 900 && env.pushed[4].row.out_tok === 40,
        JSON.stringify(env.pushed[4].row));
  // session 若用追問的時間開場，它會晚於自己的第一則訊息
  check('session 從快取那一輪開始算',
        env.pushed[0].row.created_at === '2026-08-03T10:00:00.000Z',
        env.pushed[0].row.created_at);
  check('推完就清空，不會在下一輪重推一次',
        env.askState.pending.length === 0, JSON.stringify(env.askState.pending));
}

console.log('\n答不出來的那一輪也要留下來');
{
  const env = makeEnv();
  env.saveAskTurn('問題', '', { input_tokens: 100, output_tokens: 0 });
  const a = env.pushed[2].row;
  check('標記成 is_error', a.is_error === true, JSON.stringify(a));
  check('文字有預設值，不是空字串', Boolean(a.text), JSON.stringify(a.text));
}

console.log('\n沒框選內容也能問');
{
  const env = makeEnv();
  env.askState.ctx = null;
  env.saveAskTurn('這部影片在講什麼？', '講一首歌。', { input_tokens: 500, output_tokens: 50 });
  const sess = env.pushed[0].row;
  check('ctx 欄位是 null 而不是壞掉',
        sess.ctx_text === null && sess.ctx_start === null && sess.ctx_end === null,
        JSON.stringify(sess));
}

console.log('\nrecordUsage 的 feature 分類');
{
  for (const [feature, model, usage, want] of [
    ['ask', 'claude-sonnet-5', { input_tokens: 1200, output_tokens: 300 }, 0.0081],
    ['gloss', null, { input_tokens: 1000, output_tokens: 200 }, 0.002],       // haiku 預設
    ['trans', null, { input_tokens: 2000, output_tokens: 1000 }, 0.007],
  ]) {
    const env = makeEnv();
    env.recordUsage(usage, model, { feature });
    const row = env.pushed[0].row;
    check(`${feature}：feature 與金額都對`,
          env.pushed[0].table === 'usage_events' && row.feature === feature
          && Math.abs(row.cost_usd - want) < 1e-9,
          JSON.stringify(row));
    check(`${feature}：帶影片 id（才算得出哪部片花最多）`,
          row.video_id === 'dQw4w9WgXcQ', JSON.stringify(row.video_id));
  }
}

console.log();
if (failed) {
  console.log(`✗ ${failed} 項失敗`);
  process.exit(1);
}
console.log('✓ 全部通過');
