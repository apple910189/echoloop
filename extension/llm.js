// EchoLoop 的 LLM 請求層：prompt、schema、錯誤處理，以及三條請求路徑。
//
// 這支同時被兩個環境載入：
//   擴充功能 —— background.js 的 importScripts（service worker）
//   iOS app  —— tools/build_userscript.py 內嵌進 dist/echoloop.user.js
//
// 所以它不碰 chrome.*、不碰 DOM，也**永遠不經手 API key**。key 由 createLlm(send)
// 傳進來的 send() 那一側補上：擴充功能是 service worker 的 fetch，iOS 是 Swift。
// 拆出來的原因是別無選擇 —— prompt 與 schema 只能有一份，兩邊各自維護一份的話，
// 改了其中一個而另一個沒改，症狀是「手機上的答案跟電腦不一樣」，沒有人會想到要
// 去比對兩個檔案。
//
// send(body) 的契約：
//   把 body 當成 JSON POST 到 Anthropic Messages API（帶上 key 與必要的 header），
//   回傳 { status, text, retryAfter? }。網路層失敗就 throw；throw 出來的 error
//   可以帶 .code（例如沒有金鑰時的 'nokey'），會原樣出現在回傳值裡。
(function (root) {
  'use strict';

  const API_URL = 'https://api.anthropic.com/v1/messages';
  const MODEL = 'claude-haiku-4-5';

  // ---------- AI 提問可以選的模型 ----------
  //
  // 詞義與翻譯是「整批、格式固定」的工作，用最便宜的 haiku 就夠；提問不一樣 ——
  // 使用者問的是「這句話在這部影片的語境下是什麼意思」，答得好不好差很多，
  // 所以這條路徑讓使用者自己挑。白名單擋掉亂傳的 model 字串（打錯會 404，
  // 而錯誤訊息看起來像金鑰問題，很難查）。
  //
  // effort 只有 Sonnet 5 / Opus 5 這一代支援，haiku-4-5 傳了會直接 400。
  // 兩者都預設開 adaptive thinking，配 effort low 是「想一下就好」的檔位 ——
  // 解釋一句台詞不需要深度推理，但完全不想又容易答得表面。
  const ASK_MODELS = {
    'claude-haiku-4-5': { effort: null },
    'claude-sonnet-5': { effort: 'low' },
    'claude-opus-5': { effort: 'low' },
  };

  const ASK_MAX_TOKENS = 4000;   // 含 thinking；用不到的額度不計費，抓寬一點免得答到一半被截

  const ASK_SYSTEM =
    '你是英語學習輔助工具，正在協助使用者看懂一部 YouTube 影片。' +
    '使用者會框選字幕裡的一段內容並提問。規則：\n' +
    '(1) 用台灣慣用的繁體中文回答。\n' +
    '(2) **一定要依照影片的背景與上下文回答**，不要給脫離語境的字典式解釋。' +
    '同一個字在不同影片可能完全不同意思，你手上有前後文，請用它。\n' +
    '(3) 簡短。預設 3 句話以內講完；使用者要求細節時才展開。\n' +
    '(4) 遇到俚語、雙關、文化梗、縮寫、專有名詞，直接說破它是什麼，' +
    '不要只翻字面。必要時補一句「這是 X 圈子裡在講 Y」這種背景。\n' +
    '(5) 不確定的地方就說不確定，不要編。自動字幕可能有辨識錯誤，' +
    '若所選內容看起來是聽錯寫錯的，可以指出來並猜測原句。\n' +
    '(6) 不要複述問題、不要加開場白、不要用「當然！」這類客套話。';

  // 兩條路徑共用的上限：詞義每個生字約 10 個 output tokens（一批 120 字），
  // 翻譯每句約 60（一批 25 句 → 4300）。抓寬一點以免長清單被截斷 ——
  // 截斷會讓 JSON 解析失敗，整批的錢就白花了。
  const MAX_TOKENS = 4500;

  const SYSTEM_PROMPT =
    '你是英語學習輔助工具。使用者會給你一份清單，每行是「索引 TAB 單字 TAB 該字出現的句子」。' +
    '針對每個單字，依照所附句子的語境給出最貼切的繁體中文詞義。規則：\n' +
    '(1) 大小寫是重要線索。出現在句中（非句首）的大寫字通常是專有名詞，這時不要給字典義。\n' +
    '    但也**不要只回一個籠統的類別**：「人名」「公司名」這種答案對學習者沒有幫助。\n' +
    '    請回「慣用中文譯名（若有）＋ 這是什麼」，10 個字以內。例如：\n' +
    '      Musk    → 馬斯克（人名）\n' +
    '      SpaceX  → SpaceX 航太公司\n' +
    '      Grok    → Grok 聊天機器人\n' +
    '      Insider → Insider 財經媒體\n' +
    '      Tesla   → 特斯拉（電動車廠）\n' +
    '    特別注意：專有名詞**不一定是人名**。公司、產品、AI 模型、節目、地名、品牌都很常見，\n' +
    '    請依語境判斷正確的類別，不要一律當成人名。\n' +
    '(2) 一般單字給簡短的中文詞義，盡量不超過 6 個字。\n' +
    '(3) 不要解釋、不要詞性標註、不要例句。\n' +
    '(4) 使用台灣慣用的繁體中文詞彙。\n' +
    '(5) 若該字在這個語境下明顯有多種可能意思，把 amb 設為 true，否則設為 false。';

  const GLOSS_SCHEMA = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer' },
            g: { type: 'string' },
            amb: { type: 'boolean' },
          },
          required: ['i', 'g', 'amb'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  };

  // ---------- 整句翻譯 ----------
  //
  // 與詞義查詢刻意分開：詞義是「開側欄就整批預跑」（每個字很便宜、而且整部片
  // 都會用到），翻譯是「使用者點某一句才問」—— 一部影片幾百句，全翻的錢沒必要
  // 在使用者開口之前就先付掉。翻過的句子存進單片快取，重看不必再付一次。

  const TRANS_SYSTEM =
    '你是英語學習輔助工具。使用者會給你數行英文字幕，每行是「索引 TAB 英文句子」。' +
    '請把每一句翻成自然的台灣繁體中文。規則：\n' +
    '(1) **收到幾行就回幾筆**，每一個索引都要出現，一個都不能跳過或合併。' +
    '就算某一句很短、重複、看起來沒意義或難以判讀，也要給它一筆譯文。\n' +
    '(2) 一句對一句，不要合併也不要拆開。**索引是不連號的亂數，請原封不動抄回來**，' +
    '不要自己重新編號、不要改成 0 1 2。某一行看起來只有半句（被切在片語中間）時，' +
    '就照那半句翻，不要把它跟下一行併起來。\n' +
    '(3) 口語就翻成口語，不要書面化；語氣詞、俚語照原意翻。\n' +
    '(4) 只回譯文，不要附原文、不要註解、不要拼音、不要解釋文法。\n' +
    '(5) 專有名詞用慣用中文譯名；沒有慣用譯名就保留原文。\n' +
    '(6) 自動字幕可能沒有標點或有辨識錯誤，依上下文合理判讀，不要逐字硬翻。';

  // 只送一句時用的精簡版。
  //
  // 上面那份有一半的字在講「不准合併、不准重新編號」—— 那是為了擋批次翻譯的整批
  // 錯位（見 README「模型把索引重新編號」），對只有一行的請求完全沒有作用：一句話
  // 沒有下一句可以併，索引也沒有重編的餘地。
  //
  // 但成本的分攤方式剛好相反：批次 25 句只付一次固定開銷，單句每點一次都要重付。
  // 實測那幾條規則值 300 tokens/次 —— 批次一整部影片只多花 $0.007，單句路徑卻是
  // 每句都付，佔了單句成本的三成。所以這裡把用不到的部分拿掉。
  //
  // 「依上下文合理判讀」那一條要成立，單句請求就得真的有上下文可看：批次一次收
  // 25 句連續對話，單句原本只收孤零零一行，那條規則等於空話。所以改成連前後各一句
  // 一起送、但只翻中間那一句 —— 多花約 45 tokens（固定開銷的 7%），換回批次本來就
  // 享有的語境。代名詞指誰、省略的主詞是什麼、半句話接的是什麼，靠的都是這個。
  // 標記不能用「>>」：YouTube 的自動字幕本身就用它標換人講話
  //（「>> I'm doing a lot of building」），撞在一起模型會分不清要翻哪一行。
  const TRANS_MARK = '【翻這行】';

  const TRANS_SYSTEM_ONE =
    '你是英語學習輔助工具。使用者會給你一小段連續的英文字幕，其中一行標了「' + TRANS_MARK + '」。' +
    '請只把那一行翻成自然的台灣繁體中文，回一筆，索引原封不動抄回來。規則：\n' +
    '(1) 沒有標記的行只是前後文，用來幫你判讀語境，**不要翻也不要回**。' +
    '原文裡的「>>」是字幕本身標換人講話用的，與這個標記無關。\n' +
    '(2) 口語就翻成口語，不要書面化；語氣詞、俚語照原意翻。\n' +
    '(3) 只回譯文，不要附原文、不要註解、不要拼音、不要解釋文法。\n' +
    '(4) 專有名詞用慣用中文譯名；沒有慣用譯名就保留原文。\n' +
    '(5) 自動字幕可能沒有標點或有辨識錯誤，依上下文合理判讀，不要逐字硬翻。\n' +
    '(6) 那一行可能只是半句話（被切在片語中間），就照這半句翻，不要自己補完後半 ——' +
    '後半在下一行，是下一句的事。';

  const TRANS_SCHEMA = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer' },
            t: { type: 'string' },
          },
          required: ['i', 't'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  };

  // ---------- 依語意分段（下載其他語言的字幕） ----------
  //
  // 模型只回「新段落從哪一行開始」的索引，**原文一個字都不經過模型**：讓它重寫
  // 整篇的話輸出跟輸入一樣長（貴五到十倍），而且它會順手改字 —— 字幕是別人翻好
  // 的稿子，改了使用者也看不出來。
  //
  // 人工中文字幕常常整支片沒有一個句號，用規則只能照停頓或長度切；這一步才是
  // 真的看意思。
  const PARA_SYSTEM =
    '你在幫一份影片字幕分段。使用者會給你連續的字幕片段，每行是「索引 TAB 片段」，' +
    '依時間順序排列。片段可能是任何語言，也可能完全沒有標點。' +
    '請依照語意決定段落：一段講一個完整的意思，換話題、換人說話、從舉例回到論點時換段。規則：\n' +
    '(1) 只回「新段落從這一行開始」的那些索引；第一行不用回。\n' +
    '(2) **索引原封不動抄回來**，不要重新編號、不要改成從 0 開始。\n' +
    '(3) 一段大約是朗讀 20 到 60 秒的量（中文約 80 到 250 字）。' +
    '不要一兩行就換段，也不要整份不分段。\n' +
    '(4) 不要改寫、不要翻譯，除了索引之外什麼都不要回。';

  const PARA_SCHEMA = {
    type: 'object',
    properties: {
      items: { type: 'array', items: { type: 'integer' } },
    },
    required: ['items'],
    additionalProperties: false,
  };

  // send() 由呼叫端提供，見檔頭的契約說明
  function createLlm(send) {
    async function callClaude({ system, schema, payload, messages, maxTokens, model, effort }) {
      const body = {
        model: model || MODEL,
        max_tokens: maxTokens || MAX_TOKENS,
        system,
        messages: messages || [{ role: 'user', content: payload }],
      };
      // 保證回傳可解析的 JSON —— 省掉格式壞掉時的重試成本
      if (schema) body.output_config = { format: { type: 'json_schema', schema } };
      if (effort) body.output_config = Object.assign({}, body.output_config, { effort });

      // send() 是唯一碰得到 API key 的地方，由各自的環境提供：
      //   擴充功能 → background.js 的 fetch（key 讀 data/dev-key.json）
      //   iOS app  → content.js 轉給 Swift（key 存 Keychain，永遠不進網頁環境）
      let res;
      try {
        res = await send(body);
      } catch (e) {
        return { ok: false, code: (e && e.code) || 'net', error: String(e && e.message || e) };
      }

      if (res.status < 200 || res.status >= 300) {
        const body = res.text || '';
        // 把真正的錯誤印出來。先前只回一句「API Key 無效」，把 API 自己的說明
        // （金鑰錯誤 / 額度不足 / 權限不足）全吞掉了，根本無法診斷。
        console.error(`[EchoLoop] Anthropic API ${res.status}:`, body.slice(0, 500));
        if (res.status === 401 || res.status === 403) {
          let detail = '';
          try { detail = JSON.parse(body)?.error?.message || ''; } catch (e) { /* 非 JSON */ }
          return { ok: false, code: 'auth', status: res.status, error: detail || body.slice(0, 300) };
        }
        if (res.status === 429) {
          return { ok: false, code: 'rate', status: res.status, retryAfter: res.retryAfter || 30 };
        }
        return { ok: false, code: 'net', status: res.status, error: body.slice(0, 300) };
      }

      let data = null;
      try { data = JSON.parse(res.text); } catch (e) { data = null; }
      if (!data) return { ok: false, code: 'net', error: 'bad json' };

      // 安全網：output_config.format 已保證是 JSON，但仍檢查 refusal 與空內容
      if (data.stop_reason === 'refusal') {
        return { ok: false, code: 'refusal' };
      }
      const text = (data.content || []).find(b => b.type === 'text')?.text;
      if (!text) return { ok: false, code: 'net', error: 'no text block' };

      // 沒有 schema 就是純文字路徑（提問），不必解析
      if (!schema) {
        return {
          ok: true,
          text,
          usage: data.usage || null,
          truncated: data.stop_reason === 'max_tokens',
        };
      }

      let items;
      try {
        items = JSON.parse(text).items;
      } catch (e) {
        return { ok: false, code: 'parse', error: String(e && e.message || e) };
      }
      if (!Array.isArray(items)) return { ok: false, code: 'parse', error: 'items not array' };

      return {
        ok: true,
        items,
        usage: data.usage || null,
        truncated: data.stop_reason === 'max_tokens',
      };
    }

    // entries: [{ i, word, ctx }] → items: [{ i, g, amb }]
    function requestGloss(entries) {
      return callClaude({
        system: SYSTEM_PROMPT,
        schema: GLOSS_SCHEMA,
        payload: entries.map(e => `${e.i}\t${e.word}\t${(e.ctx || '').slice(0, 200)}`).join('\n'),
      });
    }

    const clean = (s) => String(s || '').replace(/\s+/g, ' ').slice(0, 600);

    // items: [{ i, text }] → items: [{ i, t }]
    //
    // 單句時 item 還可以帶 before / after（前後各一句原文）：那兩行只當語境送出去，
    // 不標索引也不要求翻譯，模型靠它們判斷代名詞指誰、省略的主詞是什麼。
    function requestTranslate(items) {
      const one = items.length === 1;
      // 注意 clean() 會把 \t 一起壓成空白，所以只能用在句子本身，不能套在組好的行上
      const payload = one
        ? [
          items[0].before && clean(items[0].before),
          `${TRANS_MARK}\t${items[0].i}\t${clean(items[0].text)}`,
          items[0].after && clean(items[0].after),
        ].filter(Boolean).join('\n')
        : items.map(e => `${e.i}\t${clean(e.text)}`).join('\n');
      return callClaude({
        system: one ? TRANS_SYSTEM_ONE : TRANS_SYSTEM,
        schema: TRANS_SCHEMA,
        // 一句中文約 60 個 token；抓 160 留餘裕，免得整批被 max_tokens 截斷 ——
        // 截斷會讓 JSON 解析失敗，整批的錢就白花了
        maxTokens: Math.min(MAX_TOKENS, 300 + items.length * 160),
        payload,
      });
    }

    // items: [{ i, text }] → items: [i…]（新段落開始的索引）
    function requestParagraphs(items) {
      return callClaude({
        system: PARA_SYSTEM,
        schema: PARA_SCHEMA,
        // 回的只是索引：一段一個、每個幾個 token。600 行頂多四五十段
        maxTokens: 1500,
        payload: items.map(e => `${e.i}\t${clean(e.text)}`).join('\n'),
      });
    }

    // ---------- AI 提問 ----------
    //
    // 與詞義／翻譯的差別：這裡沒有 schema（回純文字）、要帶多輪對話、而且模型可選。
    // 影片背景（標題、所選片段、前後字幕）由 content.js 組好放進 system，
    // 每一輪都重送 —— API 是無狀態的，而這段背景是整場對話成立的前提。
    function requestAsk({ model, context, messages }) {
      const cfg = ASK_MODELS[model] || ASK_MODELS['claude-haiku-4-5'];
      return callClaude({
        model: ASK_MODELS[model] ? model : 'claude-haiku-4-5',
        effort: cfg.effort,
        maxTokens: ASK_MAX_TOKENS,
        system: context ? `${ASK_SYSTEM}\n\n---\n\n${context}` : ASK_SYSTEM,
        messages: messages.map(m => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.text || '').slice(0, 4000),
        })),
      });
    }

    return { requestGloss, requestTranslate, requestParagraphs, requestAsk };
  }

  root.EchoLoopLLM = { createLlm, API_URL, MODEL, ASK_MODELS, MAX_TOKENS, ASK_MAX_TOKENS };
})(typeof self !== 'undefined' ? self : globalThis);
