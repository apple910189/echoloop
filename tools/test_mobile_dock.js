// 驗證手機版底部 dock 的排版規則：影片一定露得出來。
//
// 這是這次改版唯一真正重要的性質，而它壞掉的時候完全不會報錯 —— 只會變成
// 「面板長到蓋住整個畫面」，跟改版前一模一樣的症狀。dock 高度是算出來的，
// 算式裡任何一個號誤植（減成加、min 寫成 max、忘了扣影片高度）都會靜靜地
// 回到原點，所以用測試把「dock 底端不得超過影片下緣」釘死。
//
//     node tools/test_mobile_dock.js
//
// 做法與 test_panel_visibility.js 相同：從 content.js 挖函式出來跑，不複製。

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

// iPhone 直式的尺寸：視埠 844，YouTube 標頭 + 16:9 播放器 = 影片下緣 267
const VIEW_H = 844;
const VIDEO_BOTTOM = 267;

const HARNESS = `
  const IS_MOBILE_YT = true;
  const SPLIT_MIN = 0.25, SPLIT_MAX = 0.75, DOCK_MIN_H = 200, DOCK_MAX_VH = 0.8;
  const window = { innerHeight: ${VIEW_H} };
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function fakeNode(id, rect) {
    const cls = new Set();
    return {
      id,
      style: { display: '' },
      classList: {
        toggle: (n, on) => { on ? cls.add(n) : cls.delete(n); },
        contains: (n) => cls.has(n),
      },
      rect: rect || { top: 0, height: 0, bottom: 0 },
      getBoundingClientRect() { return this.rect; },
    };
  }

  const nodes = {};
  for (const id of ['el-dock', 'el-sidebar', 'el-ask', 'el-panel', 'el-fab', 'el-dock-split']) {
    nodes[id] = fakeNode(id);
  }
  nodes['movie_player'] = fakeNode('movie_player',
    { top: ${VIDEO_BOTTOM - 219}, height: 219, bottom: ${VIDEO_BOTTOM} });
  const document = { getElementById: (id) => nodes[id] || null };

  const calls = { saveSettings: 0 };
  function saveSettings() { calls.saveSettings++; }
  // 只在 mobileVideoBottom 裡用到；測試不需要它真的觀察什麼
  class ResizeObserver { constructor(fn) { this.fn = fn; } observe() {} disconnect() {} }

  const state = { mobileSplit: 0.5, mobileMore: false };
`;

const api = new Function(`
  ${HARNESS}
  ${slice('function onSplitDown(e)', '  function applyDockSplit()')}
  ${slice('function applyDockSplit()', '  // 影片下緣。捲動之後')}
  ${slice('let lastVideoBottom = 0;', '  // 換影片時播放器節點')}
  ${slice('function layoutMobileDock()', '  function updateMoreSection()')}
  return { state, nodes, calls, layoutMobileDock, onSplitDown };
`)();

const { state, nodes, calls, layoutMobileDock, onSplitDown } = api;

const dock = nodes['el-dock'];
const show = (...ids) => {
  for (const id of ['el-sidebar', 'el-ask', 'el-panel', 'el-fab']) {
    nodes[id].style.display = ids.includes(id) ? '' : 'none';
  }
};
const dockH = () => parseInt(dock.style.height, 10);

console.log('三個都開：dock 不得越過影片下緣');
show('el-sidebar', 'el-ask', 'el-panel');
layoutMobileDock();
check('dock 有定高', /^\d+px$/.test(dock.style.height), dock.style.height);
check('dock 高度 ≤ 影片下緣到螢幕底', dockH() <= VIEW_H - VIDEO_BOTTOM,
  { dockH: dockH(), 可用: VIEW_H - VIDEO_BOTTOM });
check('影片整塊都在 dock 之上', VIEW_H - dockH() >= VIDEO_BOTTOM,
  { dock頂端: VIEW_H - dockH(), 影片下緣: VIDEO_BOTTOM });
check('分隔線出現', nodes['el-dock-split'].style.display !== 'none');
check('字幕與提問把剩下的高度分完',
  Math.abs(Number(nodes['el-sidebar'].style.flexGrow) +
           Number(nodes['el-ask'].style.flexGrow) - 1) < 1e-9,
  { sidebar: nodes['el-sidebar'].style.flexGrow, ask: nodes['el-ask'].style.flexGrow });

console.log('只開字幕：分隔線收掉（沒有比例可調），dock 仍不越線');
show('el-sidebar', 'el-panel');
layoutMobileDock();
check('分隔線消失', nodes['el-dock-split'].style.display === 'none');
check('dock 高度沒變', dockH() <= VIEW_H - VIDEO_BOTTOM, dockH());
// flex-grow 分的是「剩餘空間 × 自己的 grow ÷ 全部 grow 的總和」。只剩一格還給它
// 0.5，總和就是 0.5，它只長到剩餘空間的一半，另一半變成 dock 底部一片實心空白 ——
// 而 dock 有底色，那片空白會蓋住影片下方的頁面。畫面上看起來像「面板破圖」，
// console 一片乾淨。
check('字幕獨佔時 grow = 1', Number(nodes['el-sidebar'].style.flexGrow) === 1,
  nodes['el-sidebar'].style.flexGrow);

console.log('只開提問：同一條規則');
show('el-ask', 'el-panel');
layoutMobileDock();
check('提問獨佔時 grow = 1', Number(nodes['el-ask'].style.flexGrow) === 1,
  nodes['el-ask'].style.flexGrow);

console.log('只剩控制面板：高度交給內容撐，不能拖著一片空白擋住頁面');
show('el-panel');
layoutMobileDock();
check('dock 高度是 auto', dock.style.height === 'auto', dock.style.height);
check('仍有 max-height 擋著', /^\d+px$/.test(dock.style.maxHeight), dock.style.maxHeight);

console.log('只剩浮球：dock 變透明且不吃點擊');
show('el-fab');
layoutMobileDock();
check('掛上 el-dock-bare', dock.classList.contains('el-dock-bare'));

console.log('全部關掉：dock 整個收起來');
show();
layoutMobileDock();
check('dock display: none', dock.style.display === 'none');

console.log('橫置（影片幾乎佔滿）：dock 至少留 DOCK_MIN_H，不會縮成一條縫');
nodes['movie_player'].rect = { top: 0, height: 820, bottom: 820 };
show('el-sidebar', 'el-ask', 'el-panel');
layoutMobileDock();
check('dock ≥ 200px', dockH() >= 200, dockH());

console.log('影片被捲出畫面：沿用上次量到的下緣，dock 不准忽然抽長');
nodes['movie_player'].rect = { top: -500, height: 219, bottom: -281 };
const before = dockH();
layoutMobileDock();
check('高度不變', dockH() === before, { before, after: dockH() });

console.log('拖分隔線：往下拖 = 字幕變高');
nodes['movie_player'].rect = { top: 48, height: 219, bottom: VIDEO_BOTTOM };
nodes['el-sidebar'].rect = { top: 0, height: 200, bottom: 200 };
nodes['el-ask'].rect = { top: 200, height: 200, bottom: 400 };
state.mobileSplit = 0.5;
const split = nodes['el-dock-split'];
const handlers = {};
split.setPointerCapture = () => {};
split.addEventListener = (type, fn) => { handlers[type] = fn; };
split.removeEventListener = (type) => { delete handlers[type]; };
onSplitDown({ currentTarget: split, clientY: 400, pointerId: 1, preventDefault() {} });
handlers.pointermove({ clientY: 480 });   // 往下 80px
check('字幕比例變大', state.mobileSplit > 0.5, state.mobileSplit);
check('剛好是 (200+80)/400', Math.abs(state.mobileSplit - 0.7) < 1e-9, state.mobileSplit);
handlers.pointermove({ clientY: 40 });    // 往上拖過頭
check('夾在 SPLIT_MIN', Math.abs(state.mobileSplit - 0.25) < 1e-9, state.mobileSplit);
handlers.pointerup();
check('放手才存設定', calls.saveSettings === 1, calls.saveSettings);

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
