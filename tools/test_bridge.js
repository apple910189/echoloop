// 驗證 extension/bridge.js 在「擴充功能重載」之後的行為。
//
// 重載會讓分頁裡那份 bridge.js 變成孤兒 —— 它還掛在同一個 ISOLATED world 的
// window 上、還收得到 postMessage，但 chrome.runtime 已經失效。background.js
// 會重新注入一份新的，於是同一頁上可能同時有兩個 listener 在搶答；孤兒搶贏
// 的話使用者看到的還是「此環境不支援查詢」，而且看不出哪裡不對。
//
//     node tools/test_bridge.js
//
// 做法跟 test_cache.js 一樣：餵假的 window 與 chrome 把 bridge.js 真的跑起來，
// 不複製一份邏輯來測。

const fs = require('fs');

const src = fs.readFileSync(__dirname + '/../extension/bridge.js', 'utf8');

function makeWindow() {
  const listeners = [];
  const posted = [];
  const w = {
    location: { origin: 'https://www.youtube.com' },
    addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); },
    postMessage: (data) => posted.push(data),
  };
  w.__listeners = listeners;
  w.__posted = posted;
  w.__dispatch = (data) => listeners.forEach(fn => fn({ source: w, data }));
  return w;
}

// 有效的擴充功能環境
const liveChrome = (label) => ({
  runtime: {
    id: 'echoloop',
    lastError: null,
    sendMessage: (payload, cb) => cb({ ok: true, hasKey: true, from: label }),
  },
});

// 重載後失效的那一份：sendMessage 走 chrome.runtime.lastError
function deadChrome() {
  const c = {
    runtime: {
      id: undefined,
      lastError: null,
      sendMessage: (payload, cb) => {
        c.runtime.lastError = { message: 'Extension context invalidated.' };
        cb(undefined);
        c.runtime.lastError = null;
      },
    },
  };
  return c;
}

// 每次注入都給一個獨立的 chrome —— 真實情況就是這樣：孤兒閉包裡抓著的是那個
// 已經失效的 chrome，新注入的那份拿到的是有效的。
const load = (w, chrome) => new Function('window', 'chrome', src)(w, chrome);

let failed = 0;
const check = (name, cond) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}`);
  if (!cond) failed++;
};
const resFor = (w, reqId) =>
  w.__posted.filter(m => m.type === 'echoloop-gloss-res' && m.reqId === reqId);

console.log('一般載入');
{
  const w = makeWindow();
  load(w, liveChrome('gen1'));
  check('廣播 ready', w.__posted.some(m => m.type === 'echoloop-gloss-ready'));
  w.__dispatch({ type: 'echoloop-gloss-req', reqId: 'r1', payload: { type: 'getKeyState' } });
  const res = resFor(w, 'r1');
  check('回一則、且成功', res.length === 1 && res[0].payload.ok === true);
}

console.log('重載後孤兒還在，background 重新注入');
{
  const w = makeWindow();
  load(w, liveChrome('gen1'));
  w.__listeners.length = 0;      // 這兩行合起來 =
  load(w, deadChrome());         // 舊實例現在抓著的是失效的 chrome
  w.__posted.length = 0;

  load(w, liveChrome('gen3'));   // ← reinjectBridge
  check('重新注入會再廣播一次 ready（content.js 據此重新探測）',
        w.__posted.some(m => m.type === 'echoloop-gloss-ready'));

  w.__dispatch({ type: 'echoloop-gloss-req', reqId: 'r2', payload: { type: 'getKeyState' } });
  const res = resFor(w, 'r2');
  check('孤兒不搶答：只有一則回覆', res.length === 1);
  check('回覆來自新注入的那份、且成功',
        res.length === 1 && res[0].payload.ok === true && res[0].payload.from === 'gen3');
}

console.log('只剩孤兒（重新注入沒成功）');
{
  const w = makeWindow();
  load(w, deadChrome());
  w.__dispatch({ type: 'echoloop-gloss-req', reqId: 'r3', payload: { type: 'getKeyState' } });
  const res = resFor(w, 'r3');
  // 這裡刻意不沉默：孤兒是唯一一份時要如實回報 bridge 失效，使用者才知道是
  // 擴充功能重載沒接回來，而不是 bridge 根本沒載入（那是 notransport）。
  check('回報 code:bridge',
        res.length === 1 && res[0].payload.ok === false && res[0].payload.code === 'bridge');
}

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
