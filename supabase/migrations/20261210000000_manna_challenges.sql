-- Manna: weekly challenges. One row per challenge the person took; offers are worked out in the app.
create table manna.challenges (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  week_start  date not null check (extract(isodow from week_start) = 1),
  kind        text not null check (kind in ('trim_category', 'skip_place', 'no_spend_days', 'goal_push', 'settle_up', 'log_daily', 'tithe_early')),
  params      jsonb not null default '{}' check (jsonb_typeof(params) = 'object'),
  title       text not null check (length(trim(title)) between 1 and 80),
  target      numeric(14,2),
  usual       numeric(14,2),
  status      text not null default 'active' check (status in ('active', 'won', 'missed')),
  saved       numeric(14,2) check (saved is null or saved >= 0),
  reward      int check (reward is null or reward >= 1),
  finished_at timestamptz,
  created_at  timestamptz not null default now(),
  unique (user_id, week_start)
);
create index challenges_user_idx on manna.challenges (user_id, week_start desc);

alter table manna.challenges enable row level security;
create policy "Owner reads" on manna.challenges for select to authenticated using ((select auth.uid()) = user_id);
create policy "Owner inserts" on manna.challenges for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Owner updates" on manna.challenges for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Owner deletes" on manna.challenges for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on manna.challenges from anon;
grant select, insert, update, delete on manna.challenges to authenticated;
grant all on manna.challenges to service_role;

comment on table manna.challenges is 'Weekly challenges the person took. params: {category_id?, place_id?, goal_id?, debt_id?, days?}; reward: the camp item number a win earned (13+ = palms).';

-- KATY's look: a cape colour and up to three accessories, unlocked by wins (the app ignores locked or unknown keys).
-- ensure_defaults() inserts only user_id, so a new settings row starts with '{}' (her own look).
alter table manna.settings add column katy_look jsonb not null default '{}' check (jsonb_typeof(katy_look) = 'object');
comment on column manna.settings.katy_look is 'KATY''s look: {cape?, head?, face?, neck?}; missing keys = her own look.';
