-- Manna: split and settle. A short-lived IOU ("I paid dinner, Mike owes me his ₱500"; "Mike paid my lunch") is a debt
-- with kind 'split', linked to the entry it came from. Paying it back is an ordinary loan payment.

alter table manna.debts
  add column kind text not null default 'loan' check (kind in ('loan', 'split')),
  add column entry_id uuid references manna.transactions (id) on delete set null;

comment on column manna.debts.kind is
  'loan = a real loan (Owed page, Loans); split = a short-lived IOU from a shared expense (Owed page, To settle).';
comment on column manna.debts.entry_id is
  'For a split: the expense it came from (my share). Null when my share was 0 or the entry was deleted.';

create index debts_entry_idx on manna.debts (entry_id) where entry_id is not null;

-- The same-owner check now covers debts.entry_id too.
create or replace function manna.check_same_owner() returns trigger
language plpgsql set search_path = '' as $$
declare
  ref record;
begin
  for ref in
    select * from (values
      ('accounts', case when tg_table_name in ('transactions', 'recurring') then to_jsonb(new) ->> 'account_id' end),
      ('accounts', case when tg_table_name in ('transactions', 'recurring') then to_jsonb(new) ->> 'to_account_id' end),
      ('categories', case when tg_table_name in ('transactions', 'recurring', 'budgets') then to_jsonb(new) ->> 'category_id' end),
      ('debts', case when tg_table_name = 'transactions' then to_jsonb(new) ->> 'debt_id' end),
      ('recurring', case when tg_table_name = 'transactions' then to_jsonb(new) ->> 'recurring_id' end),
      ('people', case when tg_table_name in ('debts', 'transactions') then to_jsonb(new) ->> 'person_id' end),
      ('places', case when tg_table_name = 'transactions' then to_jsonb(new) ->> 'place_id' end),
      ('transactions', case when tg_table_name = 'debts' then to_jsonb(new) ->> 'entry_id' end),
      ('goals', case when tg_table_name = 'goal_entries' then to_jsonb(new) ->> 'goal_id' end),
      ('gallery', case when tg_table_name in ('places', 'people', 'transactions') and (to_jsonb(new) ->> 'picture') like 'gallery:%'
                       then substr(to_jsonb(new) ->> 'picture', 9) end)
    ) as r (tbl, id)
    where r.id is not null
    union all
    select 'categories', item ->> 'category_id'
    from jsonb_array_elements(case when tg_table_name = 'transactions' and jsonb_typeof(to_jsonb(new) -> 'items') = 'array'
                                   then to_jsonb(new) -> 'items' else '[]'::jsonb end) as item
    where item ->> 'category_id' is not null
    union all
    select 'gallery', substr(item ->> 'picture', 9)
    from jsonb_array_elements(case when tg_table_name = 'transactions' and jsonb_typeof(to_jsonb(new) -> 'items') = 'array'
                                   then to_jsonb(new) -> 'items' else '[]'::jsonb end) as item
    where (item ->> 'picture') like 'gallery:%'
    union all
    select 'people', who
    from jsonb_array_elements_text(case when tg_table_name = 'transactions' and jsonb_typeof(to_jsonb(new) -> 'with_people') = 'array'
                                        then to_jsonb(new) -> 'with_people' else '[]'::jsonb end) as who
  loop
    if not exists (
      select 1 from (
        select id, user_id from manna.accounts where ref.tbl = 'accounts'
        union all select id, user_id from manna.categories where ref.tbl = 'categories'
        union all select id, user_id from manna.debts where ref.tbl = 'debts'
        union all select id, user_id from manna.recurring where ref.tbl = 'recurring'
        union all select id, user_id from manna.people where ref.tbl = 'people'
        union all select id, user_id from manna.places where ref.tbl = 'places'
        union all select id, user_id from manna.goals where ref.tbl = 'goals'
        union all select id, user_id from manna.gallery where ref.tbl = 'gallery'
        union all select id, user_id from manna.transactions where ref.tbl = 'transactions'
      ) o
      where o.id = ref.id::uuid and o.user_id = new.user_id
    ) then
      raise exception 'manna: % % does not belong to this user', ref.tbl, ref.id using errcode = '42501';
    end if;
  end loop;
  return new;
end;
$$;
