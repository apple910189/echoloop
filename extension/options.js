// EchoLoop 設定頁 —— API 金鑰、登入與同步狀態。
//
// 登入為什麼放在這裡而不是 YouTube 頁面上的面板：content.js 跑在 MAIN world，
// YouTube 上任何頁面腳本都讀得到它碰過的東西。這一頁跑在 extension 自己的
// origin，隔離乾淨，是這個擴充功能裡唯一適合輸入密碼的地方。

(() => {
  'use strict';

  const sb = self.EchoLoopSupabase;
  const $ = (id) => document.getElementById(id);

  const show = (id, on) => $(id).classList.toggle('hidden', !on);

  function say(el, text, kind) {
    const node = $(el);
    node.textContent = text || '';
    node.className = 'msg' + (kind ? ' ' + kind : '');
  }

  async function queueLength() {
    try {
      const got = await chrome.storage.local.get('syncQueue');
      const q = got.syncQueue;
      return Array.isArray(q) ? q.length : 0;
    } catch (e) {
      return 0;
    }
  }

  function describeQueue(n) {
    if (n === 0) return '沒有待送的項目';
    return `${n} 筆等著送上去`;
  }

  async function render() {
    try {
      $('version').textContent = 'v' + chrome.runtime.getManifest().version;
    } catch (e) { /* 版本顯示失敗不重要 */ }

    const conf = await sb.loadConfig();
    if (!conf) {
      renderDanger(null);
      renderExport(null);
      show('unconfigured', true);
      show('signin', false);
      show('account', false);
      return;
    }

    const state = await sb.authState();
    renderDanger(state);
    renderExport(state);
    show('unconfigured', false);
    show('signin', !state.signedIn);
    show('account', state.signedIn);
    await renderSyncError();

    if (state.signedIn) {
      $('who').textContent = (state.user && state.user.email) || '（讀不到 email）';
      $('project').textContent = conf.url.replace(/^https?:\/\//, '');
      $('queue').textContent = describeQueue(await queueLength());
    } else {
      // 有設定但沒登入 —— 把 email 欄位的焦點準備好，這頁只有一件事要做
      $('email').focus();
    }
  }

  async function renderSyncError() {
    let err = null;
    try {
      err = (await chrome.storage.local.get('lastSyncError')).lastSyncError;
    } catch (e) { /* 讀不到就當沒有 */ }
    show('syncerr', Boolean(err));
    if (!err) return;
    $('syncerr-detail').textContent =
      `時間　　${new Date(err.at).toLocaleString()}\n`
      + `資料表　${err.table}（${err.count} 筆）\n`
      + `欄位　　${err.columns || '（不明）'}\n`
      + `狀態　　HTTP ${err.status}\n`
      + `訊息　　${err.error || '（沒有內容）'}`;
  }

  // ---------- API 金鑰（BYOK） ----------
  //
  // 哪一把生效由 background.js 的 resolveKey 決定（開發者金鑰優先），這裡只問結果，
  // 不自己再判斷一次 —— 兩份判斷遲早會分岔，而分岔的症狀是「設定頁說用你的、實際
  // 用的是另一把」。
  const USER_KEY = 'userApiKey';

  async function renderKey() {
    let info = null;
    try {
      info = await chrome.runtime.sendMessage({ type: 'keyInfo' });
    } catch (e) { /* service worker 沒醒，下面當成讀不到 */ }
    const node = $('key-active');
    if (!info || !info.ok) {
      node.textContent = '讀不到（重新整理這一頁再試）';
      return;
    }
    $('key-clear').disabled = !info.userFingerprint;
    // 用 DOM 組而不是拼字串：指紋放進 <code> 才不會在行尾被切成兩半
    const line = (text, fp) => {
      const div = document.createElement('div');
      div.append(text);
      if (fp) {
        const c = document.createElement('code');
        c.textContent = fp;
        div.append(' ', c);
      }
      return div;
    };
    node.replaceChildren();
    if (info.source === 'dev') {
      node.append(line('開發者金鑰（data/dev-key.json）', info.fingerprint));
      if (info.userFingerprint) {
        const note = line('你存的金鑰', info.userFingerprint);
        note.append('目前沒有被使用：開發者金鑰優先');
        note.className = 'note';
        note.style.margin = '4px 0 0';
        node.append(note);
      }
    } else if (info.source === 'user') {
      node.append(line('你的金鑰', info.fingerprint));
    } else {
      node.append(line('尚未設定。詞義只會用內建的常用字表，翻譯與 AI 提問無法使用。'));
    }
  }

  // 存之前先打一次 /v1/models：免費，而且 401 / 403 的說法跟真的查詢一模一樣。
  // 不驗就存的話，打錯一個字要等到 YouTube 上第一次查詢失敗才知道 —— 那時錯誤
  // 訊息在別的分頁、而且看起來像是 EchoLoop 壞了。
  async function validateKey(key) {
    let res;
    try {
      res = await fetch('https://api.anthropic.com/v1/models?limit=1', {
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          // 與 background.js 同理：帶瀏覽器 Origin 的請求要明確 opt-in，否則一律 401
          'anthropic-dangerous-direct-browser-access': 'true',
        },
      });
    } catch (e) {
      return { ok: false, error: '連不上 Anthropic，檢查網路後再試一次。' };
    }
    if (res.ok) return { ok: true };
    let why = '';
    try { why = (await res.json())?.error?.message || ''; } catch (e) { /* 沒有 JSON 就算了 */ }
    const hint = {
      401: '金鑰無效：可能複製不完整，或已在 Console 被撤銷。',
      403: '這把金鑰沒有權限呼叫 API。',
      429: '這把金鑰目前被限速。稍後再試一次。',
    }[res.status] || 'Anthropic 暫時無法驗證，稍後再試一次。';
    return { ok: false, error: `${hint}（HTTP ${res.status}${why ? '：' + why : ''}）` };
  }

  $('key-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = $('key-input').value.trim();
    if (!key) return;
    if (!key.startsWith('sk-ant-')) {
      say('key-msg', 'Anthropic 的金鑰是 sk-ant- 開頭。確認一下貼上的是不是這一把。', 'err');
      return;
    }
    $('key-save').disabled = true;
    say('key-msg', '驗證中…');
    const v = await validateKey(key);
    $('key-save').disabled = false;
    if (!v.ok) {
      say('key-msg', v.error, 'err');
      return;
    }
    try {
      await chrome.storage.local.set({ [USER_KEY]: key });
    } catch (err) {
      say('key-msg', '儲存失敗：' + String(err && err.message || err), 'err');
      return;
    }
    // 存好就清掉輸入框：留著一個看不見內容的欄位，只會讓人不確定存進去的是哪一把
    $('key-input').value = '';
    say('key-msg', '已儲存。已開著的 YouTube 分頁不必重新整理。', 'ok');
    await renderKey();
  });

  $('key-clear').addEventListener('click', async () => {
    try {
      await chrome.storage.local.remove(USER_KEY);
    } catch (err) {
      say('key-msg', '清除失敗：' + String(err && err.message || err), 'err');
      return;
    }
    say('key-msg', '已從這台裝置清除。', 'ok');
    await renderKey();
  });

  // ---------- 刪除 ----------
  //
  // 真正的工作在 background.js 的 wipeAll / deleteAccount（那兩條只收擴充功能自己
  // 頁面送來的訊息）。這裡只管確認：打字確認、講清楚會刪什麼、把結果原樣說出來。
  let signedInEmail = '';

  function renderDanger(state) {
    const signedIn = Boolean(state && state.signedIn);
    signedInEmail = signedIn ? ((state.user && state.user.email) || '') : '';
    show('delacct-open', signedIn);
    if (!signedIn) show('delacct-confirm', false);
    $('delacct-email').textContent = signedInEmail;
    $('wipe-cloud-line').textContent = signedIn
      ? '雲端：提問紀錄、詞義、譯文、提問回答、選段、設定、用量紀錄'
      : '雲端：你沒有登入，雲端上的資料不會被刪。要一起刪掉的話，先登入再按一次';
  }

  function openConfirm(which) {
    show('wipe-confirm', which === 'wipe');
    show('delacct-confirm', which === 'delacct');
    say('danger-msg', '', '');
    $('wipe-text').value = '';
    $('delacct-text').value = '';
    $('wipe-go').disabled = true;
    $('delacct-go').disabled = true;
    if (which) $(which === 'wipe' ? 'wipe-text' : 'delacct-text').focus();
  }

  $('wipe-open').addEventListener('click', () => openConfirm('wipe'));
  $('delacct-open').addEventListener('click', () => openConfirm('delacct'));
  $('wipe-cancel').addEventListener('click', () => openConfirm(null));
  $('delacct-cancel').addEventListener('click', () => openConfirm(null));
  $('wipe-text').addEventListener('input', () => {
    $('wipe-go').disabled = $('wipe-text').value.trim() !== '刪除';
  });
  $('delacct-text').addEventListener('input', () => {
    // email 不分大小寫；空的 email（讀不到）永遠對不上，等於這顆按不下去
    const typed = $('delacct-text').value.trim().toLowerCase();
    $('delacct-go').disabled = !signedInEmail || typed !== signedInEmail.toLowerCase();
  });

  async function runDelete(type, btn) {
    btn.disabled = true;
    say('danger-msg', '刪除中…（不要關掉這一頁）');
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type });
    } catch (e) {
      res = { ok: false, error: String(e && e.message || e) };
    }
    return res;
  }

  $('wipe-go').addEventListener('click', async () => {
    const res = await runDelete('wipeAll', $('wipe-go'));
    if (res && res.ok) {
      openConfirm(null);
      say('danger-msg', (res.cloud === 'deleted' ? '雲端與這台裝置的資料都已刪除。'
        : '這台裝置的資料已刪除（沒有登入，雲端沒有動）。')
        + '開著的 YouTube 分頁要重新整理後才會再開始記錄。', 'ok');
    } else {
      // 雲端沒刪乾淨時，本地刻意沒動 —— 重按一次會從頭再來
      $('wipe-go').disabled = false;
      say('danger-msg', '刪除失敗：' + ((res && (res.error || res.code)) || '未知原因')
        + '\n這台裝置的資料還沒動。網路恢復後再按一次即可，重複刪除是安全的。', 'err');
    }
    await render();
  });

  $('delacct-go').addEventListener('click', async () => {
    const res = await runDelete('deleteAccount', $('delacct-go'));
    if (res && res.ok) {
      openConfirm(null);
      say('danger-msg', '帳號與所有資料都已刪除，並已登出。', 'ok');
    } else {
      $('delacct-go').disabled = false;
      say('danger-msg', '刪除帳號失敗：' + ((res && (res.error || res.code)) || '未知原因'), 'err');
    }
    await render();
  });

  // ---------- 匯出 ----------
  //
  // 真正的工作在 background.js 的 exportAll（分頁、排除憑證都在那裡）。這裡只管
  // 存檔，以及把「檔案裡有什麼、沒有什麼」講清楚 —— 沒登入時雲端那份不在檔案裡，
  // 不說的話用戶會以為已經備份了全部。
  const TABLE_NAMES = {
    ask_sessions: '提問場次', ask_messages: '提問訊息', usage_events: '用量紀錄',
    gloss_global: '詞義', gloss_video: '單片詞義', translations: '譯文',
    ask_answers: '提問回答快取', loops: '選段', settings: '設定',
  };

  function renderExport(state) {
    const signedIn = Boolean(state && state.signedIn);
    $('export-scope').textContent = signedIn
      ? '一個 JSON 檔：雲端上的提問紀錄、詞義、譯文、提問回答、選段、設定、用量紀錄，'
        + '加上這台裝置的詞庫、譯文快取、設定、選段與今日用量。不含登入 token 與 API 金鑰。'
      : '你沒有登入，只會匯出這台裝置的資料：詞庫、譯文快取、設定、選段與今日用量。'
        + '提問紀錄與逐筆用量只在雲端，要一起匯出就先登入。';
  }

  function saveJson(obj, name) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return blob.size;
  }

  $('export-go').addEventListener('click', async () => {
    const btn = $('export-go');
    btn.disabled = true;
    say('export-msg', '整理中…（資料多的話要幾秒）');
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'exportAll' });
    } catch (e) {
      res = { ok: false, error: String(e && e.message || e) };
    }
    btn.disabled = false;
    if (!res || !res.ok) {
      say('export-msg', '匯出失敗，沒有產生檔案：' + ((res && (res.error || res.code)) || '未知原因'), 'err');
      return;
    }
    const day = res.data.exported_at.slice(0, 10);
    const size = saveJson(res.data, `echoloop-export-${day}.json`);
    const kb = Math.max(1, Math.round(size / 1024));
    const lines = [`已下載 echoloop-export-${day}.json（${kb} KB）`];
    if (res.counts) {
      lines.push('雲端：' + Object.entries(res.counts)
        .map(([t, n]) => `${TABLE_NAMES[t] || t} ${n}`).join('、'));
    } else {
      lines.push('雲端：沒有登入，不在檔案裡');
    }
    lines.push(`這台裝置：${res.localKeys} 項`);
    say('export-msg', lines.join('\n'), 'ok');
  });

  $('syncerr-clear').addEventListener('click', async () => {
    try { await chrome.storage.local.remove('lastSyncError'); } catch (e) { /* ignore */ }
    await renderSyncError();
  });

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('email').value.trim();
    const password = $('password').value;
    if (!email || !password) return;

    $('submit').disabled = true;
    say('signin-msg', '登入中…');

    const r = await sb.signIn(email, password);

    $('submit').disabled = false;
    // 不論成敗都把密碼欄清掉：成功的話它沒有用處了，失敗的話使用者要重打，
    // 而留著一個看不見內容的欄位只會讓人不確定自己改到了沒有
    $('password').value = '';

    if (r.ok) {
      say('signin-msg', '', '');
      await render();
      // 剛登入的那一刻正是「這台機器可能什麼都沒有」的時候，自己拉一次比較合理。
      // 安靜模式：失敗不彈錯誤 —— 使用者剛完成的動作是登入，那件事成功了。
      pull(true);
      return;
    }

    // 把伺服器的說法原樣帶出來，不要翻譯成「登入失敗」了事 ——
    // 「帳號還沒確認 email」跟「密碼打錯」是兩件完全不同的事，
    // 而使用者只有從這行字才分得出來。
    const hint = {
      auth: '帳號或密碼不對。帳號要在 Supabase 後台 Authentication → Users 建立，'
          + '而且要勾 Auto Confirm User。',
      network: '連不上。檢查網路，以及 .env 的 SUPABASE_URL 是否正確。',
      noconfig: '還沒執行 tools/sync_supabase.py。',
    }[r.code];

    say('signin-msg', (r.error || '登入失敗') + (hint ? '\n' + hint : ''), 'err');
  });

  async function pull(quiet) {
    $('pull').disabled = true;
    if (!quiet) say('account-msg', '還原中…');
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'syncPull' });
    } catch (e) {
      res = { ok: false, error: String(e && e.message || e) };
    }
    $('pull').disabled = false;

    if (res && res.ok) {
      const bits = [];
      if (res.words) bits.push(`${res.words} 個字`);
      if (res.videos) bits.push(`${res.videos} 部影片的詞義（${res.videoWords} 個字）`);
      if (res.transVideos) bits.push(`${res.transVideos} 部影片的譯文（${res.sents} 句）`);
      if (res.askVideos) bits.push(`${res.askVideos} 部影片的提問回答（${res.answers} 則）`);
      // ask_answers 是後來才加的表。還沒重跑 schema.sql 的人，其他東西都還原得
      // 回來，只有回答那一層拿不到 —— 那需要一句話講清楚，不然下次問同一句
      // 又付一次錢，而畫面上什麼都沒說。
      const askNote = res.askErr
        ? '\n（提問回答沒還原到：請到 Supabase SQL Editor 重跑一次 supabase/schema.sql）' : '';
      say('account-msg', (bits.length ? '已還原 ' + bits.join('、') + '。'
        : '本地都有了，沒有需要補的。') + askNote, res.askErr ? 'err' : 'ok');
    } else if (!quiet) {
      say('account-msg', '還原失敗：' + ((res && (res.error || res.code)) || '未知原因'), 'err');
    }
  }

  $('pull').addEventListener('click', () => pull(false));

  $('pushall').addEventListener('click', async () => {
    $('pushall').disabled = true;
    say('account-msg', '上傳中…（詞庫大的話要一會兒）');
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'syncPushAll' });
    } catch (e) {
      res = { ok: false, error: String(e && e.message || e) };
    }
    $('pushall').disabled = false;

    if (res && res.ok) {
      const bits = [];
      if (res.words) bits.push(`${res.words} 個跨影片詞義`);
      if (res.videoWords) bits.push(`${res.videoWords} 個單片詞義`);
      if (res.sents) bits.push(`${res.sents} 句譯文`);
      if (res.answers) bits.push(`${res.answers} 則提問回答`);
      const askNote = res.askErr
        ? '\n（提問回答沒上傳：請到 Supabase SQL Editor 重跑一次 supabase/schema.sql）' : '';
      say('account-msg', (bits.length ? '已上傳 ' + bits.join('、') + '。'
        : '這台裝置本來就沒有詞庫、譯文或回答可以上傳。') + askNote,
        res.askErr ? 'err' : 'ok');
    } else {
      // 中途失敗會回報已經送出多少 —— 重跑會接著做，不會重複計算
      const done = res && (res.words || res.videoWords || res.sents || res.answers)
        ? `（已送出 ${res.words || 0}/${res.videoWords || 0}/${res.sents || 0}/${res.answers || 0}）` : '';
      say('account-msg', '上傳失敗：' + ((res && (res.error || res.code)) || '未知原因')
        + done + '\n再按一次會從沒送完的地方接著做。', 'err');
    }
  });

  $('signout').addEventListener('click', async () => {
    $('signout').disabled = true;
    await sb.signOut();
    $('signout').disabled = false;
    say('account-msg', '', '');
    await render();
  });

  $('flush').addEventListener('click', async () => {
    $('flush').disabled = true;
    say('account-msg', '同步中…');
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: 'syncFlush' });
    } catch (e) {
      res = { ok: false, error: String(e && e.message || e) };
    }
    $('flush').disabled = false;

    const left = await queueLength();
    $('queue').textContent = describeQueue(left);

    if (res && res.ok) {
      say('account-msg', res.sent ? `送出 ${res.sent} 筆。` : '沒有待送的項目。', 'ok');
    } else {
      say('account-msg', '同步失敗：' + ((res && res.error) || '未知原因')
                       + '\n項目留在佇列裡，下次會再試。', 'err');
    }
  });

  // storage 改變時更新待同步數字 —— 面板那邊查一次詞就會多幾筆，
  // 開著這一頁的時候看得到它動比較安心
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // 另一個設定頁分頁存了金鑰，這一頁也要跟著變
    if (changes[USER_KEY]) renderKey();
    if (!changes.syncQueue) return;
    const q = changes.syncQueue.newValue;
    const el = $('queue');
    if (el) el.textContent = describeQueue(Array.isArray(q) ? q.length : 0);
  });

  renderKey();
  render();
})();
