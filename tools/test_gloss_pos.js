// 驗證詞義方塊的兩種位置（⚙「詞義位置」）與挑字時仍會出詞義。
//
//     node tools/test_gloss_pos.js
//
// 做法同 test_cue_click.js：從 content.js 原始碼取出 renderGloss／armHover 來跑，
// 真的排版用假的 getBoundingClientRect 代替。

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

const BOX = { width: 200, height: 60 };
const node = {
  style: {},
  replaceChildren() {}, append() {}, appendChild() {},
  getBoundingClientRect: () => BOX,
};
const sidebar = { getBoundingClientRect: () => ({ left: 900 }) };
const state = { glossPos: 'left', pick: null };
let shown = 0;

const env = new Function('deps', `
  const { document, window, state, el } = deps;
  let hoverSpan = null, hoverTimer = null;
  const HOVER_DELAY_MS = 0;
  const setTimeout = (f) => { f(); return 1; };
  const showGlossFor = deps.showGlossFor;
  const ensureGlossNode = () => deps.node;
  ${slice('const SRC_LABEL = {', 'function hideGloss(')}
  ${slice('function armHover(', 'function onCueListMouseOut(')}
  return { renderGloss, armHover };
`)({
  document: { getElementById: (id) => (id === 'el-sidebar' ? sidebar : null) },
  window: { innerWidth: 1280, innerHeight: 800 },
  state, node,
  el: () => ({}),
  showGlossFor: () => { shown++; },
});

const span = (left, top) => ({ getBoundingClientRect: () => ({ left, top, width: 40, height: 18, bottom: top + 18 }) });

console.log('位置：左側');
env.renderGloss(span(1000, 300), 'walk', '走', 'local');
check('貼在側欄左緣', node.style.left === `${900 - 200 - 10}px`, node.style.left);
check('與該字垂直置中', node.style.top === `${300 + 9 - 30}px`, node.style.top);

console.log('位置：該字上方');
state.glossPos = 'above';
env.renderGloss(span(1000, 300), 'walk', '走', 'local');
check('水平置中在該字', node.style.left === `${1000 + 20 - 100}px`, node.style.left);
check('在該字上方 6px', node.style.top === `${300 - 60 - 6}px`, node.style.top);
env.renderGloss(span(1000, 20), 'walk', '走', 'local');
check('上面放不下時改放下方', node.style.top === `${20 + 18 + 6}px`, node.style.top);
env.renderGloss(span(1260, 300), 'walk', '走', 'local');
check('不超出視窗右緣', node.style.left === `${1280 - 200 - 8}px`, node.style.left);

console.log('挑字／AI 互動模式');
state.pick = { mode: 'ask', from: null };
env.armHover(span(0, 0));
check('挑字中停在字上仍會出詞義', shown === 1, shown);

if (failed) { console.log(`\n${failed} 項失敗`); process.exit(1); }
console.log('\n全部通過');
