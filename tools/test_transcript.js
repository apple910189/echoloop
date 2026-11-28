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
  PARA_GAP_SEC, PARA_MAX_CHARS, PARA_MAX_SENTS, PARA_HARD_CHARS,
} = new Function(`
  ${slice('function fmtTime(', 'function el(')}
  ${slice('const ABBREV', '// 一段字幕中間就結束一句')}
  ${slice('const PARA_GAP_SEC', 'async function saveTextFile(')}
  return {
    transcriptParagraphs, transcriptText, transcriptPlainText, transcriptFilename,
    PARA_GAP_SEC, PARA_MAX_CHARS, PARA_MAX_SENTS, PARA_HARD_CHARS,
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

// 一句約 50 字，接近口語一句的長度。太短的假句子（「word 1.」）會讓「換人前不留
// 孤句」那條把整份字幕併成一段，測到的就不是真實情況
function sentences(n, word = 'word') {
  return Array.from({ length: n }, (_, i) => `${word} ${i + 1} is about as long as a spoken sentence.`);
}

console.log('段落切分');
const sizes = (paras) => paras.map(p => p.pieces.length);
const texts = (paras) => paras.map(p => p.pieces.map(x => x.text).join(' '));
{
  const cues = chain(['One.', 'Two.', 'Three.', 'Four.'], 3, 0);
  cues[1].end = cues[2].start - PARA_GAP_SEC - 0.4;   // 第 2 句之後有明顯停頓
  const paras = transcriptParagraphs(cues);
  check('停頓處換段', paras.length === 2 && paras[0].pieces.length === 2, sizes(paras));
}
{
  // ASR：停頓全部是 0，只靠停頓的話會擠成一段。句數上限是這裡唯一的依靠。
  const paras = transcriptParagraphs(chain(sentences(13)));
  check('沒有停頓可用時靠句數上限換段',
    // 13 句：6 句一段，最後剩 1 句不夠一段，併進前一段 → [6, 7]
    JSON.stringify(sizes(paras)) === JSON.stringify([PARA_MAX_SENTS, 13 - PARA_MAX_SENTS]),
    sizes(paras));
}
{
  check('沒有字幕時回空陣列', transcriptParagraphs([]).length === 0);
  const one = transcriptParagraphs(chain(['Only one.']));
  check('只有一句時也成一段', one.length === 1 && one[0].cues[0] === 0, one);
}

console.log('只在句尾換段');
{
  // 這正是使用者回報的那一種：自動字幕的「句子」是超過 12 秒就硬切的片段，
  // 第 6 個片段結束在半句上。舊規則在這裡直接切，留下「…belief systems ↵↵ and let go…」
  const cues = chain([...sentences(5), 'number five examine your belief systems',
    'and let go of the fear-based ones.', ...sentences(5, 'tail')]);
  const paras = transcriptParagraphs(cues);
  check('句數到了、但片段停在半句時不換段',
    texts(paras)[0].endsWith('and let go of the fear-based ones.'), texts(paras));
  check('等到句尾就換', paras[1] && paras[1].pieces[0].text.startsWith('tail 1 '), texts(paras));
}
{
  // 停頓也一樣：句子中間的換氣不是段落
  const cues = chain(['We went', 'all the way home.', 'Then slept.'], 3, 0);
  cues[0].end = cues[1].start - PARA_GAP_SEC - 0.4;
  const paras = transcriptParagraphs(cues);
  check('句子中間的長停頓不換段', paras.length === 1, texts(paras));
}
{
  // 等不到句尾也不能一直長下去
  const frag = 'and so on and so forth with no end in sight';
  const cues = chain([...sentences(3), ...Array(40).fill(frag)]);
  const paras = transcriptParagraphs(cues);
  const longest = Math.max(...texts(paras).map(t => t.length));
  check('一直等不到句尾時有硬上限', longest < PARA_HARD_CHARS + frag.length + 2, longest);
}
{
  // 完全沒標點的舊式自動字幕：句尾規則會讓每段都長到硬上限，這種字幕要退回舊做法
  const cues = chain(Array.from({ length: 13 }, (_, i) => `words without any punctuation ${i}`));
  const paras = transcriptParagraphs(cues);
  check('沒有標點的字幕照句數換段',
    JSON.stringify(sizes(paras)) === JSON.stringify([PARA_MAX_SENTS, 13 - PARA_MAX_SENTS]),
    sizes(paras));
}
{
  // 超長句子：沒標點時每個片段結尾都能換段，字元上限照樣有效
  const long = 'x'.repeat(PARA_MAX_CHARS - 1);
  const paras = transcriptParagraphs(chain([long, long, long]));
  check('超長片段靠字元上限換段',
    paras.length === 3 && paras.every(p => p.pieces.length === 1), sizes(paras));
}

{
  // 換人之前只剩一句：不要讓它自己成一段
  const cues = chain([...sentences(6), 'No one is operating alone. >> Has there ever been a message?']);
  const paras = transcriptParagraphs(cues);
  check('換人前不留孤句', paras.length === 2
    && texts(paras)[0].endsWith('No one is operating alone.'), texts(paras));
}
{
  // 字幕最後剩一句也一樣
  const paras = transcriptParagraphs(chain(sentences(7)));
  check('結尾不留孤句', paras.length === 1, sizes(paras));
}
{
  // 剩下的夠長就照樣換：孤句規則不能變成「永遠不換段」
  const long = 'This sentence is long enough to stand on its own as a paragraph, clearly.';
  const paras = transcriptParagraphs(chain([...sentences(6), long, long, long]));
  check('剩下的夠長時照樣換段', paras.length === 2, sizes(paras));
}

console.log('換人說話（>>）');
{
  const cues = chain([
    'It is all about timing. >> Now, is there a civilization',
    'that will make contact first? >> First of all, I think the hybrids.',
  ]);
  const paras = transcriptParagraphs(cues);
  check('句子中間的 >> 也會換段（一人一段）', paras.length === 3, texts(paras));
  check('段落裡不留 >> 符號', !texts(paras).some(t => t.includes('>>')), texts(paras));
  check('問句跨過句子邊界仍是同一段',
    texts(paras)[1] === 'Now, is there a civilization that will make contact first?', texts(paras));
}
{
  // >> 在句尾、後面沒字：換人的旗標要帶到下一句
  const cues = chain(['That is the answer. >>', 'So what comes next?']);
  const paras = transcriptParagraphs(cues);
  check('句尾的 >> 讓下一句開新段', paras.length === 2, texts(paras));
}
{
  // 附和：中間那句 Yeah. 不開新段，後面的 >> 是原本的人接著講，也不開
  const cues = chain(['Maybe this is all demonic. >> Yeah. >> I really resent that idea.']);
  const paras = transcriptParagraphs(cues);
  check('夾在兩個 >> 之間的短附和不換段', paras.length === 1, texts(paras));
  check('附和放進括號', transcriptPlainText(cues)
    === 'Maybe this is all demonic. (Yeah.) I really resent that idea.\n', transcriptPlainText(cues));
}
{
  // 短的回答不是附和：後面沒有緊接著另一個 >>，代表這個人會繼續講下去
  const cues = chain(['Has anything changed? >> Not as far as I know.', 'Again, the timing varies.']);
  const paras = transcriptParagraphs(cues);
  check('短回答後面沒接 >> 時仍是新的一段', paras.length === 2
    && texts(paras)[1] === 'Not as far as I know. Again, the timing varies.', texts(paras));
}
{
  // 超過字數門檻就不算附和，即使後面緊接著 >>
  const cues = chain(['Russia is ahead. >> So like China or Russia? >> Yeah, both.']);
  const paras = transcriptParagraphs(cues);
  check('四個字以上的插話自成一段', paras.length === 3, texts(paras));
}
{
  // 換段點落在句子中間時，段首時間依字元位置內插 —— 不能沿用整句的開頭
  const cues = [{ start: 10, end: 20, text: 'aaaaaaaaaaaaaaaaaaa. >> bbbbbbbbbbbbbbbbbb.' }];
  const paras = transcriptParagraphs(cues);
  check('換人那段的時間戳落在句子中間', paras.length === 2
    && paras[1].start > 14 && paras[1].start < 16, paras.map(p => p.start));
}

console.log('音效標記');
{
  const cues = chain(['We are going to get [music] full disclosure.', '[Music]', 'Then [laughter] contact.']);
  const text = transcriptPlainText(cues);
  check('拿掉 [music]、[laughter]', !/\[/.test(text), text);
  check('拿掉之後不留兩個空白', !/ {2}/.test(text), text);
  // 只剩 [Music] 的那 3 秒沒有人說話，算停頓 —— 在那裡換段是對的
  check('只剩標記的句子整句不見（那段音樂算停頓）',
    text === 'We are going to get full disclosure.\n\nThen contact.\n', text);
  const keep = transcriptPlainText(chain(['He said [ __ ] loudly.']));
  check('[ __ ] 這類遮罩不是標記，保留', keep.includes('[ __ ]'), keep);
}
{
  // 「>> [music] >>」：中間只有標記，換人的旗標照樣帶到下一段
  const cues = chain(['Not in human hands. >> [music] >> Now, is there a specific one?']);
  const paras = transcriptParagraphs(cues);
  check('>> [music] >> 仍然換段', paras.length === 2
    && texts(paras)[1] === 'Now, is there a specific one?', texts(paras));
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
  check('沒有標頭（第一行就是原文）', text.startsWith(sentences(1)[0]), text.slice(0, 60));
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
