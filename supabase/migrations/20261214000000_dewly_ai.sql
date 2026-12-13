-- Dewly: AI looks, on demand. When someone taps "Look with AI" on a day or a comparison, the dewly-analyze
-- function sends that day's photos and recorded levels to Claude and saves what comes back here. These rows are
-- kept apart from what the person recorded (dewly.checkins) and are always shown with their own label.
--
-- Only the function writes them (service role), so nobody can save an "AI assessment" that Claude didn't make.
-- People read and delete their own. A monthly limit keeps one person from running up the bill.

create table dewly.assessments (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  kind        text not null check (kind in ('day', 'compare')),
  day         date not null,                       -- the day looked at, or the "after" day of a comparison
  before_day  date,                                -- a comparison's "before" day
  angle       text check (angle in ('front', 'left', 'right', 'close')),
  model       text not null check (char_length(model) <= 80),
  result      jsonb not null,
  created_at  timestamptz not null default now(),
  check ((kind = 'day') = (before_day is null)),
  check (before_day is null or before_day < day)
);
create index assessments_user_day on dewly.assessments (user_id, day desc);

alter table dewly.assessments enable row level security;
create policy "Owner reads" on dewly.assessments for select to authenticated using ((select auth.uid()) = user_id);
create policy "Owner deletes" on dewly.assessments for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on dewly.assessments from anon, authenticated;
grant select, delete on dewly.assessments to authenticated;
grant all on dewly.assessments to service_role;

create table dewly.ai_usage (
  user_id     uuid not null references auth.users (id) on delete cascade,
  month       date not null,                       -- first day of the month, UTC
  units       int  not null default 0,             -- one per look
  updated_at  timestamptz not null default now(),
  primary key (user_id, month)
);

alter table dewly.ai_usage enable row level security;
create policy "Owner reads" on dewly.ai_usage for select to authenticated using ((select auth.uid()) = user_id);
revoke all on dewly.ai_usage from anon, authenticated;
grant select on dewly.ai_usage to authenticated;
grant all on dewly.ai_usage to service_role;

-- Add p_units if the month stays within p_cap (null = no cap). Returns the new total, or -1 when it would go
-- over. Negative units are a refund and are never refused. One UPDATE with the cap in its WHERE clause, so two
-- looks at once can't both slip past the limit.
create function dewly.use_ai(p_user uuid, p_units int, p_cap int)
returns int
language plpgsql security definer set search_path = '' as $$
declare
  m date := (date_trunc('month', now() at time zone 'UTC'))::date;
  total int;
begin
  insert into dewly.ai_usage (user_id, month) values (p_user, m) on conflict (user_id, month) do nothing;
  update dewly.ai_usage
     set units = greatest(0, units + p_units),
         updated_at = now()
   where user_id = p_user and month = m
     and (p_units <= 0 or p_cap is null or units + p_units <= p_cap)
  returning units into total;
  return coalesce(total, -1);
end;
$$;

revoke all on function dewly.use_ai(uuid, int, int) from public, anon, authenticated;
grant execute on function dewly.use_ai(uuid, int, int) to service_role;
