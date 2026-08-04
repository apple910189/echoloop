// 驗證「點字幕列的哪裡才跳播」。
//
// 這條規則是靠 copyOnCueClick 的回傳值決定的：回 true 代表這一下是衝著文字
// 來的，呼叫端就不跳播。壞掉的症狀是想複製一個字、影片卻被扯到別處去 ——
// 不會報錯，只會很煩。
//
//     node tools/test_cue_click.js
//
// 做法與 tools/test_sentences.js 相同：直接從 content.js 原始碼取出那一段來
// 跑，不另外複製一份（複製品會跟本體悄悄分岔）。wordSpanAt 牽涉惰性切詞和真
// 的排版，這裡用假的替它回答「這個座標上有沒有字」，只測判斷本身。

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
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra, null, 1) : '');
}

// 一列字幕：word 佔 x=100..200，其餘都是空白。譯文那一列在 y=50。
const row = { contains: () => true };
const cue = { start: 12, text: 'He walked away.' };

function fakeWordAt(x, y) {
  if (y !== 0) return null;
  if (x < 100 || x > 200) return null;
  return { textContent: 'walked', closest: () => null };
}

let copied = null;
let selectionText = '';
let transHit = false;

const env = new Function('deps', `
  const { document, window, copyText, wordSpanAt } = deps;
  ${slice('function nearWordSpan(', 'function updatePickUI(')}
  return { copyOnCueClick };
`)({
  document: {
    // nearWordSpan 用它左右各探 4px
    elementFromPoint: (x, y) => {
      const w = fakeWordAt(x, y);
      return w ? { closest: (sel) => (sel === '.el-w' ? w : null) } : null;
    },
  },
  window: {
    getSelection: () => ({
      isCollapsed: !selectionText,
      toString: () => selectionText,
    }),
  },
  copyText: (text, toast) => { copied = { text, toast }; },
  wordSpanAt: (r, e) => {
    const w = fakeWordAt(e.clientX, e.clientY);
    return w ? { textContent: w.textContent } : null;
  },
});

// 譯文那一列由 e.target.closest('.el-cue-trans') 認出來，跟座標無關
function click(x, y = 0) {
  copied = null;
  const target = {
    closest: (sel) => (sel === '.el-cue-trans' && transHit
      ? { textContent: '他走開了。' } : null),
  };
  const seeks = !env.copyOnCueClick({ clientX: x, clientY: y, target }, row, cue);
  return { seeks, copied };
}

console.log('壓在字上：只複製，不跳播');
let r = click(150);
check('複製那個字', r.copied && r.copied.text === 'walked', r.copied);
check('不跳播', !r.seeks);

console.log('壓在字縫上（左右 4px 內碰得到字）：也算點在句子上');
r = click(97);           // 字的左緣 100，探到 101 就碰到
check('複製整句', r.copied && r.copied.text === cue.text, r.copied);
check('不跳播', !r.seeks);
r = click(204);          // 字的右緣 200，探到 200 就碰到
check('右邊字縫也一樣', !r.seeks);

console.log('壓在空白處：複製整句，照舊跳播');
r = click(40);           // 秒數欄
check('複製整句', r.copied && r.copied.text === cue.text, r.copied);
check('跳播', r.seeks);
r = click(400);          // 句尾右邊的留白
check('句尾右邊的留白也跳播', r.seeks);
r = click(150, 30);      // 秒數下方（換行後那半列，同一個 x 但沒有字）
check('字的正下方沒有字就跳播', r.seeks);

console.log('譯文那一列：複製譯文，不跳播');
transHit = true;
r = click(400);
check('複製譯文', r.copied && r.copied.text === '他走開了。', r.copied);
check('不跳播', !r.seeks);
transHit = false;

console.log('自己反白了一段：不動剪貼簿，也不跳播');
selectionText = 'walked away';
r = click(150);
check('沒有複製任何東西', r.copied === null, r.copied);
check('不跳播', !r.seeks);
selectionText = '';

console.log(failed ? `\n✗ ${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
