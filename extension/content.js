// EchoLoop — YouTube 精聽工具 content script（MAIN world）
// 功能：速度 0.1–4.0x（防 YouTube 重設）、自訂快進/快退秒數、A-B 循環、逐句字幕側欄
(() => {
  'use strict';
  if (window.__echoloopLoaded) return;
  window.__echoloopLoaded = true;

  // 版本號單一來源：tools/build_userscript.py 會從這裡讀取並同步 manifest.json 與 userscript 頭
  const ECHOLOOP_VERSION = '0.4.1';
  const STORAGE_KEY = 'echoloop-settings';
  const SPEED_MIN = 0.1;
  const SPEED_MAX = 4.0;
  const SEEK_MIN = 0.5;
  const SEEK_MAX = 30;
  const SEEK_STEP = 0.5;  // 跳轉秒數的最小間隔：0.5, 1, 1.5, 2, …
  // m.youtube.com（手機版頁面，經 userscript 注入）：player root 同樣是 #movie_player、
  // 同一支 player JS，但控制列 DOM、導航事件與操作方式（觸控）不同
  const IS_MOBILE_YT = location.hostname === 'm.youtube.com';

  const state = {
    enabled: true,        // false = 全部功能停用，回到 YouTube 原生行為
    speed: 1.0,
    seekSec: 5,
    loopA: null,          // A-B 循環的 A 點（秒）
    loopB: null,          // A-B 循環的 B 點（秒）
    sentenceLoop: null,   // 單句循環 {start, end, index}
    cues: [],             // [{start, end, text}]
    tracks: [],           // caption tracks（來自 player response）
    trackIndex: -1,
    sidebarOpen: false,
    autoScroll: true,
    panelHidden: false,
    panelPos: null,       // {left, top}，null 表示用預設右下角
    rafId: null,
    activeCueIndex: -1,
  };

  // ---------- 設定存取 ----------

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      if (typeof s.enabled === 'boolean') state.enabled = s.enabled;
      if (typeof s.speed === 'number') state.speed = clamp(s.speed, SPEED_MIN, SPEED_MAX);
      if (typeof s.seekSec === 'number') state.seekSec = normalizeSeekSec(s.seekSec);
      if (typeof s.sidebarOpen === 'boolean') state.sidebarOpen = s.sidebarOpen;
      if (typeof s.autoScroll === 'boolean') state.autoScroll = s.autoScroll;
      if (typeof s.panelHidden === 'boolean') state.panelHidden = s.panelHidden;
      if (s.panelPos && typeof s.panelPos.left === 'number' && typeof s.panelPos.top === 'number') {
        state.panelPos = s.panelPos;
      }
    } catch (e) { /* 設定壞掉就用預設值 */ }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        enabled: state.enabled,
        speed: state.speed,
        seekSec: state.seekSec,
        sidebarOpen: state.sidebarOpen,
        autoScroll: state.autoScroll,
        panelHidden: state.panelHidden,
        panelPos: state.panelPos,
      }));
    } catch (e) { /* ignore */ }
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

  // ---------- 提示訊息（toast） ----------

  let toastNode = null;
  let toastTimer = null;
  function toast(msg) {
    if (!toastNode) {
      toastNode = el('div', 'el-toast');
      document.body.appendChild(toastNode);
    }
    toastNode.textContent = msg;
    toastNode.classList.add('el-toast-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastNode.classList.remove('el-toast-show'), 900);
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

  // ---------- 循環（A-B 與單句共用檢查邏輯） ----------

  function activeLoop() {
    if (state.sentenceLoop) return state.sentenceLoop;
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
    state.sentenceLoop = null;
    state.loopA = video.currentTime;
    if (state.loopB != null && state.loopB <= state.loopA) state.loopB = null;
    afterLoopChange(`A 點 ${fmtTime(state.loopA)}`);
  }

  function setLoopB() {
    const video = getVideo();
    if (!video) return;
    state.sentenceLoop = null;
    state.loopB = video.currentTime;
    if (state.loopA == null || state.loopA >= state.loopB) {
      state.loopA = 0;
    }
    // 設好 B 點後立刻跳回 A 開始循環
    video.currentTime = state.loopA;
    afterLoopChange(`循環 ${fmtTime(state.loopA)} – ${fmtTime(state.loopB)}`);
  }

  function clearLoop(silent) {
    state.loopA = null;
    state.loopB = null;
    state.sentenceLoop = null;
    afterLoopChange(silent ? null : '清除循環');
  }

  function toggleSentenceLoop(index) {
    const cue = state.cues[index];
    if (!cue) return;
    if (state.sentenceLoop && state.sentenceLoop.index === index) {
      state.sentenceLoop = null;
      afterLoopChange('清除單句循環');
    } else {
      state.loopA = null;
      state.loopB = null;
      state.sentenceLoop = { start: cue.start, end: cue.end, index };
      const video = getVideo();
      if (video) {
        video.currentTime = cue.start;
        video.play();
      }
      afterLoopChange('單句循環');
    }
    renderCueLoopState();
  }

  function afterLoopChange(msg) {
    ensureLoopTicker();
    updateMarkers();
    updatePanel();
    renderCueLoopState();
    if (msg) toast(msg);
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
    for (const key of ['a', 'b']) {
      let marker = document.getElementById(`el-marker-${key}`);
      const time = key === 'a' ? state.loopA : state.loopB;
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
    // 預設軌：非自動英文 > 自動英文 > 第一軌
    let idx = state.tracks.findIndex(t => t.languageCode?.startsWith('en') && t.kind !== 'asr');
    if (idx === -1) idx = state.tracks.findIndex(t => t.languageCode?.startsWith('en'));
    if (idx === -1 && state.tracks.length > 0) idx = 0;
    state.trackIndex = idx;
  }

  function trackLabel(t) {
    const name = t.name?.simpleText || t.name?.runs?.map(r => r.text).join('') || t.languageCode;
    return t.kind === 'asr' ? `${name}（自動）` : name;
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
    return cues;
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
    return parseJson3(JSON.parse(body));
  }

  // 路線二：攔截播放器自己發出的 timedtext 請求（它帶合法 token），
  // 並用播放器 API 觸發它去抓指定字幕軌。
  let pendingCapture = null;   // {videoId, resolve, reject, timer, restore}
  let capturedCache = null;    // {videoId, lang, cues} 最近一次攔截到的字幕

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
    const cues = parseJson3(data);
    if (!cues.length) return;
    const videoId = params.get('v');
    capturedCache = { videoId, lang: params.get('lang'), cues };

    if (pendingCapture && pendingCapture.videoId === videoId) {
      clearTimeout(pendingCapture.timer);
      const pc = pendingCapture;
      pendingCapture = null;
      if (pc.restore) pc.restore();
      pc.resolve(cues);
    } else if (state.sidebarOpen && !state.cues.length && videoId === getVideoId()) {
      // 使用者自己開了 CC → 順手把側欄補起來
      state.cues = cues;
      renderCueList();
    }
  }

  function captureViaPlayer(track) {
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
        resolve,
        reject,
        restore: () => {
          if (!wasOn && typeof player.unloadModule === 'function') {
            try { player.unloadModule('captions'); } catch (e) { /* ignore */ }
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
        const opt = track.kind === 'asr'
          ? { languageCode: track.languageCode, kind: 'asr' }
          : { languageCode: track.languageCode };
        player.setOption('captions', 'track', opt);
      } catch (e) {
        clearTimeout(pendingCapture.timer);
        pendingCapture = null;
        reject(new Error(`播放器觸發失敗：${e.message}`));
      }
    });
  }

  async function loadCues() {
    const listNode = document.getElementById('el-cue-list');
    if (!listNode) return;
    state.cues = [];
    state.activeCueIndex = -1;
    if (state.sentenceLoop) { state.sentenceLoop = null; ensureLoopTicker(); }

    const track = state.tracks[state.trackIndex];
    if (!track) {
      listNode.replaceChildren(el('div', 'el-empty', '此影片沒有可用字幕'));
      return;
    }

    // 先看攔截快取（同影片同語言），再試直接抓，最後走播放器擷取
    if (capturedCache && capturedCache.videoId === getVideoId() && capturedCache.lang === track.languageCode) {
      state.cues = capturedCache.cues;
      renderCueList();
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
  }

  // ---------- 字幕側欄 UI ----------

  function buildSidebar() {
    let sidebar = document.getElementById('el-sidebar');
    if (sidebar) sidebar.remove();
    sidebar = el('aside', 'el-sidebar');
    sidebar.id = 'el-sidebar';
    if (IS_MOBILE_YT) sidebar.classList.add('el-mobile');

    const header = el('div', 'el-sidebar-header');
    const title = el('span', 'el-sidebar-title', 'EchoLoop 字幕');

    const trackSelect = el('select', 'el-track-select');
    trackSelect.id = 'el-track-select';
    trackSelect.title = '選擇字幕軌';
    trackSelect.addEventListener('change', () => {
      state.trackIndex = Number(trackSelect.value);
      loadCues();
    });

    const scrollLabel = el('label', 'el-scroll-label');
    const scrollBox = el('input');
    scrollBox.type = 'checkbox';
    scrollBox.checked = state.autoScroll;
    scrollBox.addEventListener('change', () => {
      state.autoScroll = scrollBox.checked;
      saveSettings();
    });
    scrollLabel.append(scrollBox, document.createTextNode('跟隨'));

    const closeBtn = el('button', 'el-btn el-close-btn', '✕');
    closeBtn.title = '關閉側欄（快捷鍵 U）';
    closeBtn.addEventListener('click', () => toggleSidebar(false));

    header.append(title, trackSelect, scrollLabel, closeBtn);

    const list = el('div', 'el-cue-list');
    list.id = 'el-cue-list';

    sidebar.append(header, list);
    document.body.appendChild(sidebar);
    sidebar.style.display = state.sidebarOpen ? '' : 'none';
    refreshTrackSelect();
    layoutMobileSheet();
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

      const loopBtn = el('button', 'el-btn el-cue-loop', '↻');
      loopBtn.title = '循環播放這一句';
      loopBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleSentenceLoop(i);
      });

      const time = el('span', 'el-cue-time', fmtTime(cue.start));
      const text = el('span', 'el-cue-text', cue.text);

      row.append(loopBtn, time, text);
      row.addEventListener('click', () => {
        const video = getVideo();
        if (!video) return;
        video.currentTime = cue.start;
        video.play();
      });
      frag.appendChild(row);
    });
    listNode.appendChild(frag);
    renderCueLoopState();
  }

  function renderCueLoopState() {
    const listNode = document.getElementById('el-cue-list');
    if (!listNode) return;
    listNode.querySelectorAll('.el-cue-looping').forEach(n => n.classList.remove('el-cue-looping'));
    if (state.sentenceLoop) {
      const row = listNode.querySelector(`.el-cue[data-index="${state.sentenceLoop.index}"]`);
      if (row) row.classList.add('el-cue-looping');
    }
  }

  function toggleSidebar(open) {
    const sidebar = document.getElementById('el-sidebar');
    if (!sidebar) return;
    state.sidebarOpen = open != null ? open : sidebar.style.display === 'none';
    sidebar.style.display = state.sidebarOpen ? '' : 'none';
    saveSettings();
    layoutMobileSheet();
    if (state.sidebarOpen && !state.cues.length) loadCues();
  }

  // 當前播放位置對應的字幕句高亮 + 自動捲動
  function onTimeUpdate() {
    if (!state.sidebarOpen || !state.cues.length) return;
    const video = getVideo();
    if (!video) return;
    const t = video.currentTime;
    let idx = -1;
    // 線性掃描以千句計仍在毫秒級，timeupdate 頻率低（~4Hz），足夠
    for (let i = 0; i < state.cues.length; i++) {
      if (t >= state.cues[i].start && t < state.cues[i].end) { idx = i; break; }
      if (state.cues[i].start > t) break;
    }
    if (idx === state.activeCueIndex) return;
    const listNode = document.getElementById('el-cue-list');
    if (!listNode) return;
    listNode.querySelectorAll('.el-cue-active').forEach(n => n.classList.remove('el-cue-active'));
    state.activeCueIndex = idx;
    if (idx >= 0) {
      const row = listNode.querySelector(`.el-cue[data-index="${idx}"]`);
      if (row) {
        row.classList.add('el-cue-active');
        if (state.autoScroll) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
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
    speedDown.title = '減速 0.1（快捷鍵 S）';
    speedDown.addEventListener('click', () => setSpeed(state.speed - 0.1));
    const speedVal = el('span', 'el-speed-val');
    speedVal.id = 'el-speed-val';
    const speedUp = el('button', 'el-btn', '＋');
    speedUp.title = '加速 0.1（快捷鍵 D）';
    speedUp.addEventListener('click', () => setSpeed(state.speed + 0.1));
    const speedReset = el('button', 'el-btn', '1x');
    speedReset.title = '恢復 1.0x（快捷鍵 R）';
    speedReset.addEventListener('click', () => setSpeed(1));
    speedRow.append(el('span', 'el-label', '速度'), speedDown, speedVal, speedUp, speedReset);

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
    secInput.title = '快進/快退秒數（0.5–30，每階 0.5；快捷鍵 Q / W）';
    secInput.addEventListener('change', () => setSeekSec(Number(secInput.value), true));
    const fwd = el('button', 'el-btn', '»');
    fwd.title = '快進（快捷鍵 X）';
    fwd.addEventListener('click', () => seekBy(state.seekSec));
    seekRow.append(el('span', 'el-label', '跳轉'), back, secInput, el('span', 'el-label', 's'), fwd);

    // 循環列
    const loopRow = el('div', 'el-row');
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
    loopRow.append(el('span', 'el-label', '循環'), btnA, btnB, btnClear, loopStatus);

    // 字幕列
    const subRow = el('div', 'el-row');
    const subBtn = el('button', 'el-btn el-wide', '逐句字幕');
    subBtn.title = '開關字幕側欄（快捷鍵 U）';
    subBtn.addEventListener('click', () => toggleSidebar());
    subRow.append(subBtn);

    // 標題列：拖曳把手 + 停用/隱藏按鈕
    const header = el('div', 'el-panel-header');
    const title = el('span', 'el-panel-title', 'EchoLoop');
    title.appendChild(el('span', 'el-version', `v${ECHOLOOP_VERSION}`));
    const powerBtn = el('button', 'el-btn el-close-btn', '⏻');
    powerBtn.title = IS_MOBILE_YT
      ? '停用 EchoLoop（點右下角浮球重新啟用）'
      : '停用 EchoLoop（點工具列的 EchoLoop 圖示重新啟用）';
    powerBtn.addEventListener('click', () => setEnabled(false));
    const hideBtn = el('button', 'el-btn el-close-btn', '✕');
    hideBtn.title = IS_MOBILE_YT ? '隱藏面板（點右下角浮球重新開啟）' : '隱藏面板（點工具列的 EchoLoop 圖示重新開啟）';
    hideBtn.addEventListener('click', () => togglePanel(false));
    const btns = el('div', 'el-panel-btns');
    btns.append(powerBtn, hideBtn);
    header.append(title, btns);

    panel.append(header, speedRow, seekRow, loopRow, subRow);
    document.body.appendChild(panel);
    if (IS_MOBILE_YT) {
      // 手機版固定在底部，不拖曳；改用浮球重新叫出面板
      buildFab();
    } else {
      makeDraggable(panel, header);
      applyPanelPos(panel);
    }
    if (state.panelHidden) panel.style.display = 'none';
    updatePanel();
    updateFab();
    layoutMobileSheet();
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
        togglePanel(true);
      }
    });
    document.body.appendChild(fab);
    updateFab();
  }

  function updateFab() {
    const fab = document.getElementById('el-fab');
    if (!fab) return;
    // 停用時浮球保留（變灰）當作重新啟用的入口；啟用時只在面板隱藏時顯示
    fab.style.display = (!state.enabled || state.panelHidden) ? '' : 'none';
    fab.classList.toggle('el-fab-off', !state.enabled);
    fab.title = state.enabled ? '開啟 EchoLoop 面板' : '啟用 EchoLoop';
  }

  // 手機版字幕抽屜疊在面板上方：把 bottom 撐到面板高度
  function layoutMobileSheet() {
    if (!IS_MOBILE_YT) return;
    const sidebar = document.getElementById('el-sidebar');
    if (!sidebar) return;
    const panel = document.getElementById('el-panel');
    const h = panel && !state.panelHidden ? panel.offsetHeight : 0;
    sidebar.style.bottom = `${h}px`;
  }

  function applyPanelPos(panel) {
    if (!state.panelPos) return;
    panel.style.left = `${clamp(state.panelPos.left, 0, Math.max(0, window.innerWidth - 80))}px`;
    panel.style.top = `${clamp(state.panelPos.top, 0, Math.max(0, window.innerHeight - 40))}px`;
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function makeDraggable(panel, handle) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return; // 點到按鈕不算拖曳
      e.preventDefault();
      const rect = panel.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;
      const onMove = (ev) => {
        panel.style.left = `${clamp(ev.clientX - offsetX, 0, window.innerWidth - rect.width)}px`;
        panel.style.top = `${clamp(ev.clientY - offsetY, 0, window.innerHeight - rect.height)}px`;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        const r = panel.getBoundingClientRect();
        state.panelPos = { left: r.left, top: r.top };
        saveSettings();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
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
      for (const id of ['el-panel', 'el-sidebar']) {
        const node = document.getElementById(id);
        if (node) node.remove();
      }
      if (IS_MOBILE_YT) {
        buildFab();
        updateFab();
      } else {
        const fab = document.getElementById('el-fab');
        if (fab) fab.remove();
      }
      toast('EchoLoop 已停用（設定保留）');
    }
  }

  function togglePanel(show) {
    const panel = document.getElementById('el-panel');
    if (!panel) return;
    state.panelHidden = show != null ? !show : !state.panelHidden;
    panel.style.display = state.panelHidden ? 'none' : '';
    saveSettings();
    if (!state.panelHidden && !IS_MOBILE_YT) applyPanelPos(panel);
    updateFab();
    layoutMobileSheet();
    toast(state.panelHidden ? '面板已隱藏' : '面板已開啟');
  }

  function updatePanel() {
    const speedVal = document.getElementById('el-speed-val');
    if (speedVal) speedVal.textContent = `${state.speed.toFixed(2)}x`;
    const secInput = document.getElementById('el-sec-input');
    if (secInput && document.activeElement !== secInput) secInput.value = fmtSeekSec(state.seekSec);
    const loopStatus = document.getElementById('el-loop-status');
    if (loopStatus) {
      if (state.sentenceLoop) {
        loopStatus.textContent = '單句中';
      } else if (state.loopA != null && state.loopB != null) {
        loopStatus.textContent = `${fmtTime(state.loopA)}–${fmtTime(state.loopB)}`;
      } else if (state.loopA != null) {
        loopStatus.textContent = `A ${fmtTime(state.loopA)}`;
      } else {
        loopStatus.textContent = '未設定';
      }
    }
  }

  // ---------- 鍵盤快捷鍵 ----------

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  function onKeyDown(e) {
    if (!state.enabled) return; // 停用時把所有按鍵（含 ←/→）還給 YouTube
    if (!isWatchPage()) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (isTypingTarget(e.target)) return;

    const key = e.key.toLowerCase();
    const step = e.shiftKey ? 0.5 : 0.1;
    let handled = true;
    switch (key) {
      case 'arrowleft': seekBy(-state.seekSec); break;
      case 'arrowright': seekBy(state.seekSec); break;
      case 'z': seekBy(-state.seekSec); break;
      case 'x': seekBy(state.seekSec); break;
      case 'q': adjustSeekSec(-SEEK_STEP); break;
      case 'w': adjustSeekSec(SEEK_STEP); break;
      case 's': setSpeed(state.speed - step); break;
      case 'd': setSpeed(state.speed + step); break;
      case 'r': setSpeed(1); break;
      case 'a': setLoopA(); break;
      case 'b': setLoopB(); break;
      case 'e': clearLoop(); break;
      case 'u': toggleSidebar(); break;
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
      buildPanel();
      buildSidebar();
      loadTracks();
      refreshTrackSelect();
      if (state.sidebarOpen) loadCues();
      updateMarkers();
    });
  }

  function teardownPageState() {
    clearLoop(true);
    state.cues = [];
    state.tracks = [];
    state.trackIndex = -1;
    state.activeCueIndex = -1;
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
    teardownPageState();
    if (isWatchPage()) {
      initPage();
    } else {
      for (const id of ['el-panel', 'el-sidebar', 'el-fab']) {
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

  loadSettings();
  installNetworkHooks();
  document.addEventListener('keydown', onKeyDown, true);
  if (IS_MOBILE_YT) {
    installMobileNavigationHooks();
  } else {
    document.addEventListener('yt-navigate-finish', onNavigate);
  }
  initPage();

  // 給 background（工具列圖示）呼叫：停用中 → 重新啟用；啟用中 → 開關面板
  window.__echoloopTogglePanel = () => {
    if (!state.enabled) {
      setEnabled(true);
    } else {
      togglePanel();
    }
  };
  // 除錯用
  window.__echoloop = { state, loadCues, setSpeed, togglePanel, setEnabled };
})();
