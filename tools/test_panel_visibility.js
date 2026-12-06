// 驗證「按工具列圖示 = 整個 EchoLoop 從畫面上消失」。
//
// 這件事壞掉不會報錯：字幕與 AI 提問的工作區是掛在 body 上的獨立浮動節點，
// 只要有人在別處直接寫 `stack.style.display = state.workOpen ? ...`，
// 隱藏之後那個視窗就會留在畫面上，而 console 一片乾淨 —— 使用者的說法會是
// 「我明明關掉了，字幕還在」，看不出跟哪一行有關。
//
// 三個 id 都要收：桌面版收的是外層容器 #el-stack，手機版沒有那一層（#el-sidebar
// 與 #el-ask 直接掛在 dock 上）。少收任何一個，就有一個平台是壞的。
//
// 另一半同樣重要：隱藏不能把 workOpen 洗掉，否則再按一次圖示只會回來一個空面板，
// 原本開著的工作區要重開一次。
//
//     node tools/test_panel_visibility.js
//
// 做法與 tools/test_resize.js、test_cue_click.js 相同：從 content.js 原始碼
// 挖出那幾個函式來跑，不另外複製一份（複製品會跟本體各自演化，測了等於沒測）。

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

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

// 只夠這幾個函式跑起來的假 DOM：它們碰到的只有 style.display 與 classList
const HARNESS = `
  const IS_MOBILE_YT = false;
  const nodes = {};
  for (const id of ['el-panel', 'el-stack', 'el-sidebar', 'el-ask']) {
    nodes[id] = {
      id,
      style: { display: '' },
      classList: { contains: () => false, toggle: () => {} },
    };
  }
  const document = { getElementById: (id) => nodes[id] || null };
  const calls = { hideGloss: 0, loadCues: 0, saveSettings: 0, toasts: [] };
  const state = {
    panelHidden: false, panelCollapsed: false,
    workOpen: false, askOpen: true, cues: [], pick: null,
  };
  function saveSettings() { calls.saveSettings++; }
  function toast(msg) { calls.toasts.push(msg); }
  function hideGloss() { calls.hideGloss++; }
  function loadCues() { calls.loadCues++; }
  function applyPanelPos() {}
  function applyPanelWidthLimit() {}
  function applyStackBox() {}
  function applySplit() {}
  function updateMini() {}
  function updateFab() {}
  function layoutMobileDock() {}
  function updateChips() {}
  function renderAsk() {}
  function updateUsageLabel() {}
  function cancelPick() {}
  function applyAskLayout() {}
  // 幾何（量字幕、重算容器）不在這支測試的範圍，假 DOM 也量不出東西
  function measureSidebar() { return null; }
  function isStackFloating() { return false; }
  function attachAskBox() {}
  function askIsDetached() { return false; }
  function toggleSettings() {}
  // 圓鈕的定位要量真的版面，這裡只看顯示狀態
  function miniAnchor() { return { left: 0, top: 0 }; }
  function alignPanelToMini() {}
  function lockHoverUntilAway() {}
  let lastToggleHow = null;
`;

const api = new Function(`
  ${HARNESS}
  ${slice('function panelShown(open)', '  // 收合後的 EL 圓鈕')}
  ${slice('function togglePanel(show)', '  // 不管是「整體隱藏」')}
  ${slice('function toggleWorkspace(open)', '  // 當前播放位置對應的字幕句高亮')}
  ${slice('function setAskOpen(open)', '  function setAskSide(')}
  ${slice('function collapsePanel(collapse, how)', '  // 各面板「該不該看得見」')}
  return { state, nodes, calls, togglePanel, toggleWorkspace, setAskOpen, collapsePanel, applyPanelVisibility };
`)();

const { state, nodes, calls, togglePanel, toggleWorkspace, setAskOpen, collapsePanel } = api;

const shown = (id) => nodes[id].style.display !== 'none';
const snapshot = () => ({
  panel: shown('el-panel'), stack: shown('el-stack'),
  sidebar: shown('el-sidebar'), ask: shown('el-ask'),
});

console.log('起手式：面板與工作區都打開');
toggleWorkspace(true);
check('全部看得到', shown('el-panel') && shown('el-stack')
  && shown('el-sidebar') && shown('el-ask'), snapshot());

console.log('按工具列圖示：全部消失');
togglePanel();
check('主面板消失', !shown('el-panel'));
check('工作區容器消失', !shown('el-stack'), snapshot());
// 手機版沒有 #el-stack，那時候收的就是這兩個 —— 少收就會留在 dock 上
check('字幕那半也收掉', !shown('el-sidebar'), snapshot());
check('提問那半也收掉', !shown('el-ask'), snapshot());
check('詞義小卡也收掉', calls.hideGloss > 0);
check('沒有洗掉 workOpen', state.workOpen, { workOpen: state.workOpen });

console.log('再按一次：回到原本開著的那幾個');
togglePanel();
check('全部回來', shown('el-panel') && shown('el-stack')
  && shown('el-sidebar') && shown('el-ask'), snapshot());

console.log('原本沒開的工作區不該被「顯示」變出來');
toggleWorkspace(false);
togglePanel();   // 隱藏
togglePanel();   // 顯示
check('工作區維持關閉', !shown('el-stack'), snapshot());
check('主面板回來了', shown('el-panel'), snapshot());

console.log('隱藏中按快捷鍵開工作區：要看得到，不能只改到 state');
toggleWorkspace(false);
togglePanel();                 // 隱藏
check('現在是隱藏狀態', state.panelHidden);
toggleWorkspace();             // 使用者按 u
check('工作區真的出現', shown('el-stack'), snapshot());
check('整體隱藏一併解除', !state.panelHidden);
check('主面板也回來了', shown('el-panel'), snapshot());

console.log('隱藏中連按兩次快捷鍵：開了要關得掉（不能從 display 反推狀態）');
toggleWorkspace(false);
togglePanel();                 // 隱藏
toggleWorkspace();             // 開
toggleWorkspace();             // 關
check('工作區關掉', !shown('el-stack') && state.workOpen === false, snapshot());

console.log('字幕與提問是同一個開關：不會有一半開一半關');
toggleWorkspace(true);
check('兩半一起開', shown('el-sidebar') && shown('el-ask'), snapshot());
toggleWorkspace(false);
check('兩半一起關', !shown('el-sidebar') && !shown('el-ask'), snapshot());

console.log('只收起提問那半：字幕留著，而且收起狀態要撐過整體隱藏與重開工作區');
toggleWorkspace(true);
setAskOpen(false);
check('提問收起、字幕還在', shown('el-stack') && shown('el-sidebar') && !shown('el-ask'), snapshot());
togglePanel();   // 隱藏
togglePanel();   // 顯示
check('整體顯示回來時提問不會被變出來', shown('el-sidebar') && !shown('el-ask'), snapshot());
toggleWorkspace(false);
toggleWorkspace(true);
check('重開工作區也記得提問是收起的', shown('el-sidebar') && !shown('el-ask'), snapshot());

console.log('工作區關著時叫回提問：整塊一起打開，不能只改到 state');
toggleWorkspace(false);
setAskOpen(true);
check('工作區與提問都看得到', shown('el-stack') && shown('el-sidebar') && shown('el-ask'), snapshot());
toggleWorkspace(false);
togglePanel();   // 隱藏
setAskOpen(true);
check('整體隱藏中叫回提問也看得到', !state.panelHidden && shown('el-ask') && shown('el-stack'), snapshot());

console.log('收合成 EL 圓鈕：主面板與工作區全部讓開，AI 互動模式不關');
toggleWorkspace(true);
setAskOpen(true);
state.aiMode = true;
collapsePanel(true);
check('主面板收起', !shown('el-panel'), snapshot());
check('工作區也收起', !shown('el-stack') && !shown('el-sidebar') && !shown('el-ask'), snapshot());
check('沒有洗掉 workOpen／askOpen', state.workOpen && state.askOpen);
check('AI 互動模式還在', state.aiMode === true);
collapsePanel(false);
check('展開後全部回來', shown('el-panel') && shown('el-stack') && shown('el-ask'), snapshot());
check('展開後 AI 互動模式還在', state.aiMode === true);
state.aiMode = false;

console.log('收合中叫回提問：要展開看得到，不能只改到 state');
toggleWorkspace(false);
collapsePanel(true);
setAskOpen(true);
check('圓鈕展開、工作區看得到', !state.panelCollapsed && shown('el-panel') && shown('el-ask'), snapshot());

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
