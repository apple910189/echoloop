// 驗證 extension/llm.js —— 詞義／翻譯／提問共用的請求層。
//
// 這支檔案被兩個環境載入（擴充功能的 service worker、iOS app 的 userscript），
// 兩邊差別只在傳進去的 send()。所以「請求長什麼樣、錯誤怎麼對應」必須只有一份
// 行為，而那正是這裡測的東西：把 send() 換成假的，看它組出什麼、以及各種 HTTP
// 狀態碼被翻成哪個 code。
//
// 另外釘死一件安全性質：llm.js 拿到的 body 裡不能有任何金鑰欄位 —— key 只在
// send() 那一側補上。這件事壞掉不會報錯，只會讓金鑰跟著請求體流進日誌或快取。
//
//     node tools/test_llm.js

const fs = require('fs');
const vm = require('vm');

const src = fs.readFileSync(__dirname + '/../extension/llm.js', 'utf8');
const sandbox = { self: {}, console };
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'llm.js' });
const LLM = sandbox.self.EchoLoopLLM;

let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); return; }
  failed++;
  console.log(`  ✗ ${name}`, extra !== undefined ? JSON.stringify(extra) : '');
}

// 假的 send()：把收到的 body 留下來，回一個可設定的 HTTP 結果
function fake(result) {
  const seen = [];
  const send = async (body) => {
    seen.push(body);
    if (result instanceof Error) throw result;
    return result;
  };
  return { seen, llm: LLM.createLlm(send) };
}
const okJson = (obj, stop) => ({
  status: 200,
  text: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(obj) }],
                         usage: { input_tokens: 10, output_tokens: 5 },
                         stop_reason: stop || 'end_turn' }),
});
const okText = (t) => ({
  status: 200,
  text: JSON.stringify({ content: [{ type: 'text', text: t }],
                         usage: { input_tokens: 3, output_tokens: 4 },
                         stop_reason: 'end_turn' }),
});

(async () => {
  console.log('模組介面');
  check('匯出 createLlm', typeof LLM.createLlm === 'function');
  check('沒有把 API_URL 藏起來', LLM.API_URL === 'https://api.anthropic.com/v1/messages', LLM.API_URL);

  console.log('詞義：索引 TAB 單字 TAB 語境，一行一個');
  {
    const { seen, llm } = fake(okJson({ items: [{ i: 0, g: '背書', amb: false }] }));
    const res = await llm.requestGloss([{ i: 0, word: 'endorsed', ctx: 'he endorsed who lost' }]);
    check('回傳解析後的 items', res.ok && res.items[0].g === '背書', res);
    const b = seen[0];
    check('payload 是 TAB 分隔', b.messages[0].content === '0\tendorsed\the endorsed who lost', b.messages[0].content);
    check('帶 json_schema', b.output_config.format.type === 'json_schema');
    check('用便宜的 haiku', b.model === 'claude-haiku-4-5', b.model);
    check('body 裡沒有任何金鑰欄位',
      !JSON.stringify(b).match(/api[-_]?key|x-api-key|sk-ant/i), Object.keys(b));
  }

  console.log('翻譯：單句要帶前後文當語境，且只標一個索引');
  {
    const { seen, llm } = fake(okJson({ items: [{ i: 2, t: '他背書的候選人' }] }));
    await llm.requestTranslate([{ i: 2, text: 'candidates who he endorsed',
                                  before: 'Remember that?', after: 'They lost.' }]);
    const p = seen[0].messages[0].content;
    check('前後文各一行', p.split('\n').length === 3, p);
    check('只有中間那行標了索引', p.split('\n').filter(l => l.includes('\t2\t') || /^2\t/.test(l)).length === 1, p);
    check('前後文沒有索引', !/^\d+\t/.test(p.split('\n')[0]), p.split('\n')[0]);
  }
  {
    const { seen, llm } = fake(okJson({ items: [] }));
    await llm.requestTranslate([{ i: 0, text: 'a' }, { i: 1, text: 'b' }]);
    const p = seen[0].messages[0].content;
    check('整批就是一行一句', p === '0\ta\n1\tb', p);
    check('max_tokens 隨句數放大', seen[0].max_tokens === 300 + 2 * 160, seen[0].max_tokens);
  }

  console.log('依語意分段：只回索引，原文不經過模型');
  {
    const { seen, llm } = fake(okJson({ items: [602, 610] }));
    const res = await llm.requestParagraphs([
      { i: 600, text: '嗨 哈囉' }, { i: 601, text: '這片\t之前' }, { i: 602, text: '我們總覺得說' },
    ]);
    check('回傳的 items 就是索引陣列', res.ok && JSON.stringify(res.items) === '[602,610]', res);
    const b = seen[0];
    check('一行一個片段、索引照送（不從 0 重編）',
      b.messages[0].content === '600\t嗨 哈囉\n601\t這片 之前\n602\t我們總覺得說', b.messages[0].content);
    check('schema 是整數陣列',
      b.output_config.format.schema.properties.items.items.type === 'integer');
    check('用便宜的 haiku', b.model === 'claude-haiku-4-5', b.model);
    check('max_tokens 很小（只回索引）', b.max_tokens <= 2000, b.max_tokens);
  }

  console.log('提問：純文字、多輪、模型白名單');
  {
    const { seen, llm } = fake(okText('這裡的 endorse 是公開表態支持。'));
    const res = await llm.requestAsk({
      model: 'claude-sonnet-5', context: '影片標題：The Last Word',
      messages: [{ role: 'user', text: '這句什麼意思' }, { role: 'assistant', text: '…' }],
    });
    check('回純文字不解析', res.ok && res.text.startsWith('這裡的'), res);
    check('沒有 schema', seen[0].output_config === undefined || !seen[0].output_config.format,
      seen[0].output_config);
    check('sonnet 帶 effort low', seen[0].output_config && seen[0].output_config.effort === 'low',
      seen[0].output_config);
    check('context 併進 system', seen[0].system.includes('The Last Word'));
    check('兩輪都送出去', seen[0].messages.length === 2, seen[0].messages);
  }
  {
    const { seen, llm } = fake(okText('x'));
    await llm.requestAsk({ model: 'gpt-4o', context: '', messages: [{ role: 'user', text: 'a' }] });
    check('白名單外的模型退回 haiku', seen[0].model === 'claude-haiku-4-5', seen[0].model);
  }

  console.log('錯誤對應：使用者看到的訊息全靠這幾個 code 分辨');
  const cases = [
    ['401 → auth', { status: 401, text: '{"error":{"message":"invalid x-api-key"}}' }, 'auth'],
    ['403 → auth', { status: 403, text: '{}' }, 'auth'],
    ['500 → net', { status: 500, text: 'oops' }, 'net'],
    ['壞掉的 JSON → net', { status: 200, text: 'not json' }, 'net'],
  ];
  for (const [name, result, code] of cases) {
    const { llm } = fake(result);
    const res = await llm.requestGloss([{ i: 0, word: 'a', ctx: '' }]);
    check(name, !res.ok && res.code === code, res);
  }
  {
    const { llm } = fake({ status: 429, text: '{}', retryAfter: 12 });
    const res = await llm.requestGloss([{ i: 0, word: 'a', ctx: '' }]);
    check('429 → rate 並保留 retry-after', res.code === 'rate' && res.retryAfter === 12, res);
  }
  {
    const { llm } = fake({ status: 429, text: '{}' });
    const res = await llm.requestGloss([{ i: 0, word: 'a', ctx: '' }]);
    check('沒給 retry-after 就用預設 30', res.retryAfter === 30, res);
  }
  {
    const e = new Error('沒有 API 金鑰'); e.code = 'nokey';
    const { llm } = fake(e);
    const res = await llm.requestGloss([{ i: 0, word: 'a', ctx: '' }]);
    check('send() 丟出的 code 原樣帶出來', res.code === 'nokey', res);
  }
  {
    const { llm } = fake(new Error('offline'));
    const res = await llm.requestGloss([{ i: 0, word: 'a', ctx: '' }]);
    check('沒帶 code 的例外算 net', res.code === 'net', res);
  }
  {
    const { llm } = fake({ status: 200, text: JSON.stringify({ stop_reason: 'refusal', content: [] }) });
    const res = await llm.requestGloss([{ i: 0, word: 'a', ctx: '' }]);
    check('refusal 單獨一個 code', res.code === 'refusal', res);
  }
  {
    const { llm } = fake(okJson({ items: [{ i: 0, g: 'x' }] }, 'max_tokens'));
    const res = await llm.requestGloss([{ i: 0, word: 'a', ctx: '' }]);
    check('被截斷要說', res.ok && res.truncated === true, res);
  }

  console.log(failed ? `\n${failed} 項失敗` : '\n全部通過');
  process.exit(failed ? 1 : 0);
})();
