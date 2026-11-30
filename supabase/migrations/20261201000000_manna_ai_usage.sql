-- Manna: a monthly limit on KATY's Claude messages, so one person can't run up the bill.
-- Each message costs 1 unit plus 1 per photo. The manna-mascot function counts a message here, with the
-- service role, BEFORE calling Claude, and refunds it if the call fails. People can read their own usage.

create table manna.ai_usage (
  user_id     uuid not null references auth.users (id) on delete cascade,
  month       date not null,                 -- first day of the month, Asia/Manila
  messages    int  not null default 0,
  photos      int  not null default 0,
  units       int  not null default 0,       -- messages + photos
  updated_at  timestamptz not null default now(),
  primary key (user_id, month)
);

alter table manna.ai_usage enable row level security;
create policy "Owner reads" on manna.ai_usage for select to authenticated using ((select auth.uid()) = user_id);
revoke all on manna.ai_usage from anon, authenticated;
grant select on manna.ai_usage to authenticated;
grant all on manna.ai_usage to service_role;

-- Add a message's cost if it stays within p_cap (null = no cap). Returns the new units total, or -1 when it
-- would go over. Negative counts are a refund and are never refused. One UPDATE with the cap in its WHERE
-- clause, so two messages at once can't both slip past the limit.
create function manna.use_ai(p_user uuid, p_messages int, p_photos int, p_cap int)
returns int
language plpgsql security definer set search_path = '' as $$
declare
  m date := (date_trunc('month', now() at time zone 'Asia/Manila'))::date;
  cost int := p_messages + p_photos;
  total int;
begin
  insert into manna.ai_usage (user_id, month) values (p_user, m) on conflict (user_id, month) do nothing;
  update manna.ai_usage
     set messages = greatest(0, messages + p_messages),
         photos = greatest(0, photos + p_photos),
         units = greatest(0, units + cost),
         updated_at = now()
   where user_id = p_user and month = m
     and (cost <= 0 or p_cap is null or units + cost <= p_cap)
  returning units into total;
  return coalesce(total, -1);
end;
$$;

revoke all on function manna.use_ai(uuid, int, int, int) from public, anon, authenticated;
grant execute on function manna.use_ai(uuid, int, int, int) to service_role;
