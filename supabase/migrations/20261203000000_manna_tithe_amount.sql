-- Manna: a fixed tithe. Some set apart the same amount every month instead of a share of what came in.
-- tithe_amount null = the tithe is tithe_percent of the month's income (as before); a number = that many pesos each
-- month, whatever came in. tithe_percent is kept either way, so switching back to a share restores it.
alter table manna.settings
  add column tithe_amount numeric(14,2) check (tithe_amount is null or (tithe_amount >= 0 and tithe_amount < 1000000000));

comment on column manna.settings.tithe_amount is 'A set tithe each month in pesos; null = tithe_percent of the month''s income.';
