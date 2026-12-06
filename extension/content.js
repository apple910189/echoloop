// EchoLoop — YouTube 精聽工具 content script（MAIN world）
// 功能：速度 0.1–4.0x（防 YouTube 重設）、自訂快進/快退秒數、A-B 循環、字幕＋AI 提問工作區
(() => {
  'use strict';
  if (window.__echoloopLoaded) return;
  window.__echoloopLoaded = true;

  // 版本號單一來源：tools/build_userscript.py 會從這裡讀取並同步 manifest.json 與 userscript 頭
  const ECHOLOOP_VERSION = '0.63.2';
  const STORAGE_KEY = 'echoloop-settings';
  // 設定頁按過「刪除全部」之後，這一頁記憶體裡還留著刪除前的設定、選段與詞義。
  // 從那一刻起到重新整理為止，什麼都不寫（見 wipePageData）—— 否則下一次存設定、
  // 下一次查字，就把剛刪掉的東西又寫回本地、再排進同步佇列送回雲端。
  // 放在最上面：saveSettings 在初始化途中就可能被呼叫，宣告晚了會撞上 TDZ。
  let pageWiped = false;

  // ---------- 頁面資料存放處（設定、選段、用量） ----------
  //
  // 擴充功能裡：存在 chrome.storage.local，經 bridge.js 讀寫（見那邊的說明）。這一側
  // 留一份記憶體副本，讓讀取維持同步 —— loadSettings、readUsage 這些散在幾十個
  // 地方被呼叫，全部改成 async 的代價遠大於多維護一份副本。
  // iOS app 與 userscript：沒有擴充功能，照舊用 youtube.com 的 localStorage。
  //
  // 值的格式跟舊版 localStorage 相容：那邊存 JSON 字串，這邊 JSON.parse 之後就是
  // 同一個值（'123' → 123、'1' → 1），搬家時不必轉換。
  //
  // 放在最上面：loadSettings / saveSettings 在初始化途中就會用到。
  const IS_EXT = window.__echoloopExt === true;
  const PAGE_KEYS = ['echoloop-settings', 'echoloop-settings-at', 'echoloop-loops',
    'echoloop-gloss-usage', 'echoloop-cloud-seeded'];
  const pageStore = {
    ext: IS_EXT,
    // 還沒讀到存放處那一份之前不寫上去：寫了就是拿預設值蓋掉用戶的設定
    ready: !IS_EXT,
    mem: new Map(),
    // 鍵 → 這一頁最近寫過的值（JSON）。bridge 轉來的變動若是其中之一，就是自己寫入
    // 的回聲，不套用 —— 否則連寫兩次時，第一次的回聲晚到會把副本倒回舊值，那一瞬間
    // 記的用量、存的設定都建立在舊值上。
    //
    // 不能用「寫入還沒收到回覆」來判斷：Chrome 不保證 onChanged 比 set 的回覆先到，
    // 回聲常常在回覆之後才來（test_page_store.js 的 slowEcho 就是在重現這件事）。
    recent: new Map(),
  };
  const ECHO_WINDOW_MS = 10000;

  function rememberWrite(key, value) {
    const now = Date.now();
    const list = (pageStore.recent.get(key) || []).filter(w => now - w.at < ECHO_WINDOW_MS);
    list.push({ json: JSON.stringify(value), at: now });
    pageStore.recent.set(key, list.slice(-20));
  }

  function isOwnEcho(key, value) {
    const now = Date.now();
    const json = JSON.stringify(value);
    return (pageStore.recent.get(key) || []).some(w => now - w.at < ECHO_WINDOW_MS && w.json === json);
  }

  function storeGet(key) {
    if (pageStore.ext) return pageStore.mem.has(key) ? pageStore.mem.get(key) : null;
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? null : JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function storeSet(key, value) {
    if (pageWiped) return;
    if (!pageStore.ext) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
      return;
    }
    pageStore.mem.set(key, value);
    if (!pageStore.ready) return;
    rememberWrite(key, value);
    kvWrite(key, 1);
  }

  // 寫入失敗（擴充功能剛重載、橋接重新注入中）重送一次，送的是記憶體裡**最新**的
  // 值 —— 期間可能又改過，不能把舊的那份補寫回去。
  function kvWrite(key, retries) {
    kvRequest({ op: 'set', items: { [key]: pageStore.mem.get(key) } }).then((res) => {
      if (res && res.ok) return;
      if (retries > 0 && !pageWiped && pageStore.mem.has(key)) setTimeout(() => kvWrite(key, retries - 1), 500);
      else console.warn('[EchoLoop] 寫不進擴充功能儲存：', key, res && res.code);
    });
  }

  const kvPending = new Map();
  let kvSeq = 0;
  const KV_TIMEOUT_MS = 1500;

  function kvRequest(req, timeoutMs = KV_TIMEOUT_MS) {
    return new Promise((resolve) => {
      const reqId = `kv-${Date.now()}-${kvSeq++}`;
      const done = (res) => {
        if (!kvPending.has(reqId)) return;
        kvPending.delete(reqId);
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => done({ ok: false, code: 'notransport' }), timeoutMs);
      kvPending.set(reqId, done);
      window.postMessage({ type: 'echoloop-kv-req', reqId, ...req }, location.origin);
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'echoloop-kv-res') {
      const done = kvPending.get(msg.reqId);
      if (done) done(msg);
    } else if (msg.type === 'echoloop-gloss-ready') {
      // bridge 剛上線（兩支 content script 的順序沒有保證）：等在半路的請求就地
      // 失敗，loadPageStore 會馬上重送，不必等滿逾時
      for (const done of [...kvPending.values()]) done({ ok: false, code: 'reconnect' });
    } else if (msg.type === 'echoloop-kv-changed' && pageStore.ext && pageStore.ready && !pageWiped) {
      for (const [k, v] of Object.entries(msg.changes || {})) {
        if (!PAGE_KEYS.includes(k) || isOwnEcho(k, v)) continue;
        if (v == null) pageStore.mem.delete(k); else pageStore.mem.set(k, v);
      }
    }
  });

  // 開頁時讀一次，順便把舊版留在 localStorage 的資料搬過來（一次性）。
  //
  // 搬家的規則：
  //   - 存放處已經有的鍵以存放處為準，localStorage 那份丟掉
  //   - 存放處沒有的才從 localStorage 補，**確定寫進去之後**才從 localStorage 刪
  //   - localStorage 的資料比上一次「刪除全部」還舊的話，整份丟掉不搬 —— 用戶刪除時
  //     這個分頁沒開，那份資料就一直躺在這裡；搬進來等於把刪掉的東西救回來
  const WIPE_SEEN = 'echoloop-wipe-seen';

  function readLegacy() {
    const out = {};
    for (const k of PAGE_KEYS) {
      try {
        const raw = localStorage.getItem(k);
        if (raw != null) out[k] = JSON.parse(raw);
      } catch (e) { /* 壞掉的就不搬 */ }
    }
    return out;
  }

  function dropLegacy(keys) {
    for (const k of keys) {
      try { localStorage.removeItem(k); } catch (e) { /* ignore */ }
    }
  }

  async function loadPageStore() {
    if (!pageStore.ext || pageStore.ready) return pageStore.ready;
    let res = null;
    for (let i = 0; i < 4 && !(res && res.ok); i++) res = await kvRequest({ op: 'get' });
    if (!res || !res.ok) {
      // 橋接不在（擴充功能剛重載、還沒重新注入）。這一頁用預設值、什麼都不寫，
      // 重新整理就好 —— 比寫到 localStorage 去、下次開頁才發現設定分兩邊好。
      console.warn('[EchoLoop] 讀不到擴充功能儲存，這一頁的設定不會被記住：', res && res.code);
      return false;
    }
    const values = res.values || {};
    let legacy = readLegacy();
    let seen = 0;
    try { seen = Number(localStorage.getItem(WIPE_SEEN)) || 0; } catch (e) { /* 當 0 */ }
    const epoch = Number(res.wipeEpoch) || 0;
    if (epoch > seen) {
      dropLegacy(Object.keys(legacy));
      legacy = {};
      try { localStorage.setItem(WIPE_SEEN, String(epoch)); } catch (e) { /* ignore */ }
    }
    const adopt = {};
    for (const [k, v] of Object.entries(legacy)) if (!(k in values)) adopt[k] = v;
    for (const k of PAGE_KEYS) if (k in values) pageStore.mem.set(k, values[k]);
    for (const [k, v] of Object.entries(adopt)) pageStore.mem.set(k, v);
    pageStore.ready = true;

    const stale = Object.keys(legacy).filter(k => !(k in adopt));
    dropLegacy(stale);
    if (Object.keys(adopt).length) {
      const w = await kvRequest({ op: 'set', items: adopt }, 8000);
      if (w && w.ok) {
        dropLegacy(Object.keys(adopt));
        console.info('[EchoLoop] 已把設定／選段／用量從 YouTube 的 localStorage 搬進擴充功能儲存');
      }
      // 沒寫成功就留著 localStorage 那份，下次開頁再搬一次
    }
    return true;
  }
  const SPEED_MIN = 0.1;
  const SPEED_MAX = 4.0;
  const SPEED_STEP = 0.05; // 按鈕、S/D、Shift+↑/↓ 每階的速度差
  const SEEK_MIN = 0.5;
  const SEEK_MAX = 30;
  const SEEK_STEP = 0.5;  // 跳轉秒數的最小間隔：0.5, 1, 1.5, 2, …
  // m.youtube.com（手機版頁面，經 userscript 注入）：player root 同樣是 #movie_player、
  // 同一支 player JS，但控制列 DOM、導航事件與操作方式（觸控）不同
  const IS_MOBILE_YT = location.hostname === 'm.youtube.com';
  // 手機版 dock 的分割比例上下限：另一邊至少留兩成。拖到底等於把它關掉，
  // 但關掉有專門的按鈕，拖曳不該偷偷做這件事。
  // 上下限是「另一邊至少留四分之一」。拖到只剩一點點的時候，那一格小到連捲動都沒
  // 意義，而要拖回來又得先按到那條已經被擠到邊上的線 —— 實際上就變成單向操作。
  const SPLIT_MIN = 0.25;
  const SPLIT_MAX = 0.75;
  const DOCK_MIN_H = 200;    // 影片再高（橫置）dock 也留這麼多，否則等於沒得用
  const DOCK_MAX_VH = 0.8;   // 量不到影片時的保險：dock 不吃掉整片畫面
  // AI 提問相對於字幕的位置，依點擊「位置」鈕的輪替順序排
  const ASK_SIDES = ['bottom', 'right', 'top', 'left'];
  const ASK_SIDE_LABEL = { bottom: '下', right: '右', top: '上', left: '左' };
  const ASK_SIDE_ARROW = { bottom: '↓', right: '→', top: '↑', left: '←' };
  // 左右並排又貼齊右側時工作區至少要這麼寬，不然兩邊各分到不到 200px
  const STACK_SIDE_MIN_W = 600;
  // 換位置時重算容器用：中間那條線的厚度（12px + 上下或左右各 1px 邊框）、
  // 浮動容器的邊框，以及提問那塊最少要有多大（與 content.css 同步）
  const ASK_SPLIT_PX = 14;
  const STACK_BORDER_PX = 1;
  const ASK_MIN_PX = 200;
  // 底色最透只到這裡：再低文字就直接疊在影片畫面上，亮的場景會完全讀不到
  const ALPHA_MIN = 0.2;
  // 字幕與 AI 提問內文的字級（桌面版，px）。13 是原本寫死在 CSS 裡的大小
  const TEXT_SIZE_DEFAULT = 13;
  const TEXT_SIZE_MIN = 11;
  const TEXT_SIZE_MAX = 28;

  const state = {
    enabled: true,        // false = 全部功能停用，回到 YouTube 原生行為
    speed: 1.0,
    seekSec: 5,
    loopA: null,          // A-B 循環的 A 點（秒）
    loopB: null,          // A-B 循環的 B 點（秒）
    segLoops: [],         // 這部影片存下來的選段循環 [{id, start, end, text}]
    activeSegId: null,    // 正在循環的選段 id
    pick: null,           // 挑字進行中：null | {mode:'seg'|'ask', from: null | {ci, pos, word}}
    askModel: 'claude-sonnet-5',   // 提問用的模型（詞義／翻譯不受影響，永遠是 haiku）
    cues: [],             // [{start, end, text}]
    tracks: [],           // caption tracks（來自 player response）
    trackIndex: -1,
    // 字幕與 AI 提問是同一個工作區的上下兩半（見 buildWorkspace），一起開一起關
    workOpen: false,
    followPaused: false,  // 使用者自己捲了字幕，暫停跟隨播放捲動（不存，見 pauseFollow）
    splitRatio: 0.5,      // 工作區裡字幕分到的高度（左右排時是寬度）比例，其餘給提問
    askOpen: true,        // 工作區裡的 AI 提問那半是否開著（關掉後字幕佔滿整塊）
    askSide: 'bottom',    // AI 提問在字幕的哪一側：bottom / top / left / right（桌面版）
    askDetached: false,   // AI 提問從工作區分離成獨立浮動視窗（桌面版）
    aiMode: false,        // AI 互動模式：一直處在圈字狀態，圈完就直接問（不存，見 setAiMode）
    askPos: null,         // 分離後提問視窗的 {left, top, width, height}
    subCompact: false,    // 精簡模式：字幕那半只留字幕列表，標題列與工具列收掉（桌面版）
    loopOpen: false,      // 主面板「循環」那組（選段／A／B／清除）展開與否（桌面版）
    layouts: [null, null],// 記住的兩組版面（見 snapshotLayout），各帶存下時是否全螢幕
    uiAlpha: 1,           // 面板與工作區底色的不透明度（桌面版），調低可以透出後面的影片
    textSize: 13,         // 字幕內文的字級（桌面版，px；名字沿用 v0.52 兩邊共用時的）
    askTextSize: 13,      // AI 提問內文的字級（桌面版，px）
    mobileMore: false,    // 手機版面板的進階區（詞義／詞庫）是否展開
    panelHidden: false,   // 工具列圖示的整體隱藏（連 EL 圓鈕一起收掉）
    panelCollapsed: false,// 標題列眼睛鈕的收合：面板縮成一顆 EL 圓鈕
    hoverToggle: true,    // 游標碰到眼睛鈕／EL 圓鈕就開合（桌面版，⚙ 裡可關）
    dblToggle: true,      // 點兩下網頁空白處開合（桌面版，⚙ 裡可關；見 isBlankSpot）
    glossPos: 'left',     // 詞義方塊的位置：'left' 字幕區左側與該字對齊、'above' 該字正上方（⚙ 裡切換）
    clickCollapsed: false,// 是「點」眼睛鈕收起來的：只認點 EL 圓鈕展開，碰到與點兩下都不開
    panelPos: null,       // {left, top}，null 表示用預設右下角
    panelSize: null,      // 拉過角之後的 {width, height}，null 表示內容撐開的自動大小
    miniPos: null,        // EL 圓鈕的位置（收合當下眼睛鈕所在的位置）
    stackPos: null,       // 工作區被拖離右側後的 {left, top, width, height}
    stackWidth: null,     // 貼齊右側時的寬度（左緣把手調的）
    rafId: null,
    activeCueIndex: -1,
    glossEnabled: true,   // 本地常用字表不需要 API key，所以預設開啟
    glossDailyCap: 200,   // 每日 API 呼叫上限（一部影片通常 1 次）
  };

  // ---------- 設定存取 ----------

  function loadSettings() {
    try {
      const s = storeGet(STORAGE_KEY);
      if (!s || typeof s !== 'object') return;
      if (typeof s.enabled === 'boolean') state.enabled = s.enabled;
      if (typeof s.speed === 'number') state.speed = clamp(s.speed, SPEED_MIN, SPEED_MAX);
      if (typeof s.seekSec === 'number') state.seekSec = normalizeSeekSec(s.seekSec);
      // workOpen 之前是分開的 sidebarOpen / askOpen（0.37 以前）。兩個視窗合併成
      // 一個工作區之後只剩一個開關，舊設定裡任一個開著就當作工作區開著。
      if (typeof s.workOpen === 'boolean') state.workOpen = s.workOpen;
      else if (typeof s.sidebarOpen === 'boolean' || typeof s.askOpen === 'boolean') {
        state.workOpen = Boolean(s.sidebarOpen || s.askOpen);
      }
      const split = typeof s.splitRatio === 'number' ? s.splitRatio : s.mobileSplit;
      if (typeof split === 'number') state.splitRatio = clamp(split, SPLIT_MIN, SPLIT_MAX);
      if (typeof s.mobileMore === 'boolean') state.mobileMore = s.mobileMore;
      if (typeof s.askOpen === 'boolean') state.askOpen = s.askOpen;
      if (ASK_SIDES.includes(s.askSide)) state.askSide = s.askSide;
      if (typeof s.askDetached === 'boolean') state.askDetached = s.askDetached;
      state.askPos = isBox(s.askPos) ? s.askPos : null;
      if (typeof s.subCompact === 'boolean') state.subCompact = s.subCompact;
      if (typeof s.loopOpen === 'boolean') state.loopOpen = s.loopOpen;
      if (Array.isArray(s.layouts)) state.layouts = normalizeLayouts(s.layouts);
      if (typeof s.uiAlpha === 'number') state.uiAlpha = clamp(s.uiAlpha, ALPHA_MIN, 1);
      if (typeof s.textSize === 'number') state.textSize = clamp(Math.round(s.textSize), TEXT_SIZE_MIN, TEXT_SIZE_MAX);
      // v0.52–0.53 字幕與提問共用 textSize；分開之後提問先沿用那個值，看起來不會突然變
      const askSize = typeof s.askTextSize === 'number' ? s.askTextSize : s.textSize;
      if (typeof askSize === 'number') state.askTextSize = clamp(Math.round(askSize), TEXT_SIZE_MIN, TEXT_SIZE_MAX);
      if (typeof s.panelHidden === 'boolean') state.panelHidden = s.panelHidden;
      if (typeof s.panelCollapsed === 'boolean') state.panelCollapsed = s.panelCollapsed;
      if (typeof s.hoverToggle === 'boolean') state.hoverToggle = s.hoverToggle;
      if (typeof s.dblToggle === 'boolean') state.dblToggle = s.dblToggle;
      if (s.glossPos === 'left' || s.glossPos === 'above') state.glossPos = s.glossPos;
      if (typeof s.clickCollapsed === 'boolean') state.clickCollapsed = s.clickCollapsed;
      if (typeof s.glossEnabled === 'boolean') state.glossEnabled = s.glossEnabled;
      if (typeof s.glossDailyCap === 'number') state.glossDailyCap = clamp(s.glossDailyCap, 0, 10000);
      // 白名單過濾：舊設定可能存著已經下架的模型名，那會讓每次提問都 404
      if (ASK_MODELS.some(m => m.id === s.askModel)) state.askModel = s.askModel;
      if (isPoint(s.panelPos)) state.panelPos = s.panelPos;
      if (isSize(s.panelSize)) state.panelSize = s.panelSize;
      if (isPoint(s.miniPos)) state.miniPos = s.miniPos;
      if (isPoint(s.stackPos)) state.stackPos = s.stackPos;
      else if (isPoint(s.sidebarPos)) state.stackPos = s.sidebarPos;   // 0.37 以前的名字
      const w = typeof s.stackWidth === 'number' ? s.stackWidth : s.sidebarWidth;
      if (typeof w === 'number') state.stackWidth = w;
    } catch (e) { /* 設定壞掉就用預設值 */ }
  }

  function saveSettings() {
    if (pageWiped) return;
    recordLayout();   // 版面隨時記：每次存設定都把當下的擺法寫進目前模式那一組
    try {
      storeSet(STORAGE_KEY, {
        enabled: state.enabled,
        speed: state.speed,
        seekSec: state.seekSec,
        workOpen: state.workOpen,
        splitRatio: state.splitRatio,
        mobileMore: state.mobileMore,
        askOpen: state.askOpen,
        askSide: state.askSide,
        askDetached: state.askDetached,
        askPos: state.askPos,
        subCompact: state.subCompact,
        loopOpen: state.loopOpen,
        layouts: state.layouts,
        uiAlpha: state.uiAlpha,
        textSize: state.textSize,
        askTextSize: state.askTextSize,
        panelHidden: state.panelHidden,
        panelCollapsed: state.panelCollapsed,
        hoverToggle: state.hoverToggle,
        dblToggle: state.dblToggle,
        glossPos: state.glossPos,
        clickCollapsed: state.clickCollapsed,
        panelPos: state.panelPos,
        panelSize: state.panelSize,
        miniPos: state.miniPos,
        stackPos: state.stackPos,
        stackWidth: state.stackWidth,
        glossEnabled: state.glossEnabled,
        glossDailyCap: state.glossDailyCap,
        askModel: state.askModel,
      });
      // 這台機器上這份設定最後改動的時間。雲端那份帶 updated_at，
      // 兩邊比大小決定誰贏 —— 少了這一行就沒有東西可以比，回填會無條件蓋掉本地。
      storeSet(STORAGE_KEY + '-at', Date.now());
    } catch (e) { /* ignore */ }
    queueSettingsPush();
  }

  // 設定會連續變動（拖曳面板時每放開一次就存一次），每次都推等於灌爆佇列。
  // 併成一筆延後送 —— 佇列本來就用同一個 id 去重，只留最後的狀態。
  let settingsPushTimer = null;
  function queueSettingsPush() {
    clearTimeout(settingsPushTimer);
    settingsPushTimer = setTimeout(() => {
      const data = storeGet(STORAGE_KEY);
      if (!data) return;
      cloudPush([{
        id: 'settings',
        table: 'settings',
        row: { data, updated_at: new Date().toISOString() },
      }]);
    }, 1500);
  }

  // 存起來的座標可能是舊版留下的殘缺物件，缺 left/top 就當沒設定
  function isPoint(p) {
    return Boolean(p) && typeof p.left === 'number' && typeof p.top === 'number';
  }

  // 尺寸同理，而且 0 要當成沒設定 —— 元素隱藏時量到的就是 0，
  // 存進來的話下次開頁面板會是一條看不見的線
  function isSize(s) {
    return Boolean(s) && typeof s.width === 'number' && typeof s.height === 'number'
      && s.width > 0 && s.height > 0;
  }

  // 位置加尺寸都要有，缺一個就當沒設定（分離的提問視窗靠這四個值擺回去）
  function isBox(b) {
    return isPoint(b) && isSize(b);
  }

  // 記住的版面：至少要有存下時的視埠大小，其餘欄位套用時一個一個檢查
  function isLayout(l) {
    return Boolean(l) && typeof l === 'object' && isSize(l.view);
  }

  // 版面固定兩格：[0] 一般視窗、[1] 全螢幕（v0.53.0 起）。v0.50–0.52 是「1／2 兩格
  // 任意存，各自帶 fs 旗標」，舊資料依旗標歸位，同一種有兩組時留最近存的那組。
  function normalizeLayouts(arr) {
    const out = [null, null];
    for (const l of arr) {
      if (!isLayout(l)) continue;
      const i = l.fs ? 1 : 0;
      if (!out[i] || (l.savedAt || 0) > (out[i].savedAt || 0)) out[i] = l;
    }
    return out;
  }

  // ---------- 小工具 ----------

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function getVideo() {
    return document.querySelector('#movie_player video, video.html5-main-video');
  }

  function getPlayerResponse() {
    const player = document.getElementById('movie_player');
    if (player && typeof player.getPlayerResponse === 'function') {
      const pr = player.getPlayerResponse();
      if (pr) return pr;
    }
    return window.ytInitialPlayerResponse || null;
  }

  function isWatchPage() {
    return location.pathname === '/watch';
  }

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  // 「眼睛加斜線」圖示（同密碼欄位的顯示/隱藏），用 SVG 而不是 emoji：
  // emoji 在不同系統長得不一樣，而且沒辦法跟著按鈕的文字顏色走
  const EYE_OFF_PATH = 'M17.94 17.94A10.1 10.1 0 0 1 12 20C5 20 1 12 1 12a18.5 18.5 0 0 1 5.06-5.94'
    + 'M9.9 4.24A9.1 9.1 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19'
    + 'm-6.72-1.07a3 3 0 1 1-4.24-4.24';

  function eyeOffIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'el-icon');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', EYE_OFF_PATH);
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', '1'); line.setAttribute('y1', '1');
    line.setAttribute('x2', '23'); line.setAttribute('y2', '23');
    svg.append(path, line);
    return svg;
  }

  // ---------- 提示訊息（toast） ----------

  let toastNode = null;
  let toastTimer = null;
  function toast(msg) {
    if (!toastNode) {
      toastNode = el('div', 'el-toast');
      uiRoot().appendChild(toastNode);
    }
    toastNode.textContent = msg;
    toastNode.classList.add('el-toast-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastNode.classList.remove('el-toast-show'), 900);
  }

  // ---------- 複製到剪貼簿 ----------
  //
  // 走 navigator.clipboard，失敗才落到 execCommand。後者已經標為 deprecated，
  // 但前者在頁面沒有焦點、或使用者腳本被塞進非安全情境時會直接 reject ——
  // 那時候唯一還能用的就是它，所以兩條路都留著。
  async function copyText(text, msg) {
    const value = (text || '').trim();
    if (!value) return false;
    const ok = await writeClipboard(value);
    toast(ok ? msg : '複製失敗');
    return ok;
  }

  async function writeClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      // 落到下面的備援
    }
    try {
      const ta = el('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0';
      uiRoot().appendChild(ta);   // 全螢幕時 body 底下的節點拿不到焦點，select 會落空
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (err) {
      return false;
    }
  }

  // ---------- 確認對話框 ----------
  //
  // 不用原生 confirm()：它會凍住整個頁面（含播放中的影片），而且只吃一串純文字 ——
  // 沒辦法把「刪的是哪一部影片」「會重新收費」排成一眼看得完的樣子，而那正是這個
  // 對話框存在的唯一理由。回傳 Promise<boolean>，取消與按 Esc 一樣是 false。
  //
  // rows：[標籤, 值] 的清單，用來把「到底要刪什麼」攤開來給使用者對照。
  let openModals = 0;

  function modalOpen() {
    return openModals > 0;
  }

  function confirmDialog({ title, rows, warn, confirmText, cancelText }) {
    return new Promise((resolve) => {
      const prevFocus = document.activeElement;
      const mask = el('div', 'el-modal-mask');
      const box = el('div', 'el-modal');
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      const titleNode = el('div', 'el-modal-title', title);
      titleNode.id = 'el-modal-title';
      box.setAttribute('aria-labelledby', titleNode.id);
      box.append(titleNode);

      if (rows && rows.length) {
        const table = el('div', 'el-modal-rows');
        for (const [label, value] of rows) {
          table.append(el('span', 'el-modal-key', label), el('span', 'el-modal-val', String(value)));
        }
        box.append(table);
      }
      if (warn) box.append(el('div', 'el-modal-warn', warn));

      const actions = el('div', 'el-modal-actions');
      const cancelBtn = el('button', 'el-btn', cancelText || '取消');
      const okBtn = el('button', 'el-btn el-btn-danger', confirmText || '確定');
      actions.append(cancelBtn, okBtn);
      box.append(actions);
      mask.append(box);

      let done = false;
      const close = (result) => {
        if (done) return;
        done = true;
        openModals--;
        window.removeEventListener('keydown', onKey, true);
        mask.remove();
        if (prevFocus && prevFocus.focus) prevFocus.focus();
        resolve(result);
      };
      // 註冊在 window 的 capture 階段（與 onKeyDown 同一個位置，理由見那裡的註解），
      // 把 YouTube 的單鍵快捷鍵（k / j / l / 空白…）擋在對話框外。EchoLoop 自己的
      // onKeyDown 註冊得更早、同節點依序觸發，擋不到 —— 那邊靠 modalOpen() 讓路。
      // stopPropagation 不影響按鈕本身的預設行為，Enter / 空白照樣按得下去。
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); return; }
        if (e.key === 'Tab') {
          // 只有兩顆按鈕，焦點在它們之間繞就夠了
          e.preventDefault();
          (document.activeElement === okBtn ? cancelBtn : okBtn).focus();
          return;
        }
        e.stopPropagation();
      };

      cancelBtn.addEventListener('click', () => close(false));
      okBtn.addEventListener('click', () => close(true));
      // 點遮罩＝取消。點在對話框本身不算，否則拖曳選字放開時會誤關
      mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(false); });
      window.addEventListener('keydown', onKey, true);

      openModals++;
      uiRoot().appendChild(mask);
      // 焦點預設落在「取消」：這是不可逆又會花錢的操作，
      // 順手一個 Enter 不該把東西刪掉
      cancelBtn.focus();
    });
  }

  // ---------- 播放速度（含防 YouTube 重設） ----------

  const wiredVideos = new WeakSet();

  function wireVideo(video) {
    if (!video || wiredVideos.has(video)) return;
    wiredVideos.add(video);

    // YouTube 會不定期重設 playbackRate；只要偵測到與目標值不同就覆寫回來。
    // 注意：這也會覆蓋 YouTube 原生速度選單，速度請一律透過 EchoLoop 控制。
    video.addEventListener('ratechange', () => {
      if (!state.enabled) return;
      if (Math.abs(video.playbackRate - state.speed) > 0.001) {
        video.playbackRate = state.speed;
      }
    });
    video.addEventListener('loadedmetadata', () => {
      if (!state.enabled) return;
      video.playbackRate = state.speed;
      updateMarkers();
    });
    video.addEventListener('timeupdate', onTimeUpdate);
    video.playbackRate = state.speed;
  }

  function setSpeed(v, silent) {
    state.speed = Math.round(clamp(v, SPEED_MIN, SPEED_MAX) * 100) / 100;
    const video = getVideo();
    if (video) video.playbackRate = state.speed;
    saveSettings();
    updatePanel();
    if (!silent) toast(`速度 ${state.speed.toFixed(2)}x`);
  }

  // ---------- 快進 / 快退 ----------

  function seekBy(delta) {
    const video = getVideo();
    if (!video) return;
    const dur = Number.isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = clamp(video.currentTime + delta, 0, dur);
    toast(`${delta > 0 ? '快進' : '快退'} ${fmtSeekSec(Math.abs(delta))}s`);
  }

  // 對齊到 SEEK_STEP 的格線（0.5, 1, 1.5, …）並夾在合法範圍內
  function normalizeSeekSec(v) {
    if (!Number.isFinite(v)) return SEEK_MIN;
    return clamp(Math.round(v / SEEK_STEP) * SEEK_STEP, SEEK_MIN, SEEK_MAX);
  }

  function fmtSeekSec(v) {
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  }

  function setSeekSec(v, silent = false) {
    state.seekSec = normalizeSeekSec(v);
    saveSettings();
    updatePanel();
    if (!silent) toast(`跳轉 ${fmtSeekSec(state.seekSec)}s`);
  }

  function adjustSeekSec(delta) {
    setSeekSec(state.seekSec + delta);
  }

  // ---------- 循環（A-B 與選段共用檢查邏輯） ----------

  function activeLoop() {
    const seg = activeSeg();
    if (seg) return seg;
    if (state.loopA != null && state.loopB != null && state.loopB > state.loopA) {
      return { start: state.loopA, end: state.loopB };
    }
    return null;
  }

  function loopTick() {
    state.rafId = null;
    const loop = activeLoop();
    if (!loop) return;
    const video = getVideo();
    if (video && video.currentTime >= loop.end) {
      video.currentTime = loop.start;
      if (video.paused) video.play();
    }
    state.rafId = requestAnimationFrame(loopTick);
  }

  function ensureLoopTicker() {
    if (activeLoop()) {
      if (state.rafId == null) state.rafId = requestAnimationFrame(loopTick);
    } else if (state.rafId != null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
  }

  function setLoopA() {
    const video = getVideo();
    if (!video) return;
    state.activeSegId = null;
    state.loopA = video.currentTime;
    if (state.loopB != null && state.loopB <= state.loopA) state.loopB = null;
    afterLoopChange(`A 點 ${fmtTime(state.loopA)}`);
  }

  function setLoopB() {
    const video = getVideo();
    if (!video) return;
    state.activeSegId = null;
    state.loopB = video.currentTime;
    if (state.loopA == null || state.loopA >= state.loopB) {
      state.loopA = 0;
    }
    // 設好 B 點後立刻跳回 A 開始循環
    video.currentTime = state.loopA;
    afterLoopChange(`循環 ${fmtTime(state.loopA)} – ${fmtTime(state.loopB)}`);
  }

  // 只停掉正在跑的循環，不動已存的選段清單 —— 那是使用者攢下來的東西，
  // 按「清除」是要影片別再跳回去，不是要把片段全丟掉
  function clearLoop(silent) {
    state.loopA = null;
    state.loopB = null;
    state.activeSegId = null;
    afterLoopChange(silent ? null : '清除循環');
  }

  function afterLoopChange(msg) {
    ensureLoopTicker();
    updateMarkers();
    updatePanel();
    renderSegList();
    if (msg) toast(msg);
  }

  // ---------- 選段循環：在字幕上點兩個單字圈出一段 ----------
  //
  // A/B 循環要靠聽力抓時間點，抓到的邊界幾乎都會切在字中間；精聽時真正想圈的
  // 其實是「這幾個字」。字幕已經有每一句的起訖時間，句子內用字元位置線性內插
  // （與 splitCueAtSentences 同一套假設：同一句內語速固定，誤差零點幾秒）就能
  // 把單字換算成時間，邊界因此落在使用者眼睛看到的位置上。
  //
  // 存起來的片段綁 videoId 而不是字幕軌 —— 它記的是時間，換軌照樣有效。

  const SEG_KEY = 'echoloop-loops';
  const SEG_MAX_VIDEOS = 40;
  const SEG_PAD = 0.15;   // 兩端各留一點餘裕，免得循環吃掉頭尾的音

  let segSeq = 0;

  function readAllSegs() {
    const all = storeGet(SEG_KEY);
    return all && typeof all === 'object' ? { ...all } : {};
  }

  function loadSegLoops() {
    const vid = getVideoId();
    const rec = vid ? readAllSegs()[vid] : null;
    state.segLoops = Array.isArray(rec?.loops) ? rec.loops : [];
    state.activeSegId = null;
  }

  function saveSegLoops() {
    if (pageWiped) return;
    const vid = getVideoId();
    if (!vid) return;
    try {
      const all = readAllSegs();
      if (state.segLoops.length) all[vid] = { ts: Date.now(), loops: state.segLoops };
      else delete all[vid];
      // 只留最近看過的幾部，免得這筆記錄無限長大
      const keys = Object.keys(all).sort((a, b) => (all[b].ts || 0) - (all[a].ts || 0));
      const trimmed = {};
      for (const k of keys.slice(0, SEG_MAX_VIDEOS)) trimmed[k] = all[k];
      storeSet(SEG_KEY, trimmed);
    } catch (e) { /* ignore */ }

    // 只推這部影片的。刪掉的那些不會從雲端消失 —— 回填時只補「本地完全沒有
    // 這部影片」的情況，所以刪掉的不會在這台機器上復活；換一台新機器則會
    // 拿到刪除前的版本。要真正處理刪除得做墓碑機制，那個複雜度換不到什麼。
    cloudPush(state.segLoops.map(s => ({
      id: `lp:${vid}:${s.id}`,
      table: 'loops',
      row: {
        video_id: vid,
        client_id: String(s.id),
        start_s: s.start,
        end_s: s.end,
        text: s.text || null,
        created_at: new Date().toISOString(),
      },
    })));
  }

  // 開頁時把雲端拉下來的設定與選段合併進來。合併規則寫在這一側（而不是
  // service worker）是歷史原因：這兩樣以前住在 youtube.com 的 localStorage。
  //
  // 設定用 updated_at 後寫贏（設定沒有合併的語意，兩台機器不同就是要挑一個）；
  // 選段只補「本地完全沒有這部影片」的情況，理由同 saveSegLoops 的說明。
  // 接上同步**之前**就存在的選段與設定，同樣不會自己上去 —— 它們只在「有變動」
  // 時才推。所以第一次跑到這裡時整份推一次，之後靠旗標跳過。
  const SEEDED_KEY = 'echoloop-cloud-seeded';

  function seedLocalToCloud() {
    if (!hasCloud()) return;
    if (storeGet(SEEDED_KEY)) return;

    const items = [];
    const all = readAllSegs();
    for (const [vid, rec] of Object.entries(all)) {
      for (const s of (rec.loops || [])) {
        items.push({
          id: `lp:${vid}:${s.id}`,
          table: 'loops',
          row: {
            video_id: vid, client_id: String(s.id),
            start_s: s.start, end_s: s.end, text: s.text || null,
            created_at: new Date(rec.ts || Date.now()).toISOString(),
          },
        });
      }
    }
    const data = storeGet(STORAGE_KEY);
    if (data) {
      items.push({ id: 'settings', table: 'settings',
                   row: { data, updated_at: new Date().toISOString() } });
    }
    if (items.length) cloudPush(items);
    storeSet(SEEDED_KEY, 1);
  }

  async function pullLocalState() {
    if (!hasCloud()) return;
    seedLocalToCloud();
    const res = await callBridge({ type: 'pulledState' }, CLOUD_TIMEOUT_MS);
    const pulled = res && res.ok && res.state;
    if (!pulled) return;

    if (pulled.settings && pulled.settings.data) {
      const mine = Number(storeGet(STORAGE_KEY + '-at')) || 0;
      const theirs = Date.parse(pulled.settings.updated_at || '') || 0;
      if (theirs > mine) {
        storeSet(STORAGE_KEY, pulled.settings.data);
        storeSet(STORAGE_KEY + '-at', theirs);
        loadSettings();
      }
    }

    if (Array.isArray(pulled.loops) && pulled.loops.length) {
      const all = readAllSegs();
      let added = 0;
      const byVideo = new Map();
      for (const r of pulled.loops) {
        if (!byVideo.has(r.video_id)) byVideo.set(r.video_id, []);
        byVideo.get(r.video_id).push({
          id: r.client_id, start: r.start_s, end: r.end_s, text: r.text || '',
        });
      }
      for (const [vid, loops] of byVideo) {
        if (all[vid] && Array.isArray(all[vid].loops) && all[vid].loops.length) continue;
        all[vid] = { ts: Date.now(), loops };
        added += loops.length;
      }
      if (added) {
        storeSet(SEG_KEY, all);
        loadSegLoops();
      }
    }
  }

  function activeSeg() {
    return state.segLoops.find(s => s.id === state.activeSegId) || null;
  }

  // pos 是字元位置（0 = 句首，cue.text.length = 句尾）
  function wordTime(ci, pos, pad) {
    const cue = state.cues[ci];
    if (!cue) return null;
    const len = cue.text.length || 1;
    return cue.start + (cue.end - cue.start) * (clamp(pos, 0, len) / len) + pad;
  }

  // 挑字模式有兩個用途：圈出循環片段（mode 'seg'）與圈出要拿去問 AI 的內容
  // （mode 'ask'）。點兩個字的操作、時間換算、跨句與倒著點的處理完全一樣，
  // 只有選完之後拿它去做什麼不同，所以共用同一套狀態。
  function startPick(mode = 'seg') {
    // AI 互動模式下本來就一直在圈字：再按「選取」或 H 不是取消，是「起點重來」
    if (mode === 'ask' && state.aiMode && state.pick && state.pick.mode === 'ask') {
      state.pick.from = null;
      updatePickUI();
      return;
    }
    if (state.pick) {
      const same = state.pick.mode === mode;
      cancelPick(same ? (mode === 'ask' ? '取消選取' : '取消選段') : null);
      if (same) return;
    }
    state.pick = { mode, from: null };
    if (!state.workOpen) toggleWorkspace(true);
    updatePickUI();
    const what = mode === 'ask' ? '選取' : '選段';
    toast(state.cues.length ? `${what}：點起點的單字` : `${what}：字幕載入後點起點的單字`);
  }

  function cancelPick(msg) {
    state.pick = null;
    if (msg) toast(msg);
    // AI 互動模式裡取消的若是選段，回到圈字狀態；模式本身只由 setAiMode 結束
    rearmAiPick();
    updatePickUI();
  }

  // ---------- AI 互動模式 ----------
  //
  // 取代 v0.53 的「直接問」勾選框。那個勾只改「圈完之後會發生什麼」，每問一題還是得
  // 先按「選取字幕」—— 連問三個片語就是按三次。互動模式是一個「狀態」：進去之後
  // 字幕一直處在可圈字的樣子，圈完兩個字就送出解釋，送完立刻又可以圈下一段。
  //
  // 因為它改變了點字幕的意思（點字不再複製、不跳播、不出詞義），整個工作區要換一套
  // 樣子讓人一眼看出「現在在另一種模式」，見 content.css 的 .el-ai-mode。
  //
  // 不存進設定也不進版面：重開頁面時直接落在「點字幕會送 API」的狀態太出乎意料。
  function setAiMode(on) {
    on = Boolean(on);
    if (on === state.aiMode) return;
    state.aiMode = on;
    if (on) {
      if (!state.askOpen) setAskOpen(true);
      if (!state.workOpen) toggleWorkspace(true);
      if (state.pick && state.pick.mode !== 'ask') state.pick = null;
      rearmAiPick();
      toast('AI 互動模式：在字幕上點起點和終點兩個字，圈完就直接問（Esc 離開）');
    } else {
      if (state.pick && state.pick.mode === 'ask') state.pick = null;
      toast('已離開 AI 互動模式');
    }
    applyAiModeUI();
    updatePickUI();
    renderAsk();
  }

  function rearmAiPick() {
    if (state.aiMode && !state.pick) state.pick = { mode: 'ask', from: null };
  }

  function applyAiModeUI() {
    const on = state.aiMode;
    for (const id of ['el-stack', 'el-dock', 'el-sidebar', 'el-ask', 'el-mini']) {
      const node = document.getElementById(id);
      if (node) node.classList.toggle('el-ai-mode', on);
    }
    const title = document.querySelector('#el-ask .el-ask-title');
    if (title) title.textContent = on ? '✦ AI 互動中' : 'AI 提問';
    const btn = document.getElementById('el-ai-mode-btn');
    if (btn) {
      btn.classList.toggle('el-btn-on', on);
      btn.textContent = on ? '離開互動' : '✦ AI 互動';
    }
  }

  function pickWord(ci, pos, word) {
    if (!state.pick) return;
    const mode = state.pick.mode;
    if (!state.pick.from) {
      state.pick.from = { ci, pos, word };
      updatePickUI();
      return;
    }
    // 倒著點（先點後面的字）也要成立 —— 使用者不該為了順序重來一次
    let a = state.pick.from;
    let b = { ci, pos, word };
    if (b.ci < a.ci || (b.ci === a.ci && b.pos < a.pos)) { const t = a; a = b; b = t; }

    const start = wordTime(a.ci, a.pos, -SEG_PAD);
    const end = wordTime(b.ci, b.pos + b.word.length, SEG_PAD);
    if (start == null || end == null || !(end > start)) {
      cancelPick(mode === 'ask' ? '選取失敗：這兩個字算不出範圍' : '選段失敗：這兩個字算不出片段');
      return;
    }

    if (mode === 'ask') {
      state.pick = null;
      // AI 互動模式：送完立刻回到圈字狀態，下一段直接圈
      rearmAiPick();
      updatePickUI();
      // 上一題還在等回覆時不換內容也不送 —— 理由同 askCue（setAskContext 會
      // 清掉 busy，連送兩次、兩次都付錢，先到的答案還會被丟掉）
      if (state.aiMode && askState.busy) { toast('EchoLoop：上一個問題還在等回覆'); return; }
      setAskContext({ text: rangeText(a, b), start, end, ci: a.ci, cj: b.ci });
      if (state.aiMode) sendAsk(ASK_EXPLAIN);
      return;
    }

    const seg = { id: `s${Date.now().toString(36)}${segSeq++}`, start, end, text: rangeText(a, b) };
    state.segLoops.push(seg);
    state.segLoops.sort((x, y) => x.start - y.start);
    saveSegLoops();
    state.pick = null;
    rearmAiPick();
    updatePickUI();
    activateSeg(seg.id);
    toast(`已存選段 ${fmtTime(start)}–${fmtTime(end)}`);
  }

  function rangeText(a, b) {
    const parts = [];
    for (let i = a.ci; i <= b.ci; i++) {
      const t = state.cues[i]?.text || '';
      const from = i === a.ci ? a.pos : 0;
      const to = i === b.ci ? b.pos + b.word.length : t.length;
      parts.push(t.slice(from, to));
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  function activateSeg(id) {
    state.loopA = null;
    state.loopB = null;
    state.activeSegId = id;
    const seg = activeSeg();
    const video = getVideo();
    if (seg && video) {
      video.currentTime = seg.start;
      video.play();
    }
    afterLoopChange(null);
  }

  function toggleSeg(id) {
    if (state.activeSegId === id) {
      state.activeSegId = null;
      afterLoopChange('停止選段循環');
    } else {
      activateSeg(id);
    }
  }

  function deleteSeg(id) {
    state.segLoops = state.segLoops.filter(s => s.id !== id);
    if (state.activeSegId === id) state.activeSegId = null;
    saveSegLoops();
    afterLoopChange(null);
  }

  // ---------- 進度條上的 A/B 標記 ----------

  function getProgressBar() {
    // 桌面版 → 手機版候選選擇器依序嘗試；都找不到就退化為只在面板顯示 A/B 時間
    return document.querySelector('#movie_player .ytp-progress-bar')
      || document.querySelector('#movie_player .progress-bar-line')
      || document.querySelector('#movie_player [class*="ProgressBarLine"]')
      || document.querySelector('#movie_player .progress-bar');
  }

  function updateMarkers() {
    const bar = getProgressBar();
    const video = getVideo();
    // 選段循環借用同一對標記：進度條上該標的永遠是「現在會跳回哪、跳到哪」
    const seg = activeSeg();
    const times = seg ? { a: seg.start, b: seg.end } : { a: state.loopA, b: state.loopB };
    for (const key of ['a', 'b']) {
      let marker = document.getElementById(`el-marker-${key}`);
      const time = times[key];
      if (!bar || !video || !Number.isFinite(video.duration) || time == null) {
        if (marker) marker.remove();
        continue;
      }
      if (!marker || marker.parentElement !== bar) {
        if (marker) marker.remove();
        marker = el('div', 'el-marker');
        marker.id = `el-marker-${key}`;
        marker.textContent = key.toUpperCase();
        // 標記用 left:% 絕對定位，容器必須是 positioned element（手機版進度條可能是 static）
        if (getComputedStyle(bar).position === 'static') bar.style.position = 'relative';
        bar.appendChild(marker);
      }
      marker.style.left = `${(time / video.duration) * 100}%`;
    }
  }

  // ---------- 字幕：抓軌 → 抓內容 → 解析 ----------

  function loadTracks() {
    const pr = getPlayerResponse();
    state.tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    // 預設軌跟「下載／複製英文字幕」用同一個順序（englishTrackIndex），沒有英文才用第一軌
    let idx = englishTrackIndex(state.tracks);
    if (idx === -1 && state.tracks.length > 0) idx = 0;
    state.trackIndex = idx;
  }

  function trackLabel(t) {
    const name = t.name?.simpleText || t.name?.runs?.map(r => r.text).join('') || t.languageCode;
    if (t.kind !== 'asr') return name;
    // YouTube 給的名稱有時候已經標了（「英文 (自動產生)」），再加一次會變成
    // 「英文 (自動產生)（自動）」。介面語言不是中英文時它不會標，所以還是要補。
    return /自動|auto/i.test(name) ? name : `${name}（自動）`;
  }

  function parseJson3(data) {
    const cues = [];
    for (const ev of data.events || []) {
      if (!ev.segs || ev.aAppend) continue; // aAppend 是滾動式字幕的重複段，略過
      const text = ev.segs.map(s => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const start = ev.tStartMs / 1000;
      const end = (ev.tStartMs + (ev.dDurationMs || 3000)) / 1000;
      cues.push({ start, end, text });
    }
    // 自動字幕的結束時間常與下一句重疊，收斂到下一句開始
    for (let i = 0; i < cues.length - 1; i++) {
      if (cues[i + 1].start > cues[i].start) {
        cues[i].end = Math.min(cues[i].end, cues[i + 1].start);
      }
    }
    return mergeIntoSentences(cues);
  }

  // ---------- 逐句切分：把 timedtext 的時間片段併成「一句話」 ----------
  //
  // YouTube 的字幕事件是按「一行字幕顯示多久」切的（約 1–3 秒），跟句子邊界
  // 沒有關係 —— 精聽時想循環的是一句話，不是一行。這裡做兩遍：
  //   1. 以句尾標點或明顯停頓切段（有標點的人工字幕在這一步就對齊句子）
  //   2. 太長的段落再從內部「最大停頓」處遞迴切開
  // 第 2 步是為了自動字幕（ASR）：它整支影片一個標點都沒有，唯一的句子線索
  // 就是說話者的換氣停頓。

  const SENT_GAP_SEC = 0.9;     // 停頓超過這麼久，視為換一句
  const SENT_MAX_SEC = 12;      // 一句最長秒數，超過就從內部最大停頓切開
  const SENT_MAX_CHARS = 200;   // 一句最長字元數（同上）

  // 句點結尾但其實沒結束的常見縮寫。少收一個的代價只是兩句被併成一句，
  // 比把 "Mr. Smith" 切成兩句好。
  const ABBREV = new Set((
    'mr mrs ms dr prof sr jr st vs etc inc ltd co dept est approx fig no vol ' +
    'gen gov lt sgt capt rep sen ave blvd al'
  ).split(' '));

  function isSentenceEnd(text) {
    const t = String(text || '').trim();
    if (!t) return false;
    const core = t.replace(/["'”’)\]」』）]+$/, '');   // 允許句尾標點後接引號或括號
    const last = core.slice(-1);
    if ('!?…。！？'.includes(last)) return true;
    if (last !== '.') return false;
    // 以句點結尾：排掉縮寫（Mr.）、單字母縮寫（J.）與帶點的縮寫（U.S. / e.g.）
    const tail = (core.match(/[A-Za-z.]+\.$/) || [''])[0].slice(0, -1).toLowerCase();
    if (!tail) return true;                      // 句點前不是英文字（"in 1985."）
    if (tail.length === 1 || tail.includes('.')) return false;
    return !ABBREV.has(tail);
  }

  // 一段字幕中間就結束一句的情況（"…he left. Then I"）。只靠原始邊界併不出
  // 正確的句子，所以先在標點處把這一段切開，時間依字元位置線性內插
  // （同一段字幕內語速視為固定，誤差是零點幾秒，兩端各留一點餘裕吸收）。
  const SENT_MIN_CHARS = 8;      // 切點左邊至少要這麼長，免得在段落開頭切出碎片
  const SENT_SPLIT_PAD = 0.12;   // 內插邊界的容錯，避免循環時吃掉頭尾的音

  function sentenceBreaks(text) {
    const out = [];
    // 中文句號後面直接接下一句、不留空白，所以全形句尾不要求後面有空白
    const re = /[.!?…]+["'”’)\]]*\s+|[。！？]+[」』”’）]*\s*/g;
    let m;
    while ((m = re.exec(text))) {
      const cut = m.index + m[0].length;     // 下一句從這裡開始
      // 右邊不設下限：切剩的尾巴會與後面的段落併成下一句，不會單獨留著
      if (cut < SENT_MIN_CHARS) continue;
      if (isSentenceEnd(text.slice(0, cut))) out.push(cut);
    }
    return out;
  }

  function splitCueAtSentences(cue) {
    const dur = cue.end - cue.start;
    if (dur < 0.6) return [cue];
    const breaks = sentenceBreaks(cue.text);
    if (!breaks.length) return [cue];

    const parts = [];
    let from = 0;
    for (const cut of breaks.concat(cue.text.length)) {
      const text = cue.text.slice(from, cut).trim();
      if (text) {
        const at = (pos, pad) => clamp(cue.start + dur * (pos / cue.text.length) + pad, cue.start, cue.end);
        parts.push({
          start: from === 0 ? cue.start : at(from, -SENT_SPLIT_PAD),
          end: cut >= cue.text.length ? cue.end : at(cut, SENT_SPLIT_PAD),
          text,
        });
      }
      from = cut;
    }
    return parts;
  }

  // 把幾段字幕接成一句。英文段與段之間補一個空白；中文碰到全形標點就直接
  // 黏起來 —— 「我們，」後面再空一格，在中文排版裡是錯的。兩邊都沒有標點的
  // 中文仍然留空白：那是字幕換行的地方，常常就是說話者停頓的地方，硬黏起來
  // 會變成一長串讀不出斷句的字。
  //
  // 刻意不收「…」「—」：英文也用（"well… so"），收了英文就會黏在一起。
  const CJK_PUNCT = '，。、！？；：「」『』（）《》〈〉～';

  function joinPhrases(texts) {
    let out = '';
    for (const raw of texts) {
      const t = String(raw || '').trim();
      if (!t) continue;
      if (!out) { out = t; continue; }
      const glue = CJK_PUNCT.includes(out.slice(-1)) || CJK_PUNCT.includes(t.charAt(0)) ? '' : ' ';
      out += glue + t;
    }
    return out.replace(/\s+/g, ' ');
  }

  function joinCues(group) {
    return {
      start: group[0].start,
      end: group[group.length - 1].end,
      text: joinPhrases(group.map(c => c.text)),
    };
  }

  function tooLong(group) {
    const dur = group[group.length - 1].end - group[0].start;
    if (dur > SENT_MAX_SEC) return true;
    let chars = group.length - 1;   // 併起來時每段之間會多一個空白
    for (const c of group) chars += c.text.length;
    return chars > SENT_MAX_CHARS;
  }

  // 切在片語中間會讓兩邊都變成殘句（"…making money because when you in the" ／
  // "SpaceX IPO perspectives…"），而殘句正是翻譯出錯的來源 —— 模型看到沒頭沒尾的
  // 半句，很容易自作主張把它跟下一句併起來翻。
  //
  // 這條線索在自動字幕上特別關鍵：ASR 片段是首尾相接的（`end` 已被收斂到下一段的
  // `start`，gap 恆為 0），停頓分數整組一模一樣，少了下面這一項就只剩「從正中間切」
  // 可用，而正中間幾乎不會剛好是句子邊界。
  //
  // 判斷只用兩個詞：切點左邊的最後一個字（冠詞、介系詞、助動詞結尾 = 話還沒講完），
  // 與右邊的第一個字（連接詞、疑問詞、轉折詞 = 新的子句從這裡開始）。
  const SENT_DANGLING = new Set((
    'a an the of to in on at for from with by as and or but nor ' +
    'is are was were am be been being do does did have has had ' +
    'will would shall should can could may might must ' +
    'my your his her its our their some any this that these those ' +
    'not very too so just about into onto over under than then'
  ).split(' '));

  const SENT_CLAUSE_OPEN = new Set((
    'and but so because when while if although though unless since until ' +
    'what how why where who which that whether ' +
    'then now well also however therefore anyway besides meanwhile ' +
    'let okay ok yeah right look listen'
  ).split(' '));

  const SENT_DANGLE_PENALTY = 0.5;   // 折算成「等同這麼多秒的停頓」
  const SENT_OPEN_BONUS = 0.25;

  function lastWord(text) {
    const m = String(text || '').toLowerCase().match(/([a-z']+)[^a-z']*$/);
    return m ? m[1] : '';
  }

  function firstWord(text) {
    const m = String(text || '').toLowerCase().match(/^[^a-z']*([a-z']+)/);
    return m ? m[1] : '';
  }

  function boundaryScore(left, right) {
    let s = 0;
    if (SENT_DANGLING.has(lastWord(left.text))) s -= SENT_DANGLE_PENALTY;
    if (SENT_CLAUSE_OPEN.has(firstWord(right.text))) s += SENT_OPEN_BONUS;
    return s;
  }

  // 從內部最大停頓處切開。停頓相同時取比較靠近中點的位置，
  // 免得把一長串等距的片段切成「一片 + 一大塊」。
  function splitLongGroup(group, out) {
    if (group.length < 2 || !tooLong(group)) { out.push(group); return; }
    let best = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < group.length - 1; i++) {
      const gap = group[i + 1].start - group[i].end;
      const balance = 1 - Math.abs((i + 1) / group.length - 0.5) * 2;   // 0–1，中點最高
      const score = gap + balance * 0.15 + boundaryScore(group[i], group[i + 1]);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    splitLongGroup(group.slice(0, best + 1), out);
    splitLongGroup(group.slice(best + 1), out);
  }

  function mergeIntoSentences(rawCues) {
    if (!rawCues.length) return rawCues;

    // 先把「一句結束在段落中間」的段落切開，之後所有邊界都是可用的切點
    const cues = [];
    for (const c of rawCues) for (const p of splitCueAtSentences(c)) cues.push(p);

    const groups = [];
    let cur = [];
    for (let i = 0; i < cues.length; i++) {
      cur.push(cues[i]);
      const next = cues[i + 1];
      const gap = next ? next.start - cues[i].end : Infinity;
      if (!next || isSentenceEnd(cues[i].text) || gap >= SENT_GAP_SEC) {
        groups.push(cur);
        cur = [];
      }
    }
    if (cur.length) groups.push(cur);

    const split = [];
    for (const g of groups) splitLongGroup(g, split);
    return split.map(joinCues);
  }

  function getVideoId() {
    return new URLSearchParams(location.search).get('v');
  }

  // 路線一：直接 fetch timedtext。YouTube 若要求 POT token 會回 200 + 空 body。
  async function fetchDirect(track) {
    const url = new URL(track.baseUrl, location.origin);
    url.searchParams.set('fmt', 'json3');
    const res = await fetch(url.toString(), { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`timedtext HTTP ${res.status}`);
    const body = await res.text();
    if (!body.trim()) throw new Error('EMPTY_BODY');
    return parseTimedtext(JSON.parse(body));
  }

  // 路線二：攔截播放器自己發出的 timedtext 請求（它帶合法 token），
  // 並用播放器 API 觸發它去抓指定字幕軌。
  let pendingCapture = null;   // {videoId, resolve, reject, timer, restore}
  let capturedCache = null;    // {videoId, key, cues} 最近一次攔截到的字幕

  // 一條字幕軌的身分是「語言＋kind＋name」，不能只看語言。實例（W8PFsnt53S0）：
  // 自動產生、CC1、DTVCC1 三條全是 lang=en，差別只在網址上的 kind=asr 與 name=。
  // 只比語言的話，播放器開著自動字幕時攔到的那份會被當成上傳的那條，側欄與下載的
  // 就變成自動字幕，而且看不出來。兩邊都從 timedtext 網址的參數算，才比得起來
  function timedtextKey(params) {
    return `${params.get('lang') || ''}|${params.get('kind') === 'asr' ? 'asr' : ''}|${params.get('name') || ''}`;
  }
  function trackKey(track) {
    try {
      return timedtextKey(new URL(track.baseUrl, location.origin).searchParams);
    } catch (e) {
      return `${track.languageCode || ''}|${track.kind === 'asr' ? 'asr' : ''}|`;
    }
  }

  function installNetworkHooks() {
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const result = origFetch.apply(this, args);
      try {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url;
        if (url && url.includes('/api/timedtext')) {
          result.then(res => {
            res.clone().text().then(body => handleTimedtext(url, body)).catch(() => {});
            return res;
          }).catch(() => {});
        }
      } catch (e) { /* 攔截失敗不影響原請求 */ }
      return result;
    };

    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      if (typeof url === 'string' && url.includes('/api/timedtext')) {
        this.addEventListener('load', () => {
          try { handleTimedtext(url, this.responseText); } catch (e) { /* ignore */ }
        });
      }
      return origOpen.call(this, method, url, ...rest);
    };
  }

  function handleTimedtext(url, body) {
    let params;
    try { params = new URL(url, location.origin).searchParams; } catch (e) { return; }
    if (params.get('fmt') !== 'json3') return;
    if (!body || !body.trim()) return;
    let data;
    try { data = JSON.parse(body); } catch (e) { return; }
    const cues = parseTimedtext(data);
    if (!cues.length) return;
    const videoId = params.get('v');
    const key = timedtextKey(params);
    capturedCache = { videoId, key, cues };

    // 語言也要對上：卸載再載入字幕模組時，播放器可能先把原本那一軌再抓一次，
    // 先到的那份不是我們要的。下載其他語言時這一步錯了，存出來的會是英文
    const current = state.tracks[state.trackIndex];
    if (pendingCapture && pendingCapture.videoId === videoId
        && (!pendingCapture.key || pendingCapture.key === key)) {
      clearTimeout(pendingCapture.timer);
      const pc = pendingCapture;
      pendingCapture = null;
      if (pc.restore) pc.restore();
      pc.resolve(cues);
    } else if (state.workOpen && !state.cues.length && videoId === getVideoId()
        && (!current || trackKey(current) === key)) {
      // 使用者自己開了 CC → 順手把側欄補起來
      state.cues = cues;
      renderCueList();
      loadTranslations();
      loadAskCache();
    }
  }

  // restoreTo：擷取完要把播放器切回哪一軌。下載其他語言時，使用者正開著 CC 看
  // 英文字幕，不能抓完中文就把畫面上的字幕換成中文丟著
  function captureViaPlayer(track, restoreTo = null) {
    return new Promise((resolve, reject) => {
      const player = document.getElementById('movie_player');
      if (!player || typeof player.loadModule !== 'function' || typeof player.setOption !== 'function') {
        reject(new Error('播放器 API 不可用'));
        return;
      }
      if (pendingCapture) {
        clearTimeout(pendingCapture.timer);
        pendingCapture.reject(new Error('已被新的請求取代'));
      }
      const wasOn = typeof player.isSubtitlesOn === 'function' ? player.isSubtitlesOn() : true;
      pendingCapture = {
        videoId: getVideoId(),
        key: trackKey(track),
        resolve,
        reject,
        restore: () => {
          if (!wasOn && typeof player.unloadModule === 'function') {
            try { player.unloadModule('captions'); } catch (e) { /* ignore */ }
          } else if (wasOn && restoreTo) {
            try { player.setOption('captions', 'track', playerTrackOption(restoreTo)); } catch (e) { /* ignore */ }
          }
        },
      };
      pendingCapture.timer = setTimeout(() => {
        if (!pendingCapture) return;
        const pc = pendingCapture;
        pendingCapture = null;
        if (pc.restore) pc.restore();
        pc.reject(new Error('擷取逾時，請手動點播放器的 CC 按鈕開啟字幕後再切換一次字幕軌'));
      }, 8000);

      // 先卸載再載入字幕模組，強迫播放器重新發 timedtext 請求
      try { player.unloadModule('captions'); } catch (e) { /* ignore */ }
      try {
        player.loadModule('captions');
        player.setOption('captions', 'track', playerTrackOption(track));
      } catch (e) {
        clearTimeout(pendingCapture.timer);
        pendingCapture = null;
        reject(new Error(`播放器觸發失敗：${e.message}`));
      }
    });
  }

  // 同語言有好幾條時（CC1／DTVCC1），只給 languageCode 播放器會自己挑一條。先到它
  // 自己的軌道清單裡用 vss_id 找到那一條原物件交回去；找不到才退回只給語言。挑錯
  // 的話 handleTimedtext 的 key 比對不會收，結果是逾時報錯，不是默默拿錯一條
  function playerTrackOption(track, player = document.getElementById('movie_player')) {
    try {
      const list = player && typeof player.getOption === 'function'
        ? player.getOption('captions', 'tracklist') : null;
      const hit = Array.isArray(list) && track.vssId && list.find(t => t && t.vss_id === track.vssId);
      if (hit) return hit;
    } catch (e) { /* 退回只給語言 */ }
    return track.kind === 'asr'
      ? { languageCode: track.languageCode, kind: 'asr' }
      : { languageCode: track.languageCode };
  }

  async function loadCues() {
    const listNode = document.getElementById('el-cue-list');
    if (!listNode) return;
    state.cues = [];
    state.activeCueIndex = -1;

    const track = state.tracks[state.trackIndex];
    if (!track) {
      listNode.replaceChildren(el('div', 'el-empty', '此影片沒有可用字幕'));
      return;
    }

    // 先看攔截快取（同影片同語言），再試直接抓，最後走播放器擷取
    if (capturedCache && capturedCache.videoId === getVideoId() && capturedCache.key === trackKey(track)) {
      state.cues = capturedCache.cues;
      renderCueList();
      loadTranslations();
      loadAskCache();
      prepareGlossary();
      return;
    }
    listNode.replaceChildren(el('div', 'el-empty', '字幕載入中…'));
    try {
      state.cues = await fetchDirect(track);
    } catch (e) {
      try {
        listNode.replaceChildren(el('div', 'el-empty', '改用播放器擷取字幕中…'));
        state.cues = await captureViaPlayer(track);
      } catch (e2) {
        listNode.replaceChildren(el('div', 'el-empty', `字幕載入失敗：${e2.message}`));
        return;
      }
    }
    renderCueList();
    loadTranslations();
    loadAskCache();
    prepareGlossary();
  }

  // ---------- 詞義查詢 ----------
  //
  // 成本策略：絕大多數 hover 都不該產生 API 呼叫。做法是在送出請求「之前」
  // 先在本地把要問的字砍掉九成：
  //   總字數 → 去重 → 扣停用詞 → 扣專有名詞 → 扣本地常用字表 → 扣 IndexedDB
  // 剩下的生字在開啟側欄時「一次」問完，之後每次 hover 都只是查本地 Map。
  //
  // ⚠️ 這一段的切詞 / lemma / 停用詞 / 專有名詞規則必須與 tools/echoloop_text.py
  // 保持一致，否則 tools/measure_funnel.py 量出來的成本不成立。

  // 只處理拉丁字母。撇號與連字號只能出現在字中間，這樣 "don't"、"well-known"
  // 是一個字，而句尾的 "word." 不會把句點吃進來。
  const WORD_RE = /[A-Za-zÀ-ÖØ-öø-ÿ]+(?:['’‑-][A-Za-zÀ-ÖØ-öø-ÿ]+)*/g;
  // 字幕切 span 用：單字之外再加數字（2027、1,000、3.5、10:30、50%）。數字不查詞義
  // （標成 el-w-skip），但要有 span —— 逐字高亮沒有 span 可亮，講到數字時高亮
  // 就會卡在前一個字，看起來像在等那個數字念完。
  const TOKEN_RE = new RegExp(`${WORD_RE.source}|\\d+(?:[.,:]\\d+)*%?`, 'g');
  const NUM_RE = /^\d/;
  const MIN_LEMMA_LEN = 3;
  const HOVER_DELAY_MS = 250;      // 停留多久才算「真的想查這個字」
  const GLOSS_CHUNK = 120;         // 每次請求最多幾個生字
  const BRIDGE_TIMEOUT_MS = 30000;

  const STOPWORDS = new Set((
    'a about above after again against all also am an and any are aren\'t as at ' +
    'be because been before being below between both but by ' +
    'can can\'t cannot could couldn\'t ' +
    'did didn\'t do does doesn\'t doing don\'t down during ' +
    'each few for from further ' +
    'had hadn\'t has hasn\'t have haven\'t having he her here hers herself him himself ' +
    'his how however i if in into is isn\'t it its itself i\'m i\'ve i\'ll i\'d just let\'s ' +
    'me more most mustn\'t my myself no nor not now ' +
    'of off on once only or other ought our ours ourselves out over own ' +
    'same shan\'t she should shouldn\'t so some such ' +
    'than that that\'s the their theirs them themselves then there there\'s these they ' +
    'they\'re they\'ll they\'ve this those though through to too ' +
    'under until up upon us very ' +
    'was wasn\'t we we\'re we\'ve well were weren\'t what what\'s when where which while ' +
    'who whom why will with won\'t would wouldn\'t ' +
    'you you\'re you\'ve you\'ll your yours yourself yourselves'
  ).split(' '));

  const glossState = {
    runtime: new Map(),   // 正規化字 → { g, src, stale }，本次 session 的查詢結果
    stale: new Set(),     // 快取版本比 GLOSS_PROMPT_VERSION 舊的字，可按「重查」更新
    migrated: false,      // 舊 IndexedDB 是否已搬進擴充功能空間（本 session 內）
    vkey: '',             // runtime 目前對應的「影片|字幕軌」，換了就清空
    wordlist: null,       // 打包的常用字表（word → 詞義）
    hasBridge: null,      // null = 還沒探測
    bridgeCode: '',       // 最後一次探測失敗的原因，顯示在錯誤訊息裡
    // 這座橋有沒有附帶儲存層。擴充功能那側有 chrome.storage 與雲端同步；iOS 的
    // 原生橋只做 LLM 請求，所以快取要留在 IndexedDB，而且不能去呼叫沒人接的
    // 儲存訊息 —— 那些呼叫不會報錯，只會每次都逾時，把每個動作拖慢好幾秒。
    bridgeStore: false,
    hasKey: false,
    runId: 0,             // 換影片時遞增，用來取消還在跑的預跑
    status: '',           // 顯示在面板上的狀態文字
    pausedUntil: 0,       // 熔斷器：429 之後暫停到什麼時候
    disabled: false,      // 金鑰無效等致命錯誤 → 關掉 LLM 路徑
  };

  // ---------- 與 bridge.js / service worker 溝通 ----------

  const bridgePending = new Map();
  let bridgeSeq = 0;

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== 'echoloop-gloss-res') return;
    const entry = bridgePending.get(msg.reqId);
    if (!entry) return;
    bridgePending.delete(msg.reqId);
    clearTimeout(entry.timer);
    entry.resolve(msg.payload);
  });

  // bridge.js 上線的廣播。兩種時機收得到：
  //   1. 一般載入 —— 兩支 content script 的順序沒有保證，這支可能已經先送出探測
  //      而對面還沒註冊 listener，那則請求等於丟進黑洞
  //   2. 擴充功能重載後 background.js 重新注入 bridge
  // 兩種都一樣處理：把探測結論作廢、把等在半路的請求就地失敗（不然要卡滿逾時
  // 才會醒），下一次查詢就會重新探測。第 2 種正是「不必重新整理分頁」的關鍵 ——
  // 這支跑在 MAIN world，擴充功能重載殺不到它，壞掉的只有對面那半座橋。
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== 'echoloop-gloss-ready') return;
    if (glossState.hasBridge === true) return;
    glossState.hasBridge = null;
    glossState.bridgeCode = '';
    for (const entry of bridgePending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, code: 'reconnect' });
    }
    bridgePending.clear();
  });

  // 金鑰換了（iOS 由 Swift 回呼，桌面版由 bridge.js 轉告設定頁的變動）。
  // 不必重開 app、不必重新整理分頁就生效，靠的就是這裡。
  function applyKeyChange(hasKey) {
    const had = glossState.hasKey;
    glossState.hasKey = Boolean(hasKey);
    glossState.disabled = false;   // 換了新金鑰，先前的驗證失敗不算數
    updateKeyRow();
    toast(hasKey ? 'EchoLoop：金鑰已設定' : 'EchoLoop：金鑰已清除');
    // 剛有金鑰：這部影片還沒查的字現在就補查，不用等使用者換影片
    if (hasKey && !had && state.glossEnabled && state.cues.length) prepareGlossary();
  }

  // 桌面版：bridge.js 只說「userApiKey 變了」，有沒有金鑰要問 service worker ——
  // 開發者金鑰優先，光看那一個鍵判斷不出來。
  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== 'echoloop-key-changed') return;
    const res = await callBridge({ type: 'getKeyState' }, 8000);
    if (res && res.ok && Boolean(res.hasKey) !== glossState.hasKey) applyKeyChange(res.hasKey);
    else if (res && res.ok) {
      // 有沒有沒變（例如換了另一把），但先前的驗證失敗不該再擋著
      glossState.disabled = false;
      updateKeyRow();
    }
  });

  // ---------- 刪除全部之後：清掉這一頁自己的資料 ----------
  //
  // 擴充功能儲存裡的設定、選段、用量由 background 直接刪掉；這裡要處理的是
  // 這一頁記憶體裡還留著的那份（不能再寫回去），以及 localStorage 裡的舊資料
  // （iOS／userscript 的正本，或擴充功能裡還沒搬家的那份）。設定頁刪除時在
  // chrome.storage 寫下 wipeEpoch；這裡拿它跟上次清過的時間比，比較新就清。
  // 兩個時機：bridge.js 即時轉告（分頁開著的時候），以及下次載入時探測橋接。
  const WIPE_SEEN_KEY = WIPE_SEEN;

  async function checkWipe() {
    const res = await callBridge({ type: 'wipeEpoch' }, 8000);
    const epoch = (res && res.ok && Number(res.epoch)) || 0;
    if (!epoch) return false;
    let seen = 0;
    try { seen = Number(localStorage.getItem(WIPE_SEEN_KEY)) || 0; } catch (e) { /* 讀不到當 0 */ }
    if (epoch <= seen) return false;
    wipePageData(epoch);
    return true;
  }

  function wipePageData(epoch) {
    pageWiped = true;
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('echoloop-') && k !== WIPE_SEEN_KEY) keys.push(k);
      }
      for (const k of keys) localStorage.removeItem(k);
      localStorage.setItem(WIPE_SEEN_KEY, String(epoch));
    } catch (e) { /* localStorage 被停用就沒有東西可清 */ }
    // 記憶體副本不必在這裡清：background 先刪鍵、才寫 wipeEpoch，刪鍵的變動
    // 已經經 echoloop-kv-changed 先到、把副本清掉了
    // 舊版詞義快取（擴充功能裡已經搬走，但搬家前那份可能還在）
    try { indexedDB.deleteDatabase(IDB_NAME); } catch (e) { /* ignore */ }
    toast('EchoLoop：你的資料已刪除。重新整理這一頁之前，這一頁不會再記錄任何東西');
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.type !== 'echoloop-wiped') return;
    checkWipe();
  });

  // ---------- iOS：原生橋接 ----------
  //
  // iOS app 是 WKWebView 殼，沒有擴充功能、也沒有 bridge.js，所以 postMessage 那條路
  // 永遠沒人接 —— callBridge 每次都等到逾時回 notransport，使用者看到的是「此環境不
  // 支援翻譯」。
  //
  // 這裡改由 Swift 當橋，但 Swift 只做一件事：帶著 API 金鑰把請求送出去。prompt、
  // schema、錯誤對應全部留在 llm.js，而那支同時被擴充功能與這裡載入 —— 兩邊的答案
  // 因此不可能不一致。金鑰存 iOS Keychain，永遠不進網頁環境，理由跟 bridge.js 當初
  // 「key 只存在 service worker 那側」完全一樣，只是換了個地方放。
  //
  // 儲存層刻意不接：那會變成 26 種訊息各寫一次原生實作，而它們大多只是快取。
  // getKeyState 回 store:false，content.js 就把快取留在 IndexedDB。
  const nativeBridge = makeNativeBridge();

  function makeNativeBridge() {
    const handlers = window.webkit && window.webkit.messageHandlers;
    const port = handlers && handlers.echoloop;
    // 在 iOS Safari 裡 window.webkit 也存在，但沒有我們註冊的那個 handler。
    // EchoLoopLLM 則是 build_userscript.py 內嵌進來的；擴充功能的頁面環境沒有它。
    if (!port || typeof EchoLoopLLM === 'undefined') return null;

    const pending = new Map();
    let seq = 0;

    // Swift 完成之後回呼這裡。掛在 window 上是唯一選擇 —— WKWebView 的
    // evaluateJavaScript 只碰得到全域。
    window.__echoloopNative = {
      resolve(reqId, res) {
        const entry = pending.get(reqId);
        if (!entry) return;
        pending.delete(reqId);
        clearTimeout(entry.timer);
        entry.resolve(res);
      },
      reject(reqId, message, code) {
        const entry = pending.get(reqId);
        if (!entry) return;
        pending.delete(reqId);
        clearTimeout(entry.timer);
        entry.reject(Object.assign(new Error(message || '原生橋接失敗'), { code: code || 'net' }));
      },
    };

    function ask(type, payload, timeoutMs) {
      return new Promise((resolve, reject) => {
        const reqId = `n-${seq++}`;
        const timer = setTimeout(() => {
          pending.delete(reqId);
          reject(Object.assign(new Error('原生橋接逾時'), { code: 'net' }));
        }, timeoutMs);
        pending.set(reqId, { resolve, reject, timer });
        try {
          port.postMessage(Object.assign({ reqId, type }, payload));
        } catch (e) {
          pending.delete(reqId);
          clearTimeout(timer);
          reject(Object.assign(e, { code: 'net' }));
        }
      });
    }

    // llm.js 要的 send()。它是唯一碰得到金鑰的地方，而那個地方在 Swift 那側。
    // 逾時給得比 callBridge 的預設寬：提問開了 thinking 之後一分鐘以上很正常，
    // 而這條路徑沒有 service worker 休眠的問題，等下去是安全的。
    const llm = EchoLoopLLM.createLlm((body) => ask('anthropic', { body }, 180000));

    // 叫出 app 的金鑰輸入畫面。網頁這側永遠拿不到金鑰本身，只知道有沒有。
    function promptKey() {
      ask('promptKey', {}, 5000).catch(() => {});
    }

    async function call(payload) {
      const type = payload && payload.type;
      try {
        if (type === 'getKeyState') {
          const res = await ask('keyState', {}, 5000);
          return { ok: true, hasKey: Boolean(res && res.hasKey), store: false };
        }
        if (type === 'gloss') return await llm.requestGloss(payload.entries);
        if (type === 'translate') return await llm.requestTranslate(payload.items);
        if (type === 'paragraph') return await llm.requestParagraphs(payload.items);
        if (type === 'ask') return await llm.requestAsk(payload);
      } catch (e) {
        return { ok: false, code: (e && e.code) || 'net', error: String((e && e.message) || e) };
      }
      // 其餘都是儲存／雲端訊息。直接回 nostore，不要讓它們去等逾時 —— 呼叫端多半
      // 不看回傳值（cloudPush 就是），結果會是每個動作都莫名其妙卡上好幾秒。
      return { ok: false, code: 'nostore' };
    }

    // Swift 存好（或清掉）金鑰之後回呼，省掉「設定完要重開 app」這一步
    window.__echoloopNative.keyChanged = (hasKey) => applyKeyChange(hasKey);

    console.info('[EchoLoop] 使用 iOS 原生橋接：金鑰在 app 端，快取走 IndexedDB');
    return { call, promptKey };
  }

  // 雲端同步住在 service worker 裡，所以它跟儲存層是同一個能力
  function hasCloud() {
    return glossState.hasBridge === true && glossState.bridgeStore;
  }

  // 刪除之後到重新整理之前，會寫進擴充功能儲存或同步佇列的訊息一律不送
  const WRITE_TYPES = new Set(['cachePut', 'videoPut', 'transPut', 'askCachePut',
    'syncPush', 'syncPushAll', 'syncPull', 'cacheImport']);

  function callBridge(payload, timeoutMs = BRIDGE_TIMEOUT_MS) {
    if (pageWiped && payload && WRITE_TYPES.has(payload.type)) {
      return Promise.resolve({ ok: false, code: 'wiped' });
    }
    if (nativeBridge) return nativeBridge.call(payload);
    return new Promise((resolve) => {
      const reqId = `el-${Date.now()}-${bridgeSeq++}`;
      const timer = setTimeout(() => {
        bridgePending.delete(reqId);
        resolve({ ok: false, code: 'notransport' });
      }, timeoutMs);
      bridgePending.set(reqId, { resolve, timer });
      window.postMessage({ type: 'echoloop-gloss-req', reqId, payload }, location.origin);
    });
  }

  // ---------- 雲端紀錄 ----------
  //
  // 逾時比查詢短很多：排進佇列只是一次 storage 寫入，慢到 8 秒代表 service
  // worker 出事了，而這條路徑失敗完全不影響使用者正在做的事，沒必要等下去。
  const CLOUD_TIMEOUT_MS = 8000;

  // 推上去是「順便」做的事：不等結果、不重試、不彈任何錯誤訊息。查詞與提問的
  // 流程一格都不該因為上傳而變慢，而重試是 background.js 那條佇列的職責 ——
  // 它會把東西留在 chrome.storage 裡，斷網或關掉分頁都還在。
  //
  // 沒接雲端、沒登入、或根本沒有橋（iOS 的 userscript）時，這一層就是靜靜地
  // 什麼都不做。所有呼叫點都不檢查回傳值，也不該檢查。
  function cloudPush(items) {
    if (!items || !items.length || pageWiped) return;
    if (!hasCloud()) return;
    try {
      callBridge({ type: 'syncPush', items }, CLOUD_TIMEOUT_MS);
    } catch (e) { /* 上傳失敗不該影響任何看得見的東西 */ }
  }

  // 用戶端產生的主鍵。伺服器那邊所有只增不改的表都以它去重，所以「同一筆東西
  // 重送」永遠只會留下一列 —— 對 usage_events 來說那是「花費不會被算成兩倍」。
  function newId() {
    try {
      if (self.crypto && self.crypto.randomUUID) return self.crypto.randomUUID();
    } catch (e) { /* 往下走 */ }
    // 舊環境的退路。這個值只當主鍵用，不需要密碼學等級的亂數。
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  // 不依賴 bridge 的 ready 廣播（兩支 content script 的載入順序沒有保證），
  // 改用一次短逾時的請求來探測。iOS 的 userscript 沒有 bridge，這裡會失敗，
  // 於是 LLM 路徑關閉、只留本地詞表。
  async function probeBridge() {
    if (glossState.hasBridge === true) return true;
    // service worker 可能處於休眠，第一次喚醒要花點時間。逾時太短會誤判成
    // 「此環境沒有 bridge」，然後整個 session 都不再查詢 —— 使用者看到的就是
    // hover 沒反應。所以放寬逾時並重試一次，且失敗不快取成永久狀態。
    for (const timeout of [8000, 8000]) {
      const res = await callBridge({ type: 'getKeyState' }, timeout);
      if (res && res.ok) {
        // 先比對刪除時間，才宣告橋接可用：hasCloud() 一成立，設定與選段就可能被推上去，
        // 而頁面上的這一份可能正是上次「刪除全部」之前留下的
        if (res.store) await checkWipe();
        glossState.hasBridge = true;
        glossState.hasKey = Boolean(res.hasKey);
        glossState.bridgeStore = Boolean(res.store);
        glossState.bridgeCode = '';
        updateKeyRow();
        return true;
      }
      glossState.bridgeCode = (res && res.code) || 'unknown';
    }
    glossState.hasBridge = false;
    return false;
  }

  // 斷線的四種原因以前都印同一句話，每次都得重走一遍排查。把 code 一起帶出來：
  //   notransport = 沒人接（bridge.js 沒載入 —— iOS userscript，或網址不在
  //                 manifest 的 matches 裡）
  //   bridge      = bridge 在，但 chrome.runtime 已失效（擴充功能剛重載，
  //                 且自動重新注入沒成功）
  //   storage     = service worker 活著，是它那側出錯
  //   reconnect   = 橋接剛重新接上、請求被中止；再試一次就好
  function noBridgeMsg(what) {
    return glossState.bridgeCode
      ? `此環境不支援${what}（${glossState.bridgeCode}）`
      : `此環境不支援${what}`;
  }

  // ---------- 生字快取：IndexedDB（備援） ----------
  //
  // 首選是擴充功能自己的 chrome.storage.local（見下面的 cacheGetMany）。
  // 這裡的 IndexedDB 留著有兩個用途：
  //   1. 沒有 bridge 的環境（iOS userscript）唯一能用的持久層
  //   2. 舊版使用者的資料來源 —— migrateIdbOnce 會把它搬進擴充功能空間
  // 它是 youtube.com 的 origin storage，清除網站資料就會消失，所以不再是主力。

  const IDB_NAME = 'echoloop';
  const IDB_STORE = 'gloss';
  // 送查方式或 prompt 改變時要遞增。
  //
  // 注意：遞增「不會」清掉舊快取。舊版詞義照樣顯示（有總比沒有好），只是會被
  // 標成「舊版」並在面板上給一個「重查」按鈕，由使用者決定要不要花錢更新。
  // 先前是靜默全砍重查 —— 那等於每改一次 prompt 就把整個詞庫的錢重付一次。
  // v2：改送原始字形（保留大小寫）+ prompt 加入專有名詞處理規則
  // v3：專有名詞改回「譯名＋這是什麼」，不再回籠統類別（SpaceX/Grok 被誤標成人名）
  const GLOSS_PROMPT_VERSION = 3;
  let idbPromise = null;

  function idbOpen() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve) => {
      let req;
      try {
        req = indexedDB.open(IDB_NAME, 1);
      } catch (e) {
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          // known 欄位目前沒用到，但預留給之後的「這個我會」個人詞彙表，
          // 免得屆時要做資料遷移
          db.createObjectStore(IDB_STORE, { keyPath: 'word' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    return idbPromise;
  }

  async function idbGetMany(words) {
    const db = await idbOpen();
    const out = new Map();
    if (!db || !words.length) return out;
    return new Promise((resolve) => {
      let tx;
      try {
        tx = db.transaction(IDB_STORE, 'readonly');
      } catch (e) {
        resolve(out);
        return;
      }
      const store = tx.objectStore(IDB_STORE);
      let left = words.length;
      for (const w of words) {
        const r = store.get(w);
        r.onsuccess = () => {
          // 版本不符的舊快取照樣回傳，由呼叫端標成「舊版」（惰性汰換）
          if (r.result && r.result.g) out.set(w, { g: r.result.g, v: r.result.v || 0 });
          if (--left === 0) resolve(out);
        };
        r.onerror = () => { if (--left === 0) resolve(out); };
      }
      tx.onerror = () => resolve(out);
    });
  }

  // 只給 migrateIdbOnce 用：把整個舊快取倒出來搬家。
  async function idbGetAll() {
    const db = await idbOpen();
    if (!db) return [];
    return new Promise((resolve) => {
      let tx;
      try {
        tx = db.transaction(IDB_STORE, 'readonly');
      } catch (e) {
        resolve([]);
        return;
      }
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => {
        const rows = (req.result || [])
          .filter(r => r && r.word && r.g)
          .map(r => ({ word: r.word, g: r.g, v: r.v || 0 }));
        resolve(rows);
      };
      req.onerror = () => resolve([]);
      tx.onerror = () => resolve([]);
    });
  }

  async function idbPutMany(entries) {
    const db = await idbOpen();
    if (!db || !entries.length) return;
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const ts = Date.now();
      for (const [word, g] of entries) {
        store.put({ word, g, ts, known: false, v: GLOSS_PROMPT_VERSION });
      }
    } catch (e) { /* 快取寫不進去不該影響功能 */ }
  }

  // ---------- 快取抽象層：優先用擴充功能空間，退回 IndexedDB ----------
  //
  // 兩層快取：
  //   全域層（word → 詞義）      跨影片共用，只收非多義字
  //   單片層（videoId|lang）     含多義字，語境＝這部影片，重看同一部零成本
  //
  // 單片層只在有 bridge 時存在。沒有 bridge 就沒有 LLM 路徑，也就沒有東西要快取。

  // 舊版用來記「搬過了」的旗標。現在不靠它（理由見 migrateIdbOnce），看到就清掉
  const MIGRATED_KEY = 'echoloop-gloss-migrated';
  const CACHE_TIMEOUT_MS = 20000;

  // 「有橋」不等於「有儲存層」。iOS 的原生橋只做 LLM 請求，快取仍然走 IndexedDB。
  function cacheBackend() {
    return (glossState.hasBridge === true && glossState.bridgeStore) ? 'ext' : 'idb';
  }

  // 把舊的 IndexedDB 資料搬進擴充功能空間，**確定寫進去之後**整個刪掉。
  //
  // 以前搬完只立一個旗標、IndexedDB 原封不動：用戶的詞義就一直留在 youtube.com 的
  // origin 裡（YouTube 的頁面腳本讀得到，移除擴充功能也不會消失），而設定頁的
  // 匯出與刪除都看不到它。
  //
  // 不再靠旗標判斷搬過沒：擴充功能儲存出問題時，cachePutMany 會退回寫 IndexedDB，
  // 旗標說「搬過了」的話那些字就永遠搬不過來、接著被刪掉 —— 付過錢的詞義就沒了。
  // 每次開頁都看一眼資料庫在不在，在就搬、搬完就刪；不在的話什麼都不做（不會因為
  // 打開它而又建出一個空的）。
  async function migrateIdbOnce() {
    if (glossState.migrated || cacheBackend() !== 'ext') return;
    glossState.migrated = true;
    try { localStorage.removeItem(MIGRATED_KEY); } catch (e) { /* ignore */ }
    if (!(await idbExists())) return;
    const rows = await idbGetAll();
    if (rows.length) {
      const res = await callBridge({ type: 'cachePut', entries: rows }, 60000);
      if (!res || !res.ok) { glossState.migrated = false; return; }
      console.info(`[EchoLoop] 已將 ${rows.length} 筆舊 IndexedDB 快取搬進擴充功能儲存空間`);
    }
    if (await idbDrop()) console.info('[EchoLoop] 已刪除 youtube.com 上的舊 IndexedDB 詞義快取');
  }

  async function idbExists() {
    try {
      if (typeof indexedDB.databases !== 'function') return true;   // 問不到就當作在，打開來看
      return (await indexedDB.databases()).some(d => d && d.name === IDB_NAME);
    } catch (e) {
      return false;
    }
  }

  // 先關掉這一頁自己開著的連線：deleteDatabase 會等所有連線關閉才動手，
  // 自己握著一條的話它就一直卡在 blocked。
  async function idbDrop() {
    try {
      const db = idbPromise ? await idbPromise : null;
      if (db) db.close();
    } catch (e) { /* ignore */ }
    idbPromise = null;
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.deleteDatabase(IDB_NAME); } catch (e) { resolve(false); return; }
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      // 別的 YouTube 分頁還開著同一個資料庫：刪除排在那裡，那些分頁關掉就會完成
      req.onblocked = () => resolve(false);
    });
  }

  // 回傳 Map：word → { g, v }
  async function cacheGetMany(words) {
    if (!words.length) return new Map();
    if (cacheBackend() === 'ext') {
      const res = await callBridge({ type: 'cacheGet', words }, CACHE_TIMEOUT_MS);
      if (res && res.ok) return new Map(Object.entries(res.hits || {}));
      // storage 出問題就退回 IndexedDB —— 讀到舊資料也比整批重查便宜
    }
    return idbGetMany(words);
  }

  // entries: [{ word, g }]
  async function cachePutMany(entries) {
    if (!entries.length) return;
    if (cacheBackend() === 'ext') {
      const payload = entries.map(e => ({ word: e.word, g: e.g, v: GLOSS_PROMPT_VERSION }));
      const res = await callBridge({ type: 'cachePut', entries: payload }, CACHE_TIMEOUT_MS);
      if (res && res.ok) return;
    }
    idbPutMany(entries.map(e => [e.word, e.g]));
  }

  // 字幕軌也要進 key：同一部影片的英文軌與自動字幕軌切出來的字不同。
  function videoCacheKey() {
    const track = state.tracks[state.trackIndex];
    return `${getVideoId() || 'unknown'}|${track ? track.languageCode : ''}`;
  }

  async function videoCacheGet(key) {
    if (cacheBackend() !== 'ext') return null;
    const res = await callBridge({ type: 'videoGet', key }, CACHE_TIMEOUT_MS);
    return (res && res.ok && res.entry) ? res.entry : null;
  }

  async function videoCachePut(key, words) {
    if (cacheBackend() !== 'ext') return;
    await callBridge({ type: 'videoPut', key, words, v: GLOSS_PROMPT_VERSION }, CACHE_TIMEOUT_MS);
  }

  // ---------- 整句翻譯 ----------
  //
  // 與詞義預跑刻意分開：詞義是開側欄就整批問完（每個字很便宜），翻譯是
  // 「點哪句才翻哪句」—— 一部影片幾百句，全翻的錢沒有必要在使用者還沒開口
  // 之前就先付掉。翻過的句子存進擴充功能空間，重看、重新整理、換影片再回來，
  // 點「譯」都是讀快取，不會再打 API。

  // 一次送幾句。批次的省錢效果來自「system prompt + schema 這 938 個 token 只付
  // 一次」，所以句數愈多愈划算 —— 但省幅收斂得很快：1→25 句省 71%，25 再往上到
  // 無限大也只多省 8%（譯文的 output token 佔成本七成五，那部分省不掉）。代價卻
  // 是線性成長的：一批愈大，逾時或被 max_tokens 截斷時白花的錢愈多，模型要對齊的
  // 索引也愈多、愈容易漏句。25 句是這條曲線的膝點，同時卡在 background.js 的
  // MAX_TOKENS（300 + 25 × 160 = 4300）之內。
  const TRANS_CHUNK = 25;
  const TRANS_TIMEOUT_MS = 120000;

  // 每一句配一個「不連號」的編號送出去。
  //
  // 原本送 0…24，回來的編號直接當陣列索引用。這在模型乖乖照抄編號時沒問題，但它
  // 偶爾會把兩句併成一句翻（尤其上一句被切在片語中間、看起來沒講完的時候），然後
  // **從 0 重新編號**——於是 0 是第 0+1 句的合譯、1 是第 2 句、2 是第 3 句……
  // 整批從那裡開始每一句都掛到前一句身上，而且照樣寫進快取，重看還是錯的。
  // 這種錯位不會報錯，只會看起來「中文排版亂掉」。
  //
  // 連號的編號無法分辨「照抄」與「重新編號」——兩者長得一模一樣。改送不連號的
  // 亂數編號之後，重新編號的輸出立刻對不上送出的清單，那幾筆就會被丟掉、當成
  // 模型沒回應，由既有的補送機制重來一次，錯的譯文進不了畫面也進不了快取。
  function transIds(n) {
    const pool = [];
    for (let i = 100; i < 1000; i++) pool.push(i);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, n);
  }

  const transState = {
    vkey: '',            // 目前對應的「影片|字幕軌」，換了就清空
    map: new Map(),      // 句子雜湊 → 中文譯文
    pending: new Set(),  // 正在查的句子，避免連點重複付錢
    running: false,      // 全部翻譯進行中
    runId: 0,            // 換影片或按停止時遞增，跑到一半的批次會自己結束
  };

  // 以句子內容（而非索引）當鍵：切句規則之後若調整、或換一條字幕軌，
  // 只要句子文字一樣就還是同一筆快取。
  function sentHash(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
      h2 = (Math.imul(h2, 33) + c) >>> 0;
    }
    return `${s.length.toString(36)}.${h1.toString(36)}.${h2.toString(36)}`;
  }

  // 換影片或換字幕軌時把記憶體裡的譯文換成新的一批（並清掉舊的）
  async function loadTranslations() {
    const vkey = videoCacheKey();
    if (transState.vkey !== vkey) {
      transState.vkey = vkey;
      transState.map.clear();
      transState.pending.clear();
    }
    // 詞義關掉時預跑不會跑，也就沒人探測過 bridge —— 但翻譯快取仍該讀得到
    if (!(await probeBridge()) || cacheBackend() !== 'ext') return;
    const res = await callBridge({ type: 'transGet', key: vkey }, CACHE_TIMEOUT_MS);
    if (!res || !res.ok || !res.entry || !res.entry.sents) return;
    if (videoCacheKey() !== vkey) return;   // 期間又換了影片
    for (const [h, t] of Object.entries(res.entry.sents)) transState.map.set(h, t);
    updateTransAllBtn();
  }

  function videoTitle() {
    const t = getPlayerResponse()?.videoDetails?.title;
    if (t) return t;
    // 備援：剛切頁時播放器可能還沒給 response。頁面標題會帶通知數字前綴與站名後綴
    return document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube\s*$/, '').trim()
      || getVideoId() || '（未知影片）';
  }

  // 清掉這一部影片的譯文快取。
  //
  // 這是整個外掛裡唯一會讓使用者「重付一次錢」的操作，所以：範圍收到最窄（只有
  // 這部影片這條字幕軌，不碰其他影片、不碰詞庫），而且刪之前一定要讓使用者看到
  // 自己刪的是哪一部、有幾句、以及重翻要再花錢。
  //
  // 存在的理由是快取本身認不出「錯的譯文」—— 鍵是句子內容的雜湊，不是索引，
  // 所以模型曾經錯位、或翻得不好的那幾句，沒有辦法只挑出來重來，只能整部清掉。
  async function clearVideoTranslations() {
    if (cacheBackend() !== 'ext') { toast('EchoLoop：此環境沒有擴充功能儲存空間'); return; }
    if (transState.running) { toast('EchoLoop：翻譯進行中，請先按「停止」'); return; }

    const vkey = videoCacheKey();
    if (!getVideoId()) return;

    // 數快取裡的，不是數畫面上的 —— 兩者會不一樣：同一句重複出現只存一筆，
    // 而切句規則改版之後還會留下對不上任何一句的舊資料，那些也該一起清掉
    const got = await callBridge({ type: 'transGet', key: vkey }, CACHE_TIMEOUT_MS);
    const cached = Object.keys((got && got.ok && got.entry && got.entry.sents) || {}).length;
    if (!cached) { toast('EchoLoop：這部影片沒有譯文快取'); return; }

    const track = state.tracks[state.trackIndex];
    const ok = await confirmDialog({
      title: '清除這部影片的譯文快取？',
      rows: [
        ['影片', videoTitle()],
        ['字幕軌', track ? trackLabel(track) : '（未選）'],
        ['要清除', `${cached} 句譯文`],
      ],
      warn: '清掉之後這些譯文就沒了，要看就得重新呼叫 API —— 等於同一批句子再付一次錢。'
        + '其他影片的譯文、以及詞庫，都不受影響。',
      confirmText: `清除這 ${cached} 句`,
    });
    if (!ok) return;

    const res = await callBridge({ type: 'transDel', key: vkey }, CACHE_TIMEOUT_MS);
    if (!res || !res.ok) { toast('EchoLoop：清除失敗'); return; }

    // 記憶體裡那一份也要清掉，否則畫面照樣讀得到，要重新整理才會消失 ——
    // 使用者會以為沒刪成功。期間換了影片就別動（那是另一部片的資料）
    if (videoCacheKey() === vkey) {
      transState.map.clear();
      document.querySelectorAll('#el-cue-list .el-cue').forEach(hideTrans);
      updateTransAllBtn();
      setTransStatus('');
    }
    updateCacheLabel();
    toast(`EchoLoop：已清除 ${res.count} 句譯文`);
  }

  // 沒有東西可清的時候按鈕就是灰的 —— 按下去才說「沒有快取」是白跑一趟
  function updateClearTransBtn() {
    const btn = document.getElementById('el-trans-clear');
    if (!btn) return;
    const n = transState.map.size;
    btn.disabled = cacheBackend() !== 'ext' || transState.running || !n;
    btn.title = btn.disabled
      ? '這部影片目前沒有可清除的譯文快取'
      : `清除這部影片已快取的 ${n} 句譯文（清掉後重翻要重新計費）`;
  }

  function showTrans(row, text, transient) {
    let node = row.querySelector('.el-cue-trans');
    if (!node) {
      node = el('div', 'el-cue-trans');
      row.appendChild(node);
    }
    node.textContent = text;
    node.classList.toggle('el-cue-trans-note', Boolean(transient));
  }

  function hideTrans(row) {
    const node = row.querySelector('.el-cue-trans');
    if (node) node.remove();
  }

  // 阻擋 LLM 查詢的原因（沒有就回 null）。詞義 hover 與整句翻譯共用同一組判斷。
  function llmBlockReason() {
    if (!glossState.hasBridge) return noBridgeMsg('查詢');
    if (!glossState.hasKey) {
      return nativeBridge
        ? '請先在 EchoLoop app 裡輸入 Anthropic API 金鑰（右下角面板的 ⋯ → 金鑰）'
        : '請先到 EchoLoop 設定頁輸入 Anthropic API 金鑰（⚙ → 金鑰）';
    }
    if (glossState.disabled) return '金鑰驗證失敗，請到 EchoLoop 設定頁檢查金鑰';
    if (Date.now() < glossState.pausedUntil) return '查詢暫停中（速率限制）';
    if (!checkDailyCap()) return '已達今日查詢上限';
    return null;
  }

  // ---------- 全部翻譯 ----------

  function setTransStatus(text) {
    const node = document.getElementById('el-trans-status');
    if (node) node.textContent = text || '';
  }

  // 只數真的譯文：「翻譯中…」「翻譯失敗」那些狀態文字不算，
  // 否則整批失敗之後按鈕會變成「收起譯文」，等於沒辦法重試
  function transShownCount() {
    const listNode = document.getElementById('el-cue-list');
    return listNode ? listNode.querySelectorAll('.el-cue-trans:not(.el-cue-trans-note)').length : 0;
  }

  function transMissingCount() {
    let n = 0;
    for (const cue of state.cues) if (!transState.map.has(sentHash(cue.text))) n++;
    return n;
  }

  // 按鈕文字就是「再點一次會發生什麼」，不必另外記狀態
  function updateTransAllBtn() {
    updateClearTransBtn();   // 兩顆都只看 transState，一起更新才不會有一顆是舊的
    updateDownloadBtn();
    const btn = document.getElementById('el-trans-all');
    if (!btn) return;
    if (transState.running) {
      btn.textContent = '停止';
      btn.title = '停止翻譯（已送出的那一批仍會計費）';
      btn.disabled = false;
      return;
    }
    if (!state.cues.length) {
      btn.textContent = '全部翻譯';
      btn.disabled = true;
      return;
    }
    btn.disabled = false;
    // 還有沒翻的就以「翻」為主：使用者展開了一兩句時，主要動作不該被收起鈕擋住
    const missing = transMissingCount();
    if (missing) {
      btn.textContent = '全部翻譯';
      btn.title = `一次翻完剩下的 ${missing} 句（批次送出比一句一句點便宜）。` +
        '翻完不會直接展開，這顆會變成「展開譯文」開關';
      return;
    }
    // 全部翻完之後，這顆就變成整片譯文的開關（不再打 API，純顯示）
    if (transShownCount()) {
      btn.textContent = '收起譯文';
      btn.title = '一次收起所有譯文（譯文留在快取裡，再展開不用花錢）';
      return;
    }
    btn.textContent = '展開譯文';
    btn.title = '一次展開所有譯文（讀快取，不會呼叫 API）';
  }

  function showAllTrans() {
    const listNode = document.getElementById('el-cue-list');
    if (!listNode) return;
    listNode.querySelectorAll('.el-cue').forEach((row) => {
      const cue = state.cues[Number(row.dataset.index)];
      if (!cue) return;
      const t = transState.map.get(sentHash(cue.text));
      if (t) showTrans(row, t);
    });
    setTransStatus('');
    updateTransAllBtn();
  }

  function hideAllTrans() {
    const listNode = document.getElementById('el-cue-list');
    if (!listNode) return;
    listNode.querySelectorAll('.el-cue').forEach(hideTrans);
    setTransStatus('');
    updateTransAllBtn();
  }

  function toggleTranslateAll() {
    if (transState.running) {           // 執行中 → 停止
      transState.runId++;
      transState.running = false;
      setTransStatus('已停止');
      updateTransAllBtn();
      return;
    }
    if (!state.cues.length) return;
    // 還有沒翻的就先翻；全翻完之後這顆就是整片譯文的展開/收起開關
    if (transMissingCount()) { translateAll(); return; }
    if (transShownCount()) hideAllTrans();
    else showAllTrans();
  }

  async function translateAll() {
    const vkey = videoCacheKey();
    const runId = ++transState.runId;
    const alive = () => runId === transState.runId && videoCacheKey() === vkey;

    // 快取已經有的直接跳過（不花錢），同一句重複出現（副歌、口頭禪）也只送一次
    const uniq = [];
    const seen = new Set();
    for (const cue of state.cues) {
      const h = sentHash(cue.text);
      if (transState.map.has(h) || seen.has(h) || transState.pending.has(h)) continue;
      seen.add(h);
      uniq.push({ cue, h });
    }
    if (!uniq.length) { setTransStatus('全部已翻譯'); updateTransAllBtn(); return; }

    if (!(await probeBridge()) || !alive()) { setTransStatus(noBridgeMsg('翻譯')); return; }
    const blocked = llmBlockReason();
    if (blocked) { setTransStatus(blocked); return; }

    // 送一批出去，回傳「模型沒有回應的那幾句」—— 它偶爾會漏掉索引，那些句子
    // 不能當成翻好了。硬失敗（逾時、429、金鑰問題）回 null，由外層停掉整輪。
    const sendChunk = async (chunk) => {
      const ids = transIds(chunk.length);
      const byId = new Map(chunk.map((t, n) => [ids[n], t]));
      chunk.forEach(t => transState.pending.add(t.h));
      const res = await callBridge(
        { type: 'translate', items: chunk.map((t, n) => ({ i: ids[n], text: t.cue.text })) },
        TRANS_TIMEOUT_MS,
      );
      chunk.forEach(t => transState.pending.delete(t.h));
      if (!alive()) return null;
      if (!res || !res.ok) { handleGlossError(res); return null; }
      recordUsage(res.usage, null, { feature: 'trans' });

      const sents = {};
      let bogus = 0;
      for (const item of res.items || []) {
        const t = byId.get(item.i);
        const text = (item.t || '').trim();
        if (!t) { bogus++; continue; }
        if (!text) continue;
        transState.map.set(t.h, text);
        sents[t.h] = text;
      }
      if (bogus) {
        console.warn(`[EchoLoop] 這批有 ${bogus} 筆譯文的編號不在送出的清單裡，` +
          '已整批丟棄重送（模型把索引重新編號了，照收會讓譯文整排錯位）');
      }
      // 每批各存一次：中途停掉或失敗時，已經付過錢的那幾批不會白花
      if (Object.keys(sents).length && cacheBackend() === 'ext') {
        await callBridge({ type: 'transPut', key: vkey, sents }, CACHE_TIMEOUT_MS);
      }
      return chunk.filter(t => !transState.map.has(t.h));
    };

    transState.running = true;
    updateTransAllBtn();
    let done = 0;
    try {
      // 第二輪把第一輪漏掉的補送一次。不無限重試 —— 每一輪都要花錢，
      // 補一次還漏就把數字講出來，讓使用者自己決定要不要再按。
      let queue = uniq;
      for (let pass = 0; pass < 2 && queue.length; pass++) {
        const missed = [];
        for (let i = 0; i < queue.length; i += TRANS_CHUNK) {
          if (!alive()) return;
          if (!checkDailyCap()) { setTransStatus('已達今日查詢上限'); return; }
          const chunk = queue.slice(i, i + TRANS_CHUNK);
          setTransStatus(pass === 0
            ? `翻譯中… ${done}/${uniq.length}`
            : `補漏中… ${queue.length - i} 句`);

          const left = await sendChunk(chunk);
          if (!alive()) return;
          if (left === null) {
            setTransStatus(`翻譯失敗（已完成 ${done}/${uniq.length}）`);
            return;
          }
          if (left.length) {
            console.info(`[EchoLoop] 這批送 ${chunk.length} 句，模型漏回 ${left.length} 句` +
              (pass === 0 ? '，稍後補送' : '（補送後仍漏）'));
            missed.push(...left);
          }
          done += chunk.length - left.length;   // 只算真的有譯文的
        }
        queue = missed;
      }

      // 譯文不展開，所以一定要說一聲，否則畫面上什麼都沒變
      setTransStatus(queue.length
        ? `已翻好 ${done} 句，${queue.length} 句模型沒回應 —— 再按一次可補翻`
        : `已翻好 ${done} 句，按「展開譯文」看全部`);
    } finally {
      transState.running = false;
      updateTransAllBtn();
      updateCacheLabel();
    }
  }

  // ---------- 下載全文 ----------
  //
  // 「整篇文字」不是「把每句印出來」：逐句切分之後一句平均只有一兩行，一句一行
  // 的檔案是一道好幾百行的細牆 —— 要讀、要貼進筆記、要印出來都不能用。所以下載
  // 時再分一次段：讀的單位是段落，不是句子。

  const PARA_GAP_SEC = 1.6;      // 停頓超過這麼久就換段（比 SENT_GAP_SEC 寬，句中停頓不算）
  const PARA_MAX_CHARS = 420;    // 段落到這個長度就「該」換了 —— 但要等到句尾
  const PARA_MAX_SENTS = 6;      // 同上，以片段數計
  const PARA_HARD_CHARS = 840;   // 等不到句尾時的硬上限，免得一段無限長下去
  const BACKCHANNEL_WORDS = 3;   // 夾在兩個 >> 之間、這麼短的一句是附和（Yeah. / Mhm.）
  const PARA_MIN_TAIL = 120;     // 換段後到換人之前若只剩這麼一點，就不換，免得留下孤句

  // 段落長度用「講多久」量，不是用字元數量：同樣講 30 秒，英文約 420 個字元、
  // 中文只有一百四十字上下。直接數字元的話，所有上限（420、840、孤句的 120）
  // 在中文字幕上都變成三倍長 —— 一段一分半鐘才換。所以漢字一個算三個字元。
  const CJK_IDEOGRAPH_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
  function spokenLength(s) {
    return s.length + 2 * (s.match(CJK_IDEOGRAPH_RE) || []).length;
  }

  // 自動字幕裡的 [music] / [laughter] / [clears throat]：字幕欄裡看得到無妨，
  // 存成要讀的稿子就是雜訊。只收全是英文字母與空白的方括號 —— [ __ ]（髒話遮罩）
  // 這類不是標記，留著
  const SOUND_TAG_RE = /\[[A-Za-z][A-Za-z ]*\]/g;

  // 把每句在 >>（YouTube 自動字幕標的「換人說話」）處切成片段，時間依字元位置
  // 線性內插（同段語速視為固定，跟 splitCueAtSentences 同一個假設）。
  //
  // >> 多半出現在句子中間（「…hands. >> Now, is there…」），只在句子邊界上看
  // 的話一大半都會漏掉，所以非切開不可。句尾的 >> 後面沒有字時，換人的旗標要帶到
  // 下一個有字的片段 —— 那可能已經是下一句了。
  function transcriptPieces(cues) {
    const pieces = [];
    let pendingTurn = false;
    cues.forEach((cue, ci) => {
      const len = cue.text.length || 1;
      const span = Math.max(0, cue.end - cue.start);
      const at = (pos) => cue.start + (span * pos) / len;
      const bounds = [];
      const re = />>/g;
      let m;
      let from = 0;
      while ((m = re.exec(cue.text))) {
        bounds.push([from, m.index]);
        from = m.index + 2;
      }
      bounds.push([from, cue.text.length]);
      bounds.forEach(([a, b], k) => {
        if (k > 0) pendingTurn = true;
        const text = cue.text.slice(a, b).replace(SOUND_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
        if (!text) return;
        pieces.push({ ci, text, turn: pendingTurn, start: at(a), end: at(b) });
        pendingTurn = false;
      });
    });
    return pieces;
  }

  // 分段。回傳 [{ start, pieces: [{text, backchannel}], cues: [ci…] }]，cues 是「從
  // 這一段開始的那幾句」，譯文跟著它走（一句被 >> 切到兩段時，譯文放在它開頭那段）。
  //
  // 換段只看兩件事，都不花 token：
  //   1. 換人說話（>>）一定換段 —— 訪談裡最自然的段落就是一人一段。例外是附和：
  //      「…demonic. >> Yeah. >> really resent…」中間那句 Yeah. 不是新的一段，
  //      而後面那個 >> 只是原本的人接著講，兩邊都不換
  //   2. 其餘的換段（停頓、太長、句數太多）只在句尾做。原本這三條一到就切，
  //      自動字幕的「句子」又是超過 12 秒／200 字就硬切的片段，於是一部 45 分鐘的
  //      訪談有 35/144 段斷在半句上（「examine your belief systems ↵↵ and let go…」）
  //      而且換段之後、到下一次換人之前要剩夠多的字。不然一個人講到最後一句時剛好
  //      湊滿上限，那一句就會在換人前自己成一段（「No one is operating alone.」）
  //
  // 完全沒有標點的舊式自動字幕，第 2 條會讓段落長到硬上限才斷。所以先看這份字幕
  // 有沒有標點：句尾不到兩成就當作沒有，每個片段結尾都視為可以換段的地方。
  function transcriptParagraphs(cues) {
    const pieces = transcriptPieces(cues);
    const punctuated = pieces.filter(p => isSentenceEnd(p.text)).length >= pieces.length * 0.2;
    const words = (s) => s.split(' ').length;
    // tail[i]：從第 i 個片段到下一次換人之前（不含）還有多少字
    const tail = new Array(pieces.length + 1).fill(0);
    for (let i = pieces.length - 1; i >= 0; i--) {
      const next = pieces[i + 1];
      tail[i] = spokenLength(pieces[i].text) + 1 + (next && !next.turn ? tail[i + 1] : 0);
    }
    const paras = [];
    const seen = new Set();
    let cur = null;
    let chars = 0;
    let due = false;          // 上一個片段結束時已經「該換段」了
    let afterBackchannel = false;
    pieces.forEach((p, i) => {
      const next = pieces[i + 1];
      const backchannel = Boolean(p.turn && cur && next && next.turn
        && words(p.text) <= BACKCHANNEL_WORDS);
      const turnBreak = p.turn && !backchannel && !afterBackchannel;
      if (!cur || turnBreak || due) {
        cur = { start: p.start, pieces: [], cues: [] };
        paras.push(cur);
        chars = 0;
      }
      cur.pieces.push({ text: p.text, backchannel });
      if (!seen.has(p.ci)) { seen.add(p.ci); cur.cues.push(p.ci); }
      chars += spokenLength(p.text) + 1;
      afterBackchannel = backchannel;

      const gap = next ? next.start - p.end : Infinity;
      const full = chars >= PARA_MAX_CHARS || cur.pieces.length >= PARA_MAX_SENTS;
      const canEnd = !punctuated || isSentenceEnd(p.text);
      // 孤句檢查只管「太長」這種人為的上限；真的停頓是說話者自己給的段落，照樣換。
      // 下一個片段就是換人的話本來就會換段，不必看
      const leavesOrphan = Boolean(next && !next.turn && tail[i + 1] < PARA_MIN_TAIL);
      due = (canEnd && (gap >= PARA_GAP_SEC || (full && !leavesOrphan)))
        || chars >= PARA_HARD_CHARS;
    });
    return paras;
  }

  // 段落的原文：附和放進括號，讀的人才看得出那不是同一個人在講話
  function paragraphText(para) {
    return joinPhrases(para.pieces.map(p => (p.backchannel ? `(${p.text})` : p.text)));
  }

  // 純文字稿：同一套分段，但時間戳、標頭、譯文全部拿掉，只剩原文段落。要的是
  // 「可以直接貼進別處讀」的一份稿子 —— 這三樣在那裡都是要先手動刪掉的雜訊。
  // 分段仍然要：沒有段落的純文字是一整塊牆，比帶時間戳的版本更難讀。
  function transcriptPlainText(cues) {
    const body = transcriptParagraphs(cues).map(paragraphText);
    return `${body.join('\n\n')}\n`;
  }

  // 存出去／複製出去的稿子第一行是影片標題：貼到筆記或其他工具之後，一眼看得出
  // 是哪一部。transcriptPlainText 本身維持「只有原文」，標題在這裡才加，下載與複製
  // 都走這一支，兩邊才不會一個有標題一個沒有。標題裡的換行收成空白，第一行永遠只有一行
  function titleLine(title) {
    return String(title || '').replace(/\s+/g, ' ').trim();
  }
  function withTitle(title, text) {
    const t = titleLine(title);
    return t ? `${t}\n\n${text}` : text;
  }

  // ---------- 依語意分段（下載其他語言） ----------
  //
  // 規則分段靠的是句號與 >>。人工中文字幕兩樣都沒有：整支片沒有一個句號，
  // 字幕行之間只用空白隔開，規則只剩停頓與長度可用，切出來的段落跟意思無關
  // （「…但是 其實 當我們頻率 ↵↵ 高到一個程度的時候」）。所以這一條交給模型，
  // 但只讓它回「從哪一行換段」，原文不經過它。
  //
  // 送出去的單位要比「句」細：沒有標點的中文，mergeIntoSentences 只能照 12 秒／
  // 200 字硬切，換段點如果只能落在那些邊界上，模型看懂了也切不準。所以有漢字的
  // 那幾句再照空白拆回字幕行（人工字幕換行與停頓的地方）。
  const PARA_AI_CHUNK = 600;   // 一次送幾行：約 8–10k input tokens，回的索引只有幾十個

  function paragraphUnits(cues) {
    const units = [];
    for (const p of transcriptPieces(cues)) {
      const hasCjk = /[\u3400-\u9fff\uf900-\ufaff]/.test(p.text);
      const parts = hasCjk ? p.text.split(' ').filter(Boolean) : [p.text];
      parts.forEach((text, k) => units.push({ text, turn: p.turn && k === 0 }));
    }
    return units;
  }

  // breaks：新段落從哪幾個 unit 開始（0 不必在裡面）。不在範圍內、重複、亂序的
  // 一律濾掉 —— 模型回的東西只當建議，排版由這裡決定。
  function semanticParagraphText(units, breaks) {
    const starts = new Set(breaks.filter(i => Number.isInteger(i) && i > 0 && i < units.length));
    const paras = [];
    let cur = [];
    units.forEach((u, i) => {
      if (i > 0 && starts.has(i) && cur.length) { paras.push(cur); cur = []; }
      cur.push(u.text);
    });
    if (cur.length) paras.push(cur);
    return `${paras.map(joinPhrases).join('\n\n')}\n`;
  }

  // 檔案開頭那一行：這份稿子花了多少錢、怎麼分的段。放進檔案而不是只跳 toast ——
  // toast 幾秒就不見，檔案留著；而且退回規則分段時，這一行是事後唯一看得出來的地方。
  // 失敗時也要報已經花掉的：第一批成功、第二批失敗，第一批的錢照樣付了。
  function semanticCostLine(stats) {
    const n = (x) => Number(x || 0).toLocaleString('en-US');
    const spent = `${stats.requests} 次請求，輸入 ${n(stats.inTok)}／輸出 ${n(stats.outTok)} tokens，`
      + `花費約 US$${(stats.usd || 0).toFixed(4)}`;
    if (!stats.error) return `（EchoLoop 依語意分段：${stats.model}，${spent}）`;
    return `（EchoLoop 未依語意分段：${stats.error}，改用停頓與長度分段。`
      + (stats.requests ? `已花掉 ${spent}）` : '沒有花費）');
  }

  // 模型回的索引是否可信：整批落在範圍外（它把索引重新編號了，見 README「模型把
  // 索引重新編號」）就不能照收 —— 照收會讓整份的段落錯位，而且看起來完全正常
  function acceptBreaks(items, from, to) {
    const nums = (items || []).filter(Number.isInteger);
    const inRange = nums.filter(i => i > from && i < to);
    if (nums.length && inRange.length < nums.length * 0.8) return null;
    return inRange;
  }

  // 檔名用影片標題：下載資料夾裡一眼看得出是哪一部。要擋的是三件會讓檔案
  // 存不進去、或存進去看不到的事：路徑分隔與保留字元、開頭的點（Unix 的
  // 隱藏檔）、結尾的點與空白（Windows 會靜靜吃掉）。
  function transcriptFilename(title, videoId, suffix = '字幕') {
    const safe = String(title || '')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80)
      .replace(/^\.+/, '')
      .replace(/[.\s]+$/, '')
      .trim();
    return `${safe || videoId || 'transcript'}-${suffix}.txt`;
  }

  // 「下載其他語言」選單的順序。一部 TED 演講可以有五十條字幕軌，照 YouTube 給的
  // 順序（看起來是隨機的）排，要的那一條會埋在中間。這裡只把中文提到最前面：
  // 繁體（台灣、香港、Hant）先、其他中文次之，其餘照原順序。目前顯示中的那一軌
  // 不列 —— 它已經有「下載全文」了。
  function otherTrackOrder(tracks, current) {
    const rank = (t) => {
      const lc = String(t.languageCode || '');
      if (/^zh-(TW|HK|MO|Hant)/i.test(lc)) return 0;
      if (/^zh/i.test(lc)) return 1;
      return 2;
    };
    return tracks
      .map((t, i) => i)
      .filter(i => i !== current)
      .sort((a, b) => rank(tracks[a]) - rank(tracks[b]) || a - b);
  }

  // 字幕欄預設選哪一條英文：上傳的英文 > 自動產生的英文 > 其他英文。同一級照
  // YouTube 給的順序；沒有英文回 -1。
  //
  // 「上傳的英文」是沒有另外命名的那條（「English」「English (United Kingdom)」）。
  // 帶名字的變體 —— 實例 W8PFsnt53S0 的「English - CC1」「English - DTVCC1」，是電視
  // 台的隱藏字幕，全大寫、斷句跟著廣播走 —— 算「其他英文」，排在自動產生的後面。
  // 名字看 timedtext 網址的 name= 參數（vssId 的第三段是同一個東西，拿來當備援）
  function trackVariantName(t) {
    try {
      const n = new URL(t.baseUrl, 'https://www.youtube.com').searchParams.get('name');
      if (n) return n;
    } catch (e) { /* 用 vssId */ }
    const m = /^\.[^.]+\.(.+)$/.exec(String(t.vssId || ''));
    return m ? m[1] : '';
  }
  function englishTrackIndex(tracks) {
    const rank = (t) => {
      const isEn = /^en(-|$)/i.test(String(t.languageCode || ''));
      if (isEn && t.kind !== 'asr' && !trackVariantName(t)) return 0;
      if (isEn && t.kind === 'asr') return 1;
      if (isEn) return 2;
      const name = t.name?.simpleText || t.name?.runs?.map(r => r.text).join('') || '';
      if (/english|英文|英語/i.test(name)) return 2;
      return 3;
    };
    let best = -1;
    tracks.forEach((t, i) => {
      const r = rank(t);
      if (r < 3 && (best === -1 || r < rank(tracks[best]))) best = i;
    });
    return best;
  }

  // 存檔這一步桌面與手機不一樣：iOS app 的 WKWebView 沒有接 WKDownloadDelegate，
  // <a download> 在那裡不會存檔也不會報錯（點了就是沒反應）。所以手機版改成複製
  // 到剪貼簿，按鈕文字也跟著換 —— 沉默的失敗比做不到更糟。
  async function saveTextFile(name, text, mime = 'text/plain;charset=utf-8', what = '全文') {
    if (nativeBridge) {
      await copyText(text, `已複製${what}到剪貼簿（手機版無法存檔）`);
      return 'clipboard';
    }
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = el('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return 'file';
  }

  // 抓一條不是字幕欄正在用的軌：先直接抓，被擋就走播放器擷取，抓完把播放器切回
  // 字幕欄那一軌
  async function fetchTrackCues(track) {
    if (capturedCache && capturedCache.videoId === getVideoId() && capturedCache.key === trackKey(track)) {
      return capturedCache.cues;
    }
    try {
      return await fetchDirect(track);
    } catch (e) {
      return await captureViaPlayer(track, state.tracks[state.trackIndex] || null);
    }
  }

  // 下載與複製的來源就是字幕欄下拉選單當下那一條（state.cues）：預設已經照
  // englishTrackIndex 選好，使用者想換就直接換選單，兩顆鈕跟著走
  function currentTranscript() {
    return state.cues.length ? { cues: state.cues, track: state.tracks[state.trackIndex] } : null;
  }

  async function downloadPlainTranscript() {
    const got = currentTranscript();
    if (!got) { toast('EchoLoop：字幕還沒載入，沒有可下載的內容'); return; }
    const how = await saveTextFile(transcriptFilename(videoTitle(), getVideoId(), '純文字'),
      withTitle(videoTitle(), transcriptPlainText(got.cues)), undefined, '純文字稿');
    if (how === 'file') {
      toast(`EchoLoop：已下載純文字稿（${got.track ? trackLabel(got.track) : ''}，${got.cues.length} 句）`);
    }
  }

  // 跟下載的 .txt 是同一份內容（同一個 transcriptPlainText），只是直接進剪貼簿，
  // 要貼到別處時省掉「存檔、打開、全選、複製」四步。兩邊共用一個函式，複製的跟
  // 下載的才不會哪天分岔
  async function copyPlainTranscript() {
    const got = currentTranscript();
    if (!got) { toast('EchoLoop：字幕還沒載入，沒有可複製的內容'); return; }
    await copyText(withTitle(videoTitle(), transcriptPlainText(got.cues)),
      `EchoLoop：已複製英文字幕（${got.track ? trackLabel(got.track) : ''}，${got.cues.length} 句）`);
  }

  // 回傳 { breaks, stats }，或 { error, stats } 說明為什麼沒辦法（呼叫端改用規則
  // 分段）。stats 是花費，寫進檔案開頭。onProgress(第幾批, 共幾批)
  async function semanticBreaks(units, onProgress) {
    const stats = { model: GLOSS_MODEL, requests: 0, inTok: 0, outTok: 0, usd: 0 };
    const fail = (error) => ({ error, stats: Object.assign(stats, { error }) });
    if (!(await probeBridge())) return fail(noBridgeMsg('分段'));
    const blocked = llmBlockReason();
    if (blocked) return fail(blocked);
    const breaks = [];
    const total = Math.ceil(units.length / PARA_AI_CHUNK);
    for (let from = 0; from < units.length; from += PARA_AI_CHUNK) {
      const to = Math.min(units.length, from + PARA_AI_CHUNK);
      if (onProgress) onProgress(from / PARA_AI_CHUNK + 1, total);
      const res = await callBridge({
        type: 'paragraph',
        items: units.slice(from, to).map((u, n) => ({ i: from + n, text: u.text })),
      }, TRANS_TIMEOUT_MS);
      if (!res || !res.ok) { handleGlossError(res); return fail('API 呼叫失敗'); }
      // 資料庫的 usage_events.feature 只收 gloss / trans / ask（CHECK 限制），送一個
      // 新值會讓整批雲端紀錄被拒。分段算在「翻譯類」裡，見 README
      recordUsage(res.usage, null, { feature: 'trans' });
      stats.requests += 1;
      stats.inTok += (res.usage && res.usage.input_tokens) || 0;
      stats.outTok += (res.usage && res.usage.output_tokens) || 0;
      stats.usd += modelCostUsd(GLOSS_MODEL, res.usage);
      const got = acceptBreaks(res.items, from, to);
      if (!got) return fail('模型回的段落編號對不上');
      breaks.push(...got);
    }
    return { breaks, stats };
  }

  // 下載另一條字幕軌，不動字幕欄：使用者是在用英文那軌精聽，要的是「順便把
  // 中文那份存下來」，不是切過去。存的是要讀的稿子：不帶時間、不帶標頭，段落
  // 依語意分（花一次 API）；分不了就退回規則分段，並且講出來。
  let otherTrackBusy = false;
  async function downloadOtherTrack(index) {
    const track = state.tracks[index];
    if (!track) return;
    // 播放器擷取一次只能等一條；字幕欄還在載入時插隊，會把它那條擠掉
    if (otherTrackBusy || pendingCapture) { toast('EchoLoop：還有字幕在載入，稍等一下再試'); return; }
    otherTrackBusy = true;
    const label = trackLabel(track);
    const videoId = getVideoId();
    setOtherTrackStatus(`「${label}」抓取中…`);
    try {
      const cues = await fetchTrackCues(track);
      if (getVideoId() !== videoId) return;   // 抓的時候換了影片，存出去會掛錯標題
      if (!cues.length) { toast(`EchoLoop：「${label}」這一軌沒有內容`); return; }
      const units = paragraphUnits(cues);
      const got = await semanticBreaks(units, (k, total) => {
        setOtherTrackStatus(`「${label}」依語意分段中…`
          + (total > 1 ? `（${k}/${total}）` : ''));
      });
      if (getVideoId() !== videoId) return;
      const body = got.breaks ? semanticParagraphText(units, got.breaks) : transcriptPlainText(cues);
      const text = withTitle(videoTitle(), `${semanticCostLine(got.stats)}\n\n${body}`);
      const how = await saveTextFile(transcriptFilename(videoTitle(), videoId, `${label}字幕`), text,
        undefined, `「${label}」字幕`);
      if (how !== 'file') return;
      toast(got.breaks
        ? `EchoLoop：已下載「${label}」字幕，依語意分成 ${body.trim().split('\n\n').length} 段`
          + `，花費約 US$${got.stats.usd.toFixed(4)}`
        : `EchoLoop：已下載「${label}」字幕，但沒有依語意分段（${got.error}），改用停頓與長度分段`);
    } catch (e) {
      toast(`EchoLoop：「${label}」字幕抓取失敗：${e.message}`);
    } finally {
      otherTrackBusy = false;
      setOtherTrackStatus(null);
    }
  }

  // 轉換中的狀態直接顯示在選單上（剛剛點的地方）並鎖住選單。toast 幾秒就消失，
  // 一部長片分段要十幾秒，中間什麼都看不到的話，使用者會以為沒點到而再點一次。
  let otherTrackStatus = null;
  function setOtherTrackStatus(text) {
    otherTrackStatus = text;
    refreshOtherTrackSelect();
  }

  function refreshOtherTrackSelect() {
    const select = document.getElementById('el-dl-lang');
    if (!select) return;
    const order = otherTrackOrder(state.tracks, state.trackIndex);
    const placeholder = el('option', null,
      otherTrackStatus || (nativeBridge ? '複製其他語言…' : '下載其他語言…'));
    placeholder.value = '';
    select.replaceChildren(placeholder, ...order.map((i) => {
      const opt = el('option', null, trackLabel(state.tracks[i]));
      opt.value = String(i);
      return opt;
    }));
    select.value = '';
    select.disabled = Boolean(otherTrackStatus);
    select.classList.toggle('el-busy', Boolean(otherTrackStatus));
    select.style.display = order.length ? '' : 'none';
  }

  function updateDownloadBtn() {
    const plainBtn = document.getElementById('el-dl-plain');
    if (plainBtn) {
      plainBtn.disabled = !state.cues.length;
      plainBtn.title = plainBtn.disabled ? '字幕載入後才能下載'
        : '字幕欄目前這一條的原文段落：不帶時間與譯文，存成 .txt';
    }
    const copyBtn = document.getElementById('el-copy-plain');
    if (copyBtn) {
      copyBtn.disabled = !state.cues.length;
      copyBtn.title = copyBtn.disabled ? '字幕載入後才能複製'
        : '字幕欄目前這一條，跟下載的 .txt 同一份內容，直接複製到剪貼簿';
    }
  }

  // ---------- 切詞與過濾（對應 tools/echoloop_text.py） ----------

  function normalizeWord(word) {
    let w = word.toLowerCase().replace(/’/g, "'").replace(/‑/g, '-');
    if (w.endsWith("'s") && w.length > 3) w = w.slice(0, -2);
    else if (w.endsWith("'") && w.length > 2) w = w.slice(0, -1);
    return w;
  }

  // 保守的原形還原。方向偏向「判定為認識」—— 代價是少問幾個字，
  // 而不是給出錯誤的詞義（-s/-ed/-ing 這類屈折變化不改變字義）。
  function lemmaCandidates(word) {
    const w = normalizeWord(word);
    const out = [w];
    const add = (s) => { if (s.length >= MIN_LEMMA_LEN && !out.includes(s)) out.push(s); };

    if (w.endsWith('ies') && w.length > 4) add(w.slice(0, -3) + 'y');
    if (w.endsWith('es') && w.length > 3) add(w.slice(0, -2));
    if (w.endsWith('s') && !w.endsWith('ss')) add(w.slice(0, -1));

    if (w.endsWith('ied') && w.length > 4) add(w.slice(0, -3) + 'y');
    if (w.endsWith('ed') && w.length > 3) {
      add(w.slice(0, -2));                        // crossed → cross
      // used → use，但擋掉 seed→see / feed→fee / deed→dee
      if (!w.endsWith('eed')) add(w.slice(0, -1));
      if (w.length > 4 && w[w.length - 3] === w[w.length - 4]) add(w.slice(0, -3));
    }
    if (w.endsWith('ing') && w.length > 4) {
      add(w.slice(0, -3));                        // crossing → cross
      add(w.slice(0, -3) + 'e');                  // making   → make
      if (w.length > 5 && w[w.length - 4] === w[w.length - 5]) add(w.slice(0, -4));
    }

    // 刻意「不」處理 -ly / -er / -est。
    //
    // 上面幾條是「屈折」變化：cross/crossed/crossing 的字義相同，套用原形的
    // 詞義一定安全。-ly / -er / -est 則是「派生」，會改變甚至反轉字義：
    //   hardly ≠ hard（幾乎不 vs 困難）   barely ≠ bare
    //   corner ≠ corn                     forest ≠ for      honest ≠ hon
    // 而且加了也沒好處 —— quickly / bigger / biggest / better / easier 這些
    // 常見的派生字本來就落在前 10000 的詞頻表內，會直接命中自己。
    // 依「寧可多問幾個字，也不要給錯詞義」的原則，這裡不做。

    return out;
  }

  // 在本地詞表裡找詞義，找不到回 null。回傳原形的詞義即可 ——
  // 屈折變化不改變字義。
  function wordlistLookup(word) {
    const wl = glossState.wordlist;
    if (!wl) return null;
    for (const c of lemmaCandidates(word)) {
      if (Object.prototype.hasOwnProperty.call(wl, c)) return wl[c];
    }
    return null;
  }

  // ---------- 預跑：開啟側欄時一次問完全部生字 ----------

  async function loadWordlist() {
    if (glossState.wordlist) return;
    const res = await callBridge({ type: 'wordlist' }, 10000);
    glossState.wordlist = (res && res.ok && res.wordlist) ? res.wordlist : {};
  }

  function buildFunnel(cues) {
    const firstSeen = new Map();   // 正規化字 → 第一次出現的 cue index（當語境用）
    // 送查時要用「原始字形」而非正規化後的小寫：句中大寫是判斷專有名詞
    // （節目名、人名、公司名）最強的線索，抹掉它等於要模型用猜的。
    const firstForm = new Map();   // 正規化字 → 第一次出現時的原始字形
    let total = 0;
    cues.forEach((cue, idx) => {
      for (const m of cue.text.matchAll(WORD_RE)) {
        total++;
        const key = normalizeWord(m[0]);
        if (!firstSeen.has(key)) { firstSeen.set(key, idx); firstForm.set(key, m[0]); }
      }
    });

    // 只扣停用詞。其餘實詞「全部」帶語境問一次 —— 包括本地詞表有的字。
    //
    // 這裡刻意不再用本地詞表過濾。原本那樣做省錢，但方向是錯的：本地詞表涵蓋
    // 的是最常用的字，而最常用的字恰恰歧義最多（mean / run / right / set / get）。
    // 拿靜態詞表去回答這些字，等於把最需要語境的字做成無語境查表。
    //
    // 專有名詞也不再排除。啟發式判斷分不出「Insider（頻道品牌）」與使用者真正
    // 想查的實詞，誤傷的代價（看到一個沒有資訊量的標籤）遠大於省下的那點錢。
    const distinct = [...firstSeen.keys()];
    const targets = distinct.filter(w => !STOPWORDS.has(w));

    return { total, distinct, targets, firstSeen, firstForm };
  }

  function setGlossStatus(text) {
    glossState.status = text;
    const node = document.getElementById('el-gloss-status');
    if (node) node.textContent = text;
    // 狀態多數時間是空的。橫條版面裡，一個空的 .el-row 仍然吃掉一段 gap，
    // 看起來像「這裡少了一顆按鈕」，所以整列一起收。
    const row = document.getElementById('el-gloss-status-row');
    if (row) row.style.display = text ? '' : 'none';
  }

  // 已就緒的狀態文字。有舊版詞義時附上數量，並讓「重查」按鈕現身。
  function finishGlossary(note) {
    const n = glossState.stale.size;
    setGlossStatus(`詞義：已就緒${note || ''}${n ? `，${n} 個字為舊版` : ''}`);
    updateGlossButtons();
    updateCacheLabel();
  }

  // opts.refreshStale：忽略舊版快取，把那些字重新送查（面板「重查」按鈕）
  async function prepareGlossary(opts) {
    if (!state.glossEnabled || !state.cues.length) return;
    const refreshStale = Boolean(opts && opts.refreshStale);
    const runId = ++glossState.runId;
    const alive = () => runId === glossState.runId;

    if (!(await probeBridge()) || !alive()) {
      setGlossStatus('詞義：本地詞表');
      return;
    }
    // 面板建好時還沒探測過 bridge，匯出/匯入是停用的。確認可用後補開。
    updateGlossButtons();
    updateCacheLabel();

    await loadWordlist();
    if (!alive()) return;
    // 一定要等它做完：搬家沒完成就去讀快取，會把還沒搬過去的字判成「沒查過」，
    // 等於把整個舊詞庫的錢再付一次。這只在升級後跑一次。
    await migrateIdbOnce();
    if (!alive()) return;

    const f = buildFunnel(state.cues);

    console.info('[EchoLoop] 詞義漏斗：' +
      `總字數 ${f.total} → 去重 ${f.distinct.length} → 扣停用詞 ${f.targets.length}`);

    // 換影片或換字幕軌就清掉 runtime。多義字的詞義只在原本那部影片成立，
    // 留著會在下一部影片給出錯的語境義；重看的成本由單片快取吸收。
    const vkey = videoCacheKey();
    if (glossState.vkey !== vkey) {
      glossState.runtime.clear();
      glossState.vkey = vkey;
    }

    // 重查：先把上一輪標成舊版的字從 runtime 移除。不移的話下面會判定它們
    // 「已經有了」而略過，按鈕就變成沒作用。
    if (refreshStale) {
      for (const w of glossState.stale) glossState.runtime.delete(w);
    }
    glossState.stale.clear();
    if (!f.targets.length) { finishGlossary(); return; }

    // 收快取結果。stale = prompt 版本比現在舊，照樣採用（惰性汰換），
    // 只是標記起來讓使用者決定要不要花錢重查。
    const take = (w, g, v) => {
      const stale = (v || 0) !== GLOSS_PROMPT_VERSION;
      if (stale && refreshStale) return;
      glossState.runtime.set(w, { g, src: 'cache', stale });
      if (stale) glossState.stale.add(w);
    };

    // 第一層：單片快取。含多義字 —— 語境就是這部影片，所以完全安全。
    // 重看同一部影片（精聽最常見的行為）因此一次 API 都不用打。
    const vc = await videoCacheGet(vkey);
    if (!alive()) return;
    if (vc && vc.words) {
      for (const w of f.targets) {
        if (vc.words[w]) take(w, vc.words[w], vc.v);
      }
    }

    // 第二層：全域快取，跨影片共用（越用越省的來源）。
    // 模型標記為多義（amb）的字不寫進這層 —— 那種字的意思會隨影片改變。
    const rest = f.targets.filter(w => !glossState.runtime.has(w));
    const cached = await cacheGetMany(rest);
    if (!alive()) return;
    for (const [w, r] of cached) take(w, r.g, r.v);

    const missing = f.targets.filter(w => !glossState.runtime.has(w));
    console.info(`[EchoLoop] 扣快取（單片 ${f.targets.length - rest.length}、` +
      `全域 ${rest.length - missing.length}）→ ${missing.length} 個字需要問 LLM`);
    if (!missing.length) {
      await saveVideoCache(vkey, f.targets);
      finishGlossary('（全部命中快取）');
      return;
    }

    if (glossState.disabled) { setGlossStatus('詞義：已停用'); return; }
    if (!glossState.hasKey) {
      setGlossStatus(`詞義：需設定 API 金鑰（${missing.length} 個字待查）`);
      return;
    }
    if (Date.now() < glossState.pausedUntil) { setGlossStatus('詞義：暫停中（速率限制）'); return; }
    if (!checkDailyCap()) { setGlossStatus('詞義：已達今日上限'); return; }

    let done = 0;
    for (let i = 0; i < missing.length; i += GLOSS_CHUNK) {
      if (!alive() || glossState.disabled) return;
      const chunk = missing.slice(i, i + GLOSS_CHUNK);
      setGlossStatus(`詞義：查詢中… ${done}/${missing.length}`);

      const entries = chunk.map((w, n) => ({
        i: n,
        word: f.firstForm.get(w) || w,   // 保留大小寫
        ctx: state.cues[f.firstSeen.get(w)]?.text || '',
      }));
      const res = await callBridge({ type: 'gloss', entries });
      if (!alive()) return;

      if (!res || !res.ok) {
        handleGlossError(res);
        return;
      }

      const put = [];
      for (const item of res.items || []) {
        const w = chunk[item.i];
        const g = (item.g || '').trim();
        if (!w || !g) continue;
        const amb = Boolean(item.amb);
        glossState.runtime.set(w, { g, src: 'llm', amb });
        glossState.stale.delete(w);
        // 多義字不進跨影片的全域快取，但下面的單片快取收 —— 那裡語境不會變
        if (!amb) put.push({ word: w, g });
      }
      cachePutMany(put);
      recordUsage(res.usage, null, { feature: 'gloss' });
      done += chunk.length;
    }

    await saveVideoCache(vkey, f.targets);
    finishGlossary();
  }

  // 把這部影片解出來的詞義整包存起來（含多義字）。之後重看、重新整理、
  // 換裝置匯入之後，都不必再打任何 API。
  async function saveVideoCache(key, targets) {
    const words = {};
    for (const w of targets) {
      const rt = glossState.runtime.get(w);
      // 舊版詞義不寫回去，否則會被當成目前版本、再也不會提示重查
      if (rt && rt.g && !rt.stale) words[w] = rt.g;
    }
    if (Object.keys(words).length) await videoCachePut(key, words);
  }

  // 失敗的「後果」與失敗的「說法」分開：熔斷器、金鑰狀態、橋接狀態是全域的，
  // 三條路徑（詞義、翻譯、提問）都要更新；但顯示什麼訊息各自不同 —— 提問失敗
  // 時跳一句「詞義查詢失敗」只會讓人往錯的方向查。
  function noteLlmFailure(res) {
    const code = res && res.code;
    if (code === 'auth') glossState.disabled = true;
    else if (code === 'rate') glossState.pausedUntil = Date.now() + (res.retryAfter || 30) * 1000;
    else if (code === 'nokey') glossState.hasKey = false;
    else if (code === 'notransport') glossState.hasBridge = false;
    return code;
  }

  function handleGlossError(res) {
    const code = noteLlmFailure(res);
    if (code === 'auth') {
      // 顯示 API 回傳的實際原因（金鑰錯誤 / 額度不足 / 權限不足是不同的問題）
      const why = (res.error || '').slice(0, 120);
      setGlossStatus(`詞義：驗證失敗 (${res.status})${why ? ' — ' + why : ''}`);
      toast(`EchoLoop：API 驗證失敗 (${res.status})，詳情見面板與背景頁 console`);
    } else if (code === 'rate') {
      setGlossStatus('詞義：暫停中（速率限制）');
      toast('EchoLoop：查詢過於頻繁，稍後自動重試');
    } else if (code === 'nokey') {
      setGlossStatus('詞義：需設定 API Key');
    } else if (code === 'notransport') {
      setGlossStatus('詞義：本地詞表');
    } else {
      setGlossStatus('詞義：查詢失敗');
      toast('EchoLoop：詞義查詢失敗');
    }
  }

  // ---------- 模型與計價 ----------
  //
  // 每 MTok 的美金單價（in / out）。詞義與翻譯永遠走 haiku（那是整批、格式固定的
  // 工作，貴的模型買不到什麼）；只有 AI 提問讓使用者挑，因為「這句話在這部影片
  // 裡是什麼意思」答得好不好差很多。
  //
  // 這份表要跟 background.js 的 ASK_MODELS 白名單一致 —— 那邊擋掉不認得的
  // model 字串，這邊負責把錢算對。單價改了就改這裡，累計金額是即時換算的。
  const PRICES = {
    'claude-haiku-4-5': { in: 1, out: 5 },
    'claude-sonnet-5': { in: 3, out: 15 },
    'claude-opus-5': { in: 5, out: 25 },
  };

  const GLOSS_MODEL = 'claude-haiku-4-5';

  const ASK_MODELS = [
    { id: 'claude-sonnet-5', label: 'Sonnet 5（預設）' },
    { id: 'claude-haiku-4-5', label: 'Haiku 4.5（最便宜）' },
    { id: 'claude-opus-5', label: 'Opus 5（最強）' },
  ];

  function modelCostUsd(model, usage) {
    const p = PRICES[model] || PRICES[GLOSS_MODEL];
    if (!usage) return 0;
    return ((usage.input_tokens || 0) * p.in + (usage.output_tokens || 0) * p.out) / 1e6;
  }

  // ---------- 用量計數 ----------
  //
  // 記兩筆帳：今日（每天歸零，用來擋每日上限）與累計（永遠往上加，就是面板上
  // 那個「整體花費」）。金額在寫入時就換算好而不是事後從 token 數推算 ——
  // 多模型之後 token 數已經不足以還原花了多少錢，一批 opus 的 output token
  // 是同樣數量 haiku 的五倍價。

  const USAGE_KEY = 'echoloop-gloss-usage';

  function blankUsage(today) {
    return { date: today, calls: 0, inTok: 0, outTok: 0, todayUsd: 0 };
  }

  function readUsage() {
    const today = new Date().toISOString().slice(0, 10);
    const stored = storeGet(USAGE_KEY);
    const u = stored && typeof stored === 'object' ? { ...stored } : {};
    const total = {
      totalUsd: Number(u.totalUsd) || 0,
      totalCalls: Number(u.totalCalls) || 0,
    };
    // 換日：只清今日那幾欄，累計要留著
    if (u.date !== today) return Object.assign(blankUsage(today), total);
    // 舊版記錄沒有 todayUsd（那時只有 haiku 一種價），用舊公式補回來，
    // 免得升級當天的花費憑空消失
    if (typeof u.todayUsd !== 'number') {
      u.todayUsd = ((u.inTok || 0) * PRICES[GLOSS_MODEL].in
        + (u.outTok || 0) * PRICES[GLOSS_MODEL].out) / 1e6;
    }
    return Object.assign(blankUsage(today), u, total);
  }

  // meta.feature 是 'gloss' | 'trans' | 'ask'。本地這組計數器把三條路徑揉在一起，
  // 那對「今天還能不能再查」夠用，但推不出「哪部影片花最多」「提問到底佔多少」——
  // 而那正是有了 dashboard 之後想看的東西。所以雲端改成一次呼叫一列。
  //
  // 回傳這一筆的 client_id：提問那條路要拿它把花費掛到某一則回答上。
  function recordUsage(usage, model, meta) {
    const u = readUsage();
    const m = model || GLOSS_MODEL;
    const cost = modelCostUsd(m, usage);
    u.calls += 1;
    u.totalCalls += 1;
    u.todayUsd += cost;
    u.totalUsd += cost;
    if (usage) {
      u.inTok += usage.input_tokens || 0;
      u.outTok += usage.output_tokens || 0;
    }
    if (!pageWiped) storeSet(USAGE_KEY, u);
    updateUsageLabel();

    const clientId = newId();
    cloudPush([{
      id: `usage:${clientId}`,
      table: 'usage_events',
      row: {
        client_id: clientId,
        feature: (meta && meta.feature) || 'gloss',
        model: m,
        in_tok: (usage && usage.input_tokens) || 0,
        out_tok: (usage && usage.output_tokens) || 0,
        // 金額在寫入當下就換算好，跟本地那組同一個理由：多模型之後
        // token 數已經不足以還原花了多少錢
        cost_usd: Number(cost.toFixed(6)),
        video_id: getVideoId() || null,
        created_at: new Date().toISOString(),
      },
    }]);
    return clientId;
  }

  function checkDailyCap() {
    return readUsage().calls < state.glossDailyCap;
  }

  function usageCostUsd(u) {
    return u.todayUsd || 0;
  }

  function updateUsageLabel() {
    const u = readUsage();
    const node = document.getElementById('el-gloss-usage');
    if (node) {
      node.textContent = u.calls
        ? `今日 ${u.calls} 次 ≈ $${usageCostUsd(u).toFixed(4)}`
        : '今日 0 次';
    }
    // 提問視窗顯示的是「整體花費」：那才是使用者想知道的數字，
    // 今日多少對「這個功能到底花了我多少錢」沒有幫助
    const cost = document.getElementById('el-ask-cost');
    if (cost) {
      cost.textContent = `累計 $${(u.totalUsd || 0).toFixed(4)}`;
      cost.title = `全部功能（詞義／翻譯／提問）累計 ${u.totalCalls || 0} 次呼叫，`
        + `共約 $${(u.totalUsd || 0).toFixed(4)}；今日 ${u.calls} 次 ≈ $${usageCostUsd(u).toFixed(4)}`;
    }
  }

  // ---------- 詞庫維護：重查 / 匯出 / 匯入 ----------

  function updateGlossButtons() {
    const refresh = document.getElementById('el-gloss-refresh');
    if (refresh) {
      const n = glossState.stale.size;
      refresh.style.display = n ? '' : 'none';
      refresh.title = `把 ${n} 個舊版詞義重新送查（會花費 API 額度）`;
    }
    const ext = cacheBackend() === 'ext';
    for (const id of ['el-gloss-export', 'el-gloss-import']) {
      const node = document.getElementById(id);
      if (node) node.disabled = !ext;
    }
  }

  async function updateCacheLabel() {
    const node = document.getElementById('el-gloss-cache');
    if (!node) return;
    if (cacheBackend() !== 'ext') { node.textContent = ''; return; }
    const res = await callBridge({ type: 'cacheStats' }, CACHE_TIMEOUT_MS);
    if (!res || !res.ok) { node.textContent = ''; return; }
    const kb = Math.round((res.bytes || 0) / 1024);
    const sents = res.sents ? ` · 譯 ${res.sents} 句` : '';
    node.textContent = `詞庫 ${res.words} 字 / ${res.videos} 片${sents}${kb ? ` · ${kb}KB` : ''}`;
  }

  const EXPORT_FORMAT = 'echoloop-gloss';

  async function exportGlossCache() {
    if (cacheBackend() !== 'ext') { toast('EchoLoop：此環境沒有擴充功能儲存空間，無法匯出'); return; }
    const res = await callBridge({ type: 'cacheExport' }, 60000);
    if (!res || !res.ok) { toast('EchoLoop：詞庫匯出失敗'); return; }
    const payload = {
      format: EXPORT_FORMAT,
      version: 1,
      promptVersion: GLOSS_PROMPT_VERSION,
      exportedAt: new Date().toISOString(),
      words: res.words || {},
      videos: res.videos || {},
      // 譯文原本被靜靜漏掉：cacheExport 有回傳，cacheImport 也吃得下，
      // 只有這裡沒寫進檔案。匯出的人以為備份完整了，其實翻譯的錢沒被保住。
      trans: res.trans || {},
      // 提問回答只有這個檔可以救 —— 它不排進同步佇列，被 LRU 汰換掉就沒了
      // （見 background.js 的 askCacheGet）。上面那段譯文的教訓就在同一行：
      // cacheExport 回傳了、cacheImport 吃得下，漏的永遠是這裡。
      ask: res.ask || {},
    };
    await saveTextFile(`echoloop-gloss-${payload.exportedAt.slice(0, 10)}.json`,
      JSON.stringify(payload), 'application/json');
    const sents = Object.values(payload.trans)
      .reduce((n, e) => n + Object.keys(e.sents || {}).length, 0);
    const answers = Object.values(payload.ask)
      .reduce((n, e) => n + Object.keys(e.answers || {}).length, 0);
    toast(`EchoLoop：已匯出 ${Object.keys(payload.words).length} 個字`
      + (sents ? `、${sents} 句譯文` : '')
      + (answers ? `、${answers} 則回答` : ''));
  }

  function importGlossCache() {
    if (cacheBackend() !== 'ext') { toast('EchoLoop：此環境沒有擴充功能儲存空間，無法匯入'); return; }
    const input = el('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.style.display = 'none';
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.remove();
      if (!file) return;
      let data;
      try {
        data = JSON.parse(await file.text());
      } catch (e) {
        toast('EchoLoop：檔案不是有效的 JSON');
        return;
      }
      if (!data || data.format !== EXPORT_FORMAT || !data.words) {
        toast('EchoLoop：這不是 EchoLoop 詞庫檔');
        return;
      }
      toast('EchoLoop：詞庫匯入中…');
      const res = await callBridge({ type: 'cacheImport', data }, 120000);
      if (!res || !res.ok) { toast('EchoLoop：詞庫匯入失敗'); return; }
      toast(`EchoLoop：匯入完成 —— 新增 ${res.added}、更新 ${res.updated}、略過 ${res.skipped}`
        + (res.sents ? `、譯文 ${res.sents} 句` : '')
        + (res.answers ? `、回答 ${res.answers} 則` : ''));
      updateCacheLabel();
      loadAskCache();      // 匯進來的回答要立刻能命中，不必等換影片
      // 匯進來的字要立刻能用，重跑一次預跑把它們收進 runtime
      if (state.glossEnabled && state.cues.length) prepareGlossary();
    });
    document.body.appendChild(input);
    input.click();
  }

  // ---------- hover 互動 ----------

  let hoverTimer = null;
  let hoverSpan = null;
  let lastMouse = { x: 0, y: 0 };

  // 惰性切詞：不要在 renderCueList 時就把上千句切成 span，
  // 那會產生數萬個節點。等滑鼠真的進到這一行才切。
  function tokenizeRow(row) {
    if (row.dataset.tokenized) return;
    row.dataset.tokenized = '1';
    const node = row.querySelector('.el-cue-text');
    if (!node) return;
    const text = node.textContent;
    const frag = document.createDocumentFragment();
    let last = 0;
    // 字與字之間的標點包成 .el-gap：逐字高亮要讓它跟著前一個字一起亮（見 attachKaraoke），
    // 純文字節點掛不上 class。只有空白的就留成文字節點，少幾個沒用的 span
    const gap = (t) => (/\S/.test(t) ? el('span', 'el-gap', t) : document.createTextNode(t));
    for (const m of text.matchAll(TOKEN_RE)) {
      if (m.index > last) frag.appendChild(gap(text.slice(last, m.index)));
      const word = m[0];
      const key = normalizeWord(word);
      const skip = STOPWORDS.has(key) || NUM_RE.test(word);
      const span = el('span', skip ? 'el-w el-w-skip' : 'el-w', word);
      span.dataset.w = key;
      span.dataset.p = String(m.index);   // 句中的字元位置，選段時換算成時間
      frag.appendChild(span);
      last = m.index + word.length;
    }
    if (last < text.length) frag.appendChild(gap(text.slice(last)));
    node.replaceChildren(frag);
  }

  // 優先序：語境查詢結果 > 本地靜態詞表。
  // 本地詞表已降級成「等待語境結果時的暫代」與離線備援，不再是主要來源 ——
  // 它對 mean / run / right 這種多義字只能給無語境的並列詞條。
  function lookupGloss(key) {
    const rt = glossState.runtime.get(key);
    if (rt) return rt;
    const local = wordlistLookup(key);
    if (local) return { g: local, src: 'local' };
    return null;
  }

  function onCueListMouseMove(e) {
    lastMouse = { x: e.clientX, y: e.clientY };
  }

  function onCueListMouseOver(e) {
    const row = e.target.closest && e.target.closest('.el-cue');
    if (!row) return;
    // 選段模式也要切詞：沒有 span 就沒有單字可點，即使詞義是關的
    if (!state.glossEnabled && !state.pick) return;

    if (!row.dataset.tokenized) {
      tokenizeRow(row);
      if (!state.glossEnabled) return;
      // 切詞會換掉游標底下的節點，瀏覽器不會自動補一次 mouseover。
      // 直接用座標找出游標現在壓在哪個 span，避免使用者不動滑鼠就沒反應。
      const under = document.elementFromPoint(lastMouse.x, lastMouse.y);
      if (under && under.classList && under.classList.contains('el-w')) armHover(under);
      return;
    }

    if (!state.glossEnabled) return;
    const span = e.target.closest('.el-w');
    if (span && !span.classList.contains('el-w-skip')) armHover(span);
  }

  // 把一次點擊換算成單字。字幕列是惰性切詞的（見 tokenizeRow），沒切過的列
  // 點下去時 e.target 還是一整個文字節點；切完之後原本壓著的節點已經被換掉，
  // 所以改用座標重新找一次。手機沒有 mouseover，這條路徑是常態而不是例外。
  function wordSpanAt(row, e) {
    const fresh = !row.dataset.tokenized;
    if (fresh) tokenizeRow(row);
    const hit = fresh ? null : (e.target.closest ? e.target.closest('.el-w') : null);
    if (hit) return hit;
    const under = document.elementFromPoint(e.clientX, e.clientY);
    return under && under.closest ? under.closest('.el-w') : null;
  }

  // 選段模式下的點擊：吃掉整列的點擊（否則會順便跳播），把座標換算成單字。
  // 註冊在 capture 階段，才搶得到 問 / 譯 這些按鈕自己的 handler。
  function onCueListClickCapture(e) {
    if (!state.pick) return;
    const row = e.target.closest && e.target.closest('.el-cue');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();

    const span = wordSpanAt(row, e);
    if (!span) return;
    pickWord(Number(row.dataset.index), Number(span.dataset.p), span.textContent);
  }

  // 字與字之間的那一格空白、句號後面那半格都不在 .el-w 裡，但點在那裡顯然還是
  // 在點句子。左右各探 4px，碰得到同一列的字就算數 —— 少了這一步，稍微偏一點點
  // 到字縫上就會跳播，而那正是使用者最容易點到的地方。
  function nearWordSpan(row, e) {
    for (const dx of [-4, 4]) {
      const node = document.elementFromPoint(e.clientX + dx, e.clientY);
      const w = node && node.closest ? node.closest('.el-w') : null;
      if (w && row.contains(w)) return true;
    }
    return false;
  }

  // 非選段時點字幕列順便複製：壓在單字上就複製那個字，壓在空白處（時間欄、
  // 句子右邊的留白、換行後那半列）就複製整句，壓在譯文那一列就複製譯文。
  //
  // 回傳 true 表示「這一下是衝著文字來的」，呼叫端就不要跳播。壓在字上通常是
  // 想把那個字撈出來看，不是想聽；跳播會把影片扯走，還得再拉回來。想聽就點
  // 同一列的空白處 —— 時間欄、句尾右邊的留白都算。
  function copyOnCueClick(e, row, cue) {
    // 使用者自己拉了一段文字要複製時，別搶他的剪貼簿，也別跳播
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return true;

    const trans = e.target.closest && e.target.closest('.el-cue-trans');
    if (trans) { copyText(trans.textContent, '已複製譯文'); return true; }

    const span = wordSpanAt(row, e);
    if (span) {
      copyText(span.textContent, `已複製「${span.textContent}」`);
      return true;
    }
    copyText(cue.text, '已複製整句');
    return nearWordSpan(row, e);   // 夾在字縫裡也算點在句子上，不跳播
  }

  function updatePickUI() {
    const picking = Boolean(state.pick);
    const mode = picking ? state.pick.mode : null;
    const sidebar = document.getElementById('el-sidebar');
    if (sidebar) sidebar.classList.toggle('el-picking', picking);
    const btn = document.getElementById('el-pick-btn');
    if (btn) btn.classList.toggle('el-btn-on', mode === 'seg');
    // 面板上那顆「AI 提問」已經沒了（工作區合併成一顆鈕），圈字的入口剩下提問
    // 那半的「選取字幕」與快捷鍵 H
    const pickAsk = document.getElementById('el-ask-pick');
    if (pickAsk) pickAsk.classList.toggle('el-btn-on', mode === 'ask');

    document.querySelectorAll('.el-w-from').forEach(n => n.classList.remove('el-w-from'));
    const from = state.pick && state.pick.from;
    if (from) {
      const mark = document.querySelector(
        `#el-cue-list .el-cue[data-index="${from.ci}"] .el-w[data-p="${from.pos}"]`);
      if (mark) mark.classList.add('el-w-from');
    }

    // 以前這裡還有一條「點字幕上的第一個單字…」的提示列，挑字時從字幕上方彈出來，
    // 把整個清單往下推一列。v0.53.0 拿掉：起點已經有藍底標著，取消改成點字幕以外的
    // 地方（onPickOutside），那條列只剩把字幕推來推去的作用。
  }

  // 挑字中點到字幕清單以外的地方＝取消。capture 階段攔 pointerdown：點的若是會
  // stopPropagation 的東西（播放器、YouTube 的按鈕）也收得到。開始挑字的那兩顆鈕
  // 除外 —— 它們本來就是「再按一次取消」，這裡先取消的話那一下 click 又會重新開始。
  function onPickOutside(e) {
    if (!state.pick) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('#el-cue-list, #el-ask-pick, #el-pick-btn, #el-ai-mode-btn')) return;
    // AI 互動模式：點別處（打追問、按建議、調模型）不該離開模式，只把圈到一半的起點放掉
    if (state.aiMode && state.pick.mode === 'ask') {
      if (state.pick.from) { state.pick.from = null; updatePickUI(); }
      return;
    }
    cancelPick(state.pick.mode === 'ask' ? '取消選取' : '取消選段');
  }

  function armHover(span) {
    // v0.63 前選段／AI 互動模式下不出詞義（怕蓋住下一個要點的字）。但圈字的當下正是
    // 最想知道某個字意思的時候；方塊本身 pointer-events: none，點擊會穿過去，
    // 遮字的問題交給「上方／左側」的位置設定。
    if (span === hoverSpan) return;
    cancelHover();
    hoverSpan = span;
    hoverTimer = setTimeout(() => showGlossFor(span), HOVER_DELAY_MS);
  }

  function cancelHover() {
    clearTimeout(hoverTimer);
    hoverTimer = null;
    hoverSpan = null;
  }

  function onCueListMouseOut(e) {
    const span = e.target.closest && e.target.closest('.el-w');
    if (!span) return;
    cancelHover();
    hideGloss();
  }

  async function showGlossFor(span) {
    const key = span.dataset.w;
    if (!key) return;
    const hit = lookupGloss(key);
    if (hit) {
      renderGloss(span, span.textContent, hit.g, hit.stale ? 'stale' : hit.src);
      return;
    }
    // 預跑漏掉的字才走到這裡（罕見字、換字幕軌、預跑還沒跑完）。
    //
    // 這裡一定要給回饋。先前為了避免干擾改成靜默 return，結果是「hover 沒反應」，
    // 使用者看起來就像功能卡死 —— 沒有 API Key 是最常見的情況，而那正是最需要
    // 明確告知的時候。
    const blocked = llmBlockReason();
    if (blocked) {
      renderGloss(span, span.textContent, blocked, 'none');
      return;
    }

    renderGloss(span, span.textContent, '…', 'loading');
    const row = span.closest('.el-cue');
    const ctx = row ? row.querySelector('.el-cue-text')?.textContent || '' : '';
    const res = await callBridge({ type: 'gloss', entries: [{ i: 0, word: span.textContent, ctx }] });
    if (!res || !res.ok) {
      handleGlossError(res);
      if (hoverSpan === span) renderGloss(span, span.textContent, '（查詢失敗）', 'none');
      return;
    }
    recordUsage(res.usage, null, { feature: 'gloss' });
    const item = (res.items || [])[0];
    const g = (item?.g || '').trim();
    if (g) {
      const amb = Boolean(item.amb);
      glossState.runtime.set(key, { g, src: 'llm', amb });
      glossState.stale.delete(key);
      // 與預跑同一條規則：多義字不進全域快取。這條路徑不寫單片快取
      // （每次 hover 重寫整包不划算），下次預跑會把它一起存進去。
      if (!amb) cachePutMany([{ word: key, g }]);
    }
    // 使用者可能已經移開滑鼠。結果照樣寫進快取（token 已經付了），只是不顯示。
    if (hoverSpan === span) renderGloss(span, span.textContent, g || '（查無詞義）', g ? 'llm' : 'none');
  }

  function ensureGlossNode() {
    let node = document.getElementById('el-gloss');
    if (!node) {
      node = el('div', 'el-gloss');
      node.id = 'el-gloss';
      uiRoot().appendChild(node);
    }
    return node;
  }

  const SRC_LABEL = {
    // 標示詞義來源，讓使用者一眼看出這條是否有考慮語境
    local: '靜態詞表 · 未依語境', cache: '已查過', llm: '依語境',
    stale: '已查過 · 舊版詞庫', loading: '', none: '',
  };

  function renderGloss(span, word, gloss, src) {
    const node = ensureGlossNode();
    node.replaceChildren();
    node.append(el('div', 'el-gloss-word', word), el('div', 'el-gloss-text', gloss));
    if (SRC_LABEL[src]) node.appendChild(el('div', 'el-gloss-src', SRC_LABEL[src]));
    node.style.display = '';

    const rect = span.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    let left, top;
    if (state.glossPos === 'above') {
      // 該字正上方、水平置中；上面放不下（字在視窗最頂）就改放在字的下方
      left = rect.left + rect.width / 2 - box.width / 2;
      top = rect.top - box.height - 6;
      if (top < 8) top = rect.bottom + 6;
    } else {
      // 錨在側欄左緣、與該字垂直對齊
      const sidebar = document.getElementById('el-sidebar');
      const sidebarLeft = sidebar ? sidebar.getBoundingClientRect().left : window.innerWidth;
      left = sidebarLeft - box.width - 10;
      top = rect.top + rect.height / 2 - box.height / 2;
    }
    // 夾在視窗範圍內
    left = Math.max(8, Math.min(left, window.innerWidth - box.width - 8));
    top = Math.max(8, Math.min(top, window.innerHeight - box.height - 8));
    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(top)}px`;
  }

  function hideGloss() {
    const node = document.getElementById('el-gloss');
    if (node) node.style.display = 'none';
  }

  // ---------- 字幕與 AI 提問：同一個工作區 ----------
  //
  // 這兩塊本來是兩個各自浮動的視窗。分開的代價是每次要對照「這句話」與「AI 怎麼
  // 說」都得自己把兩個視窗喬到不重疊，而它們的內容是同一件事的兩半 —— 圈的字從
  // 字幕來，答案要配著字幕看。
  //
  // 現在是上下兩塊放在同一個容器（#el-stack）裡，中間一條線拖著調比例；容器才是
  // 那個「視窗」：拖曳、拉大小、貼齊右側、記住位置，全都是容器的事，上下兩塊只
  // 負責自己的內容。手機版沿用既有的 #el-dock，規則一樣（見 layoutMobileDock）。

  // 與 content.css 的 #el-stack.el-floating min-width/min-height 同步
  const STACK_MIN_W = 260;
  const STACK_MIN_H = 260;

  // 浮動工作區能拉到多矮。提問跟字幕分同一個容器（黏著、開著）時維持 STACK_MIN_H ——
  // 上下排時字幕只分到 splitRatio（至少 1/4），容器再矮兩邊都不能用；左右排時提問
  // 也跟著一樣矮。提問分離或收起時容器裡只剩字幕，就讓它矮到只剩**一行字**：
  // 字幕欄上方露出的每一列（標題列、工具列、精簡細條、選段列……）＋ 清單
  // 上緣 ＋ 一句的上緣 padding ＋ 一行的行高。下緣的 padding 不算：算進去的話，同一句
  // 換到第二行的字會從那幾 px 露出半截。量的是當下的樣子，所以精簡模式、字級都算得對。
  function stackMinHeight() {
    const sidebar = document.getElementById('el-sidebar');
    const askShares = state.askOpen && !askIsDetached();
    if (!sidebar || askShares) return STACK_MIN_H;
    const list = document.getElementById('el-cue-list');
    let h = 2 * STACK_BORDER_PX;
    for (const c of sidebar.children) {
      if (c === list || c.classList.contains('el-rz') || c.classList.contains('el-follow-pill')) continue;
      h += c.offsetHeight;   // 藏起來的是 0
    }
    if (list) {
      const ls = getComputedStyle(list);
      h += parseFloat(ls.paddingTop);
      const cue = list.querySelector('.el-cue');
      const cs = getComputedStyle(cue || list);
      const lineH = parseFloat(cs.lineHeight) || state.textSize * 1.45;
      h += (cue ? parseFloat(cs.paddingTop) : 0) + lineH;
    }
    return Math.ceil(h);
  }

  // 字幕與提問掛在哪裡：手機版是底部 dock，桌面版是右側工作區
  function workHost() {
    if (IS_MOBILE_YT) return mobileHost();
    let stack = document.getElementById('el-stack');
    if (stack) return stack;
    stack = el('div', 'el-stack');
    stack.id = 'el-stack';
    if (state.aiMode) stack.classList.add('el-ai-mode');
    stack.appendChild(buildSplitBar());

    // 貼齊右側時用左緣的把手調寬度（浮動時改用四個角，可同時改寬高）
    const grip = el('div', 'el-stack-grip');
    grip.title = '拖曳調整工作區寬度';
    grip.addEventListener('pointerdown', (e) => onGripDown(e, stack));
    stack.appendChild(grip);

    uiRoot().appendChild(stack);
    applyDockedWidth(stack);
    // 浮動之後四個角都能拉；貼齊右側時 guard 擋掉（那時寬度走左緣把手）
    makeResizable(stack, {
      minW: STACK_MIN_W,
      minH: stackMinHeight,
      guard: (node) => node.classList.contains('el-floating'),
      onDone: saveStackBox,
    });
    applyStackBox(stack);
    applyUiAlpha();
    applyAskLayout();
    // 尺寸跟位置一起記住
    let sizeTimer = null;
    new ResizeObserver(() => {
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(saveStackBox, 300);
    }).observe(stack);
    stack.style.display = panelShown(state.workOpen) ? '' : 'none';
    return stack;
  }

  function buildSidebar() {
    let sidebar = document.getElementById('el-sidebar');
    if (sidebar) sidebar.remove();
    sidebar = el('aside', 'el-sidebar');
    sidebar.id = 'el-sidebar';
    if (state.aiMode) sidebar.classList.add('el-ai-mode');
    if (IS_MOBILE_YT) sidebar.classList.add('el-mobile');

    const header = el('div', 'el-sidebar-header');
    if (!IS_MOBILE_YT) header.title = '按住拖曳；雙擊回到右側';
    const title = el('span', 'el-sidebar-title', 'EchoLoop 字幕');

    const trackSelect = el('select', 'el-track-select');
    trackSelect.id = 'el-track-select';
    trackSelect.title = '選擇字幕軌';
    trackSelect.addEventListener('change', () => {
      state.trackIndex = Number(trackSelect.value);
      refreshOtherTrackSelect();
      loadCues();
    });

    // 工作區只有這一顆關閉鈕（提問那半沒有）：關的是整塊，兩顆長得一樣卻做同一件事
    // 只會讓人以為其中一顆是「只關提問」
    const closeBtn = el('button', 'el-btn el-close-btn', '✕');
    closeBtn.title = '關閉字幕與 AI 提問（快捷鍵 U / H）';
    closeBtn.addEventListener('click', () => toggleWorkspace(false));

    // 提問那半收起來之後的入口；開著的時候藏起來（見 applyAskLayout）
    const askOpenBtn = el('button', 'el-btn el-btn-sm el-ask-open-btn', 'AI');
    askOpenBtn.id = 'el-ask-open-btn';
    askOpenBtn.title = '叫回 AI 提問';
    askOpenBtn.addEventListener('click', () => setAskOpen(true));

    // 精簡模式：收掉這一列與下面的工具列，只留字幕。主面板的「精簡」鈕或雙擊
    // 頂端那條細把手回來（見 setSubCompact）
    const compactBtn = el('button', 'el-btn el-btn-sm el-btn-quiet', '精簡');
    compactBtn.title = '只留字幕列表（主面板的「精簡」鈕或雙擊頂端細條回來）';
    compactBtn.addEventListener('click', () => setSubCompact(true));
    if (IS_MOBILE_YT) compactBtn.style.display = 'none';

    header.append(title, trackSelect, askOpenBtn, compactBtn, closeBtn);

    // 精簡模式下標題列不見了，拖曳把手就是這一條細帶（平常藏起來）
    const compactGrip = el('div', 'el-compact-grip');
    compactGrip.title = '按住拖曳工作區；雙擊離開精簡模式';

    // 工具列：標題列已經很擠，全部翻譯與進度另起一列
    const tools = el('div', 'el-sidebar-tools');
    const transAllBtn = el('button', 'el-btn el-btn-sm', '全部翻譯');
    transAllBtn.id = 'el-trans-all';
    transAllBtn.addEventListener('click', toggleTranslateAll);
    // 清除擺在最右邊、與「全部翻譯」之間隔著狀態文字：它是破壞性操作，
    // 不該跟主要動作黏在一起讓人手滑點到
    const transClearBtn = el('button', 'el-btn el-btn-sm el-btn-quiet', '清除譯文');
    transClearBtn.id = 'el-trans-clear';
    transClearBtn.addEventListener('click', clearVideoTranslations);
    // 「下載全文」（帶時間戳與譯文）在 v0.41.0 拿掉了，只留要讀的稿子
    const plainBtn = el('button', 'el-btn el-btn-sm', '下載英文字幕 txt');
    plainBtn.id = 'el-dl-plain';
    // 包一層箭頭函式：listener 會收到 click event，別讓它變成某個參數
    plainBtn.addEventListener('click', () => downloadPlainTranscript());
    // 手機版存不了檔（saveTextFile 在那裡本來就改成複製），兩顆會做一模一樣的事，
    // 所以只留複製那顆
    if (nativeBridge) plainBtn.style.display = 'none';
    const copyBtn = el('button', 'el-btn el-btn-sm', '複製英文字幕');
    copyBtn.id = 'el-copy-plain';
    copyBtn.addEventListener('click', () => copyPlainTranscript());
    // 其他語言用選單而不是按鈕：要問的是「哪一條」，一顆按鈕回答不了。選完立刻
    // 下載並跳回提示字，同一條可以再選一次
    const langSelect = el('select', 'el-dl-lang');
    langSelect.id = 'el-dl-lang';
    langSelect.title = '把另一條字幕軌（例如中文）存成純文字稿，依語意分段（會呼叫一次 API），不切換字幕欄';
    langSelect.addEventListener('change', () => {
      const v = langSelect.value;
      langSelect.value = '';
      if (v !== '') downloadOtherTrack(Number(v));
    });
    const transStatus = el('span', 'el-trans-status');
    transStatus.id = 'el-trans-status';
    tools.append(transAllBtn, plainBtn, copyBtn, langSelect, transStatus, transClearBtn);

    // 已存的選段：擺在字幕上方，跟挑字的地方在同一個視窗裡
    const segList = el('div', 'el-seg-list');
    segList.id = 'el-seg-list';
    segList.style.display = 'none';

    const list = el('div', 'el-cue-list');
    list.id = 'el-cue-list';
    // 事件委派：不要每個字都綁 listener，一部影片可能有上萬個 span
    list.addEventListener('mousemove', onCueListMouseMove);
    list.addEventListener('mouseover', onCueListMouseOver);
    list.addEventListener('mouseout', onCueListMouseOut);
    list.addEventListener('mouseleave', () => { cancelHover(); hideGloss(); });
    // 膠囊不吃滑鼠（pointer-events: none，見 content.css），點它要從清單這裡用座標判斷。
    // 要排在 onCueListClickCapture 前面：同一個元素上的 capture 依註冊順序跑，點在膠囊上
    // 時要先攔下來，不能讓挑字、跳播、複製也跟著動
    list.addEventListener('pointerdown', onPillPointerDown, true);
    list.addEventListener('click', onPillClick, true);
    list.addEventListener('pointermove', onPillHover);
    list.addEventListener('pointerleave', () => setPillHover(false));
    list.addEventListener('click', onCueListClickCapture, true);
    // 使用者自己捲字幕＝想看別的地方，暫停跟隨（見 pauseFollow）。只聽「人」才會
    // 發出的事件：scroll 事件分不出是人捲的還是 scrollIntoView 捲的
    list.addEventListener('wheel', pauseFollow, { passive: true });
    list.addEventListener('touchmove', pauseFollow, { passive: true });
    list.addEventListener('pointerdown', (e) => {
      // 捲軸不屬於任何一列，點／拖捲軸時 target 是清單本身，而且落在 clientWidth 外
      if (e.target === list && e.offsetX >= list.clientWidth) pauseFollow();
    });
    list.addEventListener('scroll', () => { if (state.followPaused) updateFollowPill(); }, { passive: true });

    const followPill = el('button', 'el-follow-pill');
    followPill.id = 'el-follow-pill';
    followPill.type = 'button';
    followPill.title = '回到目前播放的字幕並繼續跟隨';
    // 滑鼠點不到它（pointer-events: none），這條只剩鍵盤：Tab 到它按 Enter／空白
    followPill.addEventListener('click', resumeFollow);

    sidebar.append(compactGrip, header, tools, segList, list, followPill);
    // 游標在字幕面板裡，滾輪就只捲面板。少了這道，兩種情況會捲到 YouTube 頁面：
    // 游標在標題列、工具列、膠囊這些捲不動的地方；或清單已經捲到頂／底（瀏覽器會把
    // 捲動串給外層）。後者交給 CSS 的 overscroll-behavior: contain，這裡處理前者
    sidebar.addEventListener('wheel', (e) => onPanelWheel(e, sidebar, list, pauseFollow), { passive: false });
    const host = workHost();
    host.appendChild(sidebar);
    if (!IS_MOBILE_YT) {
      // 拖的是整個工作區，把手是這一列標題（提問那半的標題列不拖，見 buildAskPanel）
      makeDraggable(host, header, { onGrab: floatStack, onDrop: saveStackBox });
      makeDraggable(host, compactGrip, { onGrab: floatStack, onDrop: saveStackBox });
      compactGrip.addEventListener('dblclick', () => setSubCompact(false));
      // 雙擊標題列回到貼齊右側的原樣 —— 拖遠了不必自己慢慢喬回去
      header.addEventListener('dblclick', (e) => {
        if (e.target.closest('button, select, input, label')) return;
        dockStack(host);
      });
    }
    sidebar.style.display = panelShown(state.workOpen) ? '' : 'none';
    applyAskLayout();
    // grow 一定要寫進去：兩塊的 flex-basis 都是 0，沒有 grow 就一起塌成 0 高
    applySplit();
    // 工作區到這一刻才存在，控制面板可用的寬度得重算一次（buildPanel 跑在前面）
    applyPanelWidthLimit(document.getElementById('el-panel'));
    refreshTrackSelect();
    updateTransAllBtn();
    renderSegList();
    updatePickUI();
    layoutMobileDock();
  }

  // 工作區預設是貼齊右側、滿版高度的側欄；一旦拖動就改成可自由擺放的浮動視窗。
  // 兩者的差別只在這個 class 與幾個 inline 樣式，狀態靠 state.stackPos 記住。
  function floatStack(stack) {
    if (stack.classList.contains('el-floating')) return;
    const r = stack.getBoundingClientRect();
    stack.classList.add('el-floating');
    stack.style.width = `${r.width}px`;
    // 滿版高度的側欄浮起來會高過整個視埠，拖到哪都有一半在畫面外，先縮到 70%
    stack.style.height = `${Math.min(r.height, Math.round(window.innerHeight * 0.7))}px`;
    stack.style.left = `${r.left}px`;
    stack.style.top = `${r.top}px`;
    stack.style.right = 'auto';
    stack.style.bottom = 'auto';
    // 浮起來就不再佔著右緣，那段寬度還給控制面板
    applyPanelWidthLimit(document.getElementById('el-panel'));
  }

  function dockStack(stack) {
    if (!stack.classList.contains('el-floating')) return;
    stack.classList.remove('el-floating');
    for (const prop of ['left', 'top', 'right', 'bottom', 'width', 'height']) {
      stack.style.removeProperty(prop);
    }
    state.stackPos = null;
    saveSettings();
    applyDockedWidth(stack);   // 貼回去之後仍用使用者自己調過的寬度
    widenDockedStack(stack);
    applyPanelWidthLimit(document.getElementById('el-panel'));   // 右緣又被佔走了
    toast('字幕已回到右側');
  }

  function stackMaxWidth() {
    return Math.max(STACK_MIN_W, Math.min(900, window.innerWidth - 120));
  }

  function applyDockedWidth(stack) {
    if (!stack || stack.classList.contains('el-floating')) return;
    if (!state.stackWidth) return;
    stack.style.width = `${clamp(state.stackWidth, STACK_MIN_W, stackMaxWidth())}px`;
  }

  // 左緣把手：貼齊右側時只改寬度（右邊是釘死的，所以往左拖 = 變寬）
  function onGripDown(e, stack) {
    if (stack.classList.contains('el-floating')) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = stack.getBoundingClientRect().width;
    const onMove = (ev) => {
      const w = clamp(startW - (ev.clientX - startX), STACK_MIN_W, stackMaxWidth());
      stack.style.width = `${w}px`;
      applyPanelWidthLimit(document.getElementById('el-panel'));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      state.stackWidth = stack.getBoundingClientRect().width;
      saveSettings();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function applyStackBox(stack) {
    const box = state.stackPos;
    if (!stack || !box) return;
    stack.classList.add('el-floating');
    if (box.width) stack.style.width = `${box.width}px`;
    if (box.height) stack.style.height = `${box.height}px`;
    const p = clampPos(box, box.width || stack.offsetWidth);
    stack.style.left = `${p.left}px`;
    stack.style.top = `${p.top}px`;
    stack.style.right = 'auto';
    stack.style.bottom = 'auto';
  }

  function saveStackBox() {
    const stack = document.getElementById('el-stack');
    if (!stack || !stack.classList.contains('el-floating')) return;
    const r = stack.getBoundingClientRect();
    if (!r.width || !r.height) return;   // 關起來（display:none）時量到的是 0，別把記住的尺寸洗掉
    state.stackPos = { left: r.left, top: r.top, width: r.width, height: r.height };
    saveSettings();
  }

  function refreshTrackSelect() {
    const select = document.getElementById('el-track-select');
    if (!select) return;
    select.replaceChildren();
    state.tracks.forEach((t, i) => {
      const opt = el('option', null, trackLabel(t));
      opt.value = String(i);
      select.appendChild(opt);
    });
    if (state.trackIndex >= 0) select.value = String(state.trackIndex);
    select.style.display = state.tracks.length ? '' : 'none';
    refreshOtherTrackSelect();
  }

  function renderCueList() {
    const listNode = document.getElementById('el-cue-list');
    if (!listNode) return;
    listNode.replaceChildren();
    if (!state.cues.length) {
      listNode.appendChild(el('div', 'el-empty', '此字幕軌沒有內容'));
      return;
    }
    const frag = document.createDocumentFragment();
    state.cues.forEach((cue, i) => {
      const row = el('div', 'el-cue');
      row.dataset.index = String(i);

      const askBtn = el('button', 'el-btn el-cue-ask', '問');
      askBtn.title = '直接請 AI 解釋這一句（會呼叫 API）';
      askBtn.addEventListener('click', (e) => {
        e.stopPropagation();      // 不要順便跳播
        askCue(i);
      });

      const time = el('span', 'el-cue-time', fmtTime(cue.start));
      const text = el('span', 'el-cue-text', cue.text);

      row.append(askBtn, time, text);
      row.addEventListener('click', (e) => {
        if (copyOnCueClick(e, row, cue)) return;   // 點在字上：只複製，不跳播
        const video = getVideo();
        if (!video) return;
        // 點一句跳過去播＝「從這裡開始聽」，跟隨跟著恢復。這一句本來就在眼前，
        // 不必再捲；不恢復的話，播下去字幕會一路跑出畫面
        if (state.followPaused) { state.followPaused = false; updateFollowPill(); }
        video.currentTime = cue.start;
        video.play();
      });
      frag.appendChild(row);
    });
    listNode.appendChild(frag);
    updatePickUI();
    updateTransAllBtn();
  }

  // 存起來的片段平常只佔一條細橫條，滑鼠移過去才展開。
  //
  // 展開的清單是覆蓋在字幕上，不是把字幕往下推 —— 推的話游標底下的那一句會
  // 跟著位移，正要點的字就跑掉了（選段指示列出現時就是這個毛病）。
  // 觸控沒有 hover，所以橫條也吃點擊：點一下釘住展開，再點一下收起來。
  function renderSegList() {
    const node = document.getElementById('el-seg-list');
    if (!node) return;
    node.replaceChildren();
    if (!state.segLoops.length) {
      node.style.display = 'none';
      node.classList.remove('el-seg-open');
      return;
    }
    node.style.display = '';

    const bar = el('div', 'el-seg-bar');
    bar.append(el('span', 'el-seg-count', `選段 ${state.segLoops.length}`));
    const now = activeSeg();
    // 收起來的時候也要看得出正在循環哪一段，否則得展開才知道
    bar.append(now
      ? el('span', 'el-seg-now', `● ${fmtTime(now.start)}–${fmtTime(now.end)}`)
      : el('span', 'el-seg-hint', '滑過展開'));
    bar.addEventListener('click', () => node.classList.toggle('el-seg-open'));
    node.appendChild(bar);

    const items = el('div', 'el-seg-items');
    node.appendChild(items);

    for (const seg of state.segLoops) {
      const on = seg.id === state.activeSegId;
      const row = el('div', on ? 'el-seg el-seg-on' : 'el-seg');
      const play = el('button', 'el-btn el-btn-sm el-seg-play', on ? '■' : '↻');
      play.title = on ? '停止循環' : '循環這一段';
      play.addEventListener('click', () => toggleSeg(seg.id));
      const time = el('span', 'el-seg-time', `${fmtTime(seg.start)}–${fmtTime(seg.end)}`);
      const text = el('span', 'el-seg-text', seg.text || '（無文字）');
      text.title = seg.text || '';
      const del = el('button', 'el-btn el-btn-sm el-btn-quiet', '✕');
      del.title = '刪除這一組';
      del.addEventListener('click', () => deleteSeg(seg.id));
      // 整列都可以點來開關循環，只有刪除鈕例外
      row.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        toggleSeg(seg.id);
      });
      row.append(play, time, text, del);
      items.appendChild(row);
    }
  }

  // 字幕與 AI 提問是同一塊工作區的上下兩半，所以只有一個開關。
  //
  // 以前是兩顆按鈕、兩個 state 旗標。分開沒有換到任何東西：想問的東西一定是從
  // 字幕圈出來的，所以「只開提問」的那半分鐘裡使用者做的第一件事就是再去開字幕；
  // 反過來「只開字幕」時按下「問」，提問視窗照樣會自己彈出來。等於兩顆鈕的四種
  // 組合裡，只有兩種真的會停留。
  function toggleWorkspace(open) {
    const sidebar = document.getElementById('el-sidebar');
    if (!sidebar) return;
    // 從 state 反轉，不要從 display 反推：整體隱藏時 display 一律是 none，
    // 反推會誤判成「現在是關的」，於是按鍵怎麼按都只會開、開不了關。
    state.workOpen = open != null ? open : !state.workOpen;
    // 明確要開（按鈕或快捷鍵）就代表要看得到它，順手解除整體隱藏
    if (state.workOpen) { state.panelHidden = false; expandFromMini(); }
    // 關掉就沒有字幕可以點了，挑字模式跟著結束（兩種模式都靠字幕列），AI 互動也是
    else {
      if (state.aiMode) setAiMode(false);
      if (state.pick) cancelPick(null);
    }
    saveSettings();
    applyPanelVisibility();
    if (state.workOpen) {
      if (!state.cues.length) loadCues();
      renderAsk();
      updateUsageLabel();
    }
  }

  // ---------- 跟隨（v0.61.0 起不再是勾選框） ----------
  //
  // 以前標題列有「跟隨」勾選框，要往回翻字幕就得先去取消勾、看完再勾回來 —— 多數人
  // 不知道它在那，只覺得字幕一直被拉走。現在跟隨永遠是預設，使用者一捲（滾輪、觸控、
  // 捲軸）就暫停，字幕下方浮出一顆半透明的膠囊鈕，點了回到目前那句並繼續跟隨。
  // 狀態不存：重開頁面一定是跟隨中。
  function pauseFollow() {
    // 捲回去的半路上使用者又自己捲了：停掉動畫，不要跟他搶
    stopFollowAnim();
    if (state.followPaused || !state.cues.length) return;
    state.followPaused = true;
    updateFollowPill();
  }

  function resumeFollow() {
    state.followPaused = false;
    updateFollowPill();
    const listNode = document.getElementById('el-cue-list');
    const row = listNode && listNode.querySelector('.el-cue.el-cue-active');
    if (!row) return;
    const tight = listNode.clientHeight < row.offsetHeight * 1.5;
    const lr = listNode.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const max = listNode.scrollHeight - listNode.clientHeight;
    const target = clamp(listNode.scrollTop + (rr.top - lr.top)
      - (tight ? 0 : (listNode.clientHeight - rr.height) / 2), 0, Math.max(0, max));
    animateScroll(listNode, target);
  }

  // 「回到當前字幕」自己捲，不用 scrollIntoView smooth：那個速度由瀏覽器決定，調不了。
  // 時間是 Chrome 原本曲線的 0.18 倍。v0.61.3 在假 watch 頁量 Chrome 的 smooth：
  // 321px ≈ 431ms、1321px ≈ 1127ms、2595px ≈ 1191ms（約 1.2s 封頂），近似成
  // min(1200, 207 + 0.7·距離)，再 ×0.18。v0.61.4 的 2/3、v0.61.5 的 0.3 都還嫌慢。
  // 播放中的自動跟隨仍用 scrollIntoView，沒有改。
  let followAnim = 0;

  function stopFollowAnim() {
    if (followAnim) cancelAnimationFrame(followAnim);
    followAnim = 0;
  }

  function animateScroll(node, target) {
    stopFollowAnim();
    const from = node.scrollTop;
    const dist = target - from;
    if (Math.abs(dist) < 1) return;
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) { node.scrollTop = target; return; }
    const dur = Math.min(216, 37 + 0.126 * Math.abs(dist));
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / dur);
      node.scrollTop = from + dist * ease(t);
      followAnim = t < 1 ? requestAnimationFrame(step) : 0;
    };
    followAnim = requestAnimationFrame(step);
  }

  // 字幕那半與 AI 提問那半共用（v0.61.8 起提問也接管）。從游標底下往上找，路上有
  // 東西還能往這個方向捲就交給瀏覽器（清單本身、展開的選段清單、提問輸入框）；都捲
  // 不動就攔下來轉給這半的主清單。onForward：轉過去之後要做的事（字幕是暫停跟隨）
  function onPanelWheel(e, root, list, onForward) {
    if (e.ctrlKey || !e.deltaY) return;            // ctrl+滾輪是縮放；橫向的不管
    for (let n = e.target; n && n !== root; n = n.parentElement) {
      if (n === list) {
        // 清單自己捲，撞到邊由 CSS 擋住串接。但內容少到不滿一頁時清單根本捲不動，
        // overscroll-behavior 不作用，捲動照樣串給頁面 —— 那種情況往下攔掉
        if (list.scrollHeight > list.clientHeight) return;
        break;
      }
      if (n.scrollHeight > n.clientHeight && /auto|scroll/.test(getComputedStyle(n).overflowY)) {
        const canDown = n.scrollTop + n.clientHeight < n.scrollHeight - 1;
        if (e.deltaY > 0 ? canDown : n.scrollTop > 0) return;
      }
    }
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? list.clientHeight : 1;
    const before = list.scrollTop;
    list.scrollTop += e.deltaY * unit;
    if (onForward && list.scrollTop !== before) onForward();
  }

  // ---------- 膠囊的點擊與 hover（從清單用座標判斷） ----------
  //
  // v0.61.6–0.61.8 膠囊是一顆普通按鈕，滾輪落在它上面時要靠 JS 攔下來轉給清單。
  // 實際用觸控板／Magic Mouse 時還是會捲到 YouTube 頁面：點完膠囊後游標落在清單上，
  // 一捲就暫停跟隨、膠囊立刻在游標底下冒出來，同一個手勢後面的事件（含慣性）落到
  // 膠囊上。膠囊不在清單裡，瀏覽器把捲動交給頁面，而手勢中途的事件不一定還能
  // preventDefault。用滑鼠滾輪一格一格送的測試重現不出來。
  //
  // 所以膠囊乾脆不參與命中判定：滾輪永遠落在底下的清單，由清單原生捲動，撞到邊由
  // overscroll-behavior: contain 擋住 —— 完全不靠能不能取消事件。點擊與 hover 改由
  // 清單依座標判斷。
  function pillHit(e) {
    if (!state.followPaused) return false;
    const pill = document.getElementById('el-follow-pill');
    if (!pill) return false;
    const r = pill.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  }

  function onPillPointerDown(e) {
    if (!pillHit(e)) return;
    e.preventDefault();               // 不要順便選到底下的字幕文字
    e.stopImmediatePropagation();
  }

  function onPillClick(e) {
    if (!pillHit(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();     // 不要觸發底下那句的挑字／跳播／複製
    setPillHover(false);
    resumeFollow();
  }

  function onPillHover(e) {
    setPillHover(pillHit(e));
  }

  function setPillHover(on) {
    const pill = document.getElementById('el-follow-pill');
    const list = document.getElementById('el-cue-list');
    if (pill) pill.classList.toggle('el-follow-hover', on);
    if (list) list.classList.toggle('el-over-pill', on);
  }

  // 膠囊上的箭頭指向目前播放那句在哪個方向；那句就在畫面上時不畫箭頭
  function updateFollowPill() {
    const pill = document.getElementById('el-follow-pill');
    if (!pill) return;
    const show = state.followPaused;
    pill.classList.toggle('el-follow-show', show);
    pill.tabIndex = show ? 0 : -1;
    if (!show) return;
    const listNode = document.getElementById('el-cue-list');
    const row = listNode && listNode.querySelector('.el-cue.el-cue-active');
    let arrow = '';
    if (row) {
      const lr = listNode.getBoundingClientRect();
      const rr = row.getBoundingClientRect();
      if (rr.bottom <= lr.top) arrow = '↑ ';
      else if (rr.top >= lr.bottom) arrow = '↓ ';
    }
    const text = `${arrow}回到當前字幕`;
    if (pill.textContent !== text) pill.textContent = text;
  }

  // 當前播放位置對應的字幕句高亮 + 自動捲動
  function onTimeUpdate() {
    if (!state.workOpen || !state.cues.length) return;
    const video = getVideo();
    if (!video) return;
    const t = video.currentTime;
    let idx = -1;
    // 線性掃描以千句計仍在毫秒級，timeupdate 頻率低（~4Hz），足夠
    for (let i = 0; i < state.cues.length; i++) {
      if (t >= state.cues[i].start && t < state.cues[i].end) { idx = i; break; }
      if (state.cues[i].start > t) break;
    }
    if (idx !== state.activeCueIndex) {
      const listNode = document.getElementById('el-cue-list');
      if (!listNode) return;
      listNode.querySelectorAll('.el-cue-active').forEach(n => n.classList.remove('el-cue-active'));
      state.activeCueIndex = idx;
      if (idx >= 0) {
        const row = listNode.querySelector(`.el-cue[data-index="${idx}"]`);
        if (row) {
          row.classList.add('el-cue-active');
          // 字幕欄被壓到只剩一兩行時置中會把句子切成上下各半，改成對齊句首
          const tight = listNode.clientHeight < row.offsetHeight * 1.5;
          if (!state.followPaused) row.scrollIntoView({ block: tight ? 'start' : 'center', behavior: 'smooth' });
        }
      }
      if (state.followPaused) updateFollowPill();
    }
    kickKaraoke();
  }

  // ---------- 逐字高亮（卡拉 OK） ----------
  //
  // 整句亮起來只告訴你「在這一句」，精聽時真正想知道的是「現在念到哪個字」——
  // 尤其是語速快、連音多的地方，眼睛跟不上就會整句一起漏掉。
  //
  // 時間來源：自動字幕（ASR）的 json3 每個字都帶 `tOffsetMs`，是真的逐字時間；
  // 人工字幕整行只有一段，只能在那一行之內依字元位置內插。這份時間另外存在
  // `cues.words`，不經過 mergeIntoSentences —— 切句會 trim、會重新接字，要在那條
  // 路上一路帶著字元對應太脆弱；高亮時再用「同一個字」把兩邊對回來就好。
  //
  // timeupdate 只有 ~4Hz，一個字常常不到 250ms，用它會一次跳兩三個字，
  // 所以播放中改用 requestAnimationFrame，暫停就停掉。

  const KARA_SLACK = 0.5;     // 找字時往句子兩端多看的秒數（切句內插的邊界不精確）
  const KARA_LOOKAHEAD = 4;   // 對不上時往後找幾個字（ASR 偶爾多/少一個字）

  function parseTimedtext(data) {
    const cues = parseJson3(data);
    cues.words = parseJson3Words(data);
    return cues;
  }

  // [{t, w}]，依時間排序；w 與 tokenizeRow 的 dataset.w 同一套正規化
  function parseJson3Words(data) {
    const evs = (data.events || []).filter(ev => ev.segs && !ev.aAppend);
    const out = [];
    evs.forEach((ev, i) => {
      const start = ev.tStartMs / 1000;
      let end = (ev.tStartMs + (ev.dDurationMs || 3000)) / 1000;
      const next = evs[i + 1];
      if (next && next.tStartMs / 1000 > start) end = Math.min(end, next.tStartMs / 1000);
      ev.segs.forEach((seg, k) => {
        const text = seg.utf8 || '';
        const segStart = start + (seg.tOffsetMs || 0) / 1000;
        const nextSeg = ev.segs[k + 1];
        const segEnd = nextSeg && nextSeg.tOffsetMs != null
          ? start + nextSeg.tOffsetMs / 1000 : Math.max(end, segStart);
        // ASR 的每一段是「前置空白 + 一個字」（" saw"），空白不能算進位置，
        // 不然每個字都被往後推一截
        const lead = text.length - text.trimStart().length;
        const span = Math.max(1, text.length - lead);
        for (const m of text.matchAll(TOKEN_RE)) {
          const frac = (m.index - lead) / span;
          out.push({ t: segStart + (segEnd - segStart) * frac, w: normalizeWord(m[0]) });
        }
      });
    });
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  // 這一句每個 .el-w 的開始時間。對不上的字（例如 ASR 與顯示文字差一個字、
  // 舊資料沒有 words）在前後兩個「對得上的字」之間依字元位置內插 —— 不能在整句
  // 範圍內插，那樣算出來的時間可能比下一個字的真實時間還晚，把它也一起拖慢。
  function karaokeTimes(cue, spans) {
    const words = state.cues.words || [];
    let lo = 0;
    let hi = words.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (words[mid].t < cue.start - KARA_SLACK) lo = mid + 1; else hi = mid;
    }
    const times = spans.map(() => null);
    let j = lo;
    spans.forEach((span, k) => {
      for (let m = j; m < Math.min(words.length, j + KARA_LOOKAHEAD); m++) {
        if (words[m].t > cue.end + KARA_SLACK) break;
        if (words[m].w === span.dataset.w) { times[k] = words[m].t; j = m + 1; break; }
      }
    });

    const pos = k => (k < 0 ? 0 : k >= spans.length ? cue.text.length : Number(spans[k].dataset.p));
    const at = k => (k < 0 ? cue.start : k >= spans.length ? cue.end : times[k]);
    for (let k = 0; k < spans.length; k++) {
      if (times[k] != null) continue;
      let b = k;
      while (b < spans.length && times[b] == null) b++;
      const a = k - 1;
      const t0 = at(a);
      const t1 = Math.max(t0, at(b));
      const p0 = pos(a);
      const p1 = Math.max(p0 + 1, pos(b));
      for (let q = k; q < b; q++) times[q] = t0 + (t1 - t0) * ((pos(q) - p0) / (p1 - p0));
      k = b - 1;
    }
    // 強制遞增，免得高亮倒退
    for (let k = 1; k < times.length; k++) times[k] = Math.max(times[k], times[k - 1]);
    return times;
  }

  // gaps：[{node, owner}]，owner 是它前面那個字在 spans 裡的索引（句首的標點是 -1）
  const kara = { idx: -1, row: null, spans: [], gaps: [], times: [], n: -1, raf: null };

  function clearKaraoke() {
    if (kara.row) {
      kara.row.classList.remove('el-kara');
      kara.spans.forEach(s => s.classList.remove('el-w-sung', 'el-w-now'));
      kara.gaps.forEach(g => g.node.classList.remove('el-gap-sung'));
    }
    kara.idx = -1;
    kara.row = null;
    kara.spans = [];
    kara.gaps = [];
    kara.times = [];
    kara.n = -1;
  }

  function attachKaraoke(idx) {
    clearKaraoke();
    const cue = state.cues[idx];
    const row = cue && document.querySelector(`#el-cue-list .el-cue[data-index="${idx}"]`);
    if (!row) return;
    tokenizeRow(row);
    kara.idx = idx;
    kara.row = row;
    kara.spans = Array.from(row.querySelectorAll('.el-cue-text .el-w'));
    let owner = -1;
    for (const n of row.querySelectorAll('.el-cue-text .el-w, .el-cue-text .el-gap')) {
      if (n.classList.contains('el-w')) owner++;
      else kara.gaps.push({ node: n, owner });
    }
    kara.times = karaokeTimes(cue, kara.spans);
    row.classList.add('el-kara');
  }

  function karaokeTick() {
    kara.raf = null;
    const video = getVideo();
    const idx = state.activeCueIndex;
    if (!video || idx < 0 || !state.workOpen) { clearKaraoke(); return; }
    // renderCueList 會整批換掉節點，換過就重新接
    if (idx !== kara.idx || !kara.row || !kara.row.isConnected) attachKaraoke(idx);
    const t = video.currentTime;
    let n = 0;
    while (n < kara.times.length && kara.times[n] <= t) n++;
    if (n !== kara.n) {
      kara.n = n;
      kara.spans.forEach((s, i) => {
        s.classList.toggle('el-w-sung', i < n - 1);
        s.classList.toggle('el-w-now', i === n - 1);
      });
      // 標點跟著前一個字：那個字念到（含正在念）就亮。句尾的句號因此在最後一個字
      // 念到時就亮起來，不會整句念完了還是暗的；句首的引號等第一個字開始才亮
      kara.gaps.forEach(g => g.node.classList.toggle('el-gap-sung', n > 0 && g.owner < n));
    }
    if (!video.paused) kara.raf = requestAnimationFrame(karaokeTick);
  }

  // 暫停或拖動進度時 timeupdate 仍會來一次，這裡跑一格就會把畫面對上
  function kickKaraoke() {
    if (kara.raf == null) kara.raf = requestAnimationFrame(karaokeTick);
  }

  // ---------- AI 提問 ----------
  //
  // YouTube 自己的 Ask 只能手打問題，而精聽時真正卡住的往往是「剛剛那幾個字」——
  // 要問它就得先把它抄出來，抄的過程比問還累。這裡沿用選段那套挑字操作：
  // 點兩個字圈出範圍，範圍直接落進對話框，剩下的只是按送出。
  //
  // 「依影片背景解釋」靠的是送出去的 system：影片標題、所選內容、以及前後各幾句
  // 字幕。沒有那段上下文，模型只能給字典義 —— 而字典義正是使用者已經有的東西。

  const ASK_CTX_LINES = 4;      // 所選範圍前後各附幾句字幕當背景
  const ASK_MAX_TURNS = 20;     // 一場對話最多留幾則（每輪都整包重送，太長會愈問愈貴）

  const askState = {
    ctx: null,        // {text, start, end, ci, cj}
    messages: [],     // [{role:'user'|'assistant', text}]
    busy: false,
    seq: 0,           // 換影片／清除時遞增，用來丟掉回得太晚的答案
    // 一場對話在雲端的身分。圈新的一段＝新的一場，因為背景換了。
    sessionId: null,
    sessionSaved: false,   // session 那一列只推一次，訊息才是每輪推
    pending: [],           // 快取命中、還沒推上雲端的那幾輪（見 sendAsk 與 saveAskTurn）
    view: 'chat',          // 'chat' | 'history'
    history: null,         // 歷史清單，null = 還沒載入
    historyMsgs: null,     // Map<sessionId, 訊息[]>，跟清單一起拿回來
    historyOpen: null,     // Set<sessionId>，展開中的那幾張
    historyScope: 'video', // 'video' | 'all'
    historyBusy: false,
    historyErr: '',
  };

  const ASK_EXPLAIN = '請解釋所選內容的意思。';

  const ASK_SUGGESTIONS = [
    ['解釋', ASK_EXPLAIN],
    ['翻譯', '請把所選內容翻成自然的繁體中文。'],
    ['俚語／背景', '所選內容裡有沒有俚語、雙關或文化背景？請說明。'],
    ['文法', '請拆解所選內容的文法結構。'],
  ];

  // 清空看得見的對話，但**不會**動到已經上傳的紀錄 —— 每一輪問答在當下就推上去了，
  // 所以「清除」只是收拾桌面，不是刪除歷史。要回頭看就開歷史清單。
  function resetAsk() {
    askState.ctx = null;
    askState.messages = [];
    askState.busy = false;
    askState.seq++;
    askState.sessionId = null;
    askState.sessionSaved = false;
    // 沒推上去的快取輪次跟著這場對話一起丟掉：它們代表的問答早就在紀錄裡，
    // 留著只會在下一場對話裡冒出來，變成兩段不相干的內容黏在同一個 session
    askState.pending = [];
    askState.view = 'chat';
    renderAsk();
  }

  function setAskContext(ctx) {
    askState.ctx = ctx;
    // 換了要問的內容就等於換了話題，舊對話留著只會讓模型答錯段落
    askState.messages = [];
    askState.seq++;
    askState.busy = false;
    // 換一段就是換一場對話。舊那場已經在雲端了，不必在這裡存檔。
    askState.sessionId = null;
    askState.sessionSaved = false;
    askState.pending = [];       // 理由同 resetAsk
    askState.view = 'chat';
    // 圈了要問的東西，提問那半就一定要看得到 —— 不然答案生到一個收起來的地方
    if (!state.askOpen) setAskOpen(true);
    toggleWorkspace(true);
    renderAsk();
    const input = document.getElementById('el-ask-input');
    if (input) input.focus();
  }

  // 組出送進 system 的影片背景。前後各附幾句是刻意的：使用者圈的常常是半句話，
  // 代名詞指誰、省略的主詞是什麼，全靠旁邊那幾句才看得出來。
  function askContextBlock() {
    const ctx = askState.ctx;
    const lines = [`影片標題：${videoTitle()}`];
    const track = state.tracks[state.trackIndex];
    if (track) lines.push(`字幕軌：${trackLabel(track)}`);
    if (!ctx) {
      lines.push('（使用者這次沒有框選字幕，請就影片整體與他的問題回答。）');
      return lines.join('\n');
    }
    lines.push(`所選內容（${fmtTime(ctx.start)}–${fmtTime(ctx.end)}）：${ctx.text}`);
    const from = Math.max(0, (ctx.ci ?? 0) - ASK_CTX_LINES);
    const to = Math.min(state.cues.length - 1, (ctx.cj ?? 0) + ASK_CTX_LINES);
    const around = [];
    for (let i = from; i <= to; i++) {
      const cue = state.cues[i];
      if (!cue) continue;
      const mark = (i >= (ctx.ci ?? 0) && i <= (ctx.cj ?? 0)) ? '>' : ' ';
      around.push(`${mark} ${fmtTime(cue.start)} ${cue.text}`);
    }
    if (around.length) {
      lines.push('前後字幕（「>」那幾行涵蓋所選內容）：');
      lines.push(around.join('\n'));
    }
    return lines.join('\n');
  }

  // ---------- 提問快取 ----------
  //
  // 這一節推翻了 README 原本寫的「提問不值得快取」。當時的理由是「問題每次都
  // 不一樣，命中率趨近於零」—— 那對手打的問題成立，但字幕列的「問」鈕送的是
  // **固定問句 ＋ 固定背景**：同一句點第二次，送出去的位元組一模一樣，答案也
  // 只會是同一段話。付第二次錢買不到任何新東西。
  //
  // 鍵是整包請求的雜湊，不是「這一列字幕」：模型、影片標題、前後 4 句、整串
  // 對話全都進去。任何一項不同就是另一個請求 —— 換模型會重問（那正是想要的
  // 行為：換 Opus 就是想聽聽它怎麼說），改了字幕軌也會，因為背景真的變了。
  //
  // 副作用是手打的追問也一併有了快取。那不是勉強接受，是同一條規則的自然結果：
  // 同樣的東西送出去兩次，第二次不該再付錢。
  const ASK_CACHE_VERSION = 1;   // background.js 的 ASK_SYSTEM 或送出內容改變時遞增

  const askCacheState = {
    vkey: '',            // 目前對應的「影片|字幕軌」，換了就清空
    map: new Map(),      // 請求雜湊 → 回答
    loading: null,       // 正在從 storage 載入的 promise，載完就一直是它
  };

  function askCacheKey(model, context, messages) {
    return sentHash([
      `v${ASK_CACHE_VERSION}`,
      model,
      context,
      ...messages.map(m => `${m.role}\t${m.text}`),
    ].join('\n'));
  }

  // 換影片或換字幕軌時換一批。跟 loadTranslations 同時呼叫，讓常見情況下點「問」
  // 的當下快取已經在記憶體裡。
  //
  // 但**不能只靠**那次呼叫：它要等 probeBridge（service worker 可能在睡，最久
  // 16 秒）再等一次 storage 往返，而使用者完全可以在那之前就點下去。所以把
  // promise 記下來，sendAsk 查快取前先等它 —— 少了這一步，「開影片就馬上問」
  // 會整個繞過快取，症狀只有帳單看得出來。
  function loadAskCache() {
    const vkey = videoCacheKey();
    if (askCacheState.vkey !== vkey) {
      askCacheState.vkey = vkey;
      askCacheState.map.clear();
      askCacheState.loading = null;
    }
    if (askCacheState.loading) return askCacheState.loading;

    let ok = false;
    askCacheState.loading = (async () => {
      if (!(await probeBridge()) || cacheBackend() !== 'ext') return;
      const res = await callBridge({ type: 'askCacheGet', key: vkey }, CACHE_TIMEOUT_MS);
      if (!res || !res.ok) return;
      if (videoCacheKey() !== vkey) return;   // 期間又換了影片
      const answers = (res.entry && res.entry.answers) || {};
      for (const [h, a] of Object.entries(answers)) askCacheState.map.set(h, a);
      ok = true;    // 這部影片沒有任何回答也算載入成功，不必再問一次
    })().catch(() => {}).then(() => {
      // 沒載成功（沒橋接、逾時）就把旗標放掉，下一次點「問」會重試。
      // 留著的話這部影片的快取整場都不會再被讀進來。
      if (!ok) askCacheState.loading = null;
    });
    return askCacheState.loading;
  }

  // vkey 要由呼叫端指定，不能在這裡取當下的：答案可能是使用者換了影片之後才回來的，
  // 那則回答屬於**送出時**的那部影片。取當下的會把它記到新影片名下，變成一筆永遠
  // 不會命中、又佔著新影片額度的垃圾。
  function askCachePut(h, answer, vkey, model) {
    if (!h || !answer || !vkey) return;
    // 記憶體那份只在還停在同一部影片時才更新；否則交給下次 loadAskCache 讀回來
    if (askCacheState.vkey === vkey) askCacheState.map.set(h, answer);
    if (cacheBackend() !== 'ext') return;
    // model 只是給人看的（雲端那一列少了它就只剩 hash → 文字，出事查不出是誰答的）；
    // 比對走的是 h，模型已經在裡面了
    callBridge({ type: 'askCachePut', key: vkey, answers: { [h]: answer }, model },
      CACHE_TIMEOUT_MS);
  }

  async function sendAsk(text) {
    const question = (text || '').trim();
    if (!question || askState.busy) return;

    const seq = askState.seq;
    const vkey = videoCacheKey();
    // 問句的時間要在這裡取，不能等答完才一起蓋 —— 那樣一問一答會落在同一毫秒，
    // 而 `order by created_at` 在時間相同時順序未定義，回答可能排到問題前面。
    // 取真正的時刻同時也比較誠實：答案本來就是幾秒後才到的。
    const askedAt = new Date().toISOString();
    askState.messages.push({ role: 'user', text: question });
    askState.busy = true;
    renderAsk();

    // 砍掉最舊的那幾則要在算快取鍵「之前」做：鍵是整包送出去的東西的雜湊，
    // 而真正送出去的是砍過的版本。順序顛倒的話，對話長到超過上限之後每一次
    // 的鍵都跟寫進去的那把對不上，快取從那一刻起永遠不再命中。
    //
    // 每一輪都整包重送（API 是無狀態的），所以太長的對話會愈問愈貴。
    if (askState.messages.length > ASK_MAX_TURNS) {
      askState.messages = askState.messages.slice(-ASK_MAX_TURNS);
    }

    // 快取要在探測橋接「之前」查：命中就完全不需要橋接，也不該被每日上限擋下來
    // —— 那個上限管的是花錢，而這一次不花錢。
    const ckey = askCacheKey(state.askModel, askContextBlock(), askState.messages);
    await loadAskCache();          // 開影片就馬上問時，這一份還在路上（見 loadAskCache）
    if (seq !== askState.seq) return;
    let cached = askCacheState.map.get(ckey);
    if (!cached) {
      // 記憶體那份是開影片當下讀的快照，之後別的分頁在同一部影片問過什麼，它並
      // 不知道。所以在「確定要花錢」之前再讀一次 storage —— 一次本機讀取換掉
      // 一次 API 呼叫，這筆交易怎麼算都划算，而快取也只有在這一刻才需要是最新的。
      askCacheState.loading = null;
      await loadAskCache();
      if (seq !== askState.seq) return;
      cached = askCacheState.map.get(ckey);
    }
    if (cached) {
      askState.busy = false;
      askState.messages.push({ role: 'assistant', text: cached, cached: true });
      // 沒打 API 就沒有新的問答發生，所以不推雲端 —— 那一則早就在紀錄裡了。
      // 但使用者若接著追問，這一輪會連同追問一起整包送出去、也一起付錢，
      // 那時它就該出現在紀錄裡，否則雲端會留下一場沒頭沒尾、只有追問的對話。
      askState.pending.push({
        question,
        answer: cached,
        askedAt,
        // 快取命中是瞬間的，問與答會落在同一毫秒，而 `order by created_at`
        // 在時間相同時順序未定義 —— 差 1ms 只為了讓答案永遠排在問題後面。
        answeredAt: new Date(Date.parse(askedAt) + 1).toISOString(),
      });
      renderAsk();
      return;
    }

    // 一定要先探測再判斷。glossState.hasBridge 初始是 null（＝還沒探測過），
    // 而 llmBlockReason 把 null 當成「沒有 bridge」—— 少了這一步，關掉「詞義」
    // 的人第一次提問就會被擋下並收到「此環境不支援查詢」，而橋接其實好好的。
    // 其他三條 LLM 路徑（預跑、hover、翻譯）也都是這個順序。
    await probeBridge();
    const blocked = llmBlockReason();
    if (blocked) {
      if (seq !== askState.seq) return;
      askState.busy = false;
      askState.messages.push({ role: 'assistant', text: `（${blocked}）`, error: true });
      renderAsk();
      return;
    }

    const res = await callBridge({
      type: 'ask',
      model: state.askModel,
      context: askContextBlock(),
      messages: askState.messages,
    }, 120000);

    // 錢在 API 回覆的那一刻就已經花掉了，跟使用者還在不在這場對話無關。所以記帳
    // 與寫快取要做在「這個答案還算不算數」之前 —— 放在之後的話，換影片、又選了
    // 別段、或連點兩下所付掉的那幾次會從累計花費裡整個消失（帳上少一筆比多一筆
    // 難查得多），而且下次問同樣的東西還得再付一次。
    if (res && res.ok) {
      recordUsage(res.usage, state.askModel, { feature: 'ask' });
      const got = (res.text || '').trim();
      // 空回覆不進快取：那是個壞掉的結果，存起來只會讓「再問一次」也拿到空的
      if (got) askCachePut(ckey, got, vkey, state.askModel);
    }

    // 期間換了影片、按了清除、或又選了別段 —— 這個答案已經不屬於現在這場對話。
    // 但只要這場對話還是我們的（seq 沒變），忙碌旗標就得清掉，否則「問」鈕會
    // 因為 askCue 的忙碌檢查而永遠按不下去。
    if (seq === askState.seq) askState.busy = false;
    if (seq !== askState.seq || videoCacheKey() !== vkey) return;

    if (!res || !res.ok) {
      const code = noteLlmFailure(res);
      // 把原因寫進對話裡而不是只跳一則 toast：問答視窗才是使用者正在看的地方，
      // 而 toast 三秒就沒了、也留不住錯誤碼
      const detail = (res && res.error ? String(res.error).slice(0, 200) : '');
      askState.messages.push({
        role: 'assistant',
        text: `（回答失敗${code ? '：' + code : ''}）${detail ? '\n' + detail : ''}`
          + (code === 'auth' ? '\n金鑰驗證失敗：請到 EchoLoop 設定頁檢查金鑰（⚙ → 金鑰）' : '')
          + (code === 'rate' ? '\n速率限制，稍等一下再問一次' : ''),
        error: true,
      });
      renderAsk();
      return;
    }
    const answer = (res.text || '').trim();
    askState.messages.push({
      role: 'assistant',
      text: answer || '（沒有回覆內容）',
      error: !answer,
    });
    renderAsk();
    saveAskTurn(question, answer, res.usage, askedAt);
  }

  // 把這一輪的問與答推上雲端。做在「答完之後」而不是「離開對話時」：
  // 分頁被關、瀏覽器當掉、換影片，任何一種都不會讓剛剛那次問答消失。
  //
  // 每一則訊息自己帶 client_id，重送只會留一列（伺服器那邊是 on conflict
  // do nothing），所以佇列重試永遠安全。
  function saveAskTurn(question, answer, usage, askedAt) {
    // 沒有橋接／沒登入的判斷只放在 cloudPush 一個地方。這裡本來也擋一次，
    // 但兩道互為備援的結果是拆掉任何一道都看不出差別 —— 那種防護反而讓人
    // 不確定真正生效的是哪一道。
    if (!askState.sessionId) askState.sessionId = newId();

    const items = [];
    const now = new Date();
    const track = state.tracks[state.trackIndex];
    const ctx = askState.ctx;
    // 這場對話真正開始的時刻。前面若有快取命中的輪次，開場是那一則而不是這一則
    // —— 用這一則的話，session 的 created_at 會晚於它自己的第一則訊息。
    const startedAt = (askState.pending[0] && askState.pending[0].askedAt) || askedAt;

    if (!askState.sessionSaved) {
      askState.sessionSaved = true;
      items.push({
        id: `ask_session:${askState.sessionId}`,
        table: 'ask_sessions',
        row: {
          id: askState.sessionId,
          video_id: getVideoId() || 'unknown',
          lang: track ? track.languageCode : null,
          video_title: videoTitle(),
          ctx_text: ctx ? ctx.text : null,
          ctx_start: ctx ? ctx.start : null,
          ctx_end: ctx ? ctx.end : null,
          model: state.askModel,
          created_at: startedAt || now.toISOString(),
          updated_at: now.toISOString(),
        },
      });
    }

    const mk = (role, text, at, extra) => {
      const clientId = newId();
      return {
        id: `ask_msg:${clientId}`,
        table: 'ask_messages',
        row: Object.assign({
          client_id: clientId,
          session_id: askState.sessionId,
          role,
          text,
          is_error: false,
          created_at: at,
        }, extra || {}),
      };
    };

    // 快取命中的那幾輪要補在前面。它們沒花錢（所以 model / token / cost 都不填），
    // 但**確實**被送進了這一次的請求裡 —— 使用者付的這筆錢包含它們，紀錄裡少了
    // 它們，追問就會變成一句沒有前文的話。
    for (const p of askState.pending) {
      items.push(mk('user', p.question, p.askedAt));
      items.push(mk('assistant', p.answer, p.answeredAt));
    }
    askState.pending = [];

    // 問句用送出當下的時間，回答用現在 —— 兩者本來就差了幾秒。
    // 若都用同一個時間，讀回來的排序會不確定（見 sendAsk 裡的說明）。
    items.push(mk('user', question, askedAt || now.toISOString()));
    // token 與花費掛在 assistant 那則。每一輪都整包重送，所以 in_tok 會隨著
    // 對話變長而增加 —— 那正是「愈問愈貴」看得見的地方。
    items.push(mk('assistant', answer || '（沒有回覆內容）', now.toISOString(), {
      is_error: !answer,
      model: state.askModel,
      in_tok: (usage && usage.input_tokens) || 0,
      out_tok: (usage && usage.output_tokens) || 0,
      cost_usd: Number(modelCostUsd(state.askModel, usage).toFixed(6)),
    }));

    cloudPush(items);
  }

  // 字幕列上的「問」：一鍵把整句丟給 AI 解釋，不必先圈字也不必打字。
  //
  // 這個位置本來是「循環播放這一句」。拿掉它是因為精聽卡住的時候，重播十次
  // 聽到的還是同一句 —— 真正需要的是有人解釋，而解釋這件事原本要走「按選取字幕
  // →點兩個字圈範圍→挑建議問句」三步。整句是最常見的情況，值得縮成一次點擊。
  //
  // 圈字那條路留著（`startPick('ask')`）：只想問半句話裡的某個片語時還是得用它。
  function askCue(index) {
    const cue = state.cues[index];
    if (!cue) return;
    // 上一個問題還在等回覆時不要重來。sendAsk 自己有忙碌檢查，但擋不到這裡 ——
    // setAskContext 會先把 busy 清掉。少了這一道，連點兩下＝兩次請求都送出去、
    // 兩次都付錢，而先到的那個答案還會因為 seq 對不上被丟掉：使用者只看到一個
    // 答案，帳單上卻是兩筆。一鍵提問之後這件事太容易發生了。
    if (askState.busy) { toast('EchoLoop：上一個問題還在等回覆'); return; }
    setAskContext({ text: cue.text, start: cue.start, end: cue.end, ci: index, cj: index });
    sendAsk(ASK_EXPLAIN);
  }

  // 按鈕與快捷鍵的入口：開視窗，並直接進入挑字模式 —— 使用者按「AI 提問」
  // 想做的事就是「圈一段來問」，不該還要再按一次「重選」
  function startAsk() {
    if (!state.askOpen) setAskOpen(true);
    toggleWorkspace(true);
    startPick('ask');
  }

  function buildAskPanel() {
    let box = document.getElementById('el-ask');
    if (box) box.remove();
    box = el('div', 'el-ask');
    box.id = 'el-ask';
    if (state.aiMode) box.classList.add('el-ai-mode');
    if (IS_MOBILE_YT) box.classList.add('el-mobile');

    // 這一列不是拖曳把手：拖的是整個工作區，把手在上半部那條字幕標題列。
    // 從中間拖一個容器沒有直覺可言，而且這裡擠著模型選單與歷史鈕，容易誤拖。
    const header = el('div', 'el-ask-header');
    header.append(el('span', 'el-ask-title', state.aiMode ? '✦ AI 互動中' : 'AI 提問'));

    const modelSelect = el('select', 'el-ask-model');
    modelSelect.id = 'el-ask-model';
    modelSelect.title = '選擇回答用的模型（愈強愈貴，價格見累計花費）';
    for (const m of ASK_MODELS) {
      const opt = el('option', null, m.label);
      opt.value = m.id;
      modelSelect.appendChild(opt);
    }
    modelSelect.value = state.askModel;
    modelSelect.addEventListener('change', () => {
      state.askModel = modelSelect.value;
      saveSettings();
      toast(`EchoLoop：提問改用 ${modelSelect.options[modelSelect.selectedIndex].text}`);
    });

    const cost = el('span', 'el-ask-cost');
    cost.id = 'el-ask-cost';

    const histBtn = el('button', 'el-btn el-btn-sm el-ask-hist-btn', '歷史');
    histBtn.id = 'el-ask-hist-btn';
    histBtn.title = '看以前問過的（需要登入，見擴充功能設定頁）';
    histBtn.addEventListener('click', () => toggleAskHistory());

    header.append(modelSelect, cost, histBtn);

    // 只關提問這一半，字幕留著佔滿整塊。跟字幕那列的 ✕（關整個工作區）刻意長得
    // 不一樣：兩顆一模一樣的 ✕ 做不同的事，使用者分不出哪顆是哪顆。
    const askClose = el('button', 'el-btn el-btn-sm el-btn-quiet el-ask-close', '收起');
    askClose.title = '收起 AI 提問，字幕佔滿（字幕列的「AI」鈕或快捷鍵 H 叫回來）';
    askClose.addEventListener('click', () => setAskOpen(false));
    // 分離／黏回：字跟著狀態換（applyAskFloat）。手機版的 dock 沒有地方擺第二個視窗
    if (!IS_MOBILE_YT) {
      const detachBtn = el('button', 'el-btn el-btn-sm el-btn-quiet', '分離');
      detachBtn.id = 'el-ask-detach';
      detachBtn.addEventListener('click', () => (state.askDetached ? dockAsk() : detachAsk()));
      header.append(detachBtn);
    }
    header.append(askClose);

    // 所選內容列：圈了什麼、涵蓋哪一段時間，以及重選／清空
    const ctxBar = el('div', 'el-ask-ctx');
    ctxBar.id = 'el-ask-ctx';

    const list = el('div', 'el-ask-list');
    list.id = 'el-ask-list';

    const chips = el('div', 'el-ask-chips');
    chips.id = 'el-ask-chips';

    const form = el('div', 'el-ask-form');
    const input = el('textarea', 'el-ask-input');
    input.id = 'el-ask-input';
    // 一行就好。工作區的高度是跟字幕分的，輸入框長高換不到任何可讀的東西 ——
    // 真的要打長問題時它自己會捲，而多數問題比一行還短。
    input.rows = 1;
    input.placeholder = '問點什麼…（Enter 送出，Shift+Enter 換行）';
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      const text = input.value;
      input.value = '';
      sendAsk(text);
    });
    const sendBtn = el('button', 'el-btn el-ask-send', '送出');
    sendBtn.id = 'el-ask-send';
    sendBtn.addEventListener('click', () => {
      const text = input.value;
      input.value = '';
      sendAsk(text);
    });
    form.append(input, sendBtn);

    box.append(header, ctxBar, list, chips, form);
    // 游標在提問那半，滾輪就只捲提問：同字幕那半（見 onPanelWheel）。分離成浮動視窗時
    // 也是同一個節點，一起適用
    box.addEventListener('wheel', (e) => onPanelWheel(e, box, list), { passive: false });
    workHost().appendChild(box);
    if (!IS_MOBILE_YT) {
      // 黏在字幕旁邊時這一列不是把手（理由見上），分離之後它才是
      makeDraggable(box, header, { guard: askIsDetached, onDrop: saveAskBox });
      makeResizable(box, {
        minW: ASK_FLOAT_MIN_W,
        minH: ASK_FLOAT_MIN_H,
        guard: askIsDetached,
        onDone: saveAskBox,
      });
    }

    box.style.display = panelShown(state.workOpen) && state.askOpen ? '' : 'none';
    applyAskLayout();
    applySplit();   // 理由同 buildSidebar
    renderAsk();
    updateUsageLabel();
    layoutMobileDock();
  }

  // ---------- 歷史 ----------
  //
  // 提問紀錄本來完全不存在（askState.messages 是純記憶體，換影片就沒了）。
  // 現在每一輪答完就推上雲端，這裡是把它讀回來的地方。
  //
  // 預設只列「這部影片」的：回頭找通常是「剛剛那句我問過什麼」，而不是翻整個歷史。
  // 要看全部按「全部影片」。

  function toggleAskHistory() {
    if (askState.view === 'history') {
      askState.view = 'chat';
      renderAsk();
      return;
    }
    askState.view = 'history';
    renderAsk();
    loadAskHistory(true);
  }

  async function loadAskHistory(thisVideoOnly) {
    askState.historyBusy = true;
    askState.historyErr = '';
    askState.historyScope = thisVideoOnly ? 'video' : 'all';
    askState.historyOpen = new Set();
    renderAsk();

    await probeBridge();
    const res = await callBridge({
      type: 'askHistory',
      videoId: thisVideoOnly ? (getVideoId() || 'unknown') : null,
      limit: 50,
    }, CLOUD_TIMEOUT_MS);

    if (!res || !res.ok) {
      askState.historyBusy = false;
      askState.history = [];
      // 沒登入是最常見的情形，而且是使用者自己能解的 —— 直接說怎麼解，
      // 不要只丟一個錯誤碼
      askState.historyErr = (res && res.code === 'signedout')
        ? '還沒登入。到擴充功能的設定頁登入後，問過的東西就會留下來。'
        : (res && res.code === 'noconfig')
          ? '這台機器還沒接雲端（見設定頁）。'
          : `讀取失敗${res && res.code ? '：' + res.code : ''}`;
      renderAsk();
      return;
    }

    askState.history = Array.isArray(res.data) ? res.data : [];

    // 連同每一場的問與答一起拿回來。歷史清單存在的理由就是「不用再問一次、
    // 再花一次錢」，所以答案必須看得到 —— 只列出當初圈了哪句字幕，
    // 對「我上次問到什麼結論」完全沒有幫助。
    askState.historyMsgs = new Map();
    if (askState.history.length) {
      const msgs = await callBridge({
        type: 'askMessagesBulk',
        sessionIds: askState.history.map(r => r.id),
      }, CLOUD_TIMEOUT_MS);
      if (msgs && msgs.ok) {
        for (const m of (msgs.data || [])) {
          if (!askState.historyMsgs.has(m.session_id)) askState.historyMsgs.set(m.session_id, []);
          askState.historyMsgs.get(m.session_id).push(m);
        }
      }
    }

    askState.historyBusy = false;
    renderAsk();
  }

  async function openAskSession(row) {
    askState.view = 'chat';
    askState.busy = true;
    askState.messages = [];
    askState.seq++;
    const seq = askState.seq;
    // 讀回來的是舊的一場對話。接著問下去會延續它，所以 sessionId 也接過來 ——
    // 否則同一場對話會在雲端裂成兩半。
    askState.sessionId = row.id;
    askState.sessionSaved = true;
    askState.ctx = row.ctx_text
      ? { text: row.ctx_text, start: row.ctx_start || 0, end: row.ctx_end || 0, ci: 0, cj: 0 }
      : null;
    // 開歷史清單時已經連訊息一起拿回來了，直接用 —— 少一次往返，
    // 而且點下去是立刻出現，不會先閃一下「思考中」
    const cached = askState.historyMsgs && askState.historyMsgs.get(row.id);
    if (cached) {
      askState.busy = false;
      askState.messages = cached.map(m => ({
        role: m.role, text: m.text, error: Boolean(m.is_error),
      }));
      renderAsk();
      return;
    }

    renderAsk();
    const res = await callBridge({ type: 'askMessages', sessionId: row.id }, CLOUD_TIMEOUT_MS);
    if (seq !== askState.seq) return;   // 期間又點了別的
    askState.busy = false;
    if (!res || !res.ok) {
      askState.messages = [{ role: 'assistant', text: '（讀不回這場對話）', error: true }];
    } else {
      askState.messages = (res.data || []).map(m => ({
        role: m.role, text: m.text, error: Boolean(m.is_error),
      }));
    }
    renderAsk();
  }

  function renderAsk() {
    renderAskCtx();
    if (askState.view === 'history') renderAskHistory();
    else renderAskList();
    renderAskChips();
    const send = document.getElementById('el-ask-send');
    if (send) {
      send.disabled = askState.busy;
      send.textContent = askState.busy ? '…' : '送出';
    }
    const hist = document.getElementById('el-ask-hist-btn');
    if (hist) hist.classList.toggle('el-btn-on', askState.view === 'history');
  }

  function renderAskHistory() {
    const list = document.getElementById('el-ask-list');
    if (!list) return;
    list.replaceChildren();

    const scope = el('div', 'el-ask-hist-scope');
    for (const [key, label] of [['video', '這部影片'], ['all', '全部影片']]) {
      const b = el('button', 'el-btn el-btn-sm', label);
      if (askState.historyScope === key) b.classList.add('el-btn-on');
      b.addEventListener('click', () => loadAskHistory(key === 'video'));
      scope.append(b);
    }
    list.append(scope);

    if (askState.historyBusy) {
      list.append(el('div', 'el-ask-empty', '讀取中…'));
      return;
    }
    if (askState.historyErr) {
      list.append(el('div', 'el-ask-empty el-ask-err', askState.historyErr));
      return;
    }
    const rows = askState.history || [];
    if (!rows.length) {
      list.append(el('div', 'el-ask-empty',
        (askState.historyScope || 'video') === 'video'
          ? '這部影片還沒問過什麼。'
          : '還沒有任何紀錄。'));
      return;
    }

    for (const row of rows) {
      list.append(renderHistRow(row));
    }
  }

  // 一場對話一張卡。收起來時看得到「問了什麼」與「答了什麼」的開頭，
  // 展開就是完整的一問一答 —— 不必離開這個畫面，也不必再花一次錢重問。
  function renderHistRow(row) {
    const msgs = (askState.historyMsgs && askState.historyMsgs.get(row.id)) || [];
    const open = askState.historyOpen && askState.historyOpen.has(row.id);
    const card = el('div', `el-ask-hist-item${open ? ' el-ask-hist-open' : ''}`);

    const head = el('div', 'el-ask-hist-head');
    head.append(el('span', 'el-ask-hist-when', fmtDay(row.created_at)));
    // 圈選的字幕是「當時在看哪一句」，跟問題本身是兩件事，兩個都要留著
    if (row.ctx_text) head.append(el('span', 'el-ask-hist-ctx', row.ctx_text));
    if (askState.historyScope === 'all' && row.video_title) {
      head.append(el('span', 'el-ask-hist-vid', row.video_title));
    }
    head.append(el('span', 'el-ask-hist-caret', open ? '▾' : '▸'));
    head.title = open ? '收起' : '展開這場對話';
    head.addEventListener('click', () => {
      if (!askState.historyOpen) askState.historyOpen = new Set();
      if (open) askState.historyOpen.delete(row.id);
      else askState.historyOpen.add(row.id);
      renderAsk();
    });
    card.append(head);

    if (!open) {
      // 收起來時給一行摘要。沒有摘要就等於「只列出圈過哪句字幕」，
      // 那正是這個清單原本沒用的地方。
      const q = msgs.find(m => m.role === 'user');
      const a = msgs.find(m => m.role === 'assistant' && !m.is_error);
      if (q) card.append(el('div', 'el-ask-hist-peek el-ask-hist-peek-q', q.text));
      if (a) card.append(el('div', 'el-ask-hist-peek', a.text));
      if (!msgs.length) {
        card.append(el('div', 'el-ask-hist-peek el-ask-hist-dim', '（這場沒有留下訊息）'));
      }
      return card;
    }

    const body = el('div', 'el-ask-hist-body');
    for (const m of msgs) {
      const line = el('div',
        `el-ask-msg el-ask-${m.role}${m.is_error ? ' el-ask-err' : ''}`);
      line.append(el('div', 'el-ask-text', m.text));
      if (m.role === 'assistant' && !m.is_error) {
        const copy = el('button', 'el-btn el-btn-sm el-btn-quiet el-ask-copy', '複製');
        copy.addEventListener('click', (e) => {
          e.stopPropagation();
          copyText(m.text, '已複製回答');
        });
        line.append(copy);
      }
      body.append(line);
    }
    if (!msgs.length) {
      body.append(el('div', 'el-ask-empty', '這場對話沒有留下訊息。'));
    }

    const foot = el('div', 'el-ask-hist-foot');
    const cont = el('button', 'el-btn el-btn-sm', '接著問');
    cont.title = '把這場對話讀回主畫面，接著問下去（會延續同一場紀錄）';
    cont.addEventListener('click', () => openAskSession(row));
    foot.append(cont);

    // 這場總共花了多少 —— 決定「值不值得再問一次」時，這是唯一有用的數字
    const spent = msgs.reduce((n, m) => n + (Number(m.cost_usd) || 0), 0);
    if (spent > 0) foot.append(el('span', 'el-ask-hist-cost', `這場 $${spent.toFixed(4)}`));

    if (row.ctx_start != null) {
      const jump = el('button', 'el-btn el-btn-sm el-btn-quiet', '跳到片段');
      jump.addEventListener('click', () => {
        const video = getVideo();
        if (!video) return;
        video.currentTime = row.ctx_start;
        video.play();
      });
      foot.append(jump);
    }

    card.append(body, foot);
    return card;
  }

  // 只到「幾月幾日 幾點幾分」。秒數對回頭找東西沒有幫助，只是把每一列撐長。
  function fmtDay(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return `${sameYear ? '' : d.getFullYear() + '/'}`
         + `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function renderAskCtx() {
    const bar = document.getElementById('el-ask-ctx');
    if (!bar) return;
    bar.replaceChildren();
    const ctx = askState.ctx;
    // 這條的藍底代表「這裡放的是字幕來的內容」。還沒選的時候它只是一顆按鈕，
    // 掛著藍底會在紫色的提問視窗裡看起來像跑錯地方的區塊。
    bar.classList.toggle('el-ask-ctx-none', !ctx);

    const pick = el('button', 'el-btn el-btn-sm', ctx ? '重選' : '選取字幕');
    pick.id = 'el-ask-pick';
    pick.title = '在字幕上點兩個單字圈出要問的內容（快捷鍵 H）';
    pick.addEventListener('click', () => startPick('ask'));

    // AI 互動（取代 v0.53 的「直接問」勾選框）：進入一個一直在圈字、圈完就送出
    // 「解釋這段」的模式。見 setAiMode
    const aiBtn = el('button', 'el-btn el-btn-sm el-ai-btn', state.aiMode ? '離開互動' : '✦ AI 互動');
    aiBtn.id = 'el-ai-mode-btn';
    aiBtn.classList.toggle('el-btn-on', state.aiMode);
    aiBtn.title = state.aiMode
      ? '離開 AI 互動模式（Esc）'
      : '進入 AI 互動模式：一直處在選取字幕狀態，圈完兩個字就直接請 AI 解釋（會呼叫 API）';
    aiBtn.addEventListener('click', () => setAiMode(!state.aiMode));
    // 互動模式裡一直在圈字，「選取字幕／重選」那顆沒有事可做
    const tools = state.aiMode ? [aiBtn] : [pick, aiBtn];

    if (!ctx) {
      // 手機版只留按鈕，不留那句說明。省高度的動機沒錯（dock 裡每一列都在跟答案
      // 搶高度），但上一版連整條一起收掉，等於把「選取字幕」這個入口從畫面上拿走
      // —— 字幕列上的「問」不是每個人都會發現，而且它一次只能選一句。
      if (!IS_MOBILE_YT) bar.append(el('span', 'el-ask-ctx-empty', state.aiMode
        ? '在字幕上點起點和終點兩個字 —— 圈完就送出'
        : '尚未選取內容 —— 也可以直接發問'));
      bar.append(...tools);
      bar.style.display = '';
      updatePickUI();
      return;
    }

    const time = el('span', 'el-ask-ctx-time', `${fmtTime(ctx.start)}–${fmtTime(ctx.end)}`);
    time.title = '點一下跳到這一段播放';
    time.addEventListener('click', () => {
      const video = getVideo();
      if (!video) return;
      video.currentTime = ctx.start;
      video.play();
    });
    const text = el('span', 'el-ask-ctx-text', ctx.text);
    text.title = `${ctx.text}\n（點一下複製）`;
    text.addEventListener('click', () => copyText(ctx.text, '已複製所選內容'));

    const clear = el('button', 'el-btn el-btn-sm el-btn-quiet', '✕');
    clear.title = '清除所選內容與這場對話';
    clear.addEventListener('click', () => resetAsk());

    bar.style.display = '';
    bar.append(time, text, ...tools, clear);
    updatePickUI();
  }

  function renderAskList() {
    const list = document.getElementById('el-ask-list');
    if (!list) return;
    list.replaceChildren();
    if (!askState.messages.length && !askState.busy) {
      list.append(el('div', 'el-ask-empty', state.aiMode
        ? 'AI 互動中 —— 在字幕上點兩個字圈出範圍，圈完就直接問；也可以在下面打字追問'
        : askState.ctx
          ? '選好了 —— 點下面的建議或自己打一句問題'
          : '按「選取字幕」在字幕上點兩個單字圈出要問的內容，或按「✦ AI 互動」連續圈連續問'));
      return;
    }
    for (const m of askState.messages) {
      const row = el('div', `el-ask-msg el-ask-${m.role}${m.error ? ' el-ask-err' : ''}`);
      row.append(el('div', 'el-ask-text', m.text));
      // 標出「這則沒花錢」。少了它，使用者只會看到累計花費沒動，然後懷疑
      // 計費壞了 —— 而真正發生的事是這則答案根本沒去打 API。
      if (m.cached) {
        const tag = el('span', 'el-ask-cached', '快取');
        tag.title = '這個問題連同影片背景先前問過，直接讀回上次的答案，沒有再打 API';
        row.append(tag);
      }
      if (m.role === 'assistant' && !m.error) {
        const copy = el('button', 'el-btn el-btn-sm el-btn-quiet el-ask-copy', '複製');
        copy.addEventListener('click', () => copyText(m.text, '已複製回答'));
        row.append(copy);
      }
      list.append(row);
    }
    if (askState.busy) list.append(el('div', 'el-ask-msg el-ask-assistant el-ask-wait', '思考中…'));
    list.scrollTop = list.scrollHeight;
  }

  // 建議 prompt：讓「圈完就能問」真的只差一下點擊。開始問之後就收起來，
  // 那時使用者已經在打字了，這排按鈕只是佔位置。
  function renderAskChips() {
    const chips = document.getElementById('el-ask-chips');
    if (!chips) return;
    chips.replaceChildren();
    if (askState.messages.length || askState.busy) { chips.style.display = 'none'; return; }
    chips.style.display = '';
    for (const [label, prompt] of ASK_SUGGESTIONS) {
      const chip = el('button', 'el-btn el-btn-sm el-ask-chip', label);
      chip.title = prompt;
      chip.addEventListener('click', () => sendAsk(prompt));
      chips.append(chip);
    }
  }

  // ---------- 控制面板 UI ----------

  function buildPanel() {
    let panel = document.getElementById('el-panel');
    if (panel) panel.remove();
    panel = el('div', 'el-panel');
    panel.id = 'el-panel';
    if (IS_MOBILE_YT) panel.classList.add('el-mobile');

    // 速度列
    const speedRow = el('div', 'el-row');
    const speedDown = el('button', 'el-btn', '−');
    speedDown.title = '減速 0.05（快捷鍵 S 或 Shift+↓）';
    speedDown.addEventListener('click', () => setSpeed(state.speed - SPEED_STEP));
    const speedVal = el('span', 'el-speed-val');
    speedVal.id = 'el-speed-val';
    const speedUp = el('button', 'el-btn', '＋');
    speedUp.title = '加速 0.05（快捷鍵 D 或 Shift+↑）';
    speedUp.addEventListener('click', () => setSpeed(state.speed + SPEED_STEP));
    const speedReset = el('button', 'el-btn', '1x');
    speedReset.title = '恢復 1.0x（快捷鍵 R）';
    speedReset.addEventListener('click', () => setSpeed(1));
    // 桌面版一列速度、一列跳轉，各自帶標籤；手機版併成一列並拿掉兩個標籤與 1x 鈕。
    // dock 的高度是跟影片搶來的，面板每少一列，字幕與提問就各多分到半列。
    // 1x 沒有不見 —— 速度讀數本身就是「按一下回 1.00x」，手機版在 CSS 裡把它畫成
    // 看得出來可以按的樣子（手機沒有 tooltip，只能靠外觀講）。

    // 快進快退列
    const seekRow = el('div', 'el-row');
    const back = el('button', 'el-btn', '«');
    back.title = '快退（快捷鍵 Z）';
    back.addEventListener('click', () => seekBy(-state.seekSec));
    const secInput = el('input', 'el-sec-input');
    secInput.id = 'el-sec-input';
    secInput.type = 'number';
    secInput.min = String(SEEK_MIN);
    secInput.max = String(SEEK_MAX);
    secInput.step = String(SEEK_STEP);
    secInput.title = '快進/快退秒數（0.5–30，每階 0.5；快捷鍵 ↑ / ↓）';
    secInput.addEventListener('change', () => setSeekSec(Number(secInput.value), true));
    const fwd = el('button', 'el-btn', '»');
    fwd.title = '快進（快捷鍵 X）';
    fwd.addEventListener('click', () => seekBy(state.seekSec));
    if (IS_MOBILE_YT) {
      speedVal.classList.add('el-speed-reset');
      speedVal.title = '恢復 1.0x';
      speedVal.addEventListener('click', () => setSpeed(1));
      speedRow.append(speedDown, speedVal, speedUp, back, secInput, fwd);
    } else {
      speedRow.append(el('span', 'el-label', '速度'), speedDown, speedVal, speedUp, speedReset);
      // 「s」是秒數的單位，要黏著輸入框與 »：用 .el-label 的話有 26px 最小寬度，
      // 中間空出一截，看起來像兩組
      seekRow.append(el('span', 'el-label', '跳轉'), back, secInput, el('span', 'el-label el-unit', 's'), fwd);
    }

    // 循環列
    const loopRow = el('div', 'el-row');
    const btnPick = el('button', 'el-btn', '選段');
    btnPick.id = 'el-pick-btn';
    btnPick.title = '在字幕上點兩個單字圈出一段並存起來（快捷鍵 G）';
    btnPick.addEventListener('click', startPick);
    const btnA = el('button', 'el-btn', 'A');
    btnA.title = '設 A 點（快捷鍵 A）';
    btnA.addEventListener('click', setLoopA);
    const btnB = el('button', 'el-btn', 'B');
    btnB.title = '設 B 點並開始循環（快捷鍵 B）';
    btnB.addEventListener('click', setLoopB);
    const btnClear = el('button', 'el-btn', '清除');
    btnClear.title = '清除循環（快捷鍵 E）';
    btnClear.addEventListener('click', () => clearLoop());
    const loopStatus = el('span', 'el-loop-status');
    loopStatus.id = 'el-loop-status';
    if (IS_MOBILE_YT) {
      loopRow.append(el('span', 'el-label', '循環'), btnPick, btnA, btnB, btnClear, loopStatus);
    } else {
      // 桌面版「循環」是一顆開關：平常只露這顆（和正在跑的循環範圍），按了才展開
      // 選段／A／B／清除。快捷鍵 G／A／B／E 不受影響，收著也照樣能用
      const loopBtn = el('button', 'el-btn', '循環');
      loopBtn.id = 'el-loop-btn';
      loopBtn.addEventListener('click', () => {
        state.loopOpen = !state.loopOpen;
        saveSettings();
        updatePanel();
        const panel = document.getElementById('el-panel');
        if (panel) applyPanelPos(panel);   // 展開變寬，靠右時要重夾一次
      });
      const loopTools = el('span', 'el-loop-tools');
      loopTools.id = 'el-loop-tools';
      loopTools.append(btnPick, btnA, btnB, btnClear);
      loopRow.append(loopBtn, loopTools, loopStatus);
    }

    // 工作區列：字幕與 AI 提問現在是同一塊，所以只有一顆鈕（見 toggleWorkspace）
    const subRow = el('div', 'el-row');
    const workBtn = el('button', 'el-btn', '字幕／AI');
    workBtn.id = 'el-work-btn';
    workBtn.title = '開關字幕與 AI 提問工作區（快捷鍵 U）。'
      + '要圈一段字幕去問 AI：按快捷鍵 H，或按提問那半的「選取字幕」';
    workBtn.addEventListener('click', () => toggleWorkspace());
    // AI 提問的位置鈕：輪流換到字幕的下／右／上／左。放在主面板而不是提問標題列 ——
    // 提問一換位置，標題列上的鈕就跟著跑，連按兩下會按到別的東西；主面板不會動。
    // 只在桌面版有：手機版的 dock 貼著螢幕寬度，左右並排兩邊各剩不到兩百 px。
    const sideBtn = el('button', 'el-btn el-ask-side-btn');
    sideBtn.id = 'el-ask-side-btn';
    sideBtn.addEventListener('click', () => {
      // 分離中這顆鈕不換位置，而是把提問黏回字幕（黏回原本那一側）
      if (state.askDetached) { dockAsk(); return; }
      setAskSide(ASK_SIDES[(ASK_SIDES.indexOf(state.askSide) + 1) % ASK_SIDES.length]);
    });
    const compactToggle = el('button', 'el-btn');
    compactToggle.id = 'el-compact-btn';
    compactToggle.textContent = '精簡';
    compactToggle.addEventListener('click', () => setSubCompact(!state.subCompact));
    subRow.append(workBtn, sideBtn, compactToggle);

    // 設定面板（桌面版，⚙ 打開）：透明度與兩組字級。這些是「調一次就不太動」的東西，
    // 擺在主面板上每次都佔掉一整段寬度（v0.52–0.54 就是這樣，橫條被撐成兩行半）
    const alphaRow = el('div', 'el-row');
    const alphaRange = el('input', 'el-alpha-range');
    alphaRange.id = 'el-alpha-range';
    alphaRange.type = 'range';
    alphaRange.min = String(ALPHA_MIN * 100);
    alphaRange.max = '100';
    alphaRange.step = '5';
    alphaRange.value = String(Math.round(state.uiAlpha * 100));
    alphaRange.title = '面板與字幕／AI 工作區的底色不透明度（雙擊回到 100%）';
    alphaRange.addEventListener('input', () => {
      state.uiAlpha = clamp(Number(alphaRange.value) / 100, ALPHA_MIN, 1);
      applyUiAlpha();
    });
    // 拖動中每一格都存會灌爆設定同步，放開才存
    alphaRange.addEventListener('change', () => saveSettings());
    alphaRange.addEventListener('dblclick', () => {
      alphaRange.value = '100';
      state.uiAlpha = 1;
      applyUiAlpha();
      saveSettings();
    });
    const alphaVal = el('span', 'el-gloss-usage el-alpha-val');
    alphaVal.id = 'el-alpha-val';
    alphaRow.append(el('span', 'el-label', '不透明'), alphaRange, alphaVal);

    // 字級：字幕與 AI 提問各一組，只管內文（按鈕、標題列不跟著變，那些放大了只會擠掉
    // 空間）。分開是因為兩邊的讀法不同：字幕是一邊聽一邊掃，提問是坐下來讀長段落
    const sizeCtl = (key, who, idSuffix) => {
      const down = el('button', 'el-btn', '−');
      down.title = `${who}的字小一點`;
      down.addEventListener('click', () => setTextSize(key, state[key] - 1));
      const val = el('span', 'el-speed-val el-text-size-val');
      val.id = `el-text-size-${idSuffix}`;
      val.title = `${who}的字級（雙擊回到 ${TEXT_SIZE_DEFAULT}px）`;
      val.addEventListener('dblclick', () => setTextSize(key, TEXT_SIZE_DEFAULT));
      const up = el('button', 'el-btn', '＋');
      up.title = `${who}的字大一點`;
      up.addEventListener('click', () => setTextSize(key, state[key] + 1));
      return [down, val, up];
    };
    const subSizeRow = el('div', 'el-row');
    subSizeRow.append(el('span', 'el-label', '字幕字級'), ...sizeCtl('textSize', '字幕', 'sub'));
    const askSizeRow = el('div', 'el-row');
    askSizeRow.append(el('span', 'el-label', 'AI 字級'), ...sizeCtl('askTextSize', 'AI 提問', 'ask'));
    // 金鑰列（桌面版）：只顯示有沒有，按「設定」開擴充功能的設定頁。金鑰只能在那一頁
    // 輸入 —— 這個面板跑在 YouTube 頁面裡，打在這裡的東西 YouTube 的腳本讀得到。
    // 開合方式：點眼睛鈕／EL 圓鈕之外的兩種捷徑，各自可關
    const toggleRow = el('div', 'el-row');
    const toggleCheck = (key, text, tip) => {
      const label = el('label', 'el-scroll-label');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = state[key];
      label.title = tip;
      box.addEventListener('change', () => { state[key] = box.checked; saveSettings(); });
      label.append(box, document.createTextNode(text));
      return label;
    };
    toggleRow.append(el('span', 'el-label', '開合'),
      toggleCheck('hoverToggle', '游標碰到', '游標碰到眼睛鈕或 EL 圓鈕就收合／展開（不勾就要點）'),
      toggleCheck('dblToggle', '點兩下空白處', '在網頁上原本點兩下沒反應的空白處點兩下，收合／展開面板（影片、文字、按鈕上不算）'));
    // 詞義方塊的位置：左側（預設，不遮字幕）或該字正上方（視線不用離開字幕）
    const glossPosRow = el('div', 'el-row');
    const glossPosSel = el('select', 'el-dl-lang');
    glossPosSel.id = 'el-gloss-pos';
    glossPosSel.title = '游標停在字幕單字上時，詞義方塊出現的位置';
    for (const [v, t] of [['left', '左側'], ['above', '該字上方']]) {
      const o = el('option', null, t);
      o.value = v;
      glossPosSel.appendChild(o);
    }
    glossPosSel.value = state.glossPos;
    glossPosSel.addEventListener('change', () => {
      state.glossPos = glossPosSel.value === 'above' ? 'above' : 'left';
      saveSettings();
      cancelHover();
      hideGloss();
    });
    glossPosRow.append(el('span', 'el-label', '詞義位置'), glossPosSel);
    const settingsRows = [alphaRow, subSizeRow, askSizeRow, toggleRow, glossPosRow];
    if (!nativeBridge) {
      const keyRow = el('div', 'el-row');
      const keyStatus = el('span', 'el-gloss-usage');
      keyStatus.id = 'el-key-status';
      const keyBtn = el('button', 'el-btn el-btn-sm', '設定');
      keyBtn.title = '開啟 EchoLoop 設定頁，輸入你的 Anthropic API 金鑰';
      keyBtn.addEventListener('click', () => {
        callBridge({ type: 'openOptions' }, 5000).then((res) => {
          if (!res || !res.ok) toast('EchoLoop：開不了設定頁，請從擴充功能選單的「選項」進入');
        });
      });
      keyRow.append(el('span', 'el-label', '金鑰'), keyBtn, keyStatus);
      settingsRows.push(keyRow);
    }
    if (!IS_MOBILE_YT) buildSettings(settingsRows);

    // 詞義列
    const glossRow = el('div', 'el-row');
    const glossLabel = el('label', 'el-scroll-label');
    const glossBox = el('input');
    glossBox.type = 'checkbox';
    glossBox.checked = state.glossEnabled;
    glossBox.title = '滑鼠停在字幕的英文字上約 0.25 秒，左側顯示中文詞義';
    glossBox.addEventListener('change', () => {
      state.glossEnabled = glossBox.checked;
      saveSettings();
      if (state.glossEnabled) prepareGlossary();
      else { cancelHover(); hideGloss(); }
    });
    glossLabel.append(glossBox, document.createTextNode('詞義'));

    // 只在有舊版詞義時才出現（updateGlossButtons 控制）
    const refreshBtn = el('button', 'el-btn el-btn-sm', '重查');
    refreshBtn.id = 'el-gloss-refresh';
    refreshBtn.style.display = 'none';
    refreshBtn.addEventListener('click', () => prepareGlossary({ refreshStale: true }));

    const usage = el('span', 'el-gloss-usage');
    usage.id = 'el-gloss-usage';

    const status = el('span', 'el-gloss-status', glossState.status);
    status.id = 'el-gloss-status';

    glossRow.append(glossLabel, refreshBtn, usage);

    const statusRow = el('div', 'el-row');
    statusRow.id = 'el-gloss-status-row';
    statusRow.style.display = glossState.status ? '' : 'none';
    statusRow.append(status);

    // 詞庫列：匯出／匯入 —— 換裝置、換瀏覽器不必重新花錢查一遍
    const cacheRow = el('div', 'el-row');
    const exportBtn = el('button', 'el-btn el-btn-sm', '匯出');
    exportBtn.id = 'el-gloss-export';
    exportBtn.title = '把累積的詞庫存成 JSON 檔';
    exportBtn.addEventListener('click', exportGlossCache);
    const importBtn = el('button', 'el-btn el-btn-sm', '匯入');
    importBtn.id = 'el-gloss-import';
    importBtn.title = '從 JSON 檔合併詞庫（不會蓋掉已有的字）';
    importBtn.addEventListener('click', importGlossCache);
    const cacheLabel = el('span', 'el-gloss-usage');
    cacheLabel.id = 'el-gloss-cache';
    cacheRow.append(el('span', 'el-label', '詞庫'), exportBtn, importBtn, cacheLabel);

    // 標題列：拖曳把手 + 停用/隱藏按鈕
    const header = el('div', 'el-panel-header');
    const title = el('span', 'el-panel-title', 'EchoLoop');
    title.appendChild(el('span', 'el-version', `v${ECHOLOOP_VERSION}`));
    const powerBtn = el('button', 'el-btn el-close-btn', '⏻');
    powerBtn.title = IS_MOBILE_YT
      ? '停用 EchoLoop（點右下角浮球重新啟用）'
      : '停用 EchoLoop（點工具列的 EchoLoop 圖示重新啟用）';
    powerBtn.addEventListener('click', () => setEnabled(false));
    const hideBtn = el('button', 'el-btn el-close-btn el-hide-btn');
    hideBtn.appendChild(eyeOffIcon());
    hideBtn.title = IS_MOBILE_YT ? '收合面板（點右下角浮球展開）' : '收合面板（縮成一顆 EL 圓鈕；也可點兩下網頁空白處開合，見 ⚙）';
    hideBtn.addEventListener('click', () => {
      // 游標碰到圓鈕剛展開、還沒移開就按下去：這一下是要點那顆圓鈕的，面板已經
      // 照意思展開了，不能被當成「點眼睛鈕」又收回去
      if (justHoverToggled()) return;
      collapsePanel(true, 'click');
    });
    hoverToggle(hideBtn, () => collapsePanel(true, 'hover'));
    const btns = el('div', 'el-panel-btns');
    if (IS_MOBILE_YT) {
      // 手機版把「字幕／AI」從獨立一列搬到標題列。dock 的高度是跟影片搶來的，
      // 面板每少一列，工作區就多分到一列 —— 而它只是個開關，佔滿一整列的寬度
      // 換不到任何東西。
      const workChip = el('button', 'el-btn el-close-btn', '字幕／AI');
      workChip.id = 'el-work-chip';
      workChip.title = '開關字幕與 AI 提問工作區（快捷鍵 U）';
      workChip.addEventListener('click', () => toggleWorkspace());
      const moreBtn = el('button', 'el-btn el-close-btn', '⋯');
      moreBtn.id = 'el-more-btn';
      moreBtn.title = '詞義與詞庫';
      moreBtn.addEventListener('click', () => {
        state.mobileMore = !state.mobileMore;
        saveSettings();
        updateMoreSection();
      });
      btns.append(workChip, moreBtn);
    }
    if (!IS_MOBILE_YT) {
      const gearBtn = el('button', 'el-btn el-close-btn', '⚙');
      gearBtn.id = 'el-settings-btn';
      gearBtn.title = '設定：透明度、字幕與 AI 的字級';
      gearBtn.addEventListener('click', () => toggleSettings());
      btns.append(gearBtn);
    }
    btns.append(powerBtn, hideBtn);
    // 桌面版的面板是一條橫向長條：標題在最左（也是拖曳把手），控制列在中間，
    // 停用／收合這兩顆推到最右。手機版仍是直的，兩者留在同一列標題裡。
    header.append(title);
    if (IS_MOBILE_YT) header.append(btns);

    // 標題列以外的內容包一層：面板被拉小的時候捲的是這一層，不是面板本身。
    // 直接讓面板自己捲的話，捲軸會壓在最右緣與最下緣，也就是壓在三個拉大小的
    // 把手上 —— 面板一縮小就只剩左上角拉得動，等於自己把自己鎖住。
    // 進階區：桌面版的 CSS 是 display: contents，攤平在面板裡，外觀跟以前一模一樣；
    // 手機版預設收起來，按標題列的 ⋯ 才展開。
    const more = el('div', 'el-panel-more');
    more.id = 'el-panel-more';
    more.append(glossRow, statusRow, cacheRow);

    // iOS app 的金鑰列放在手機版的進階區；桌面版的在 ⚙ 設定面板（見上方 settingsRows）。
    if (nativeBridge) {
      const keyRow = el('div', 'el-row');
      const keyStatus = el('span', 'el-gloss-usage');
      keyStatus.id = 'el-key-status';
      const keyBtn = el('button', 'el-btn el-btn-sm', '設定');
      keyBtn.addEventListener('click', () => nativeBridge.promptKey());
      keyRow.append(el('span', 'el-label', '金鑰'), keyBtn, keyStatus);
      more.append(keyRow);
    }

    const body = el('div', 'el-panel-body');
    body.append(speedRow);
    if (!IS_MOBILE_YT) body.append(seekRow);   // 手機版併進速度那一列了
    body.append(loopRow);
    if (!IS_MOBILE_YT) body.append(subRow);    // 手機版這顆搬到標題列了
    body.append(more);
    panel.append(header, body);
    if (!IS_MOBILE_YT) panel.append(btns);
    mobileHost().appendChild(panel);
    updateUsageLabel();
    updateGlossButtons();
    updateCacheLabel();
    if (IS_MOBILE_YT) {
      // 手機版固定在底部，不拖曳；改用浮球重新叫出面板
      buildFab();
    } else {
      makeDraggable(panel, header, {
        onDrop: () => {
          const r = panel.getBoundingClientRect();
          state.panelPos = { left: r.left, top: r.top };
          // 面板搬家了，收合後的圓鈕也要跟著搬 —— 它代表的是這顆眼睛鈕的位置
          state.miniPos = miniAnchor(panel);
          saveSettings();
        },
      });
      // 面板本來是內容撐開的固定大小。字級調大或視窗很小的時候它會擋住播放器，
      // 所以四個角也能拉；雙擊角落回到自動大小（拉過頭了不必自己慢慢喬回去）。
      makeResizable(panel, {
        minW: PANEL_MIN_W,
        minH: PANEL_MIN_H,
        onDone: savePanelBox,
        onReset: resetPanelSize,
      });
      applyPanelBox(panel);
      // 圓鈕位置只有在面板還看得見時量得到，所以趁隱藏之前先補上
      if (!state.miniPos) state.miniPos = miniAnchor(panel);
    }
    updateMoreSection();
    updatePanel();
    applyUiAlpha();
    applyPanelVisibility();
  }

  // ---------- 手機版：浮球與 bottom sheet 排版 ----------

  function buildFab() {
    if (document.getElementById('el-fab')) return;
    const fab = el('button', 'el-fab', 'EL');
    fab.id = 'el-fab';
    fab.addEventListener('click', () => {
      if (!state.enabled) {
        setEnabled(true);
      } else {
        showPanel();
      }
    });
    mobileHost().appendChild(fab);
    updateFab();
  }

  function updateFab() {
    const fab = document.getElementById('el-fab');
    if (!fab) return;
    // 停用時浮球保留（變灰）當作重新啟用的入口；啟用時只在面板收起時顯示
    const away = state.panelHidden || state.panelCollapsed;
    fab.style.display = (!state.enabled || away) ? '' : 'none';
    fab.classList.toggle('el-fab-off', !state.enabled);
    fab.title = state.enabled ? '開啟 EchoLoop 面板' : '啟用 EchoLoop';
  }

  // ---------- 手機版：底部 dock ----------
  //
  // 字幕、提問、控制面板三個視窗以前各自 position: fixed、bottom: 0，靠「把字幕的
  // bottom 撐到面板高度」互相閃避。三個都開的時候它們加起來超過一整個螢幕高，影片
  // 被壓到只剩最上面一條 —— 而精聽本來就要一邊看畫面一邊看字幕，等於把工具的用途
  // 弄丟了。
  //
  // 現在三個都是同一個 flex 欄（#el-dock）的子元素：dock 的高度是「影片下緣到螢幕
  // 底」，影片因此一定露得出來；字幕與提問用 flex-grow 分剩下的高度，中間那條拖著
  // 調比例。視覺順序用 CSS order 定死，不看 append 的先後 —— 三個視窗的建立時機
  // 不一定（換影片只重建字幕、面板重建時提問視窗可能還不存在）。
  function mobileHost() {
    if (!IS_MOBILE_YT) return uiRoot();
    let dock = document.getElementById('el-dock');
    if (!dock) {
      dock = el('div', 'el-dock');
      dock.id = 'el-dock';
      if (state.aiMode) dock.classList.add('el-ai-mode');
      dock.appendChild(buildSplitBar());
      document.body.appendChild(dock);
    }
    return dock;
  }

  // 字幕與提問中間那條線。桌面版在 #el-stack 裡、手機版在 #el-dock 裡，
  // 兩邊行為一模一樣，所以是同一支（同時只會存在一個容器）。
  function buildSplitBar() {
    const split = el('div', 'el-split');
    split.id = 'el-split';
    split.title = '拖曳調整字幕與提問的高度比例（雙擊回到對半）';
    split.appendChild(el('div', 'el-split-bar'));
    split.addEventListener('pointerdown', onSplitDown);
    // 拖歪了的逃生門：雙擊直接回到對半。上下限已經擋掉最糟的情況，但「我拖過頭了，
    // 想重來」這件事不該只有「再拖一次」這一條路。
    split.addEventListener('dblclick', () => {
      state.splitRatio = 0.5;
      applySplit();
      saveSettings();
    });
    return split;
  }

  // 拖曳存的是比例不是高度：轉向或換一支螢幕不同大小的手機，比例還說得通，px 不會。
  //
  // 提問可以擺在字幕的上下左右（桌面版）：左右並排時量的是寬度、看的是 clientX；
  // 提問在前面（上／左）時，線往後拖反而是字幕變小，所以方向要反過來。
  // 比例永遠是「字幕分到多少」，換位置不必換算。
  function onSplitDown(e) {
    const sidebar = document.getElementById('el-sidebar');
    const ask = document.getElementById('el-ask');
    if (!sidebar || !ask) return;
    const side = IS_MOBILE_YT ? 'bottom' : state.askSide;
    const across = side === 'left' || side === 'right';
    const dim = across ? 'width' : 'height';
    const sign = side === 'bottom' || side === 'right' ? 1 : -1;
    const startH = sidebar.getBoundingClientRect()[dim];
    const total = startH + ask.getBoundingClientRect()[dim];
    if (total <= 0) return;
    e.preventDefault();
    const split = e.currentTarget;
    const pos = (ev) => (across ? ev.clientX : ev.clientY);
    const startY = pos(e);
    split.setPointerCapture(e.pointerId);
    const onMove = (ev) => {
      state.splitRatio = clamp((startH + sign * (pos(ev) - startY)) / total, SPLIT_MIN, SPLIT_MAX);
      applySplit();
    };
    const onUp = () => {
      split.removeEventListener('pointermove', onMove);
      split.removeEventListener('pointerup', onUp);
      split.removeEventListener('pointercancel', onUp);
      saveSettings();
    };
    split.addEventListener('pointermove', onMove);
    split.addEventListener('pointerup', onUp);
    split.addEventListener('pointercancel', onUp);
  }

  // flex-grow 分的是「剩餘空間 × 自己的 grow ÷ 全部 grow 的總和」。只有一格看得見時
  // 還給它 0.5，總和就是 0.5，它只長到剩餘空間的一半 —— 另一半變成 dock 底部一片
  // 對不上任何東西的空白，而 dock 有底色，那片空白會實心蓋住影片下方的頁面。
  // 所以 grow 一定要在**看得見的那幾格之間**加總為 1。
  function applySplit() {
    const sidebar = document.getElementById('el-sidebar');
    const ask = document.getElementById('el-ask');
    const sideOn = sidebar && sidebar.style.display !== 'none';
    // 分離出去的提問是獨立視窗，不跟字幕分容器的長度
    const askOn = ask && ask.style.display !== 'none' && !askIsDetached();
    const both = sideOn && askOn;
    if (sidebar) sidebar.style.flexGrow = String(both ? state.splitRatio : 1);
    if (ask) ask.style.flexGrow = String(both ? 1 - state.splitRatio : 1);
  }

  // 提問那半開著與否、擺在哪一側，畫面上的樣子全由這裡一次套好：容器的方向
  // （class）、中間那條線要不要出現、字幕列那顆「AI」叫回鈕、位置鈕上的箭頭。
  // 手機版只管叫回鈕 —— 那裡的線由 layoutMobileDock 管，方向永遠是上下。
  function applyAskLayout() {
    const reopen = document.getElementById('el-ask-open-btn');
    if (reopen) reopen.style.display = state.askOpen ? 'none' : '';
    const detached = askIsDetached();
    const sideBtn = document.getElementById('el-ask-side-btn');
    if (sideBtn) {
      sideBtn.classList.toggle('el-ask-side-detached', detached);
      if (detached) {
        // 分離中「換位置」沒有意義（提問不在字幕旁邊），這顆鈕改成「黏回去」
        sideBtn.textContent = 'AI 黏回';
        sideBtn.disabled = !panelShown(state.workOpen);
        sideBtn.title = sideBtn.disabled
          ? '工作區沒有打開'
          : `AI 提問已分離，點一下黏回字幕${ASK_SIDE_LABEL[state.askSide]}方`;
      } else {
        sideBtn.textContent = `AI ${ASK_SIDE_ARROW[state.askSide]}`;
        // 提問那塊不在畫面上（工作區沒開、被整體隱藏、或提問收起）時換位置看不到任何
        // 效果，而且量不到字幕、沒辦法照「字幕不動」的規則重算 —— 直接停用
        const askShown = state.askOpen && panelShown(state.workOpen);
        sideBtn.disabled = !askShown;
        sideBtn.title = askShown
          ? `AI 提問目前在字幕${ASK_SIDE_LABEL[state.askSide]}方，點一下換位置（下→右→上→左）`
          : 'AI 提問沒有打開，打開後才能換位置';
      }
    }
    applyCompact();
    if (IS_MOBILE_YT) return;
    applyAskFloat();
    const stack = document.getElementById('el-stack');
    if (!stack) return;
    for (const side of ASK_SIDES) stack.classList.toggle(`el-ask-${side}`, state.askSide === side);
    const across = state.askSide === 'left' || state.askSide === 'right';
    stack.classList.toggle('el-ask-across', across);
    const split = document.getElementById('el-split');
    if (split) {
      split.style.display = state.askOpen && !detached ? '' : 'none';
      split.title = across
        ? '拖曳調整字幕與提問的寬度比例（雙擊回到對半）'
        : '拖曳調整字幕與提問的高度比例（雙擊回到對半）';
    }
  }

  // 收起／叫回提問時，字幕那塊的位置與長寬不變：容器跟著縮小或長大（浮動時）。
  // 貼齊右側時容器是滿版高度，沒有東西可以縮，維持原本「字幕佔滿」的做法。
  function setAskOpen(open) {
    open = Boolean(open);
    if (open) {
      // 先在提問還收著的狀態下把工作區打開，才量得到字幕原本的大小
      if (!panelShown(state.workOpen)) toggleWorkspace(true);
      const box = measureSidebar();
      const was = state.askOpen;
      state.askOpen = true;
      saveSettings();
      applyPanelVisibility();
      if (!was && box && isStackFloating() && !askIsDetached()) attachAskBox(box, true);
      renderAsk();
      updateUsageLabel();
    } else {
      // 看不到回答的互動模式沒有意義：圈完送出去，答案卻在收起來的那半
      if (state.aiMode) setAiMode(false);
      const box = measureSidebar();
      state.askOpen = false;
      saveSettings();
      applyPanelVisibility();
      if (box && isStackFloating() && !askIsDetached()) attachAskBox(box, false);
    }
  }

  // 換位置只搬提問那一塊：字幕的位置與長寬保持原樣，提問貼到它的另一側，
  // 長寬照著字幕來（並排時同高同寬、上下排時同寬同高），容器依此重算。
  function setAskSide(side) {
    if (!ASK_SIDES.includes(side)) return;
    if (!state.askOpen || !panelShown(state.workOpen)) return;   // 鈕已停用，這裡再擋一次
    const box = state.askOpen ? measureSidebar() : null;
    state.askSide = side;
    applyAskLayout();
    if (box) attachAskBox(box, true);
    else applySplit();
    applyPanelWidthLimit(document.getElementById('el-panel'));
    saveSettings();
    toast(`AI 提問移到字幕${ASK_SIDE_LABEL[side]}方`);
  }

  function isStackFloating() {
    const stack = document.getElementById('el-stack');
    return Boolean(stack && stack.classList.contains('el-floating'));
  }

  // 字幕那塊現在在畫面上的位置與大小；看不見（工作區關著、手機版）就是 null
  function measureSidebar() {
    if (IS_MOBILE_YT) return null;
    const stack = document.getElementById('el-stack');
    const sidebar = document.getElementById('el-sidebar');
    if (!stack || !sidebar || stack.style.display === 'none' || sidebar.style.display === 'none') return null;
    const r = sidebar.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }

  // 依「字幕要停在 box」反推容器（浮動視窗）的位置與大小，再用比例讓字幕剛好分到
  // 原本的長度。提問那一側放不下時先縮提問（最少是字幕的三分之一、且至少 200px），
  // 還是放不下才把整塊往畫面內挪 —— 這時字幕才會跟著動，這是唯一的例外。
  function attachAskBox(box, open) {
    const stack = document.getElementById('el-stack');
    if (!stack) return;
    const b = STACK_BORDER_PX;
    const sp = ASK_SPLIT_PX;
    const vw = window.innerWidth;
    const vh = window.innerHeight - 8;   // 與 #el-stack.el-floating 的 max-height 同步
    let left = box.left - b;
    let top = box.top - b;
    let width = box.width + 2 * b;
    let height = box.height + 2 * b;
    if (open) {
      const side = state.askSide;
      const across = side === 'left' || side === 'right';
      const main = across ? box.width : box.height;
      const room = {
        right: vw - (box.left + box.width) - sp - b,
        left: box.left - sp - b,
        bottom: vh - (box.top + box.height) - sp - b,
        top: box.top - sp - b,
      }[side];
      const minAsk = Math.max(ASK_MIN_PX, Math.ceil(main / 3));
      const a = Math.round(Math.min(main, Math.max(room, minAsk)));
      if (across) width += sp + a;
      else height += sp + a;
      if (side === 'left') left -= sp + a;
      if (side === 'top') top -= sp + a;
      state.splitRatio = clamp(main / (main + a), SPLIT_MIN, SPLIT_MAX);
    }
    width = Math.min(width, vw);
    height = Math.min(height, vh);
    left = clamp(left, 0, Math.max(0, vw - width));
    top = clamp(top, 0, Math.max(0, vh - height));
    stack.classList.add('el-floating');
    Object.assign(stack.style, {
      left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`,
      right: 'auto', bottom: 'auto',
    });
    applySplit();
    saveStackBox();
    applyPanelWidthLimit(document.getElementById('el-panel'));
  }

  // 貼齊右側時（雙擊標題列貼回去）容器是滿版高度、寬度另外記，左右並排的話
  // 360px 對半一邊只剩 180px，所以撐到 600px（只撐不縮）
  function widenDockedStack(stack) {
    if (!stack || stack.classList.contains('el-floating')) return;
    if (!state.askOpen || !(state.askSide === 'left' || state.askSide === 'right')) return;
    if (stack.getBoundingClientRect().width >= STACK_SIDE_MIN_W) return;
    state.stackWidth = Math.min(STACK_SIDE_MIN_W, stackMaxWidth());
    applyDockedWidth(stack);
  }

  // ---------- 精簡模式（桌面版） ----------
  //
  // 長時間精聽時，字幕那半上面兩列（字幕軌、跟隨、全部翻譯、下載……）幾乎不會碰，
  // 卻一直佔著約 80px。精簡模式把它們收掉，只留字幕列表。標題列是拖曳把手，收掉
  // 之後改由頂端一條細帶接手；離開的入口在主面板（不會動、永遠找得到）與那條細帶的雙擊。
  function setSubCompact(on) {
    if (IS_MOBILE_YT) return;
    state.subCompact = Boolean(on);
    saveSettings();
    applyCompact();
    toast(state.subCompact
      ? '精簡模式：主面板的「精簡」或雙擊字幕頂端細條回來'
      : '已離開精簡模式');
  }

  function applyCompact() {
    const on = state.subCompact && !IS_MOBILE_YT;
    const sidebar = document.getElementById('el-sidebar');
    if (sidebar) sidebar.classList.toggle('el-compact', on);
    const btn = document.getElementById('el-compact-btn');
    if (btn) {
      btn.classList.toggle('el-btn-on', on);
      btn.title = on
        ? '離開精簡模式，叫回字幕的標題列與工具列'
        : '精簡模式：收掉字幕上方的標題列與工具列，只留字幕';
    }
  }

  // ---------- AI 提問分離成獨立視窗（桌面版） ----------
  //
  // 節點不搬：#el-ask 仍是 #el-stack 的子元素，只是改成 position: fixed —— 容器
  // 沒有 transform／filter，所以 fixed 的基準是視埠，容器的 overflow 也切不到它。
  // 這樣整體隱藏、關工作區時它照樣跟著收（父節點 display: none），而且捲動位置與
  // 輸入框游標都不會被重設（搬節點會）。
  const ASK_FLOAT_MIN_W = 260;
  const ASK_FLOAT_MIN_H = 200;

  function askIsDetached() {
    return state.askDetached && !IS_MOBILE_YT;
  }

  function defaultAskBox() {
    const width = Math.min(420, window.innerWidth - 40);
    const height = Math.min(360, window.innerHeight - 80);
    return { left: Math.max(0, window.innerWidth - width - 400), top: 80, width, height };
  }

  // 分離的當下提問停在原地（量它現在的位置），只是不再跟著字幕；字幕那半長回整塊
  function detachAsk() {
    if (IS_MOBILE_YT || state.askDetached) return;
    const ask = document.getElementById('el-ask');
    if (!ask) return;
    const r = ask.getBoundingClientRect();
    const side = measureSidebar();
    if (r.width && r.height) state.askPos = { left: r.left, top: r.top, width: r.width, height: r.height };
    state.askDetached = true;
    saveSettings();
    applyAskLayout();
    applySplit();
    // 浮動中：容器縮回只剩字幕，字幕不動（同收起提問）；貼齊右側時字幕佔滿
    if (side && isStackFloating()) attachAskBox(side, false);
    applyPanelWidthLimit(document.getElementById('el-panel'));
    toast('AI 提問已分離：拖它的標題列搬動；主面板「AI 黏回」黏回字幕旁');
  }

  // 黏回去：照「換位置」的規則貼到字幕的 askSide 那一側，字幕不動
  function dockAsk() {
    if (!state.askDetached) return;
    if (!panelShown(state.workOpen)) toggleWorkspace(true);
    const box = measureSidebar();
    state.askDetached = false;
    state.askOpen = true;
    saveSettings();
    applyPanelVisibility();
    const stack = document.getElementById('el-stack');
    if (box && isStackFloating()) attachAskBox(box, true);
    else { widenDockedStack(stack); applySplit(); }
    applyPanelWidthLimit(document.getElementById('el-panel'));
    renderAsk();
    updateUsageLabel();
    toast(`AI 提問黏回字幕${ASK_SIDE_LABEL[state.askSide]}方`);
  }

  // 位置與大小（分離時）、分離鈕的字，由 applyAskLayout 每次一起套
  function applyAskFloat() {
    const ask = document.getElementById('el-ask');
    if (!ask) return;
    const on = askIsDetached();
    ask.classList.toggle('el-ask-detached', on);
    const btn = document.getElementById('el-ask-detach');
    if (btn) {
      btn.textContent = on ? '黏回' : '分離';
      btn.title = on
        ? `黏回字幕${ASK_SIDE_LABEL[state.askSide]}方（主面板的「AI 黏回」也可以）`
        : '把 AI 提問分離成獨立視窗，可以自己擺位置與大小';
    }
    if (!on) {
      for (const prop of ['left', 'top', 'right', 'bottom', 'width', 'height']) ask.style.removeProperty(prop);
      return;
    }
    const b = state.askPos || defaultAskBox();
    const width = clamp(b.width, ASK_FLOAT_MIN_W, Math.max(ASK_FLOAT_MIN_W, window.innerWidth));
    const height = clamp(b.height, ASK_FLOAT_MIN_H, Math.max(ASK_FLOAT_MIN_H, window.innerHeight - 8));
    const p = clampPos(b, width);
    Object.assign(ask.style, {
      left: `${p.left}px`, top: `${p.top}px`, width: `${width}px`, height: `${height}px`,
      right: 'auto', bottom: 'auto',
    });
  }

  function saveAskBox() {
    const ask = document.getElementById('el-ask');
    if (!ask || !askIsDetached()) return;
    const r = ask.getBoundingClientRect();
    if (!r.width || !r.height) return;   // 收起／隱藏時量到 0，別洗掉記住的大小
    state.askPos = { left: r.left, top: r.top, width: r.width, height: r.height };
    saveSettings();
  }

  // ---------- 記住版面（兩組） ----------
  //
  // 進出瀏覽器全螢幕時視埠大小一變，面板全被夾到新邊界、尺寸也跟著變，每次都得
  // 重新喬。這裡把「所有視窗的位置與大小＋精簡／分離／提問位置＋透明度、字級」
  // 整組存起來：一般視窗一組、全螢幕一組（按「記錄」時依當下模式決定存
  // 哪一組），進出全螢幕時自動套用對應的那一組。
  //
  // 只存版面，不存開關（工作區開不開、整體隱藏）—— 那些是「現在要不要看」，不是
  // 「擺在哪」，套用版面不該把關掉的東西變出來。
  //
  // 「全螢幕」是瀏覽器視窗佔滿整個螢幕（macOS 綠色鈕／F11），或 YouTube 播放器全螢幕
  // （document.fullscreenElement）。不用視埠大小判斷：全螢幕時滑到頂端叫出工具列會
  // 改變視埠高度，卻不會改變視窗外框。
  const LAYOUT_FIELDS = [
    'panelPos', 'panelSize', 'miniPos', 'stackPos', 'stackWidth', 'splitRatio',
    'askOpen', 'askSide', 'askDetached', 'askPos', 'subCompact', 'uiAlpha', 'textSize', 'askTextSize',
  ];

  function isFullscreenish() {
    if (document.fullscreenElement) return true;
    const sc = window.screen;
    if (!sc) return false;
    return Math.abs(window.outerWidth - sc.width) <= 2
      && Math.abs(window.outerHeight - sc.height) <= 2;
  }

  // 純粹抄 state，不量 DOM：它在 saveSettings 裡跑，量 DOM 的那幾支（saveStackBox…）
  // 自己又會呼叫 saveSettings。各視窗拖完、拉完本來就會把位置寫回 state
  function snapshotLayout(fs) {
    const snap = {
      view: { width: window.innerWidth, height: window.innerHeight },
      fs,
      savedAt: Date.now(),
    };
    for (const k of LAYOUT_FIELDS) snap[k] = state[k] == null ? null : JSON.parse(JSON.stringify(state[k]));
    return snap;
  }

  // 每個欄位各自檢查：舊版或雲端來的版面可能缺欄位，缺的就維持現狀。
  // 只改 state、不碰 DOM：開頁時視窗還沒建，只能先把 state 換成這個模式的擺法
  function setLayoutState(l) {
    if (!isLayout(l)) return false;
    const has = (k) => Object.prototype.hasOwnProperty.call(l, k);
    if (has('panelPos')) state.panelPos = isPoint(l.panelPos) ? l.panelPos : null;
    if (has('panelSize')) state.panelSize = isSize(l.panelSize) ? l.panelSize : null;
    if (has('miniPos')) state.miniPos = isPoint(l.miniPos) ? l.miniPos : null;
    if (has('stackPos')) state.stackPos = isPoint(l.stackPos) ? l.stackPos : null;
    if (typeof l.stackWidth === 'number' || l.stackWidth === null) state.stackWidth = l.stackWidth;
    if (typeof l.splitRatio === 'number') state.splitRatio = clamp(l.splitRatio, SPLIT_MIN, SPLIT_MAX);
    if (typeof l.askOpen === 'boolean') state.askOpen = l.askOpen;
    if (ASK_SIDES.includes(l.askSide)) state.askSide = l.askSide;
    if (typeof l.askDetached === 'boolean') state.askDetached = l.askDetached;
    if (has('askPos')) state.askPos = isBox(l.askPos) ? l.askPos : null;
    if (typeof l.subCompact === 'boolean') state.subCompact = l.subCompact;
    if (typeof l.uiAlpha === 'number') state.uiAlpha = clamp(l.uiAlpha, ALPHA_MIN, 1);
    if (typeof l.textSize === 'number') state.textSize = clamp(Math.round(l.textSize), TEXT_SIZE_MIN, TEXT_SIZE_MAX);
    // 分開之前存的版面只有 textSize，那時它也管提問
    const askSize = typeof l.askTextSize === 'number' ? l.askTextSize : l.textSize;
    if (typeof askSize === 'number') state.askTextSize = clamp(Math.round(askSize), TEXT_SIZE_MIN, TEXT_SIZE_MAX);
    return true;
  }

  function applyLayout(l) {
    if (!setLayoutState(l)) return;
    saveSettings();
    applyUiAlpha();   // 透明度與字級（字級改了高度跟著變，要排在下面重擺之前）

    const panel = document.getElementById('el-panel');
    if (panel) {
      if (!state.panelSize) { panel.style.removeProperty('width'); panel.style.removeProperty('height'); }
      if (!state.panelPos) {
        for (const prop of ['left', 'top', 'right', 'bottom']) panel.style.removeProperty(prop);
      }
    }
    const stack = document.getElementById('el-stack');
    if (stack) {
      if (state.stackPos) applyStackBox(stack);
      else {
        stack.classList.remove('el-floating');
        for (const prop of ['left', 'top', 'right', 'bottom', 'width', 'height']) stack.style.removeProperty(prop);
        applyDockedWidth(stack);
      }
    }
    // 開關狀態不動，只把每個視窗依新的 state 重擺一次（含提問分離、精簡、方向）
    applyPanelVisibility();
    if (panel && panel.style.display !== 'none') applyPanelBox(panel);
    updateMini();
  }

  // 版面隨時記（v0.55.0 起，沒有「記錄」鈕了）：每次 saveSettings 都把當下的擺法寫進
  // 「目前模式」那一組（layoutMode：0 一般、1 全螢幕），進出全螢幕時換成另一組。
  //
  // 難處在換模式的那一瞬間。視埠一變，各處會先把視窗夾進新邊界、量了又存（圓鈕被夾回
  // 畫面內、容器的 ResizeObserver……），那時 layoutMode 還是舊的 —— 不擋的話，夾過的
  // 舊擺法會蓋掉舊模式那一組，而且這些存檔可能早於 autoApplyLayout 判斷出模式變了。
  // 所以 resize／fullscreenchange 一來就先凍結記錄，安靜 1.5 秒才解凍並補記一次；
  // autoApplyLayout 跑在 200ms 的 resize 延遲之後，一定落在凍結期間內。
  let layoutMode = null;   // null：還沒初始化，什麼都不記
  let layoutFrozen = false;
  let layoutFreezeTimer = null;

  function recordLayout() {
    if (IS_MOBILE_YT || layoutMode == null || layoutFrozen) return;
    const snap = snapshotLayout(layoutMode === 1);
    state.layouts = state.layouts.map((l, j) => (j === layoutMode ? snap : l));
  }

  function freezeLayoutRecord() {
    layoutFrozen = true;
    clearTimeout(layoutFreezeTimer);
    layoutFreezeTimer = setTimeout(() => {
      layoutFrozen = false;
      saveSettings();   // 解凍後補記一次：視窗縮放後被夾過的擺法就是這個模式「最後的配置」
    }, 1500);
  }

  // 進出全螢幕的那一下自動套用另一組。只看「變了沒」：同一種狀態下的視窗縮放不套，
  // 否則使用者在全螢幕裡自己微調完，下一次 resize 又被拉回去。
  function autoApplyLayout() {
    const mode = isFullscreenish() ? 1 : 0;
    if (layoutMode === null || mode === layoutMode) { layoutMode = mode; return; }
    layoutMode = mode;
    const l = state.layouts[mode];
    if (!l) return;   // 這個模式還沒有記錄：維持現狀，解凍後就記成它的第一組
    applyLayout(l);
    toast(`${mode ? '進入' : '離開'}全螢幕：已換成上次${mode ? '全螢幕' : '一般視窗'}的版面`);
  }

  // 開頁時：state 是上次離開時的擺法，可能是另一個模式的。先換成這個模式記下的那組
  // （只改 state，視窗還沒建），之後才開始記錄
  function initLayoutMode() {
    if (IS_MOBILE_YT) return;
    const mode = isFullscreenish() ? 1 : 0;
    if (state.layouts[mode]) setLayoutState(state.layouts[mode]);
    layoutMode = mode;
  }

  // ---------- 設定面板（⚙） ----------
  //
  // 掛在 uiRoot()（全螢幕時也看得到），貼著 ⚙ 鈕打開：面板在畫面下半就往上開，
  // 否則往下。點面板以外的地方（⚙ 鈕除外，它自己是開關）就收起來。
  function buildSettings(rows) {
    let box = document.getElementById('el-settings');
    if (box) box.remove();
    box = el('div', 'el-settings');
    box.id = 'el-settings';
    box.style.display = 'none';
    const head = el('div', 'el-settings-head');
    head.append(el('span', 'el-settings-title', '設定'));
    const close = el('button', 'el-btn el-btn-sm el-btn-quiet', '✕');
    close.addEventListener('click', () => toggleSettings(false));
    head.append(close);
    box.append(head, ...rows);
    uiRoot().appendChild(box);
  }

  function toggleSettings(open) {
    const box = document.getElementById('el-settings');
    const btn = document.getElementById('el-settings-btn');
    if (!box) return;
    const show = open != null ? open : box.style.display === 'none';
    box.style.display = show ? '' : 'none';
    if (btn) btn.classList.toggle('el-btn-open', show);
    // 金鑰列要有答案：詞義關著的話從來沒人探測過 bridge
    if (show && glossState.hasBridge !== true) probeBridge().then(updateKeyRow);
    if (!show || !btn) return;
    const b = btn.getBoundingClientRect();
    const w = box.offsetWidth;
    const h = box.offsetHeight;
    const up = b.top > window.innerHeight / 2;
    box.style.left = `${clamp(b.right - w, 4, Math.max(4, window.innerWidth - w - 4))}px`;
    box.style.top = `${up ? Math.max(4, b.top - h - 6) : Math.min(window.innerHeight - h - 4, b.bottom + 6)}px`;
  }

  function onSettingsOutside(e) {
    const box = document.getElementById('el-settings');
    if (!box || box.style.display === 'none') return;
    const t = e.target;
    if (!t || !t.closest || t.closest('#el-settings, #el-settings-btn')) return;
    toggleSettings(false);
  }

  // 底色的不透明度（桌面版）。只調底色、不調整個節點的 opacity：整塊變透明的話
  // 字也跟著淡掉，「看得到後面」換來的是「看不清字幕」，那就本末倒置了。
  // 透到一定程度時字加一圈陰影，影片是亮場景時字才不會糊進背景裡。
  // 手機版不調：dock 貼滿整個寬度，刻意不讓底下的頁面透出來。
  function applyUiAlpha() {
    if (IS_MOBILE_YT) return;
    for (const id of ['el-panel', 'el-stack', 'el-mini']) {
      const node = document.getElementById(id);
      if (!node) continue;
      node.style.setProperty('--el-alpha', String(state.uiAlpha));
      node.classList.toggle('el-see-through', state.uiAlpha < 0.75);
    }
    const label = document.getElementById('el-alpha-val');
    if (label) label.textContent = `${Math.round(state.uiAlpha * 100)}%`;
    const range = document.getElementById('el-alpha-range');
    if (range) range.value = String(Math.round(state.uiAlpha * 100));   // 套用版面時滑桿要跟著動
    applyTextSize();
  }

  // 字級走兩個 CSS 變數，都掛在 #el-stack（分離的提問也在它底下）：
  //   --el-text      字幕：.el-cue／.el-cue-trans／.el-cue-time／.el-cue-ask（「問」鈕）
  //   --el-ask-text  提問：.el-ask-msg／.el-ask-input
  // 手機版不設：那邊有自己為觸控調過的字級，CSS 的 fallback 是原本的 13px。
  function applyTextSize() {
    if (IS_MOBILE_YT) return;
    const stack = document.getElementById('el-stack');
    if (stack) {
      stack.style.setProperty('--el-text', `${state.textSize}px`);
      stack.style.setProperty('--el-ask-text', `${state.askTextSize}px`);
    }
    for (const [key, id] of [['textSize', 'el-text-size-sub'], ['askTextSize', 'el-text-size-ask']]) {
      const label = document.getElementById(id);
      if (label) label.textContent = `${state[key]}px`;
    }
  }

  function setTextSize(key, px) {
    state[key] = clamp(Math.round(px), TEXT_SIZE_MIN, TEXT_SIZE_MAX);
    applyTextSize();
    saveSettings();
  }

  // 影片下緣。捲動之後播放器會被捲出畫面，那時量到的 bottom 是負的，拿去算 dock
  // 高度會讓面板忽然抽長到蓋住整片畫面 —— 所以只在播放器還貼在上緣時才更新，
  // 其餘時候沿用上次量到的值。
  let lastVideoBottom = 0;
  let dockObserver = null;

  function mobileVideoBottom() {
    const player = document.getElementById('movie_player') || document.getElementById('player');
    if (player) {
      const r = player.getBoundingClientRect();
      if (r.height > 0 && r.top >= -1) lastVideoBottom = r.bottom;
      if (!dockObserver) {
        // 影片載入、轉向、進出全螢幕都會改播放器高度，而這幾件事沒有可靠的事件
        dockObserver = new ResizeObserver(() => layoutMobileDock());
        dockObserver.observe(player);
      }
    }
    // 還沒量到過（播放器尚未出現）：先當作直式的 16:9 播放器加上 YouTube 標頭
    return lastVideoBottom || Math.round(window.innerHeight * 0.34);
  }

  // 換影片時播放器節點會被換掉，舊的 observer 還盯著已經卸下的節點，量到的
  // 是永遠不會再變的舊尺寸
  function resetDockObserver() {
    if (dockObserver) dockObserver.disconnect();
    dockObserver = null;
    lastVideoBottom = 0;
  }

  function layoutMobileDock() {
    if (!IS_MOBILE_YT) return;
    const dock = document.getElementById('el-dock');
    if (!dock) return;
    const shown = (id) => {
      const node = document.getElementById(id);
      return node && node.style.display !== 'none' ? node : null;
    };
    const sidebar = shown('el-sidebar');
    const ask = shown('el-ask');
    const panel = shown('el-panel');
    const fab = shown('el-fab');
    if (!sidebar && !ask && !panel && !fab) {
      dock.style.display = 'none';
      return;
    }
    dock.style.display = '';
    // 只剩浮球的時候 dock 不該長得像一條工具列 —— 去掉底色與邊框，看起來就只是
    // 一顆浮在右下角的球，那本來就是它的角色。
    dock.classList.toggle('el-dock-bare', !sidebar && !ask && !panel);

    const h = Math.round(Math.min(
      Math.max(DOCK_MIN_H, window.innerHeight - mobileVideoBottom() - 4),
      window.innerHeight * DOCK_MAX_VH));
    // 只有字幕／提問需要「填滿剩下的高度」才給定高。否則高度交給內容自己撐 ——
    // 不然一個只有三列的面板底下會拖著一大片空白，把影片下方的頁面整片擋住。
    dock.style.height = (sidebar || ask) ? `${h}px` : 'auto';
    dock.style.maxHeight = `${h}px`;

    // 分隔線只有兩個都開著才有意義：剩一個的時候它會 flex 到滿，沒有比例可調
    const split = document.getElementById('el-split');
    if (split) split.style.display = (sidebar && ask) ? '' : 'none';
    applySplit();
  }

  // 金鑰狀態只有「有沒有」兩種 —— 網頁這側拿不到金鑰本身，也不該拿得到
  function updateKeyRow() {
    const node = document.getElementById('el-key-status');
    if (!node) return;
    // 還沒探測過就說「尚未設定」是錯的 —— 詞義關著的時候根本不會去探測
    if (glossState.hasBridge === null && !nativeBridge) { node.textContent = '確認中…'; return; }
    if (glossState.hasBridge === false && !nativeBridge) { node.textContent = '無法確認'; return; }
    node.textContent = glossState.hasKey ? '已設定' : '尚未設定';
  }

  function updateMoreSection() {
    const more = document.getElementById('el-panel-more');
    // 桌面版永遠攤開（CSS 是 display: contents）；只有手機版收起來
    if (more) more.style.display = (!IS_MOBILE_YT || state.mobileMore) ? '' : 'none';
    const btn = document.getElementById('el-more-btn');
    if (btn) btn.classList.toggle('el-btn-on', state.mobileMore);
    updateKeyRow();
    layoutMobileDock();
  }

  // 拖曳後的落點：不要求整個視窗都在畫面內（字幕視窗可能比視埠還高，
  // 那樣會幾乎不能動），只保證還抓得回來 —— 至少留 80px 寬與整條標題列。
  function clampPos(pos, width) {
    const keep = Math.min(width, 80);   // 小東西（EL 圓鈕）不必留 80px
    return {
      left: clamp(pos.left, Math.min(0, keep - width), Math.max(0, window.innerWidth - keep)),
      top: clamp(pos.top, 0, Math.max(0, window.innerHeight - 40)),
    };
  }

  const PANEL_MIN_W = 180;   // 與 content.css 的 #el-panel min-width/min-height 同步
  const PANEL_MIN_H = 40;

  // 橫條會一路長到視埠右緣，而右緣那條是工作區的地盤（而且 z-index 比面板高）。
  // 工作區貼齊右側時先把那段寬度讓出來 —— 不讓的話，視窗一窄面板就滑到工作區底下
  // 被切掉一截，切掉的往往正是「詞庫」那幾顆。浮動的工作區不算：那時它可能停在
  // 任何地方，為它預留反而是憑空砍掉面板的寬度。
  function applyPanelWidthLimit(panel) {
    if (!panel || IS_MOBILE_YT) return;
    const stack = document.getElementById('el-stack');
    const docked = stack && stack.style.display !== 'none'
      && !stack.classList.contains('el-floating');
    const reserve = docked ? stack.getBoundingClientRect().width : 0;
    panel.style.maxWidth = `${Math.max(PANEL_MIN_W, window.innerWidth - reserve - 24)}px`;
  }

  function applyPanelPos(panel) {
    if (!state.panelPos) return;
    const p = clampPos(state.panelPos, panel.offsetWidth);
    panel.style.left = `${p.left}px`;
    panel.style.top = `${p.top}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  // 尺寸要在位置之前套用：clampPos 會拿面板寬度去夾，寬度還沒改的話夾的是舊的
  function applyPanelBox(panel) {
    const size = state.panelSize;
    if (size) {
      panel.style.width = `${clamp(size.width, PANEL_MIN_W, window.innerWidth)}px`;
      panel.style.height = `${clamp(size.height, PANEL_MIN_H, window.innerHeight)}px`;
      // 比內容還高的高度只是多一塊空白往下壓到影片 —— 舊版 min-height 是 90px，
      // 拉到底記住的就是 90，面板壓扁之後要跟著縮回內容高度，不然改了等於沒改。
      // 量法：拿掉 inline 高度看自動大小（scrollHeight 不行，它不會小於盒子本身）。
      // 隱藏時量到 0，就先不動。
      const fixed = panel.style.height;
      panel.style.removeProperty('height');
      const natural = panel.offsetHeight;
      panel.style.height = natural && natural < parseFloat(fixed) ? `${natural}px` : fixed;
    }
    applyPanelPos(panel);
  }

  function savePanelBox(panel) {
    const r = panel.getBoundingClientRect();
    if (!r.width || !r.height) return;   // 收合／隱藏時量到的是 0，別把記住的尺寸洗掉
    state.panelPos = { left: r.left, top: r.top };
    state.panelSize = { width: r.width, height: r.height };
    state.miniPos = miniAnchor(panel);   // 眼睛鈕跟著右上角走，圓鈕位置也要重算
    saveSettings();
  }

  // 回到內容撐開的大小：把 inline 的寬高拿掉就好，CSS 那邊本來就沒有給尺寸
  function resetPanelSize(panel) {
    panel.style.removeProperty('width');
    panel.style.removeProperty('height');
    state.panelSize = null;
    state.miniPos = miniAnchor(panel);
    saveSettings();
    toast('面板已回到自動大小');
  }

  // onGrab 在量尺寸之前跑（字幕視窗要先切成浮動視窗），
  // onDrop 在放開後跑，由呼叫端決定要記住什麼
  function makeDraggable(node, handle, { onGrab, onDrop, guard } = {}) {
    handle.addEventListener('pointerdown', (e) => {
      if (guard && !guard(node)) return;
      // 點到控制項不算拖曳（字幕視窗的標題列上有字幕軌選單與「跟隨」勾選框）。
      // 把手自己是按鈕時（EL 圓鈕）不算在內，否則它永遠拖不動。
      if (e.target !== handle && e.target.closest('button, select, input, label')) return;
      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      let rect = node.getBoundingClientRect();
      // 真的移動了才算拖曳：在標題列上單純點一下（或雙擊）不該讓字幕視窗浮起來
      let moving = false;
      const onMove = (ev) => {
        if (!moving) {
          if (Math.abs(ev.clientX - startX) < 3 && Math.abs(ev.clientY - startY) < 3) return;
          moving = true;
          if (onGrab) onGrab(node);
          rect = node.getBoundingClientRect();   // onGrab 可能改了尺寸
        }
        const p = clampPos({
          left: rect.left + (ev.clientX - startX),
          top: rect.top + (ev.clientY - startY),
        }, rect.width);
        node.style.left = `${p.left}px`;
        node.style.top = `${p.top}px`;
        node.style.right = 'auto';
        node.style.bottom = 'auto';
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (!moving) return;
        // 放開後瀏覽器還會補一個 click（EL 圓鈕本身就是拖曳把手，
        // 不擋的話拖完就順便展開了）。吃掉這一個就好，所以 once + 立刻拆掉。
        const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        node.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => node.removeEventListener('click', swallow, true), 0);
        if (onDrop) onDrop(node);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  // ---------- 四角拉大小 ----------
  //
  // 原本三個視窗都靠 CSS 的 resize: both，那只有右下角一顆角。視窗被拖到畫面
  // 左半邊或上半邊時，要放大就得先把它整個搬到右下再拉，拉完再搬回來。CSS 沒有
  // 「四角 resize」，所以四個角各放一個把手，幾何自己算。

  const RZ_CORNERS = ['nw', 'ne', 'sw', 'se'];

  // 純幾何，沒有 DOM：由拖的是哪個角、起始矩形、滑鼠位移，算出新的矩形。
  // 往西／北拉時左上角要跟著跑（寬高變多少，left/top 就反向補多少），否則
  // 拉左邊會變成「右邊在動」。上限用視埠邊界收住：往外拉不會把標題列拖出畫面。
  function resizeBox(corner, start, dx, dy, min, view) {
    const north = corner[0] === 'n';
    const west = corner[1] === 'w';
    // Math.max 不能省：視窗有一半在畫面外時，算出來的上限會小於下限，
    // 那樣 clamp 會回傳上限 —— 也就是把視窗縮到比最小尺寸還小。
    const maxW = Math.max(min.w, west ? start.left + start.width : view.width - start.left);
    const maxH = Math.max(min.h, north ? start.top + start.height : view.height - start.top);
    const width = clamp(west ? start.width - dx : start.width + dx, min.w, maxW);
    const height = clamp(north ? start.height - dy : start.height + dy, min.h, maxH);
    return {
      left: west ? start.left + start.width - width : start.left,
      top: north ? start.top + start.height - height : start.top,
      width,
      height,
    };
  }

  // 在視窗四角加上把手。guard 回 false 就當沒有把手（字幕欄貼齊右側時），
  // onDone 由呼叫端決定要記住什麼，onReset 給雙擊用（面板回到內容撐開的大小）。
  function makeResizable(node, { minW, minH, guard, onDone, onReset } = {}) {
    for (const corner of RZ_CORNERS) {
      const handle = el('div', `el-rz el-rz-${corner}`);
      handle.title = onReset ? '拖曳調整大小（雙擊回到自動大小）' : '拖曳調整大小';
      handle.addEventListener('pointerdown', (e) => {
        if (guard && !guard(node)) return;
        onResizeDown(e, node, corner, { minW, minH, onDone });
      });
      if (onReset) handle.addEventListener('dblclick', () => onReset(node));
      node.appendChild(handle);
    }
  }

  function onResizeDown(e, node, corner, { minW, minH, onDone }) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();   // 把手可能疊在標題列上，別讓拖曳也一起啟動
    // 下限可以是函式：工作區的最小高度要看當下字幕欄露出幾列、提問在不在裡面
    if (typeof minW === 'function') minW = minW(node);
    if (typeof minH === 'function') minH = minH(node);
    const r = node.getBoundingClientRect();
    const start = { left: r.left, top: r.top, width: r.width, height: r.height };
    const min = { w: minW, h: minH };
    const startX = e.clientX;
    const startY = e.clientY;
    const apply = (box) => {
      node.style.left = `${box.left}px`;
      node.style.top = `${box.top}px`;
      node.style.right = 'auto';
      node.style.bottom = 'auto';
      node.style.width = `${box.width}px`;
      node.style.height = `${box.height}px`;
    };
    // 先把現況寫成 left/top/width/height。面板預設是靠 right/bottom 定位的，
    // 不先換過來的話，往西北拉時 left 與 right 會同時生效，寬度加倍亂跳。
    apply(start);
    const onMove = (ev) => {
      apply(resizeBox(corner, start, ev.clientX - startX, ev.clientY - startY, min,
        { width: window.innerWidth, height: window.innerHeight }));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (onDone) onDone(node);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // ---------- YouTube 播放器全螢幕 ----------
  //
  // 瀏覽器進入全螢幕時只畫「被設成全螢幕的那個元素」與它的子孫，其餘一律不畫 ——
  // z-index 再高也沒用。YouTube 的全螢幕元素是它自己的容器，EchoLoop 的視窗本來
  // 掛在 body 上，所以全螢幕時整個消失。解法是進入時把視窗搬進全螢幕元素、離開時
  // 搬回 body。不寫死是哪個元素，直接問 document.fullscreenElement：YouTube 改版
  // 換了全螢幕的對象也不會壞。
  //
  // 新建的浮動節點（提示、詞義小卡、對話框……）一律掛到 uiRoot()，不直接掛 body，
  // 否則全螢幕中第一次出現的那一個會掛到看不見的地方。
  function uiRoot() {
    if (IS_MOBILE_YT) return document.body;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    // 全螢幕的是 <video> 本身時放不進子節點（替換元素不畫子孫），只能留在 body
    if (fs && fs.tagName !== 'VIDEO' && fs.tagName !== 'IFRAME') return fs;
    return document.body;
  }

  const FLOAT_IDS = ['el-panel', 'el-stack', 'el-mini', 'el-gloss', 'el-settings'];

  // 搬節點會把裡面的捲動位置歸零、輸入框失去焦點與游標（README 說「不搬節點」的
  // 理由就是這個）。這裡躲不掉，所以搬之前記下、搬完還原：字幕捲到哪、提問問到
  // 一半的游標，進出全螢幕都要原封不動。
  function remountFloating() {
    if (IS_MOBILE_YT) return;
    const root = uiRoot();
    const nodes = FLOAT_IDS.map(id => document.getElementById(id));
    nodes.push(toastNode, ...document.querySelectorAll('.el-modal-mask'));
    const moving = nodes.filter(n => n && n.parentNode !== root);
    if (!moving.length) return;
    const scrolls = [];
    for (const n of moving) {
      for (const c of [n, ...n.querySelectorAll('*')]) {
        if (c.scrollTop || c.scrollLeft) scrolls.push([c, c.scrollTop, c.scrollLeft]);
      }
    }
    const active = document.activeElement;
    const hadFocus = active && moving.some(n => n.contains(active));
    const range = hadFocus && typeof active.selectionStart === 'number'
      ? [active.selectionStart, active.selectionEnd] : null;
    for (const n of moving) root.appendChild(n);
    for (const [c, top, left] of scrolls) { c.scrollTop = top; c.scrollLeft = left; }
    if (hadFocus) {
      active.focus({ preventScroll: true });
      if (range) active.setSelectionRange(range[0], range[1]);
    }
  }

  function onFullscreenChange() {
    remountFloating();
    // 視埠大小在這一刻已經是新的了：馬上重夾一次，不必等 resize 的 200ms 延遲
    // （那段時間裡視窗可能停在畫面外）。版面的自動套用仍交給 resize 那條路。
    const panel = document.getElementById('el-panel');
    if (panel && panel.style.display !== 'none') {
      applyPanelWidthLimit(panel);
      applyPanelBox(panel);
    }
    const stack = document.getElementById('el-stack');
    if (stack && stack.classList.contains('el-floating')) applyStackBox(stack);
    applyAskFloat();
    updateMini();
    // 播放器全螢幕時瀏覽器視窗大小可能不變（本來就全螢幕），不會有 resize 來判斷模式
    freezeLayoutRecord();
    autoApplyLayout();
  }

  // 停用/啟用整個外掛。停用時所有行為回到 YouTube 原生；設定保留，重新啟用即恢復。
  function setEnabled(on) {
    if (state.enabled === on) return;
    state.enabled = on;
    saveSettings();
    if (on) {
      if (isWatchPage()) setupForWatchPage();
      toast('EchoLoop 已啟用');
    } else {
      clearLoop(true);
      const video = getVideo();
      if (video) video.playbackRate = 1; // 還原原生速度，YouTube 速度選單恢復可用
      for (const id of ['el-panel', 'el-stack', 'el-sidebar', 'el-mini', 'el-ask']) {
        const node = document.getElementById(id);
        if (node) node.remove();
      }
      if (IS_MOBILE_YT) {
        buildFab();
        updateFab();
        layoutMobileDock();
      } else {
        const fab = document.getElementById('el-fab');
        if (fab) fab.remove();
      }
      toast('EchoLoop 已停用（設定保留）');
    }
  }

  // 工具列圖示的整體開關：主面板、字幕視窗、AI 提問視窗、詞義小卡、收合後的 EL
  // 圓鈕，全部一起收掉/放回來。少收任何一個，使用者按了圖示還是看得到 EchoLoop。
  function togglePanel(show) {
    const panel = document.getElementById('el-panel');
    if (!panel) return;
    state.panelHidden = show != null ? !show : !state.panelHidden;
    saveSettings();
    applyPanelVisibility();
    toast(state.panelHidden ? 'EchoLoop 已隱藏' : 'EchoLoop 已顯示');
  }

  // 不管是「整體隱藏」還是「收合成圓鈕」，一律把面板叫回來
  function showPanel() {
    state.panelHidden = false;
    state.panelCollapsed = false;
    saveSettings();
    applyPanelVisibility();
  }

  // 標題列眼睛鈕的收合：面板縮成一顆 EL 圓鈕，停在眼睛鈕原本的位置。
  //
  // 面板與圓鈕是同一個東西的兩種樣子，位置必須是同一個點（＝那顆眼睛鈕的中心）：
  // 收起來時圓鈕接手面板算出來的點，展開時面板反過來對齊圓鈕現在的點。
  // 少了任何一個方向，搬過之後就會各跑各的。
  // how：'click'（點眼睛鈕／圓鈕）、'hover'、'dbl'（點兩下空白處），其餘（快捷鍵等）不填。
  // 點眼睛鈕收起來的，代表使用者明確要它讓開，只認點圓鈕展開（見 clickCollapsed）。
  function collapsePanel(collapse, how) {
    const panel = document.getElementById('el-panel');
    if (!panel) return;
    const next = collapse != null ? collapse : !state.panelCollapsed;
    state.clickCollapsed = next && how === 'click';
    lastToggleHow = how;
    // 收起來之前先量一次：面板要看得到才量得到眼睛鈕在哪
    if (next && !state.panelCollapsed && panel.style.display !== 'none') {
      state.miniPos = miniAnchor(panel);
    }
    // 展開回來：面板要出現在圓鈕現在待的地方，而不是它上次被拖到的地方
    if (!next && state.panelCollapsed && !IS_MOBILE_YT) {
      alignPanelToMini(panel);
    }
    state.panelCollapsed = next;
    state.panelHidden = false;  // 圓鈕點下去要看得到面板，別被整體隱藏擋住
    lockHoverUntilAway();       // 另一顆鈕會生在游標底下，別讓它馬上又開合回去
    saveSettings();
    applyPanelVisibility();
  }

  // 各面板「該不該看得見」的唯一算式：自己開著，而且沒有被工具列圖示整體隱藏。
  // 整體隱藏刻意不動 workOpen —— 再按一次圖示要回到原本開著的那幾個。
  //
  // 桌面版收合成 EL 圓鈕時，工作區也一起收：圓鈕的意思是「EchoLoop 先讓開」，
  // 留一塊字幕／提問在畫面上等於沒讓開。一樣不動 workOpen，展開時原樣回來。
  // AI 互動模式也不關 —— 它是狀態不是版面，展開回來還在原本的模式裡（圓鈕會換成
  // 互動模式的配色提醒這件事）。
  function panelShown(open) {
    return Boolean(open) && !state.panelHidden && !(state.panelCollapsed && !IS_MOBILE_YT);
  }

  // 明確要看到工作區（按鈕、快捷鍵、AI 互動）時順手展開圓鈕，面板對齊圓鈕現在的位置
  function expandFromMini() {
    if (!state.panelCollapsed || IS_MOBILE_YT) return;
    const panel = document.getElementById('el-panel');
    if (panel) alignPanelToMini(panel);
    state.panelCollapsed = false;
  }

  // EchoLoop 在頁面上的每一個浮動節點，顯示狀態一次算完，避免各處各判斷一次而不同步
  function applyPanelVisibility() {
    const panel = document.getElementById('el-panel');
    const show = !state.panelHidden && !state.panelCollapsed;
    if (panel) panel.style.display = show ? '' : 'none';
    if (!show) toggleSettings(false);   // ⚙ 收起來了，它打開的設定面板不該飄在畫面上
    // 工作區（字幕＋提問）不是主面板的子節點 —— 只把 #el-panel 收掉的話，它會
    // 留在畫面上，工具列圖示等於沒關掉 EchoLoop。桌面版收的是外層容器，手機版
    // 沒有容器（兩塊直接掛在 dock 上），所以三個 id 一起收，兩邊都對。
    const work = panelShown(state.workOpen);
    for (const id of ['el-stack', 'el-sidebar']) {
      const node = document.getElementById(id);
      if (node) node.style.display = work ? '' : 'none';
    }
    // 提問那半可以單獨收起來；收起時字幕佔滿（applySplit 依顯示狀態分 grow）
    const askNode = document.getElementById('el-ask');
    if (askNode) askNode.style.display = work && state.askOpen ? '' : 'none';
    applyAskLayout();
    // 兩塊的 flex-basis 都是 0，沒有 grow 就一起塌成 0 高（位置與尺寸不必重套：
    // 那些是寫在節點上的 inline style，隱藏／顯示不會動到它們）
    if (work && !IS_MOBILE_YT) applySplit();
    // 順序不能顛倒：先讓出工作區的寬度（橫條會因此換行、變窄變高），
    // 再定位 —— applyPanelPos 是拿當下的寬高去夾邊界的，量早了夾的是舊的
    applyPanelWidthLimit(panel);
    if (panel && show && !IS_MOBILE_YT) applyPanelPos(panel);
    // 詞義小卡也是掛在 body 上的浮動節點，隱藏時一起收掉
    if (state.panelHidden) hideGloss();
    updateMini();
    updateFab();
    updateChips();
    layoutMobileDock();
  }

  // 收合後的 EL 圓鈕（桌面版；手機版用右下角的浮球）
  const MINI_SIZE = 34;

  // 眼睛鈕與 EL 圓鈕：游標碰到就開合（桌面版、只認滑鼠，觸控照舊用點的）。
  //
  // 兩顆鈕刻意擺在同一個點（見 alignPanelToMini），所以一觸發，另一顆就正好生在
  // 游標底下 —— 不擋的話會收、開、收、開一直閃。開合之後先鎖住，游標真的離開
  // 這兩顆鈕才解鎖。用 pointermove 判斷而不是等 pointerleave：新節點出現在靜止的
  // 游標底下時不一定會收到 enter，自然也不會有 leave，鎖就永遠解不開。
  //
  // 停留 HOVER_DWELL 才算數：只是滑過去（游標往影片進度條移動途中擦到）不該開合；
  // 按下去就取消，圓鈕按住拖走時不會先展開。
  const HOVER_DWELL = 120;
  let hoverLocked = false;
  let lastToggleHow = null;

  // 剛被游標碰到觸發開合、游標還沒離開：此時按下去的那一下，落在的是「剛冒出來的
  // 另一顆鈕」上，但使用者想點的是原本那顆
  function justHoverToggled() {
    return hoverLocked && lastToggleHow === 'hover';
  }

  function lockHoverUntilAway() {
    if (IS_MOBILE_YT || hoverLocked) return;
    hoverLocked = true;
    const onMove = (e) => {
      const t = e.target;
      if (t && t.closest && t.closest('.el-mini, .el-hide-btn')) return;
      hoverLocked = false;
      window.removeEventListener('pointermove', onMove, true);
    };
    window.addEventListener('pointermove', onMove, true);
  }

  // 點兩下網頁的空白處開合。只認「原本點兩下沒有反應」的地方：影片（全螢幕）、
  // 文字（選字）、連結與按鈕、圖片都已經有自己的雙擊意思，搶過來會壞掉原本的功能。
  // 判斷的是游標底下那一點，不是 target 整塊 —— 段落元素的空白邊和字本身是同一個
  // target，只看 target 的話點在字上也會觸發。
  const NOT_BLANK = [
    '[id^="el-"]',   // EchoLoop 自己（面板、工作區、圓鈕、設定）
    '#movie_player, .html5-video-player, ytd-player, video, iframe, canvas, img, svg, picture',
    'a, button, input, textarea, select, option, label, summary',
    '[contenteditable=""], [contenteditable="true"]',
    '[role="button"], [role="link"], [role="slider"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="option"], [role="textbox"]',
  ].join(', ');

  function textAtPoint(x, y) {
    const range = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
    if (!range) return false;
    const node = range.startContainer;
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.data.trim()) return false;
    // caretRangeFromPoint 在空白處也會吸到最近的字，要確認那個字真的蓋住這一點
    const r = document.createRange();
    for (const off of [range.startOffset - 1, range.startOffset]) {
      if (off < 0 || off >= node.data.length) continue;
      r.setStart(node, off);
      r.setEnd(node, off + 1);
      for (const b of r.getClientRects()) {
        if (x >= b.left - 1 && x <= b.right + 1 && y >= b.top - 1 && y <= b.bottom + 1) return true;
      }
    }
    return false;
  }

  function isBlankSpot(e) {
    const t = e.target;
    if (!t || t.nodeType !== Node.ELEMENT_NODE) return false;
    if (t.closest(NOT_BLANK)) return false;
    // 游標不是一般箭頭就代表那裡可以操作（pointer、text、grab……）
    const cur = getComputedStyle(t).cursor;
    if (cur !== 'auto' && cur !== 'default') return false;
    return !textAtPoint(e.clientX, e.clientY);
  }

  // 兩下之間最多隔多久才算（系統預設的雙擊判定約 500ms，這裡減半）。dblclick 事件
  // 本身是照系統設定發的，所以自己量兩次 pointerdown 的間隔，比較慢的雙擊不算。
  const DBL_MAX_GAP = 250;
  let lastDownAt = 0;
  let downGap = Infinity;

  function onDownForDbl(e) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    downGap = e.timeStamp - lastDownAt;
    lastDownAt = e.timeStamp;
  }

  function onBlankDblClick(e) {
    if (IS_MOBILE_YT || !state.dblToggle || !state.enabled || state.panelHidden) return;
    if (downGap > DBL_MAX_GAP) return;
    // 點眼睛鈕收起來的：只有點圓鈕能叫回來
    if (state.panelCollapsed && state.clickCollapsed) return;
    if (!document.getElementById('el-panel') || !isBlankSpot(e)) return;
    collapsePanel(!state.panelCollapsed, 'dbl');
  }

  function hoverToggle(node, action) {
    if (IS_MOBILE_YT) return;
    let timer = null;
    const cancel = () => { clearTimeout(timer); timer = null; };
    node.addEventListener('pointerenter', (e) => {
      if (!state.hoverToggle || e.pointerType !== 'mouse' || e.buttons || hoverLocked) return;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        if (!hoverLocked && node.isConnected) action();
      }, HOVER_DWELL);
    });
    node.addEventListener('pointerleave', cancel);
    node.addEventListener('pointerdown', cancel);
  }

  function miniAnchor(panel) {
    const btn = panel.querySelector('.el-hide-btn');
    if (btn) {
      const r = btn.getBoundingClientRect();
      return { left: r.left + r.width / 2 - MINI_SIZE / 2, top: r.top + r.height / 2 - MINI_SIZE / 2 };
    }
    const p = panel.getBoundingClientRect();
    return { left: p.right - MINI_SIZE, top: p.top };
  }

  // miniAnchor 的反函式：算出「眼睛鈕正好落在圓鈕現在位置」時，面板該擺哪。
  // 面板得先看得見才量得到（display:none 的元素所有尺寸都是 0），
  // 但這一整段在同一個 task 裡跑完，畫面不會先閃一下舊位置。
  function alignPanelToMini(panel) {
    if (!state.miniPos) return;
    const wasHidden = panel.style.display === 'none';
    if (wasHidden) panel.style.display = '';
    const p = panel.getBoundingClientRect();
    const btn = panel.querySelector('.el-hide-btn');
    const b = btn ? btn.getBoundingClientRect() : null;
    // 眼睛鈕中心相對於面板左上角的位移
    const dx = b ? (b.left + b.width / 2) - p.left : p.width - MINI_SIZE / 2;
    const dy = b ? (b.top + b.height / 2) - p.top : MINI_SIZE / 2;
    state.panelPos = {
      left: state.miniPos.left + MINI_SIZE / 2 - dx,
      top: state.miniPos.top + MINI_SIZE / 2 - dy,
    };
    if (wasHidden) panel.style.display = 'none';
  }

  function updateMini() {
    if (IS_MOBILE_YT) return;
    const show = state.enabled && state.panelCollapsed && !state.panelHidden
      && document.getElementById('el-panel');
    let mini = document.getElementById('el-mini');
    if (!show) {
      if (mini) mini.remove();
      return;
    }
    if (!mini) {
      mini = el('button', 'el-mini', 'EL');
      mini.id = 'el-mini';
      mini.classList.toggle('el-ai-mode', state.aiMode);
      mini.title = '展開面板（也可點兩下網頁空白處）；按住可拖走';
      mini.addEventListener('click', () => {
        // 游標碰到眼睛鈕已經先收起來、圓鈕剛好生在游標底下，這一下其實是點眼睛鈕：
        // 維持收合，並記成「點的」，之後只認點圓鈕展開
        if (justHoverToggled()) {
          state.clickCollapsed = true;
          saveSettings();
          return;
        }
        collapsePanel(false, 'click');
      });
      hoverToggle(mini, () => { if (!state.clickCollapsed) collapsePanel(false, 'hover'); });
      // 圓鈕自己就是拖曳把手；搬到哪，展開後的面板就跟到哪（見 alignPanelToMini）
      makeDraggable(mini, mini, {
        onDrop: () => {
          const r = mini.getBoundingClientRect();
          state.miniPos = { left: r.left, top: r.top };
          saveSettings();
        },
      });
      uiRoot().appendChild(mini);
      applyUiAlpha();
    }
    const pos = clampPos(state.miniPos || { left: window.innerWidth - MINI_SIZE - 12, top: 80 }, MINI_SIZE);
    mini.style.left = `${pos.left}px`;
    mini.style.top = `${pos.top}px`;
    // 被夾回畫面內（例如視窗縮小）就以夾過的為準，否則展開時面板會照著
    // 圓鈕「看起來不在」的舊座標定位
    if (!state.miniPos || pos.left !== state.miniPos.left || pos.top !== state.miniPos.top) {
      state.miniPos = pos;
      saveSettings();
    }
  }

  // 工作區開關要跟著視窗狀態亮暗。整體隱藏時工作區不在畫面上，
  // 使用者只剩這顆鈕的顏色可以判斷「原本是開著的」。
  function updateChips() {
    for (const id of ['el-work-btn', 'el-work-chip']) {
      const btn = document.getElementById(id);
      if (btn) btn.classList.toggle('el-btn-on', state.workOpen);
    }
  }

  function updatePanel() {
    const speedVal = document.getElementById('el-speed-val');
    if (speedVal) speedVal.textContent = `${state.speed.toFixed(2)}x`;
    const secInput = document.getElementById('el-sec-input');
    if (secInput && document.activeElement !== secInput) secInput.value = fmtSeekSec(state.seekSec);
    const loopStatus = document.getElementById('el-loop-status');
    if (loopStatus) {
      const seg = activeSeg();
      if (seg) {
        loopStatus.textContent = `${fmtTime(seg.start)}–${fmtTime(seg.end)}`;
      } else if (state.loopA != null && state.loopB != null) {
        loopStatus.textContent = `${fmtTime(state.loopA)}–${fmtTime(state.loopB)}`;
      } else if (state.loopA != null) {
        loopStatus.textContent = `A ${fmtTime(state.loopA)}`;
      } else {
        loopStatus.textContent = '未設定';
      }
      // 桌面版收起「循環」時：沒有循環就整個藏起來（「未設定」沒有資訊量），有的話
      // 留著範圍，一眼看得出影片正在跳回去
      if (!IS_MOBILE_YT) {
        const running = Boolean(seg) || state.loopA != null;
        loopStatus.style.display = state.loopOpen || running ? '' : 'none';
      }
    }
    const loopTools = document.getElementById('el-loop-tools');
    if (loopTools) loopTools.style.display = state.loopOpen ? '' : 'none';
    const loopBtn = document.getElementById('el-loop-btn');
    if (loopBtn) {
      loopBtn.classList.toggle('el-btn-open', state.loopOpen);
      loopBtn.title = state.loopOpen
        ? '收起循環工具（快捷鍵 G／A／B／E 收著也能用）'
        : '展開循環工具：選段、A、B、清除（快捷鍵 G／A／B／E）';
    }
  }

  // ---------- 鍵盤快捷鍵 ----------

  // 不吃文字輸入的控制項（checkbox / radio / 按鈕類）不該擋掉快捷鍵。
  // 這些 type 點一下焦點就留在上面，若一律當成「正在打字」，使用者一勾完
  // 「詞義」或「跟隨」，所有快捷鍵就整組失效，而且沒有任何提示。
  const NON_TYPING_INPUT_TYPES = new Set([
    'checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image',
  ]);

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return true;
    if (tag !== 'INPUT') return false;
    return !NON_TYPING_INPUT_TYPES.has(String(target.type || 'text').toLowerCase());
  }

  // 取得這次按鍵對應的快捷鍵代號。
  //
  // 不能只看 e.key：中文輸入法啟用時，字母鍵的 e.key 會變成 'Process'（或組字中
  // 的中文字），於是所有字母快捷鍵一起失效，而方向鍵不受影響。改用 e.code
  // （實體按鍵位置，與輸入法、鍵盤配置無關）當後備。
  //
  // 先試 e.key 是為了尊重使用者的鍵盤配置（例如 Dvorak），e.code 只在 e.key
  // 不是單一可用字元時才接手。
  function shortcutKey(e) {
    // e.key 只在它是 ASCII 可列印字元時可信。
    //
    // 注音輸入法按 S 會給 e.key = 'ㄋ'（長度 1、isComposing 為 false），
    // 若只檢查長度就會把它當成有效按鍵直接採用，e.code 的後備永遠不會執行。
    // 其他非拉丁配置（俄文、日文等）也是同樣情形。
    if (typeof e.key === 'string' && /^[\x20-\x7E]$/.test(e.key)) {
      return e.key.toLowerCase();
    }

    if (typeof e.code === 'string') {
      const letter = /^Key([A-Z])$/.exec(e.code);
      if (letter) return letter[1].toLowerCase();
      if (/^Arrow(Left|Right|Up|Down)$/.test(e.code)) return e.code.toLowerCase();
    }
    if (typeof e.key === 'string' && e.key.length > 1) return e.key.toLowerCase();
    return null;
  }

  // 由 __echoloop.debugKeys() 開啟。直接記錄真正的 handler 收到什麼，
  // 而不是用計時探針 —— 後者要求使用者在 console 執行完再按鍵，
  // 按鍵往往被 DevTools 收走，量到的是假的「零事件」。
  let keyDebug = false;

  function onKeyDown(e) {
    if (keyDebug) {
      const t = e.target;
      console.log('[EchoLoop] keydown', {
        key: e.key,
        code: e.code,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        解析結果: shortcutKey(e),
        target: t && (t.tagName + (t.type ? `[${t.type}]` : '')),
        enabled: state.enabled,
        watchPage: isWatchPage(),
        被當成打字中: isTypingTarget(t),
        修飾鍵: [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.metaKey && 'meta']
          .filter(Boolean).join('+') || '無',
      });
    }
    if (!state.enabled) return; // 停用時把所有按鍵（含 ←/→）還給 YouTube
    if (!isWatchPage()) return;
    // 對話框開著就讓它獨佔鍵盤。這條擋不掉的話，在「確定要刪嗎」上面按空白鍵
    // 會去暫停影片而不是按到按鈕 —— 這支 listener 註冊在 window 的 capture 階段，
    // 比對話框自己那條早觸發，所以只能從這裡讓路
    if (modalOpen()) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (isTypingTarget(e.target)) return;

    // Esc 只在 AI 互動模式裡攔：其他時候它是 YouTube（與瀏覽器全螢幕）的
    if (e.key === 'Escape' && state.aiMode) {
      setAiMode(false);
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }

    const key = shortcutKey(e);
    if (!key) return;
    const step = e.shiftKey ? 0.5 : SPEED_STEP;
    let handled = true;
    switch (key) {
      case 'arrowleft': seekBy(-state.seekSec); break;
      case 'arrowright': seekBy(state.seekSec); break;
      case 'z': seekBy(-state.seekSec); break;
      case 'x': seekBy(state.seekSec); break;
      // Shift+↑/↓ 調速度（每階 SPEED_STEP，與 S/D 相同）；不加 Shift 調跳轉秒數
      case 'arrowup':
        if (e.shiftKey) setSpeed(state.speed + SPEED_STEP); else adjustSeekSec(SEEK_STEP);
        break;
      case 'arrowdown':
        if (e.shiftKey) setSpeed(state.speed - SPEED_STEP); else adjustSeekSec(-SEEK_STEP);
        break;
      case 's': setSpeed(state.speed - step); break;
      case 'd': setSpeed(state.speed + step); break;
      case 'r': setSpeed(1); break;
      case 'a': setLoopA(); break;
      case 'b': setLoopB(); break;
      case 'e': clearLoop(); break;
      case 'g': startPick('seg'); break;
      case 'h': startAsk(); break;
      case 'u': toggleWorkspace(); break;
      default: handled = false;
    }
    if (handled) {
      // 用 capture + stopImmediatePropagation 搶在 YouTube 自己的快捷鍵（如 ←/→ 5s）之前
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  // ---------- 初始化與 SPA 導航 ----------

  function waitFor(check, cb, timeoutMs = 15000) {
    const started = Date.now();
    const timer = setInterval(() => {
      const result = check();
      if (result) {
        clearInterval(timer);
        cb(result);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
      }
    }, 300);
  }

  function setupForWatchPage() {
    if (!state.enabled) return;
    // SPA 切換影片時 <video> 元素會被重用、立刻可得，但 player response 可能還是上一部的；
    // 等 videoId 對上再初始化（最多等 8 秒，超過就照舊進行，避免 API 缺席時整個不啟動）
    const startedAt = Date.now();
    waitFor(() => {
      const video = getVideo();
      if (!video) return null;
      const prVid = getPlayerResponse()?.videoDetails?.videoId;
      const urlVid = getVideoId();
      if (prVid && urlVid && prVid !== urlVid && Date.now() - startedAt < 8000) return null;
      return video;
    }, (video) => {
      wireVideo(video);
      loadSegLoops();     // buildSidebar 會把清單畫出來，順序不能顛倒
      buildPanel();
      buildSidebar();
      buildAskPanel();
      loadTracks();
      refreshTrackSelect();
      if (state.workOpen) loadCues();
      updateMarkers();
    });
  }

  function teardownPageState() {
    state.pick = null;
    state.followPaused = false;
    updateFollowPill();
    // 換影片就離開互動模式：新頁面的字幕還沒載，留在「點一下就送 API」的狀態不划算
    if (state.aiMode) { state.aiMode = false; applyAiModeUI(); }
    // 換影片＝換背景，舊對話留著只會讓模型拿上一部片的上下文回答
    resetAsk();
    // 只清記憶體裡的；localStorage 那份是這部影片的資產，回來還要用
    state.segLoops = [];
    clearLoop(true);
    state.cues = [];
    state.tracks = [];
    state.trackIndex = -1;
    state.activeCueIndex = -1;
    // 取消還在跑的預跑（runId 對不上的迴圈會自己結束）
    glossState.runId++;
    glossState.status = '';
    cancelHover();
    hideGloss();
    // glossState.runtime 與 IndexedDB 刻意不清 —— 跨影片重用正是省錢的來源
  }

  function initPage() {
    if (!isWatchPage()) return;
    if (state.enabled) {
      setupForWatchPage();
    } else if (IS_MOBILE_YT) {
      // 停用中也要有浮球，否則手機版沒有重新啟用的入口
      buildFab();
      updateFab();
    }
  }

  function onNavigate() {
    if (!booted) return;   // 還在等設定讀回來；讀完會自己 initPage
    teardownPageState();
    resetDockObserver();
    if (isWatchPage()) {
      initPage();
    } else {
      for (const id of ['el-dock', 'el-stack', 'el-panel', 'el-sidebar', 'el-ask', 'el-fab', 'el-mini', 'el-gloss']) {
        const node = document.getElementById(id);
        if (node) node.remove();
      }
    }
  }

  // 手機版（m.youtube.com）沒有 yt-navigate-finish，用 history hook + popstate 偵測 SPA 導航。
  // URL 沒變就不觸發，避免 pushState/replaceState 重複呼叫造成重建。
  function installMobileNavigationHooks() {
    let lastNavUrl = location.href;
    const check = () => {
      if (location.href === lastNavUrl) return;
      lastNavUrl = location.href;
      onNavigate();
    };
    for (const method of ['pushState', 'replaceState']) {
      const orig = history[method];
      history[method] = function (...args) {
        const result = orig.apply(this, args);
        check();
        return result;
      };
    }
    window.addEventListener('popstate', check);
  }

  if (!IS_EXT) loadSettings();
  installNetworkHooks();
  // 註冊在 window 的 capture 階段：capture 的傳遞順序是 window → document → target，
  // 所以這裡一定早於任何掛在 document 上的 capture listener。同一節點上的
  // capture listener 依「註冊順序」觸發，若 YouTube 先在 document 註冊並呼叫
  // stopImmediatePropagation，掛在 document 上的我們就永遠收不到事件。
  window.addEventListener('keydown', onKeyDown, true);
  // 視窗縮小後，記住的座標可能整個落到畫面外，重新夾一次才抓得回來
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (IS_MOBILE_YT) { layoutMobileDock(); return; }
      const panel = document.getElementById('el-panel');
      if (panel && panel.style.display !== 'none') {
        applyPanelWidthLimit(panel);
        applyPanelBox(panel);
      }
      const stack = document.getElementById('el-stack');
      if (stack && stack.classList.contains('el-floating')) applyStackBox(stack);
      else applyDockedWidth(stack);
      applyAskFloat();
      updateMini();
      autoApplyLayout();
    }, 200);
  });
  // 這一條不延遲：一有 resize 就先凍結版面記錄（理由見 recordLayout 上方）
  window.addEventListener('resize', () => { if (!IS_MOBILE_YT) freezeLayoutRecord(); });
  document.addEventListener('pointerdown', onPickOutside, true);
  document.addEventListener('pointerdown', onSettingsOutside, true);
  document.addEventListener('pointerdown', onDownForDbl, true);
  document.addEventListener('dblclick', onBlankDblClick, true);
  if (!IS_MOBILE_YT) {
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  }
  if (IS_MOBILE_YT) {
    // iOS Safari 轉向時不一定會發 resize，發的時候量到的還是舊尺寸 —— 延一拍再算
    window.addEventListener('orientationchange', () => setTimeout(layoutMobileDock, 300));
    installMobileNavigationHooks();
  } else {
    document.addEventListener('yt-navigate-finish', onNavigate);
  }
  // 擴充功能裡要先等設定從 chrome.storage 讀回來才建面板（bridge.js 直接讀 storage，
  // 不必叫醒 service worker，平常是幾毫秒的事）。沒等的話面板先用預設值畫一次、
  // 再跳到用戶的位置與大小。
  let booted = false;
  const pageStoreLoaded = loadPageStore().catch(() => false).then((ok) => {
    if (IS_EXT) loadSettings();
    initLayoutMode();
    booted = true;
    initPage();
    return ok;
  });

  // 雲端拉下來的設定與選段，開頁時合併一次。放在 initPage 之後而不是之前：
  // 探測橋接要好幾秒，擋在前面等於每次開 YouTube 都晚幾秒才有面板，
  // 而這件事晚一點做完全沒差（合併完會自己重畫）。
  pageStoreLoaded.then(() => probeBridge()).then(() => pullLocalState()).catch(() => {});

  // 給 background（工具列圖示）呼叫：停用中 → 重新啟用；啟用中 → 開關面板
  window.__echoloopTogglePanel = () => {
    if (!state.enabled) {
      setEnabled(true);
    } else {
      togglePanel();
    }
  };
  // 快捷鍵診斷：在 YouTube 分頁的 console 執行 __echoloop.debugKeys()，
  // 然後回到網頁按快捷鍵。每次按鍵都會印出 handler 實際收到的內容。
  function debugKeys(on = true) {
    keyDebug = on;
    if (!on) { console.log('[EchoLoop] 按鍵記錄已關閉。'); return; }
    console.log('[EchoLoop] 版本', ECHOLOOP_VERSION, '— 按鍵記錄已開啟。');
    console.log('  state.enabled =', state.enabled);
    console.log('  isWatchPage() =', isWatchPage(), ' pathname =', location.pathname);
    console.log('');
    console.log('  現在請「點一下 YouTube 頁面」把焦點移回網頁，再按 s。');
    console.log('  （在 console 裡按鍵會被 DevTools 收走，量不到東西）');
    console.log('  每次按鍵都會印出一行。關閉：__echoloop.debugKeys(false)');
  }

  // 除錯用。readUsage / recordUsage / askContextBlock 一併掛出來給
  // tools/test_ask.js 直接驅動 —— 帳目算錯與上下文漏送都不會報錯，只會默默
  // 變貴或默默答歪，這種東西一定要有測試守著本體（而不是測一份複製品）。
  window.__echoloop = {
    state, loadCues, setSpeed, togglePanel, collapsePanel, setEnabled, debugKeys,
    readUsage, recordUsage, askContextBlock, askState, askCue,
    loadAskCache, askCacheState, PRICES, ASK_MODELS,
    // 橋接那幾個給 tools/test_native_bridge.js 用。iOS 那條路徑的另一半在 Swift
    // 裡，這台機器上跑不到，所以網頁這半必須測得起來 —— 少了這幾個出口就只能
    // 靠整套 DOM 互動去間接觸發，那種測試壞掉時看不出是哪裡壞。
    callBridge, probeBridge, glossState, cacheBackend, hasCloud,
    nativeBridge: Boolean(nativeBridge),
    // 刪除之後的頁面清理（tools/test_wipe_page.js）
    checkWipe, saveSettings, get pageWiped() { return pageWiped; },
    // 頁面資料存放處（tools/test_page_store.js）
    pageStore, pageStoreLoaded, storeGet, readAllSegs,
    // 舊 IndexedDB 的搬家與刪除（tools/test_idb_cleanup.js）
    migrateIdbOnce,
  };
})();
