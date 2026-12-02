-- Balance fixes. Run: docker exec -i supabase_db_MigraineTracker psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/manna_balance_fixes.sql
begin;
do $$
declare
  a uuid := gen_random_uuid();
  acc uuid;
  fix uuid;
  t uuid;
begin
  insert into auth.users (id, email, aud, role) values (a, 'fix-a@example.com', 'authenticated', 'authenticated');
  insert into manna.accounts (user_id, name, kind, opening_balance, sort) values (a, 'Wallet', 'cash', 0, 0) returning id into acc;

  -- ordinary entries aren't fixes
  insert into manna.transactions (user_id, kind, amount, account_id, note) values (a, 'expense', 180, acc, 'Lunch') returning id into t;
  assert not (select is_adjustment from manna.transactions where id = t), 'an entry is not a fix by default';

  -- a fix in either direction
  insert into manna.transactions (user_id, kind, amount, account_id, note, is_adjustment) values (a, 'expense', 75, acc, 'Balance fix', true) returning id into fix;
  insert into manna.transactions (user_id, kind, amount, account_id, note, is_adjustment) values (a, 'income', 12, acc, 'Balance fix', true);
  insert into manna.balance_checks (user_id, month, account_id, recorded, actual, adjustment_id) values (a, '2026-11', acc, 100, 25, fix);

  -- the backfill: an adjustment made by an older app (no flag) is marked once its check points at it
  insert into manna.transactions (user_id, kind, amount, account_id, note) values (a, 'expense', 298.84, acc, 'Not logged (November 2026 check)') returning id into t;
  insert into manna.balance_checks (user_id, month, account_id, recorded, actual, adjustment_id) values (a, '2026-11', acc, 300, 1.16, t);
  update manna.transactions x set is_adjustment = true where exists (select 1 from manna.balance_checks c where c.adjustment_id = x.id);
  assert (select is_adjustment from manna.transactions where id = t), 'the old check entry is now a fix';
  assert not (select is_adjustment from manna.transactions where note = 'Lunch' and user_id = a), 'ordinary entries are left alone';

  -- only spending or income can be one
  begin
    insert into manna.transactions (user_id, kind, amount, account_id, note, is_adjustment) values (a, 'giving', 5, acc, 'x', true);
    raise exception 'a giving fix was accepted';
  exception when check_violation then null; end;
end $$;
rollback;
