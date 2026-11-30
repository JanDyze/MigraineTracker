-- Checks the monthly KATY limit. Run against the local stack:
--   docker exec -i supabase_db_MigraineTracker psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/manna_ai_usage.sql
begin;

do $$
declare
  u uuid := gen_random_uuid();
  r int;
begin
  insert into auth.users (id, email, aud, role) values (u, 'ai-usage-test@example.com', 'authenticated', 'authenticated');
  r := manna.use_ai(u, 1, 0, 3);    assert r = 1,  'a message counts 1, got ' || r;
  r := manna.use_ai(u, 1, 1, 3);    assert r = 3,  'a message with a photo counts 2, got ' || r;
  r := manna.use_ai(u, 1, 0, 3);    assert r = -1, 'going over the cap is refused, got ' || r;
  assert (select units from manna.ai_usage where user_id = u) = 3, 'a refusal adds nothing';
  r := manna.use_ai(u, -1, 0, 3);   assert r = 2,  'a refund subtracts, got ' || r;
  r := manna.use_ai(u, 1, 3, null); assert r = 6,  'no cap is never refused, got ' || r;
  assert (select messages from manna.ai_usage where user_id = u) = 2, 'messages tracked';
  assert (select photos from manna.ai_usage where user_id = u) = 4, 'photos tracked';
  assert (select month from manna.ai_usage where user_id = u) = (date_trunc('month', now() at time zone 'Asia/Manila'))::date, 'month is Manila time';
end $$;

-- signed-in users can neither call the counter nor write their own usage
set local role authenticated;
do $$
begin
  begin
    perform manna.use_ai(gen_random_uuid(), 1, 0, null);
    raise exception 'authenticated could call use_ai';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into manna.ai_usage (user_id, month) values (gen_random_uuid(), current_date);
    raise exception 'authenticated could insert into ai_usage';
  exception when insufficient_privilege then null;
  end;
end $$;

rollback;
select 'manna_ai_usage: all checks passed' as result;
