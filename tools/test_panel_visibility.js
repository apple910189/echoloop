// 驗證「按工具列圖示 = 整個 EchoLoop 從畫面上消失」。
//
// 這件事壞掉不會報錯：字幕視窗與 AI 提問視窗都是掛在 body 上的獨立浮動節點，
// 只要有人在別處直接寫 `sidebar.style.display = state.sidebarOpen ? ...`，
// 隱藏之後那個視窗就會留在畫面上，而 console 一片乾淨 —— 使用者的說法會是
// 「我明明關掉了，字幕還在」，看不出跟哪一行有關。
//
// 另一半同樣重要：隱藏不能把 sidebarOpen / askOpen 洗掉，否則再按一次圖示
// 只會回來一個空面板，原本開著的視窗要重開一次。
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

// 只夠這幾個函式跑起來的假 DOM：它們碰到的只有 style.display
const HARNESS = `
  const IS_MOBILE_YT = false;
  const nodes = {};
  for (const id of ['el-panel', 'el-sidebar', 'el-ask']) {
    nodes[id] = { id, style: { display: '' } };
  }
  const document = { getElementById: (id) => nodes[id] || null };
  const calls = { hideGloss: 0, loadCues: 0, saveSettings: 0, toasts: [] };
  const state = {
    panelHidden: false, panelCollapsed: false,
    sidebarOpen: false, askOpen: false, cues: [], pick: null,
  };
  function saveSettings() { calls.saveSettings++; }
  function toast(msg) { calls.toasts.push(msg); }
  function hideGloss() { calls.hideGloss++; }
  function loadCues() { calls.loadCues++; }
  function applyPanelPos() {}
  function updateMini() {}
  function updateFab() {}
  function layoutMobileDock() {}
  function updateChips() {}
  function renderAsk() {}
  function updateUsageLabel() {}
  function cancelPick() {}
`;

const api = new Function(`
  ${HARNESS}
  ${slice('function panelShown(open)', '  // 收合後的 EL 圓鈕')}
  ${slice('function togglePanel(show)', '  // 不管是「整體隱藏」')}
  ${slice('function toggleSidebar(open)', '  // 當前播放位置對應的字幕句高亮')}
  ${slice('function toggleAsk(open)', '  // 字幕列上的「問」')}
  return { state, nodes, calls, togglePanel, toggleSidebar, toggleAsk, applyPanelVisibility };
`)();

const { state, nodes, calls, togglePanel, toggleSidebar, toggleAsk } = api;

const shown = (id) => nodes[id].style.display !== 'none';
const snapshot = () => ({
  panel: shown('el-panel'), sidebar: shown('el-sidebar'), ask: shown('el-ask'),
});

console.log('起手式：三個視窗都打開');
toggleSidebar(true);
toggleAsk(true);
check('三個都看得到', shown('el-panel') && shown('el-sidebar') && shown('el-ask'), snapshot());

console.log('按工具列圖示：全部消失');
togglePanel();
check('主面板消失', !shown('el-panel'));
check('字幕視窗消失', !shown('el-sidebar'), snapshot());
check('AI 提問視窗消失', !shown('el-ask'), snapshot());
check('詞義小卡也收掉', calls.hideGloss > 0);
check('沒有洗掉 sidebarOpen / askOpen', state.sidebarOpen && state.askOpen,
  { sidebarOpen: state.sidebarOpen, askOpen: state.askOpen });

console.log('再按一次：回到原本開著的那幾個');
togglePanel();
check('三個都回來', shown('el-panel') && shown('el-sidebar') && shown('el-ask'), snapshot());

console.log('原本沒開的視窗不該被「顯示」變出來');
toggleAsk(false);
togglePanel();   // 隱藏
togglePanel();   // 顯示
check('AI 提問維持關閉', !shown('el-ask'), snapshot());
check('字幕視窗維持開啟', shown('el-sidebar'), snapshot());

console.log('隱藏中按快捷鍵開字幕：要看得到，不能只改到 state');
toggleSidebar(false);
togglePanel();                 // 隱藏
check('現在是隱藏狀態', state.panelHidden);
toggleSidebar();               // 使用者按 u
check('字幕視窗真的出現', shown('el-sidebar'), snapshot());
check('整體隱藏一併解除', !state.panelHidden);
check('主面板也回來了', shown('el-panel'), snapshot());

console.log('隱藏中連按兩次快捷鍵：開了要關得掉（不能從 display 反推狀態）');
toggleSidebar(false);
togglePanel();                 // 隱藏
toggleSidebar();               // 開
toggleSidebar();               // 關
check('字幕視窗關掉', !shown('el-sidebar') && state.sidebarOpen === false, snapshot());

console.log('AI 提問視窗同一套');
state.panelHidden = false;
toggleAsk(false);
togglePanel();                 // 隱藏
toggleAsk();                   // 開
check('AI 提問真的出現', shown('el-ask') && !state.panelHidden, snapshot());
toggleAsk();                   // 關
check('再按一次關得掉', !shown('el-ask') && state.askOpen === false, snapshot());

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
