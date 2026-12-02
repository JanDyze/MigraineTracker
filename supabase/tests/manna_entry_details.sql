-- An entry's details. Run: docker exec -i supabase_db_MigraineTracker psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/manna_entry_details.sql
begin;
do $$
declare
  a uuid := gen_random_uuid();
  acc uuid;
  t uuid;
begin
  insert into auth.users (id, email, aud, role) values (a, 'details-a@example.com', 'authenticated', 'authenticated');
  insert into manna.accounts (user_id, name, kind, opening_balance, sort) values (a, 'Wallet', 'cash', 0, 0) returning id into acc;

  -- older entries and new ones without details are fine
  insert into manna.transactions (user_id, kind, amount, account_id, note) values (a, 'expense', 180, acc, 'Caramel macchiato') returning id into t;
  assert (select details from manna.transactions where id = t) is null, 'no details by default';

  update manna.transactions set details = 'Split with Ana; she pays me back Friday.' where id = t;
  assert (select details from manna.transactions where id = t) like 'Split with Ana%', 'details kept';

  begin update manna.transactions set details = repeat('x', 2001) where id = t; raise exception 'over-long details accepted';
  exception when check_violation then null; end;
end $$;
rollback;
