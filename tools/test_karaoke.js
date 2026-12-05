// 驗證逐字高亮（卡拉 OK）的時間計算：json3 → 逐字時間 → 對回整句裡的每個字。
//
// 壞掉的症狀不會報錯，只會是高亮「提早／落後半句」或卡在某個字不動，
// 而且只有邊看影片邊盯著字幕才看得出來。
//
//     node tools/test_karaoke.js
//
// 與 test_sentences.js 相同：直接從 content.js 取那幾段來跑，不另外複製一份。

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

const state = { cues: [] };
const { parseTimedtext, karaokeTimes } = new Function('state', `
    ${slice('function clamp(', 'function getVideo()')}
    ${slice('function parseJson3(', 'function getVideoId()')}
    ${slice('const WORD_RE', '\n', )}
    ${slice('function normalizeWord(', '// 保守的原形還原')}
    ${slice('const KARA_SLACK', 'const kara =')}
    return { parseTimedtext, karaokeTimes };
  `)(state);

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}
const near = (a, b) => Math.abs(a - b) < 1e-6;

// 模擬 tokenizeRow 切出來的 span（只用到 dataset.w / dataset.p）
const WORD_RE = /[A-Za-zÀ-ÖØ-öø-ÿ]+(?:['’‑-][A-Za-zÀ-ÖØ-öø-ÿ]+)*/g;
function spansOf(text) {
  return Array.from(text.matchAll(WORD_RE), m => ({
    dataset: { w: m[0].toLowerCase().replace(/’/g, "'"), p: String(m.index) },
  }));
}

console.log('自動字幕（每個字帶 tOffsetMs）');
// 實際 ASR json3 的形狀：第一段沒有 tOffsetMs，後面每段一個字、前面帶空白；
// 中間夾著 aAppend 的換行事件
const asr = {
  events: [
    { tStartMs: 10000, dDurationMs: 4000, segs: [
      { utf8: 'we' }, { utf8: ' saw', tOffsetMs: 300 }, { utf8: ' a', tOffsetMs: 520 },
      { utf8: ' lot', tOffsetMs: 600 }, { utf8: ' of', tOffsetMs: 900 }, { utf8: ' that', tOffsetMs: 1000 },
    ] },
    { tStartMs: 11500, dDurationMs: 10, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 11500, dDurationMs: 3000, segs: [
      { utf8: 'through' }, { utf8: ' 2026', tOffsetMs: 400 }, { utf8: ' um', tOffsetMs: 1200 },
    ] },
  ],
};
state.cues = parseTimedtext(asr);
const w = state.cues.words;
check('逐字時間 = tStartMs + tOffsetMs',
  w.length === 8 && near(w[0].t, 10) && near(w[1].t, 10.3) && near(w[5].t, 11) && near(w[6].t, 11.5),
  w);
check('數字不算字（tokenizeRow 也不會切出 span）', !w.some(x => /\d/.test(x.w)));

const cue = state.cues[0];
const sp = spansOf(cue.text);
const times = karaokeTimes(cue, sp);
check('句子裡每個字都對到真的時間',
  times.length === 8 && near(times[1], 10.3) && near(times[3], 10.6) && near(times[7], 12.7), { text: cue.text, times });

console.log('對不上的字');
// 字幕軌被換過、或 ASR 跟顯示的字差一個：該字退回內插，後面的字要接得回去
const cue2 = { start: 10, end: 12, text: 'we saw the lot of that' };
const t2 = karaokeTimes(cue2, spansOf(cue2.text));
check('多出來的字用內插、且不早於前一個字', t2[2] >= t2[1] && t2[2] <= 12, t2);
check('後面的字重新對上', near(t2[3], 10.6) && near(t2[5], 11), t2);

const t3 = karaokeTimes(cue2, spansOf('zebra yak walrus'));
check('完全對不上：整句內插、遞增', t3.length === 3 && t3[0] === 10 && t3[1] < t3[2] && t3[2] < 12, t3);

console.log('人工字幕（一行一段，沒有逐字時間）');
const manual = {
  events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Hello there.' }] },
    { tStartMs: 1500, dDurationMs: 2000, segs: [{ utf8: 'How are you?' }] },
  ],
};
state.cues = parseTimedtext(manual);
const mw = state.cues.words;
check('行內依字元位置內插、結尾收斂到下一行開始',
  near(mw[0].t, 0) && near(mw[1].t, 1.5 * 6 / 12) && near(mw[2].t, 1.5), mw);

console.log('沒有 words 的舊快取');
state.cues = [{ start: 5, end: 7, text: 'one two' }];
const t4 = karaokeTimes(state.cues[0], spansOf('one two'));
check('退回整句內插', t4[0] === 5 && near(t4[1], 5 + 2 * 4 / 7), t4);

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
