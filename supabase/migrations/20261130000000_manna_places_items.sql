-- Manna: who and where. An entry can name the place the money went (a store, a restaurant, a jeepney
-- line) and the person it went to or came from, and a total can be broken down into items, each with its
-- own category. People and places can carry a photo. Insights then shows where the money goes most and
-- who it goes to or comes from.

-- Places: stores and establishments, one list per person.
create table manna.places (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name        text not null check (length(trim(name)) between 1 and 80),
  note        text,
  photo_path  text,          -- a photo in the private manna-receipts bucket, under the person's folder
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create unique index places_user_name_idx on manna.places (user_id, lower(trim(name)));

create trigger places_touch_updated_at before update on manna.places
  for each row execute function manna.touch_updated_at();

alter table manna.places enable row level security;
create policy "Owner reads" on manna.places for select to authenticated using ((select auth.uid()) = user_id);
create policy "Owner inserts" on manna.places for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "Owner updates" on manna.places for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Owner deletes" on manna.places for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on manna.places from anon;
grant select, insert, update, delete on manna.places to authenticated;
grant all on manna.places to service_role;

-- People (already used by loans) can carry a photo too.
alter table manna.people add column photo_path text;

-- Who and where on an entry, and its breakdown.
alter table manna.transactions
  add column person_id uuid references manna.people (id) on delete set null,
  add column place_id  uuid references manna.places (id) on delete set null,
  add column items     jsonb,
  add constraint transactions_items_shape check (items is null or jsonb_typeof(items) = 'array');

create index transactions_person_idx on manna.transactions (person_id) where person_id is not null;
create index transactions_place_idx  on manna.transactions (place_id)  where place_id  is not null;

comment on column manna.transactions.person_id is 'Who the money went to or came from (or who it was spent on).';
comment on column manna.transactions.place_id is 'Where the money was spent or came from: a store or establishment.';
comment on column manna.transactions.items is
  'Breakdown of the total: [{"name": text, "amount": number, "category_id": uuid|null}]. Items add up to at most '
  'the amount; whatever is left counts under the entry''s own category.';
comment on column manna.people.photo_path is 'A photo in the private manna-receipts bucket.';

-- The same-owner check now covers an entry's person and place, and each item's category.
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
      ('goals', case when tg_table_name = 'goal_entries' then to_jsonb(new) ->> 'goal_id' end)
    ) as r (tbl, id)
    where r.id is not null
    union all
    select 'categories', item ->> 'category_id'
    from jsonb_array_elements(case when tg_table_name = 'transactions' and jsonb_typeof(to_jsonb(new) -> 'items') = 'array'
                                   then to_jsonb(new) -> 'items' else '[]'::jsonb end) as item
    where item ->> 'category_id' is not null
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
      ) o
      where o.id = ref.id::uuid and o.user_id = new.user_id
    ) then
      raise exception 'manna: % % does not belong to this user', ref.tbl, ref.id using errcode = '42501';
    end if;
  end loop;
  return new;
end;
$$;
