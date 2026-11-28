// 驗證「下載全文」的排版規則。
//
// 這支守的是一件不會報錯的事：檔案存出來了、但排版沒法讀 —— 整部片擠成一段、
// 一句一行的細牆、或是譯文少印了幾句卻看不出來。三種都只能用眼睛發現，而眼睛
// 不會每次發版都去看一遍。
//
//     node tools/test_transcript.js
//
// 做法與 tools/test_sentences.js 相同：直接從 content.js 原始碼取出那一段來跑，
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

const {
  transcriptParagraphs, transcriptText, transcriptPlainText, transcriptFilename,
  PARA_GAP_SEC, PARA_MAX_CHARS, PARA_MAX_SENTS,
} = new Function(`
  ${slice('function fmtTime(', 'function el(')}
  ${slice('const PARA_GAP_SEC', 'async function saveTextFile(')}
  return {
    transcriptParagraphs, transcriptText, transcriptPlainText, transcriptFilename,
    PARA_GAP_SEC, PARA_MAX_CHARS, PARA_MAX_SENTS,
  };
`)();

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra, null, 1) : '');
}

const META = {
  title: '範例影片',
  url: 'https://www.youtube.com/watch?v=abc123',
  track: 'English',
  date: '2026-11-01',
  version: '0.0.0',
};

// 首尾相接的句子（自動字幕的形態：停頓全部是 0）
function chain(texts, secEach = 3, gap = 0) {
  let t = 0;
  return texts.map((text) => {
    const cue = { start: t, end: t + secEach, text };
    t += secEach + gap;
    return cue;
  });
}

function sentences(n, word = 'word') {
  return Array.from({ length: n }, (_, i) => `${word} ${i + 1}.`);
}

console.log('段落切分');
{
  const cues = chain(['One.', 'Two.', 'Three.', 'Four.'], 3, 0);
  cues[1].end = cues[2].start - PARA_GAP_SEC - 0.4;   // 第 2 句之後有明顯停頓
  const paras = transcriptParagraphs(cues);
  check('停頓處換段', paras.length === 2 && paras[0].length === 2, paras);
}
{
  // ASR：停頓全部是 0，只靠停頓的話會擠成一段。句數上限是這裡唯一的依靠。
  const paras = transcriptParagraphs(chain(sentences(13)));
  check('沒有停頓可用時靠句數上限換段',
    paras.length === Math.ceil(13 / PARA_MAX_SENTS)
    && paras.every(p => p.length <= PARA_MAX_SENTS), paras.map(p => p.length));
}
{
  // 很長的句子：還沒到句數上限就該先被字元上限收掉
  const long = 'x'.repeat(PARA_MAX_CHARS - 1);
  const paras = transcriptParagraphs(chain([long, long, long]));
  check('超長句子靠字元上限換段',
    paras.length === 3 && paras.every(p => p.length === 1), paras);
}
{
  check('沒有字幕時回空陣列', transcriptParagraphs([]).length === 0);
  const one = transcriptParagraphs(chain(['Only one.']));
  check('只有一句時也成一段', one.length === 1 && one[0][0] === 0, one);
}

console.log('整篇排版');
{
  const cues = chain(['First.', 'Second.'], 3, 0);
  const text = transcriptText(cues, [null, null], META);
  const lines = text.split('\n');
  check('前三行是標題、網址、字幕軌資訊',
    lines[0] === META.title && lines[1] === META.url && lines[2].startsWith('字幕軌：English'),
    lines.slice(0, 3));
  check('標頭有句數與段數', /共 2 句 \/ 1 段/.test(lines[2]), lines[2]);
  check('沒有譯文時標頭不提譯文', !lines[2].includes('譯文'), lines[2]);
  check('標頭與本文之間空一行', lines[3] === '', lines.slice(3, 5));
  check('段首是時間戳', lines[4].startsWith('[0:00] '), lines[4]);
  check('同段的句子併成一行', lines[4] === '[0:00] First. Second.', lines[4]);
  check('結尾只有一個換行', text.endsWith('.\n') && !text.endsWith('\n\n'), text.slice(-6));
}
{
  // 不硬斷行：貼進 Word / 備忘錄要能自己重排，斷過的行永遠重排不回來
  const cues = chain(sentences(30, 'a rather long sentence here'));
  const body = transcriptText(cues, [], META).trimEnd().split('\n\n').slice(1);
  check('每段原文都是單一行（不硬斷行）',
    body.every(p => p.split('\n').length === 1), body.map(p => p.split('\n').length));
  check('段落之間空一行', body.length === transcriptParagraphs(cues).length,
    [body.length, transcriptParagraphs(cues).length]);
}

console.log('譯文');
{
  const cues = chain(['First.', 'Second.'], 3, 0);
  const text = transcriptText(cues, ['第一句。', '第二句。'], META);
  const lines = text.split('\n');
  check('譯文獨立一列、跟著段落走', lines[5] === '譯文：第一句。第二句。', lines[5]);
  check('中文句子之間不留空白', !/。 /.test(lines[5]), lines[5]);
  check('標頭報譯文句數', /譯文 2 句/.test(lines[2]), lines[2]);
}
{
  // 翻一半（中途按停止）：缺的那句要標出來。悄悄少印一句，使用者會以為
  // 原文就只有這樣 —— 這正是這支測試最重要的一條。
  const cues = chain(['First.', 'Second.'], 3, 0);
  const text = transcriptText(cues, ['第一句。', null], META);
  check('同段裡沒翻的句子標成（未翻譯）',
    text.includes('譯文：第一句。（未翻譯）'), text);
}
{
  // 整段都沒翻就不要印一列全是（未翻譯）的噪音
  const cues = chain(sentences(12), 3, 0);
  const trans = sentences(12).map((_, i) => (i < 6 ? `譯 ${i + 1}` : null));
  const text = transcriptText(cues, trans, META);
  const paras = text.split('\n\n').slice(1);
  check('完全沒譯文的段落不加譯文列',
    paras[0].includes('譯文：') && !paras[1].includes('譯文：'), paras);
  check('未翻譯標記只出現在半翻的段落', !text.includes('（未翻譯）'), text);
}

console.log('純文字稿');
{
  const cues = chain(sentences(13));
  const text = transcriptPlainText(cues);
  check('沒有時間戳', !/\[\d+:\d{2}\]/.test(text), text);
  check('沒有標頭（第一行就是原文）', text.startsWith('word 1. word 2.'), text.slice(0, 40));
  check('沒有網址與字幕軌資訊', !text.includes('http') && !text.includes('字幕軌'), text);
  const paras = text.trimEnd().split('\n\n');
  check('分段與帶時間版完全相同', paras.length === transcriptParagraphs(cues).length,
    [paras.length, transcriptParagraphs(cues).length]);
  check('每段一行（不硬斷行）', paras.every(p => !p.includes('\n')), paras);
  check('結尾只有一個換行', text.endsWith('.\n') && !text.endsWith('\n\n'), text.slice(-6));
  // 原文一字不差：純文字稿最常的用途是貼去別處，少一句就是錯的稿子
  check('原文一句不漏、順序不變',
    paras.join(' ') === cues.map(c => c.text).join(' '), paras);
  check('沒有字幕時是空稿而不是丟錯', transcriptPlainText([]) === '\n');
}

// 接線：downloadTranscript(plain) 若被直接交給 addEventListener，第一個參數會是
// click event（truthy），「下載全文」就悄悄變成純文字版 —— 不報錯、檔案也照樣存得出來
{
  const direct = /addEventListener\(\s*'click'\s*,\s*downloadTranscript\s*\)/.test(src);
  check('按鈕不直接把 downloadTranscript 當 listener（event 會被當成 plain）', !direct);
  check('兩顆按鈕各自明確傳入 plain',
    src.includes('downloadTranscript(false)') && src.includes('downloadTranscript(true)'));
}

console.log('檔名');
{
  check('路徑分隔與保留字元換成空白',
    transcriptFilename('a/b:c*d?e"f<g>h|i', 'vid') === 'a b c d e f g h i-字幕.txt',
    transcriptFilename('a/b:c*d?e"f<g>h|i', 'vid'));
  check('控制字元直接刪掉',
    transcriptFilename('ab\u0001cd', 'vid') === 'abcd-字幕.txt',
    transcriptFilename('ab\u0001cd', 'vid'));
  check('開頭的點拿掉（Unix 的隱藏檔）',
    transcriptFilename('...hidden', 'vid') === 'hidden-字幕.txt',
    transcriptFilename('...hidden', 'vid'));
  check('結尾的點與空白拿掉（Windows 會靜靜吃掉）',
    transcriptFilename('name.  ', 'vid') === 'name-字幕.txt',
    transcriptFilename('name.  ', 'vid'));
  check('連續空白收成一個',
    transcriptFilename('a   b', 'vid') === 'a b-字幕.txt', transcriptFilename('a   b', 'vid'));
  const long = transcriptFilename('x'.repeat(300), 'vid');
  check('過長的標題截短', long === `${'x'.repeat(80)}-字幕.txt`, long.length);
  check('標題只剩雜訊時退回影片 id',
    transcriptFilename('///', 'vid') === 'vid-字幕.txt', transcriptFilename('///', 'vid'));
  check('連影片 id 都沒有時仍是合法檔名',
    transcriptFilename('', '') === 'transcript-字幕.txt', transcriptFilename('', ''));
  check('純文字稿的檔名與帶時間版分得開',
    transcriptFilename('Talk', 'vid', '純文字') === 'Talk-純文字.txt'
    && transcriptFilename('Talk', 'vid') === 'Talk-字幕.txt',
    [transcriptFilename('Talk', 'vid', '純文字'), transcriptFilename('Talk', 'vid')]);
  check('中文標題原樣保留',
    transcriptFilename('英文精聽 第 3 課', 'vid') === '英文精聽 第 3 課-字幕.txt',
    transcriptFilename('英文精聽 第 3 課', 'vid'));
}

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
