-- Manna: KATY's past conversations, so the person can go back to one and read it or carry on.
-- One row per conversation; its lines are kept as a JSON array as the app shows them:
--   [{"role": "user" | "katy", "text": text, "at": timestamptz, "photos": int?, "notice": text?,
--     "entries": [{"kind", "title", "line", "amount", "state": "saved"|"undone"|"draft"|"skipped", "tx_id"}]?}]
-- Photos themselves aren't kept here (only how many were sent); a saved receipt stays on its entry.

create table manna.katy_chats (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title       text not null default '' check (length(title) <= 120),
  lines       jsonb not null default '[]'::jsonb
              check (jsonb_typeof(lines) = 'array' and octet_length(lines::text) <= 400000),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index katy_chats_user_idx on manna.katy_chats (user_id, updated_at desc);

create trigger katy_chats_touch_updated_at before update on manna.katy_chats
  for each row execute function manna.touch_updated_at();

alter table manna.katy_chats enable row level security;
create policy "Owner reads" on manna.katy_chats for select to authenticated using ((select auth.uid()) = user_id);
create policy "Owner inserts" on manna.katy_chats for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Owner updates" on manna.katy_chats for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Owner deletes" on manna.katy_chats for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on manna.katy_chats from anon;
grant select, insert, update, delete on manna.katy_chats to authenticated;
grant all on manna.katy_chats to service_role;

comment on table manna.katy_chats is 'Conversations with KATY, the app''s companion, kept so they can be read again or continued.';
