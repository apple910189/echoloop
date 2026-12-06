#!/usr/bin/env python3
"""驗 supabase/schema.sql 的資料隔離。

    python3 tools/test_rls.py

RLS 寫錯是整個雲端設計唯一的單點失效：policy 漏一張表、`with check` 忘了寫，
症狀不是報錯，是別人的紀錄靜靜地跑進你的畫面。所以這裡不看 policy 長得對不對，
而是真的建兩個使用者、真的互相讀寫，斷言擋得下來。

跑在本機開的臨時 Postgres 上，不碰真的 Supabase 專案：

  - 不需要網路、不需要帳號、不會弄髒正式資料
  - schema.sql 改壞時當場就知道，不用等貼上去才發現
  - 代價是得自己補 Supabase 的環境（auth.users / auth.uid() / authenticated role），
    見下方 AUTH_STUB —— 那幾行是照 Supabase 的實際行為寫的

需要 PATH 上有 initdb 與 psql（`brew install postgresql@16`）。沒有就跳過，
回傳碼 0 —— 這支測試是額外的保險，不該讓沒裝 Postgres 的人卡住。
"""

import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).parent.parent
SCHEMA = ROOT / "supabase" / "schema.sql"

A = "11111111-1111-1111-1111-111111111111"
B = "22222222-2222-2222-2222-222222222222"

# Supabase 在正式專案裡提供的東西，本機沒有，測試時補上。
#
# auth.uid() 讀 request.jwt.claim.sub —— 這正是 Supabase 的做法（PostgREST 把 JWT
# 的 claims 灌進 GUC，policy 再從那裡讀）。所以測試裡「切換使用者」就是 set 那個變數。
#
# grant 那行也是 Supabase 自動做的：它對 public schema 設了 default privileges，
# 新建的表會自動授權給 anon / authenticated。少了它，RLS 還沒判斷就先被權限擋掉，
# 測試會「通過」但通過的理由是錯的。
AUTH_STUB = """
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key, email text);
create or replace function auth.uid() returns uuid language sql stable
  as $fn$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $fn$;
do $do$ begin
  if not exists (select 1 from pg_roles where rolname='authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname='anon') then
    create role anon nologin;
  end if;
end $do$;
grant usage on schema public, auth to authenticated, anon;
"""

GRANT_TABLES = "grant all on all tables in schema public to authenticated, anon;"

failures = []


def check(label, got, want):
    ok = str(got) == str(want)
    print(f"  {'✓' if ok else '✗'} {label}：{got}" + ("" if ok else f"（應為 {want}）"))
    if not ok:
        failures.append(label)


def anon_sql(text):
    return "set role anon; set request.jwt.claim.sub = '';" + text


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Pg:
    """臨時 Postgres cluster。socket 放 /tmp 是因為 Unix socket 路徑上限 103 bytes，
    而 tempdir 加上專案路徑很容易超過 —— 超過的錯誤訊息看起來像連不上，很難查。"""

    def __init__(self):
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix="echoloop-rls-"))
        self.data = self.dir / "data"
        self.port = free_port()

    def psql(self, *args, db="echoloop_test", check_rc=True):
        cmd = ["psql", "-h", "127.0.0.1", "-p", str(self.port), "-U", "postgres",
               "-d", db, "-v", "ON_ERROR_STOP=1", "-qtA", *args]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if check_rc and r.returncode != 0:
            raise RuntimeError(f"psql 失敗：\n{r.stderr.strip()}")
        return r

    def sql(self, text, **kw):
        return self.psql("-c", text, **kw).stdout.strip()

    def start(self):
        subprocess.run(["initdb", "-D", str(self.data), "-U", "postgres", "--auth=trust"],
                       capture_output=True, text=True, check=True)
        subprocess.run(["pg_ctl", "-D", str(self.data),
                        "-o", f"-k /tmp -h 127.0.0.1 -p {self.port}",
                        "-l", str(self.dir / "log"), "-w", "start"],
                       capture_output=True, text=True, check=True)
        self.psql("-c", "create database echoloop_test", db="postgres")

    def stop(self):
        subprocess.run(["pg_ctl", "-D", str(self.data), "-m", "immediate", "-w", "stop"],
                       capture_output=True, text=True)
        shutil.rmtree(self.dir, ignore_errors=True)


def main():
    if not (shutil.which("initdb") and shutil.which("psql")):
        print("跳過：PATH 上找不到 initdb / psql（brew install postgresql@16）")
        return 0
    if not SCHEMA.exists():
        sys.exit(f"找不到 {SCHEMA}")

    pg = Pg()
    try:
        pg.start()
        pg.sql(AUTH_STUB)

        print("套用 schema.sql")
        pg.psql("-f", str(SCHEMA))
        print("再套用一次（冪等）")
        pg.psql("-f", str(SCHEMA))
        pg.sql(GRANT_TABLES)

        print("\n每張表都開了 RLS 且有 policy")
        bad = pg.sql("""
            select c.relname
            from pg_class c
            join pg_namespace n on n.oid = c.relnamespace
            left join pg_policy p on p.polrelid = c.oid
            where n.nspname = 'public' and c.relkind = 'r'
            group by c.relname, c.relrowsecurity
            having not c.relrowsecurity or count(p.polname) = 0
        """)
        check("沒有 policy 或沒開 RLS 的表", bad.replace("\n", " ") or "（無）", "（無）")

        n_tables = pg.sql("""
            select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname='public' and c.relkind='r'
        """)
        check("表的數量", n_tables, 9)

        pg.sql(f"insert into auth.users (id, email) values "
               f"('{A}', 'a@example.com'), ('{B}', 'b@example.com')")

        # ---- A 寫入自己的資料 ----
        as_a = f"set role authenticated; set request.jwt.claim.sub = '{A}';"
        as_b = f"set role authenticated; set request.jwt.claim.sub = '{B}';"

        pg.sql(as_a + f"""
            insert into ask_sessions (id, user_id, video_id, video_title, ctx_text, model)
              values ('aaaaaaaa-0000-0000-0000-000000000001', '{A}',
                      'dQw4w9WgXcQ', 'A 的影片', 'never gonna give you up', 'claude-sonnet-5');
            insert into ask_messages (client_id, session_id, user_id, role, text)
              values ('aaaaaaaa-0000-0000-0000-000000000002',
                      'aaaaaaaa-0000-0000-0000-000000000001', '{A}', 'user', '這句什麼意思？');
            insert into usage_events (client_id, user_id, feature, model, in_tok, out_tok, cost_usd)
              values ('aaaaaaaa-0000-0000-0000-000000000003', '{A}',
                      'ask', 'claude-sonnet-5', 1200, 300, 0.008100);
            insert into translations (user_id, video_id, lang, sent_hash, text)
              values ('{A}', 'dQw4w9WgXcQ', 'en', '9.abc.def', 'A 的譯文');
            insert into ask_answers (user_id, video_id, lang, req_hash, answer, model)
              values ('{A}', 'dQw4w9WgXcQ', 'en', '7.aaa.bbb', 'A 的回答', 'claude-sonnet-5');
            insert into settings (user_id, data) values ('{A}', '{{"speed": 0.75}}');
        """)

        print("\nA 看得到自己的")
        check("A 的 session", pg.sql(as_a + "select count(*) from ask_sessions"), 1)
        check("A 的 translations", pg.sql(as_a + "select count(*) from translations"), 1)
        check("A 的 ask_answers", pg.sql(as_a + "select count(*) from ask_answers"), 1)

        print("\nB 看不到 A 的（每一張表）")
        for t in ("ask_sessions", "ask_messages", "usage_events", "gloss_global",
                  "gloss_video", "translations", "ask_answers", "loops", "settings"):
            check(f"B 讀 {t}", pg.sql(as_b + f"select count(*) from {t}"), 0)

        print("\nB 動不了 A 的")
        rc = pg.psql("-c", as_b + f"""
            insert into usage_events (client_id, user_id, feature, model, cost_usd)
              values ('bbbbbbbb-0000-0000-0000-000000000002', '{A}', 'ask', 'claude-opus-5', 99)
        """, check_rc=False)
        check("B 冒用 A 的 user_id 寫入被擋", "擋下" if rc.returncode != 0 else "寫進去了", "擋下")

        pg.sql(as_b + "delete from ask_sessions; delete from translations")
        check("B 刪除後 A 的 session 還在", pg.sql(as_a + "select count(*) from ask_sessions"), 1)
        check("B 刪除後 A 的譯文還在", pg.sql(as_a + "select count(*) from translations"), 1)

        pg.sql(as_b + "update translations set text = 'B 改的'")
        check("B 改不動 A 的譯文",
              pg.sql(as_a + "select text from translations"), "A 的譯文")

        # ---- 重送不重複計費 ----
        #
        # 同步佇列會重試。如果寫入其實成功了、只是回應在路上掉了，重試就會再插一筆 ——
        # 對提問紀錄只是多一份重複，對花費卻是直接算成兩倍。所有 append-only 的表
        # 都用用戶端產生的 client_id 當主鍵，配 on conflict do nothing。
        print("\n重送不重複計費")
        pg.sql(as_a + f"""
            insert into usage_events (client_id, user_id, feature, model, in_tok, out_tok, cost_usd)
              values ('aaaaaaaa-0000-0000-0000-000000000003', '{A}',
                      'ask', 'claude-sonnet-5', 1200, 300, 0.008100)
              on conflict (client_id) do nothing;
        """)
        check("重送後 A 的總花費",
              pg.sql(as_a + "select sum(cost_usd) from usage_events"), "0.008100")
        check("重送後 usage 筆數", pg.sql(as_a + "select count(*) from usage_events"), 1)

        # ---- 刪除 ----
        #
        # 刪除是用戶的權利，也是最不能出錯的操作：刪不乾淨是隱私問題，刪到別人的
        # 是災難。B 先寫一份完整的資料，再各種刪。
        print("\n刪除自己的資料")
        pg.sql(as_b + f"""
            insert into ask_sessions (id, user_id, video_id, ctx_text)
              values ('bbbbbbbb-0000-0000-0000-000000000010', '{B}', 'vidB', 'B 圈的字幕');
            insert into ask_messages (client_id, session_id, user_id, role, text)
              values ('bbbbbbbb-0000-0000-0000-000000000011',
                      'bbbbbbbb-0000-0000-0000-000000000010', '{B}', 'user', 'B 的問題');
            insert into usage_events (client_id, user_id, feature, model, cost_usd)
              values ('bbbbbbbb-0000-0000-0000-000000000012', '{B}', 'ask', 'claude-sonnet-5', 0.01);
            insert into gloss_global (user_id, word, gloss) values ('{B}', 'bank', '銀行');
            insert into gloss_video (user_id, video_id, lang, word, gloss)
              values ('{B}', 'vidB', 'en', 'run', '經營');
            insert into translations (user_id, video_id, lang, sent_hash, text)
              values ('{B}', 'vidB', 'en', '1.x.y', 'B 的譯文');
            insert into ask_answers (user_id, video_id, lang, req_hash, answer)
              values ('{B}', 'vidB', 'en', '1.q.r', 'B 的回答');
            insert into loops (user_id, video_id, client_id, start_s, end_s)
              values ('{B}', 'vidB', '1', 1.0, 2.0);
            insert into settings (user_id, data) values ('{B}', '{{"speed": 1.5}}');
        """)
        pg.sql(as_b + f"delete from ask_sessions where id = 'bbbbbbbb-0000-0000-0000-000000000010'")
        check("刪一場提問，它的訊息跟著消失（cascade）",
              pg.sql(as_b + "select count(*) from ask_messages"), 0)

        print("\n刪除帳號（delete_my_account）")
        rc = pg.psql("-c", anon_sql(f"select public.delete_my_account()"), check_rc=False)
        check("未登入不能呼叫", "擋下" if rc.returncode != 0 else "執行了", "擋下")
        check("B 呼叫後回報刪掉 1 個帳號", pg.sql(as_b + "select public.delete_my_account()"), 1)
        check("B 的帳號沒了", pg.sql(f"select count(*) from auth.users where id = '{B}'"), 0)
        left = pg.sql(f"""
            select string_agg(t, ' ') from (
              select 'ask_sessions' t from ask_sessions where user_id = '{B}'
              union all select 'usage_events' from usage_events where user_id = '{B}'
              union all select 'gloss_global' from gloss_global where user_id = '{B}'
              union all select 'gloss_video' from gloss_video where user_id = '{B}'
              union all select 'translations' from translations where user_id = '{B}'
              union all select 'ask_answers' from ask_answers where user_id = '{B}'
              union all select 'loops' from loops where user_id = '{B}'
              union all select 'settings' from settings where user_id = '{B}'
            ) x
        """)
        check("B 在九張表裡一列都不剩", left or "（無）", "（無）")
        check("A 的帳號還在", pg.sql(f"select count(*) from auth.users where id = '{A}'"), 1)
        check("A 的 session 還在", pg.sql(as_a + "select count(*) from ask_sessions"), 1)
        check("A 的譯文還在", pg.sql(as_a + "select count(*) from translations"), 1)
        check("已刪掉的 B 再呼叫一次是 0（不會出錯）",
              pg.sql(as_b + "select public.delete_my_account()"), 0)

        # ---- 未登入什麼都看不到 ----
        print("\n未登入（anon）")
        anon = anon_sql("")
        check("anon 讀 ask_sessions", pg.sql(anon + "select count(*) from ask_sessions"), 0)

    finally:
        pg.stop()

    print()
    if failures:
        print(f"✗ {len(failures)} 項失敗：" + "、".join(failures))
        return 1
    print("✓ 全部通過")
    return 0


if __name__ == "__main__":
    sys.exit(main())
