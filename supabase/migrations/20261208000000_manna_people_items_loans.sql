-- Manna: an entry can name more than one person ("dinner with Mike and MJ"), a broken-down item can be without a
-- price or carry a quantity ("Utensils", "Coke x2"), and everyone gets a "Loan payments" spending category for
-- installments.

-- People besides person_id. person_id stays the first person, so everything that reads it keeps working.
alter table manna.transactions add column with_people uuid[] not null default '{}';
comment on column manna.transactions.with_people is
  'People besides person_id the money was spent with or for ("dinner with Mike and MJ": person_id Mike, with_people {MJ}).';
create index transactions_with_people_idx on manna.transactions using gin (with_people);

comment on column manna.transactions.items is
  'Breakdown of the total: [{"name": text, "amount": number|null, "qty": integer|null, "category_id": uuid|null, "picture": text|null}]. '
  'Priced items add up to at most the amount; whatever is left counts under the entry''s own category. An item without '
  'an amount only says what was bought.';

-- The same-owner check now covers every person in with_people too.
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
      ) o
      where o.id = ref.id::uuid and o.user_id = new.user_id
    ) then
      raise exception 'manna: % % does not belong to this user', ref.tbl, ref.id using errcode = '42501';
    end if;
  end loop;
  return new;
end;
$$;

-- Deleting a person takes them off every entry they were with. Where they were the first person, the next one moves up; an entry with no one else left has person_id cleared by the foreign key (on delete set null).
create or replace function manna.forget_person() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  -- the person leaves every entry they were with; where they were the first person, the next one moves up
  update manna.transactions t set
    person_id = case when t.person_id = old.id then (array_remove(t.with_people, old.id))[1] else t.person_id end,
    with_people = case when t.person_id = old.id then coalesce((array_remove(t.with_people, old.id))[2:], '{}') else array_remove(t.with_people, old.id) end
  where t.user_id = old.user_id
    and (t.with_people @> array[old.id] or (t.person_id = old.id and t.with_people <> '{}'));
  return old;
end;
$$;

create trigger people_forget before delete on manna.people
  for each row execute function manna.forget_person();

-- "Loan payments": installments on a motorbike, a gadget, a bank loan. Added for everyone who doesn't have it yet,
-- after their other spending categories.
insert into manna.categories (user_id, kind, name, icon, sort)
select s.user_id, 'expense', 'Loan payments', 'coins',
       coalesce((select max(c.sort) + 1 from manna.categories c where c.user_id = s.user_id and c.kind = 'expense'), 0)
from manna.settings s
where not exists (
  select 1 from manna.categories c where c.user_id = s.user_id and c.kind = 'expense' and lower(trim(c.name)) = 'loan payments'
);

-- New users get it from the start.
create or replace function manna.ensure_defaults() returns void
language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    raise exception 'manna: not signed in' using errcode = '42501';
  end if;
  if exists (select 1 from manna.settings where user_id = me) then
    return;
  end if;

  insert into manna.settings (user_id) values (me);

  insert into manna.accounts (user_id, name, kind, sort) values
    (me, 'Wallet', 'cash', 0),
    (me, 'GCash', 'ewallet', 1);

  insert into manna.categories (user_id, kind, name, icon, sort) values
    (me, 'expense', 'Food', 'food', 0),
    (me, 'expense', 'Transport', 'transport', 1),
    (me, 'expense', 'Bills', 'bolt', 2),
    (me, 'expense', 'Rent', 'home', 3),
    (me, 'expense', 'Groceries', 'basket', 4),
    (me, 'expense', 'Health', 'heart', 5),
    (me, 'expense', 'Family', 'people', 6),
    (me, 'expense', 'Shopping', 'bag', 7),
    (me, 'expense', 'Fun', 'spark', 8),
    (me, 'expense', 'Subscriptions', 'repeat', 9),
    (me, 'expense', 'Loan payments', 'coins', 10),
    (me, 'expense', 'Other', 'dot', 11),
    (me, 'income', 'Salary', 'briefcase', 0),
    (me, 'income', 'Side work', 'tool', 1),
    (me, 'income', 'Gift', 'gift', 2),
    (me, 'income', 'Other', 'dot', 3),
    (me, 'giving', 'Tithe', 'wheat', 0),
    (me, 'giving', 'Offering', 'hands', 1),
    (me, 'giving', 'Missions', 'globe', 2),
    (me, 'giving', 'Helping others', 'heart', 3);
end;
$$;
