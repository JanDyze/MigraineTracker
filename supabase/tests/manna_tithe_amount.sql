-- Fixed tithe. Run: docker exec -i supabase_db_MigraineTracker psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/manna_tithe_amount.sql
begin;
do $$
declare
  a uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, aud, role) values (a, 'tithe-a@example.com', 'authenticated', 'authenticated');
  insert into manna.settings (user_id) values (a);

  -- a new row keeps the share of income
  assert (select tithe_amount from manna.settings where user_id = a) is null, 'new settings should have no fixed tithe';

  -- a set amount, zero, and back to a share; the percentage survives the switch
  update manna.settings set tithe_amount = 2500 where user_id = a;
  update manna.settings set tithe_amount = 0 where user_id = a;
  update manna.settings set tithe_amount = null where user_id = a;
  assert (select tithe_percent from manna.settings where user_id = a) = 10, 'the percentage should survive switching';

  -- negative amounts are refused
  begin update manna.settings set tithe_amount = -1 where user_id = a; raise exception 'negative tithe accepted';
  exception when check_violation then null; end;

  perform set_config('test.a', a::text, true);
end $$;

-- the owner sets it through the API, as the app does
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', current_setting('test.a'))::text, true);
do $$ begin
  update manna.settings set tithe_amount = 1800 where user_id::text = current_setting('test.a');
  assert (select tithe_amount from manna.settings) = 1800, 'owner could not set a fixed tithe';
end $$;
rollback;
