-- Manna: a month-end check's difference is a balance fix, not spending or income. It still moves the account's
-- balance (so the record matches what was counted), but no total counts it: not the month's spending or income,
-- budgets, the tithe or Insights. Until now these were plain entries in "Other", so closing a month showed up as
-- that month's spending.

alter table manna.transactions
  add column is_adjustment boolean not null default false;

-- every adjustment a check has already made is one
update manna.transactions t
   set is_adjustment = true
 where exists (select 1 from manna.balance_checks c where c.adjustment_id = t.id);

-- a balance fix moves one account, in or out
alter table manna.transactions
  add constraint transactions_adjustment_shape check (not is_adjustment or kind in ('expense', 'income'));

comment on column manna.transactions.is_adjustment is
  'A balance fix from a month-end check: moves the balance, counted in no totals (spending, income, budgets, tithe, Insights).';
