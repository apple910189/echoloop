// 驗證「四個角都能拉大小」的幾何。
//
// 這件事會壞得很難看但不會報錯：拉左上角時如果 left 沒有跟著跑，看起來就是
// 「我在拉左邊，動的卻是右邊」；上限算錯的話，往外一拉視窗就縮成最小尺寸。
// 這兩個都是純算術，所以直接把 resizeBox 從 content.js 挖出來測。
//
//     node tools/test_resize.js
//
// 做法與 tools/test_cue_click.js 相同：從原始碼取出那一段來跑，不另外複製一份。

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

const { resizeBox } = new Function(`
  ${slice('function clamp(v, lo, hi)', '  function getVideo(')}
  ${slice('function resizeBox(', '  // 在視窗四角加上把手')}
  return { resizeBox };
`)();

// 一個擺在畫面中間的視窗：left 100、top 100、300x200，視埠 1000x800
const START = { left: 100, top: 100, width: 300, height: 200 };
const MIN = { w: 240, h: 160 };
const VIEW = { width: 1000, height: 800 };

function box(corner, dx, dy, start = START, min = MIN, view = VIEW) {
  return resizeBox(corner, start, dx, dy, min, view);
}

console.log('往外拉：四個角都要變大，而且動的是被拉的那一邊');
check('se 只改寬高', JSON.stringify(box('se', 50, 30))
  === JSON.stringify({ left: 100, top: 100, width: 350, height: 230 }), box('se', 50, 30));
check('nw 左上角跟著跑', JSON.stringify(box('nw', -50, -30))
  === JSON.stringify({ left: 50, top: 70, width: 350, height: 230 }), box('nw', -50, -30));
check('ne 只有 top 跟著跑', JSON.stringify(box('ne', 50, -30))
  === JSON.stringify({ left: 100, top: 70, width: 350, height: 230 }), box('ne', 50, -30));
check('sw 只有 left 跟著跑', JSON.stringify(box('sw', -50, 30))
  === JSON.stringify({ left: 50, top: 100, width: 350, height: 230 }), box('sw', -50, 30));

console.log('往內拉到底：停在最小尺寸，被抓住的那一邊不能反向跑掉');
const shrunk = box('nw', 500, 500);
check('nw 縮到最小尺寸', shrunk.width === 240 && shrunk.height === 160, shrunk);
check('nw 縮到最小時右下角不動',
  shrunk.left + shrunk.width === 400 && shrunk.top + shrunk.height === 300, shrunk);
const shrunkSe = box('se', -500, -500);
check('se 縮到最小時左上角不動',
  shrunkSe.left === 100 && shrunkSe.top === 100
  && shrunkSe.width === 240 && shrunkSe.height === 160, shrunkSe);

console.log('往外拉過頭：停在視埠邊界，不要把標題列拖出畫面');
const huge = box('se', 5000, 5000);
check('se 右下停在視埠邊界', huge.width === 900 && huge.height === 700, huge);
const hugeNw = box('nw', -5000, -5000);
check('nw 左上停在 0,0', hugeNw.left === 0 && hugeNw.top === 0
  && hugeNw.width === 400 && hugeNw.height === 300, hugeNw);

console.log('視窗已經有一半在畫面外：上限比下限還小的退化情況');
// 這是 Math.max 那一行在擋的：少了它 clamp(v, 240, 50) 會回傳 50，
// 也就是「往外拉一下，視窗反而縮成一條」
const off = box('nw', -10, -10, { left: -200, top: -150, width: 300, height: 200 });
check('不會縮到比最小尺寸還小', off.width >= MIN.w && off.height >= MIN.h, off);

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
