-- Manna: reminders. KATY reaches the person outside the app, by push notification on their phones (Web Push) and,
-- if they want, by email:
--   * an evening summary, once a day at their chosen hour: the day's, or the week's on their chosen weekday, or the
--     month's on its last day;
--   * alerts when something needs them: a bill due tomorrow, today or late; a budget at 80% or over; a loan due;
--     a note on its day; a card nearly at its limit. Only between 8 am and 10 pm.
-- The `manna-notify` Edge Function decides what to send and sends it; pg_cron calls it every hour (below).

-- What the person wants. No row = the defaults (the app creates one on first change).
create table manna.notify_settings (
  user_id        uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  digest         boolean  not null default true,                                  -- evening summary by push
  digest_hour    smallint not null default 21 check (digest_hour between 0 and 23), -- Philippine time
  weekly_day     smallint not null default 0 check (weekly_day between 0 and 6),    -- the week's summary; 0 = Sunday
  alerts         boolean  not null default true,                                  -- alerts by push
  alert_bills    boolean  not null default true,
  alert_budgets  boolean  not null default true,
  alert_loans    boolean  not null default true,                                  -- loans due, and notes on their day
  alert_cards    boolean  not null default true,
  email_digest   boolean  not null default false,                                 -- the week's and month's summary by email
  email_alerts   boolean  not null default false,
  updated_at     timestamptz not null default now()
);

alter table manna.notify_settings enable row level security;
create policy "Owner reads" on manna.notify_settings for select to authenticated using ((select auth.uid()) = user_id);
create policy "Owner adds" on manna.notify_settings for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Owner updates" on manna.notify_settings for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
grant select, insert, update on manna.notify_settings to authenticated;
grant all on manna.notify_settings to service_role;

-- The phones and browsers that said yes to notifications. One row per push address; new ones come from
-- save_push_subscription(), because the same browser may have belonged to someone else before.
create table manna.push_subscriptions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users (id) on delete cascade,
  endpoint      text not null unique,
  p256dh        text not null,
  auth          text not null,
  device        text not null default 'This device' check (length(device) between 1 and 60),
  created_at    timestamptz not null default now(),
  last_sent_at  timestamptz
);

create index push_subscriptions_user_idx on manna.push_subscriptions (user_id);

alter table manna.push_subscriptions enable row level security;
create policy "Owner reads" on manna.push_subscriptions for select to authenticated using ((select auth.uid()) = user_id);
create policy "Owner removes" on manna.push_subscriptions for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on manna.push_subscriptions from anon, authenticated;
grant select (id, endpoint, device, created_at, last_sent_at), delete on manna.push_subscriptions to authenticated;
grant all on manna.push_subscriptions to service_role;

-- Keep this browser's push address for the signed-in person (taking it over if someone else had it).
create function manna.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text, p_device text default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  me  uuid := auth.uid();
  rid uuid;
begin
  if me is null then
    raise exception 'manna: not signed in' using errcode = '42501';
  end if;
  if p_endpoint is null or p_endpoint !~ '^https://' or length(p_endpoint) > 1000
     or coalesce(length(p_p256dh), 0) not between 80 and 100 or coalesce(length(p_auth), 0) not between 16 and 30 then
    raise exception 'manna: that isn''t a push subscription' using errcode = '22023';
  end if;
  delete from manna.push_subscriptions where endpoint = p_endpoint;
  insert into manna.push_subscriptions (user_id, endpoint, p256dh, auth, device)
  values (me, p_endpoint, p_p256dh, p_auth, coalesce(nullif(left(trim(p_device), 60), ''), 'This device'))
  returning id into rid;
  -- ten devices at most; the oldest go first
  delete from manna.push_subscriptions
   where user_id = me and id not in (select id from manna.push_subscriptions where user_id = me order by created_at desc limit 10);
  return rid;
end;
$$;

revoke all on function manna.save_push_subscription(text, text, text, text) from public, anon;
grant execute on function manna.save_push_subscription(text, text, text, text) to authenticated;

-- What has been sent, so each summary and alert goes out once ("digest:2026-11-19", "bill:<id>:2026-11-20:today").
-- Only the Edge Function reads and writes it; it clears rows older than four months.
create table manna.notify_log (
  user_id  uuid not null references auth.users (id) on delete cascade,
  key      text not null,
  sent_at  timestamptz not null default now(),
  primary key (user_id, key)
);

alter table manna.notify_log enable row level security;
revoke all on manna.notify_log from anon, authenticated;
grant all on manna.notify_log to service_role;

-- Every hour, ask manna-notify to do its rounds. Where to call and the shared secret live in Vault, set once per
-- environment (see Manna's README, "Reminders"):
--   select vault.create_secret('https://<project>.supabase.co/functions/v1/manna-notify', 'manna_notify_url');
--   select vault.create_secret('<the same MANNA_NOTIFY_SECRET the function has>', 'manna_notify_secret');
-- Until both are there, the job does nothing.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create function manna.notify_tick() returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  target text;
  secret text;
begin
  select decrypted_secret into target from vault.decrypted_secrets where name = 'manna_notify_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'manna_notify_secret';
  if target is null or secret is null then
    return null;
  end if;
  return net.http_post(
    url := target,
    body := '{"action":"tick"}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || secret),
    timeout_milliseconds := 120000
  );
end;
$$;

revoke all on function manna.notify_tick() from public, anon, authenticated;

select cron.schedule('manna-notify', '0 * * * *', 'select manna.notify_tick()');
