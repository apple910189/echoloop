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
  transcriptParagraphs, transcriptPlainText, transcriptFilename,
  otherTrackOrder, joinPhrases, paragraphUnits, semanticParagraphText, acceptBreaks, semanticCostLine, withTitle, englishTrackIndex,
  PARA_GAP_SEC, PARA_MAX_CHARS, PARA_MAX_SENTS, PARA_HARD_CHARS,
} = new Function(`
  ${slice('function fmtTime(', 'function el(')}
  ${slice('const ABBREV', '// 一段字幕中間就結束一句')}
  ${slice('const CJK_PUNCT', 'function joinCues(')}
  ${slice('const PARA_GAP_SEC', 'async function saveTextFile(')}
  return {
    transcriptParagraphs, transcriptPlainText, transcriptFilename,
    otherTrackOrder, joinPhrases, paragraphUnits, semanticParagraphText, acceptBreaks, semanticCostLine, withTitle, englishTrackIndex,
    PARA_GAP_SEC, PARA_MAX_CHARS, PARA_MAX_SENTS, PARA_HARD_CHARS,
  };
`)();

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra, null, 1) : '');
}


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

// 接線：下載函式若被直接交給 addEventListener，第一個參數會是 click event。
// 純文字那顆現在不收參數，但哪天加了參數就會悄悄壞掉 —— 不報錯、檔案也照樣存得出來
{
  check('純文字鈕包一層箭頭函式，不直接把下載函式當 listener',
    !/addEventListener\(\s*'click'\s*,\s*downloadPlainTranscript\s*\)/.test(src)
    && src.includes('() => downloadPlainTranscript()'));
  check('複製鈕也包一層箭頭函式',
    src.includes("copyBtn.addEventListener('click', () => copyPlainTranscript())"));
  // 複製的內容必須跟下載的 .txt 一樣 —— 兩邊都要走 transcriptPlainText(state.cues)
  const body = (name) => src.slice(src.indexOf(`async function ${name}(`),
    src.indexOf('\n  }\n', src.indexOf(`async function ${name}(`)));
  check('複製與下載用同一份內容（都帶標題）',
    body('copyPlainTranscript').includes('withTitle(videoTitle(), transcriptPlainText(got.cues))')
    && body('downloadPlainTranscript').includes('withTitle(videoTitle(), transcriptPlainText(got.cues))'));
  // 來源跟著字幕欄的下拉選單走：使用者換選單，兩顆鈕就換一條
  check('下載與複製的來源是字幕欄目前那一條',
    body('copyPlainTranscript').includes('currentTranscript()')
    && body('downloadPlainTranscript').includes('currentTranscript()')
    && src.includes('return state.cues.length ? { cues: state.cues, track: state.tracks[state.trackIndex] } : null;')
    && !src.includes('englishTranscript('));
  check('其他語言的檔案也是標題在第一行、花費第二行',
    body('downloadOtherTrack').includes('withTitle(videoTitle(), `${semanticCostLine(got.stats)}'));
  check('按鈕文字是「下載英文字幕 txt」與「複製英文字幕」',
    src.includes("'下載英文字幕 txt'") && src.includes("'複製英文字幕'") && !src.includes("'下載純文字'") && !src.includes("'複製純文字'"));
  check('「下載全文」整條拿掉了（按鈕、函式、帶時間戳的排版）',
    !src.includes('el-dl-text') && !src.includes('function transcriptText(')
    && !src.includes('downloadTranscript('));
}

console.log('字幕欄預設選哪一條英文');
{
  const T = (languageCode, kind, variant, name) => ({
    languageCode, kind, name: { simpleText: name || languageCode },
    baseUrl: `/api/timedtext?v=x&lang=${languageCode}${kind ? `&kind=${kind}` : ''}${variant ? `&name=${variant}` : ''}`,
    vssId: `${kind === 'asr' ? 'a' : ''}.${languageCode}${variant ? `.${variant}` : ''}`,
  });
  // 使用者實測的影片（W8PFsnt53S0）：自動、CC1、DTVCC1。CC1 是電視台的隱藏字幕，
  // 算「其他英文」，要排在自動產生的後面
  check('實例：自動產生勝過 English - CC1 / DTVCC1',
    englishTrackIndex([T('en', 'asr'), T('en', '', 'CC1'), T('en', '', 'DTVCC1')]) === 0);
  check('順序換過來也一樣',
    englishTrackIndex([T('en', '', 'CC1'), T('en', 'asr')]) === 1);
  check('沒命名的上傳英文勝過排在前面的自動英文',
    englishTrackIndex([T('en', 'asr'), T('zh-TW'), T('en')]) === 2);
  check('沒命名的上傳英文也勝過 CC1',
    englishTrackIndex([T('en', '', 'CC1'), T('en')]) === 1);
  check('en-GB 這類沒命名的也算上傳英文',
    englishTrackIndex([T('en', 'asr'), T('en-GB')]) === 1);
  check('網址上沒有 name 時看 vssId 的第三段',
    englishTrackIndex([{ languageCode: 'en', vssId: '.en.CC1' }, { languageCode: 'en', kind: 'asr', vssId: 'a.en' }]) === 1);
  check('只有 CC1 這類變體時還是選它（比沒英文好）',
    englishTrackIndex([T('zh-TW'), T('en', '', 'CC1')]) === 1);
  check('名稱寫 English 但語言碼不是 en 的，排在自動產生後面',
    englishTrackIndex([T('a.en', '', '', 'English - Fan'), T('en', 'asr')]) === 1);
  check('enm（中古英文）之類不算', englishTrackIndex([T('enm')]) === -1);
  check('沒有英文回 -1', englishTrackIndex([T('zh-TW'), T('ja')]) === -1 && englishTrackIndex([]) === -1);
  check('同一級照 YouTube 的順序', englishTrackIndex([T('en-US'), T('en')]) === 0);
}

// 自動英文與上傳英文都是 lang=en，攔截快取只比語言就會拿錯一條
{
  check('攔截快取與播放器擷取用「語言＋kind」比對，不只比語言',
    src.includes('capturedCache.key === trackKey(track)')
    && src.includes('pendingCapture.key === key')
    && !src.includes('capturedCache.lang') && !src.includes('pendingCapture.lang'));
  check('字幕欄預設軌用 englishTrackIndex', src.includes('let idx = englishTrackIndex(state.tracks);'));
  // 真實資料（W8PFsnt53S0）：三條都是 lang=en，只有 kind 與 name 分得開
  const keyFn = new Function('location', `
    ${src.slice(src.indexOf('  function timedtextKey('), src.indexOf('  function installNetworkHooks('))}
    return { timedtextKey, trackKey };`)({ origin: 'https://www.youtube.com' });
  const base = '/api/timedtext?v=W8PFsnt53S0&lang=en';
  const tracks = [
    { languageCode: 'en', kind: 'asr', baseUrl: `${base}&kind=asr` },
    { languageCode: 'en', baseUrl: `${base}&name=CC1` },
    { languageCode: 'en', baseUrl: `${base}&name=DTVCC1` },
  ];
  const keys = tracks.map(keyFn.trackKey);
  check('自動、CC1、DTVCC1 三條的 key 都不同', new Set(keys).size === 3, keys);
  const played = new URL(`${base}&name=CC1&fmt=json3&pot=xyz`, 'https://www.youtube.com').searchParams;
  check('播放器自己發的請求（多了 fmt、pot）對得回 CC1',
    keyFn.timedtextKey(played) === keys[1], [keyFn.timedtextKey(played), keys[1]]);
}

console.log('標題在第一行');
{
  check('標題、空一行、再接稿子', withTitle('My Talk', 'Hello.\n') === 'My Talk\n\nHello.\n',
    withTitle('My Talk', 'Hello.\n'));
  check('標題裡的換行與多餘空白收成一個空白',
    withTitle('  A\nB   C ', 'x\n').split('\n')[0] === 'A B C', withTitle('  A\nB   C ', 'x\n'));
  check('沒有標題就不多一行空白', withTitle('', 'x\n') === 'x\n' && withTitle(null, 'x\n') === 'x\n');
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

console.log('中文字幕');
{
  check('英文片段之間補空白',
    joinPhrases(['I went', 'home.']) === 'I went home.', joinPhrases(['I went', 'home.']));
  check('全形標點後面不留空白',
    joinPhrases(['我們今天，', '要談拖延。', '「這很難」']) === '我們今天，要談拖延。「這很難」',
    joinPhrases(['我們今天，', '要談拖延。', '「這很難」']));
  check('沒有標點的中文字幕行之間留空白（那是停頓的地方）',
    joinPhrases(['我大學的時候', '主修政治']) === '我大學的時候 主修政治',
    joinPhrases(['我大學的時候', '主修政治']));
  check('「…」不算中文標點，英文的 well… so 不會黏起來',
    joinPhrases(['well…', 'so']) === 'well… so', joinPhrases(['well…', 'so']));
  check('空片段略過', joinPhrases(['a', '', '  ', 'b']) === 'a b', joinPhrases(['a', '', '  ', 'b']));

  // 有標點的中文字幕：句號後換段的規則照樣適用，段內不會冒出「。 」
  const zh = chain([
    '大學的時候，我主修政治。',
    '大家都要寫一篇很長的論文。',
    '我本來打算一年慢慢寫。',
    '結果拖到最後兩天才動手。',
    '那篇論文寫得非常糟糕。',
    '教授卻說這是傑作。',
    '從那以後我開始研究拖延。',
  ]);
  const plain = transcriptPlainText(zh);
  check('中文段落裡句號後面沒有空白', !/[。，] /.test(plain), plain);
  check('剩下的只有一句時不換段（孤句規則對中文一樣有效）',
    plain.trim().split('\n\n').length === 1, plain);

  // 沒有標點的長句（人工中文字幕常見的樣子）：每句 60 個漢字，若照字元數量，
  // 420 字要七句才到；照講話長度，三句（約 540）就該換了
  const longZh = chain(Array.from({ length: 9 }, (_, i) =>
    `第${'一二三四五六七八九'[i]}句${'拖延的人腦袋裡住著一隻只想玩樂的猴子'.repeat(3)}`), 12, 0);
  const longParas = transcriptParagraphs(longZh);
  check('中文照講話長度換段，不會三倍長才換',
    longParas.length >= 3 && longParas.every(p => p.pieces.length <= 3),
    longParas.map(p => p.pieces.length));
}

console.log('依語意分段');
{
  // 人工中文字幕的真實樣子：沒有句號，字幕行之間用空白隔開
  const cues = chain(['嗨 ! 哈囉 這片 之前講了很多', '揚升啊 生命的現象啊', '>> 我們總覺得說 生命是連續的', 'Hello there.']);
  const units = paragraphUnits(cues);
  check('有漢字的句子照空白拆回字幕行',
    JSON.stringify(units.slice(0, 4).map(u => u.text)) === JSON.stringify(['嗨', '!', '哈囉', '這片']),
    units.map(u => u.text));
  check('換人說話（>>）記在拆出來的第一行',
    units.find(u => u.text === '我們總覺得說').turn === true
    && units.find(u => u.text === '生命是連續的').turn === false, units);
  check('沒有漢字的句子不拆', units[units.length - 1].text === 'Hello there.', units);

  const u = ['一', '二', '三', '四', '五'].map(text => ({ text }));
  check('照索引換段，段內接字',
    semanticParagraphText(u, [2, 4]) === '一 二\n\n三 四\n\n五\n', semanticParagraphText(u, [2, 4]));
  check('0、超出範圍、重複、亂序、非整數都濾掉',
    semanticParagraphText(u, [0, 4, 2, 2, 99, -1, 1.5]) === '一 二\n\n三 四\n\n五\n',
    semanticParagraphText(u, [0, 4, 2, 2, 99, -1, 1.5]));
  check('沒有換段點時整份一段', semanticParagraphText(u, []) === '一 二 三 四 五\n');
  check('原文一字不漏、順序不變',
    semanticParagraphText(units, [3, 7]).replace(/\s+/g, '') === units.map(x => x.text).join('').replace(/\s+/g, ''));
  check('沒有時間戳', !/\[\d+:\d{2}\]/.test(semanticParagraphText(units, [3])));

  check('範圍內的索引照收', JSON.stringify(acceptBreaks([610, 650], 600, 1200)) === '[610,650]');
  check('落在這一批之外（模型從 0 重新編號）整批不收',
    acceptBreaks([10, 50, 90], 600, 1200) === null);
  check('零星一兩個超出範圍就只丟那幾個',
    JSON.stringify(acceptBreaks([610, 620, 630, 640, 650, 2000], 600, 1200)) === '[610,620,630,640,650]');
  check('模型說整批都不換段也接受（回空陣列）', JSON.stringify(acceptBreaks([], 0, 600)) === '[]');
  check('非整數的回應略過', JSON.stringify(acceptBreaks(['3', 5, null], 0, 600)) === '[5]');
}

console.log('檔案開頭的花費');
{
  const ok = semanticCostLine({ model: 'claude-haiku-4-5', requests: 2, inTok: 13812, outTok: 96, usd: 0.014292 });
  check('成功：模型、請求次數、tokens、金額都在',
    ok === '（EchoLoop 依語意分段：claude-haiku-4-5，2 次請求，輸入 13,812／輸出 96 tokens，花費約 US$0.0143）', ok);
  const none = semanticCostLine({ model: 'claude-haiku-4-5', requests: 0, inTok: 0, outTok: 0, usd: 0, error: '已達今日查詢上限' });
  check('還沒送就失敗：講原因、講沒有花費',
    none.includes('未依語意分段：已達今日查詢上限') && none.includes('沒有花費'), none);
  const half = semanticCostLine({ model: 'claude-haiku-4-5', requests: 1, inTok: 7000, outTok: 40, usd: 0.0072, error: 'API 呼叫失敗' });
  check('送了一批才失敗：已經付掉的錢照樣報出來',
    half.includes('未依語意分段') && half.includes('已花掉 1 次請求') && half.includes('US$0.0072'), half);
  check('下載的檔案標題之後就是這一行',
    src.includes('const text = withTitle(videoTitle(), `${semanticCostLine(got.stats)}\\n\\n${body}`);'));
}

console.log('其他語言的選單順序');
{
  const tracks = [
    { languageCode: 'tr' }, { languageCode: 'zh-CN' }, { languageCode: 'en' },
    { languageCode: 'ja' }, { languageCode: 'zh-TW' }, { languageCode: 'en', kind: 'asr' },
    { languageCode: 'zh-Hant' },
  ];
  const order = otherTrackOrder(tracks, 2);
  check('目前那一軌不列', !order.includes(2), order);
  check('繁體中文最前、再來簡體、其餘照原順序',
    JSON.stringify(order) === JSON.stringify([4, 6, 1, 0, 3, 5]), order);
  check('沒有選中的軌（-1）時全部列出', otherTrackOrder(tracks, -1).length === tracks.length);
  check('只有一軌時選單是空的', otherTrackOrder([{ languageCode: 'en' }], 0).length === 0);
}

console.log('下載其他語言不會把 event 當成索引');
{
  check('選單的 change 讀的是 value，不是把函式直接交給 listener',
    !/addEventListener\(\s*'change'\s*,\s*downloadOtherTrack\s*\)/.test(src)
    && src.includes('downloadOtherTrack(Number(v))'));
  check('其他語言的檔名帶上字幕軌名稱',
    transcriptFilename('Talk', 'vid', '中文（台灣）字幕') === 'Talk-中文（台灣）字幕.txt',
    transcriptFilename('Talk', 'vid', '中文（台灣）字幕'));
}

console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
process.exit(failed ? 1 : 0);
