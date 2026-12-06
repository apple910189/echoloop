-- EchoLoop 雲端紀錄 schema
--
-- 套用方式：Supabase 專案 → SQL Editor → 貼上整份執行。
-- 這份檔案是冪等的（全部 if not exists / drop policy if exists），改完可以重跑。
--
-- 設計前提：
--
-- 1. 每一張表都自己帶 user_id，policy 一律是 `user_id = auth.uid()`。
--    ask_messages 其實可以只靠 session_id join 回 ask_sessions 判斷歸屬，
--    但那樣每一次讀寫都要多一個子查詢，而且 policy 寫錯的機會大得多 ——
--    這是整個設計唯一的單點失效，寧可用一欄冗餘換「每張表的規則長得一模一樣」。
--
-- 2. 每一筆 append-only 的資料都有 client_id（用戶端產生的 uuid）並設成唯一。
--    同步佇列會重試：如果寫入其實成功了、只是回應在路上掉了，重試就會插進第二筆。
--    對提問紀錄只是多一份重複，對 usage_events 卻是「花費被算成兩倍」。
--    所有寫入都走 on conflict do nothing，重試因此永遠安全。
--
-- 3. 時間戳一律由用戶端給。離線排隊的東西可能好幾小時後才送上來，
--    用 now() 會把它記成「送達時間」而不是「發生時間」。

create extension if not exists pgcrypto;
create extension if not exists pg_trgm;   -- 提問紀錄的全文搜尋，見檔案最後

-- ---------------------------------------------------------------- 提問紀錄
--
-- 一場對話 = 一個 session。使用者圈一段字幕就開一場（content.js 的 setAskContext），
-- 換影片或換選段就結束這一場、另開新的。

create table if not exists ask_sessions (
  id           uuid primary key,                    -- 用戶端產生，才能在送出前就引用
  user_id      uuid not null references auth.users(id) on delete cascade,
  video_id     text not null,
  lang         text,                                -- 字幕軌語言碼，可能沒有
  video_title  text,
  ctx_text     text,                                -- 圈選的那段字幕原文
  ctx_start    double precision,                    -- 秒
  ctx_end      double precision,
  model        text,                                -- 開場時選的模型，中途可換
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table if not exists ask_messages (
  client_id    uuid primary key,                    -- 見上方前提 2
  session_id   uuid not null references ask_sessions(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  role         text not null check (role in ('user', 'assistant')),
  text         text not null,
  is_error     boolean not null default false,
  -- 只有 assistant 那則帶 token 與花費；user 那則是 null。
  -- 每一輪都整包重送，所以 in_tok 會隨對話變長而增加 —— 那正是我們想看見的東西。
  model        text,
  in_tok       integer,
  out_tok      integer,
  cost_usd     numeric(12, 6),
  created_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------- 花費
--
-- 現在外掛只留一組總計（echoloop-gloss-usage），推不出「哪部影片花最多」。
-- 改成每次 API 呼叫一列，總計就是一句 sum()。
--
-- cost_usd 在寫入當下就換算好，不是事後從 token 數回推：多模型之後
-- token 數已經不足以還原花了多少錢（content.js 的 modelCostUsd 已經是這個做法）。

create table if not exists usage_events (
  client_id    uuid primary key,
  user_id      uuid not null references auth.users(id) on delete cascade,
  feature      text not null check (feature in ('gloss', 'trans', 'ask')),
  model        text not null,
  in_tok       integer not null default 0,
  out_tok      integer not null default 0,
  cost_usd     numeric(12, 6) not null default 0,
  video_id     text,                                -- 預跑詞庫之類沒有影片歸屬的就留 null
  created_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------- 詞義
--
-- 對應 background.js 的兩層快取：
--   全域層只收非多義字，跨影片共用
--   單片層含多義字，語境 = 這部影片
--
-- 本地是 { words: {w: g} } 一整包，這裡拆成單列：blob 在伺服器上會變成
-- read-modify-write 的競態，也沒辦法只同步新增的那幾個字。

create table if not exists gloss_global (
  user_id      uuid not null references auth.users(id) on delete cascade,
  word         text not null,
  gloss        text not null,
  v            integer not null default 0,          -- GLOSS_PROMPT_VERSION
  updated_at   timestamptz not null default now(),
  primary key (user_id, word)
);

create table if not exists gloss_video (
  user_id      uuid not null references auth.users(id) on delete cascade,
  video_id     text not null,
  lang         text not null default '',
  word         text not null,
  gloss        text not null,
  v            integer not null default 0,
  updated_at   timestamptz not null default now(),
  primary key (user_id, video_id, lang, word)
);

-- ---------------------------------------------------------------- 翻譯
--
-- sent_hash 是 content.js 的 sentHash()：句子內容的雜湊，不是索引。
-- 所以重新切句、換字幕軌之後舊譯文還找得回來 —— 那個性質在雲端一樣要保住。

create table if not exists translations (
  user_id      uuid not null references auth.users(id) on delete cascade,
  video_id     text not null,
  lang         text not null default '',
  sent_hash    text not null,
  text         text not null,
  created_at   timestamptz not null default now(),
  primary key (user_id, video_id, lang, sent_hash)
);

-- ---------------------------------------------------------------- 提問快取
--
-- req_hash 是 content.js 的 askCacheKey()：整包送出去的東西的雜湊（快取版本＋
-- 模型＋影片背景＋整串對話）。命中就代表「這個請求送出去過，答案在這裡」。
--
-- **為什麼不是重用 ask_messages。** 回答的文字確實在那裡了，這張表等於存第二份。
-- 但那兩者是不同的東西：ask_messages 是一場對話的逐則紀錄（有順序、有 token
-- 與花費、要能全文搜尋），這張是「付過錢的結果」的鍵值存放處。要靠 ask_messages
-- 當快取，得在上面加 req_hash 與索引，再 join 回 ask_sessions 才知道是哪部影片
-- —— 而 schema 的前提 1 正是「寧可冗餘也不要每次讀寫多一個子查詢」。
-- 一則回答約 1KB，重複的代價遠小於讓這條路徑跟 gloss/translations 長得不一樣。
--
-- model 這一欄不參與比對（它已經在 req_hash 裡）。留著是為了讓這一列自己說得出
-- 話：少了它就只是 hash → text，出事時沒人查得出這筆是哪個模型答的。

create table if not exists ask_answers (
  user_id      uuid not null references auth.users(id) on delete cascade,
  video_id     text not null,
  lang         text not null default '',
  req_hash     text not null,
  answer       text not null,
  model        text,
  created_at   timestamptz not null default now(),
  primary key (user_id, video_id, lang, req_hash)
);

-- ---------------------------------------------------------------- 選段循環

create table if not exists loops (
  user_id      uuid not null references auth.users(id) on delete cascade,
  video_id     text not null,
  client_id    text not null,                       -- content.js 產生的 loop.id
  start_s      double precision not null,
  end_s        double precision not null,
  text         text,
  created_at   timestamptz not null default now(),
  primary key (user_id, video_id, client_id)
);

-- ---------------------------------------------------------------- 設定
--
-- 整包 jsonb，不拆欄位：這是 UI 偏好，欄位增減比資料本身還頻繁，
-- 拆成欄位等於每加一個開關就要一次 migration。
-- 衝突用 updated_at 後寫贏 —— 設定沒有合併的語意，兩台機器不同就是要挑一個。

create table if not exists settings (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  data         jsonb not null default '{}'::jsonb,
  updated_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------- 索引
--
-- 只建查詢真的會走的路。主鍵本身就是 btree，(user_id, video_id, lang, …)
-- 這種前綴查詢直接吃主鍵索引，不用另外建。

create index if not exists ask_sessions_recent_idx
  on ask_sessions (user_id, created_at desc);
create index if not exists ask_sessions_video_idx
  on ask_sessions (user_id, video_id, created_at desc);
create index if not exists ask_messages_session_idx
  on ask_messages (session_id, created_at);
create index if not exists usage_events_recent_idx
  on usage_events (user_id, created_at desc);
create index if not exists usage_events_video_idx
  on usage_events (user_id, video_id, created_at desc);

-- dashboard 的主要功能是「回頭搜尋問過什麼」。用 trigram 而不是 tsvector：
-- to_tsvector 的任何內建設定都不斷中文詞，整句會變成一個 token，
-- 搜「片語」就找不到「這個片語的意思」。trigram 是純字元比對，中英文都能搜子字串。
create index if not exists ask_messages_text_trgm_idx
  on ask_messages using gin (text gin_trgm_ops);

-- ---------------------------------------------------------------- RLS
--
-- 這是整份 schema 最重要的一段。沒有 policy 的表在 RLS 開啟後是「誰都讀不到」，
-- 所以漏掉一張表的症狀是功能壞掉，不是資料外洩 —— 這個失敗方向是刻意的。
--
-- 全部限定 to authenticated：未登入的 anon role 下 auth.uid() 是 null，
-- `user_id = null` 永遠不成立，本來就進不來；寫明只是讓意圖看得見。

alter table ask_sessions  enable row level security;
alter table ask_messages  enable row level security;
alter table usage_events  enable row level security;
alter table gloss_global  enable row level security;
alter table gloss_video   enable row level security;
alter table translations  enable row level security;
alter table ask_answers   enable row level security;
alter table loops         enable row level security;
alter table settings      enable row level security;

do $$
declare t text;
begin
  foreach t in array array[
    'ask_sessions', 'ask_messages', 'usage_events', 'gloss_global',
    'gloss_video', 'translations', 'ask_answers', 'loops', 'settings'
  ] loop
    execute format('drop policy if exists own_rows on %I', t);
    execute format($f$
      create policy own_rows on %I
        for all
        to authenticated
        using (user_id = auth.uid())
        with check (user_id = auth.uid())
    $f$, t);
  end loop;
end $$;

-- ---------------------------------------------------------------- 刪除帳號
--
-- 用戶自己刪掉自己的帳號。anon key 沒有權限碰 auth.users（那是 Supabase 管的
-- schema），所以只能經由一個 security definer 的函式：它以擁有者（postgres）的
-- 權限執行，但**只刪 auth.uid() 那一列** —— 呼叫者能刪的永遠只有自己。
--
-- 每張表的 user_id 都是 `references auth.users on delete cascade`，所以刪掉這一列，
-- 九張表裡屬於他的資料會在同一個交易裡一起消失。不必（也不該）在這裡逐表刪：
-- 新加一張表時漏改這裡，就會留下孤兒資料，而 cascade 不會漏。
--
-- search_path 寫死成空字串、所有名稱寫全名：security definer 函式若沿用呼叫者的
-- search_path，呼叫者可以先建一個同名的物件讓它誤用 —— 這是 Postgres 文件明講的坑。
--
-- 未登入（anon）時 auth.uid() 是 null，`where id = null` 永遠不成立，什麼都不刪；
-- 而且下面只授權給 authenticated。回傳刪掉的列數，0 就代表沒有這個人。

create or replace function public.delete_my_account()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  n integer;
begin
  if auth.uid() is null then
    return 0;
  end if;
  delete from auth.users where id = auth.uid();
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
