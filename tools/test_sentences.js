// 驗證 content.js 把 timedtext 的時間片段併成「整句」的規則。
//
// YouTube 給的是「一行字幕顯示多久」（約 1–3 秒），與句子邊界無關；精聽時要
// 循環的是一句話。這支測試守著切句規則 —— 它壞掉的症狀是字幕看起來莫名其妙
// 被切碎，或整段黏成一大塊，兩者都不會報錯。
//
//     node tools/test_sentences.js
//
// 做法與 tools/test_parity.js 相同：直接從 content.js 原始碼取出那一段來跑，
// 不另外複製一份（複製品會跟本體悄悄分岔）。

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

const { parseJson3, mergeIntoSentences, isSentenceEnd, SENT_MAX_SEC, SENT_MAX_CHARS } =
  new Function(`
    ${slice('function clamp(', 'function getVideo()')}
    ${slice('function parseJson3(', 'function getVideoId()')}
    return { parseJson3, mergeIntoSentences, isSentenceEnd, SENT_MAX_SEC, SENT_MAX_CHARS };
  `)();

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra, null, 1) : '');
}

// 連續、無間隔的字幕片段（YouTube 最常見的形態）
function chain(texts, secEach = 2, gap = 0) {
  let t = 0;
  return texts.map((text) => {
    const cue = { start: t, end: t + secEach, text };
    t += secEach + gap;
    return cue;
  });
}

console.log('句尾判定');
check('一般句點結尾', isSentenceEnd('He walked away.'));
check('問號、驚嘆號', isSentenceEnd('Really?') && isSentenceEnd('Stop!'));
check('句尾標點後接引號', isSentenceEnd('"I am done."'));
check('沒有標點不算結束', !isSentenceEnd('and then he'));
check('逗號不算結束', !isSentenceEnd('and then he said,'));
check('縮寫 Mr. 不算結束', !isSentenceEnd('This is Mr.'));
check('帶點縮寫 U.S. 不算結束', !isSentenceEnd('back in the U.S.'));
check('單字母縮寫不算結束', !isSentenceEnd('J. R. R.'));
check('數字後的句點算結束', isSentenceEnd('It happened in 1985.'));

console.log('人工字幕：一句話被拆成好幾行 → 併回一句');
let out = mergeIntoSentences(chain([
  'I went to the store',
  'and bought some milk.',
  'Then I came home',
  'and fell asleep.',
]));
check('併成兩句', out.length === 2, out.map(c => c.text));
check('第一句完整', out[0].text === 'I went to the store and bought some milk.', out[0]);
check('起訖時間取頭尾', out[0].start === 0 && out[0].end === 4, out[0]);
check('第二句接在後面', out[1].start === 4 && out[1].end === 8, out[1]);

console.log('縮寫不製造假句尾');
out = mergeIntoSentences(chain(['I met Mr.', 'Smith yesterday.']));
check('Mr. 與後半併成一句', out.length === 1 && out[0].text === 'I met Mr. Smith yesterday.', out);

console.log('停頓：沒有標點時的主要線索');
out = mergeIntoSentences([
  { start: 0, end: 2, text: 'so i went there' },
  { start: 2, end: 4, text: 'and looked around' },
  { start: 6, end: 8, text: 'then everything changed' },   // 前面空了 2 秒
]);
check('停頓處切開', out.length === 2, out.map(c => c.text));
check('停頓前併在一起', out[0].text === 'so i went there and looked around', out[0]);

console.log('自動字幕：整支影片沒有標點');
const asr = [];
for (let i = 0; i < 40; i++) {
  // 每 5 段之間留一個 0.4 秒的換氣停頓（不到切段門檻，但要成為切分點）
  const gap = i % 5 === 4 ? 0.4 : 0;
  const prev = asr[asr.length - 1];
  const start = prev ? prev.end + (prev.gap || 0) : 0;
  asr.push({ start, end: start + 1.6, text: `word${i} some more words here`, gap });
}
out = mergeIntoSentences(asr.map(({ start, end, text }) => ({ start, end, text })));
check('沒被留成一大塊', out.length > 1, out.length);
for (const c of out) {
  if (c.end - c.start > SENT_MAX_SEC + 0.001 || c.text.length > SENT_MAX_CHARS) {
    check('每句都在長度上限內', false, c);
    break;
  }
}
if (out.every(c => c.end - c.start <= SENT_MAX_SEC + 0.001 && c.text.length <= SENT_MAX_CHARS)) {
  check('每句都在長度上限內', true);
}
// 每 5 段一個換氣停頓 → 每句都應該起於 word(5n)、止於 word(5n+4)
check('切在換氣停頓處', out.every((c) => {
  const first = Number(c.text.match(/^word(\d+)/)[1]);
  const last = Number(c.text.match(/word(\d+)[^0-9]*$/)[1]);
  return first % 5 === 0 && last % 5 === 4;
}), out.map(c => c.text.slice(0, 40)));

console.log('一句結束在字幕段落中間 → 段落本身要被切開');
out = mergeIntoSentences([
  { start: 0, end: 4, text: 'and then he left the room. Nobody said' },
  { start: 4, end: 8, text: 'anything for a while.' },
]);
check('切成兩句', out.length === 2, out);
check('前半是完整的一句', out[0].text === 'and then he left the room.', out[0]);
check('後半接上下一段', out[1].text === 'Nobody said anything for a while.', out[1]);
check('內插的邊界落在段落內', out[0].end > 0 && out[0].end < 4 && out[1].start < out[0].end, out);
check('尾段時間不變', out[1].end === 8, out[1]);

console.log('不變式：不管怎麼切，字都不能掉');
const messy = [
  { start: 0, end: 3, text: 'Well. I mean it. Really' },
  { start: 3, end: 5, text: 'I do.' },
  { start: 7, end: 12, text: 'so anyway that was the day everything changed for good' },
  { start: 12, end: 13.5, text: 'you know?' },
];
out = mergeIntoSentences(messy);
check('文字沒有遺漏也沒有重複',
  out.map(c => c.text).join(' ').replace(/\s+/g, ' ') === messy.map(c => c.text).join(' ').replace(/\s+/g, ' '),
  out.map(c => c.text));
check('起點遞增、每句 end > start',
  out.every((c, i) => c.end > c.start && (i === 0 || c.start >= out[i - 1].start)), out);

console.log('邊界情況');
check('空清單', mergeIntoSentences([]).length === 0);
check('單一片段原樣回傳', mergeIntoSentences([{ start: 0, end: 1, text: 'hi' }]).length === 1);

console.log('parseJson3 走完整條流程');
const cues = parseJson3({
  events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'I went to the store' }] },
    { tStartMs: 2000, dDurationMs: 2000, segs: [{ utf8: ' and bought milk.' }] },
    { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: '\n' }] },              // 空白事件
    { tStartMs: 4000, dDurationMs: 2000, aAppend: 1, segs: [{ utf8: 'dup' }] }, // 滾動重複段
    { tStartMs: 4000, dDurationMs: 3000, segs: [{ utf8: 'Then I left.' }] },
  ],
});
check('略過空白與滾動重複段，併成兩句', cues.length === 2, cues);
check('句子文字正確', cues[0].text === 'I went to the store and bought milk.' &&
  cues[1].text === 'Then I left.', cues);

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
