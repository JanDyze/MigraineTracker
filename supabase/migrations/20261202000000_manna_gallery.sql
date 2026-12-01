-- Manna: a picture on places, people, entries and breakdown items, and each person's own gallery.
-- picture is 'icon:<name>' (a Manna icon), 'brand:<key>' (a starter brand tile drawn by the app) or
-- 'gallery:<id>' (one of the person's own images). Gallery files live in the private manna-receipts bucket,
-- in the owner's folder.

create table manna.gallery (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  path        text not null check (length(path) between 3 and 300),
  label       text check (label is null or length(trim(label)) between 1 and 80),
  created_at  timestamptz not null default now(),
  unique (user_id, path)
);
create index gallery_user_idx on manna.gallery (user_id, created_at desc);

alter table manna.gallery enable row level security;
create policy "Owner reads" on manna.gallery for select to authenticated using ((select auth.uid()) = user_id);
-- a row added or changed by the app must point into the owner's own folder of the bucket
create policy "Owner inserts" on manna.gallery for insert to authenticated
  with check ((select auth.uid()) = user_id and split_part(path, '/', 1) = (select auth.uid())::text);
create policy "Owner updates" on manna.gallery for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id and split_part(path, '/', 1) = (select auth.uid())::text);
create policy "Owner deletes" on manna.gallery for delete to authenticated using ((select auth.uid()) = user_id);
revoke all on manna.gallery from anon;
grant select, insert, update, delete on manna.gallery to authenticated;
grant all on manna.gallery to service_role;

-- the picture value: a short, safe shape only
create function manna.valid_picture(p text) returns boolean language sql immutable set search_path = '' as $$
  select p is null or p ~ '^(icon|brand):[a-z0-9-]{1,40}$'
    or p ~ '^gallery:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
$$;
alter table manna.places add column picture text constraint places_picture_shape check (manna.valid_picture(picture));
alter table manna.people add column picture text constraint people_picture_shape check (manna.valid_picture(picture));
alter table manna.transactions add column picture text constraint transactions_picture_shape check (manna.valid_picture(picture));

comment on column manna.places.picture is 'icon:<name> | brand:<key> | gallery:<uuid>; null = automatic (brand by name) or initials.';
comment on column manna.people.picture is 'icon:<name> | brand:<key> | gallery:<uuid>; null = initials.';
comment on column manna.transactions.picture is 'icon:<name> | brand:<key> | gallery:<uuid>; null = automatic icon.';

-- the same-owner check now covers gallery pictures on places, people and entries, and inside items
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

create trigger places_same_owner before insert or update on manna.places
  for each row execute function manna.check_same_owner();
create trigger people_same_owner before insert or update on manna.people
  for each row execute function manna.check_same_owner();

-- deleting a gallery image clears it wherever it was the picture, including inside entries' items, and an older
-- photo_path that pointed at the same file (one statement per entry, so the same-owner trigger never sees a stale
-- reference)
create function manna.clear_gallery_uses() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v text := 'gallery:' || old.id;
begin
  update manna.places set picture = null where user_id = old.user_id and picture = v;
  update manna.people set picture = null where user_id = old.user_id and picture = v;
  update manna.places set photo_path = null where user_id = old.user_id and photo_path = old.path;
  update manna.people set photo_path = null where user_id = old.user_id and photo_path = old.path;
  update manna.transactions t
     set picture = case when t.picture = v then null else t.picture end,
         items = case when jsonb_typeof(t.items) = 'array' then
                    (select jsonb_agg(case when x.e ->> 'picture' = v then jsonb_set(x.e, '{picture}', 'null'::jsonb) else x.e end order by x.ord)
                       from jsonb_array_elements(t.items) with ordinality as x(e, ord))
                  else t.items end
   where t.user_id = old.user_id
     and (t.picture = v or (jsonb_typeof(t.items) = 'array' and t.items @> jsonb_build_array(jsonb_build_object('picture', v))));
  return old;
end;
$$;
create trigger gallery_clear_uses after delete on manna.gallery
  for each row execute function manna.clear_gallery_uses();

-- existing place and person photos become gallery images (safe to run again)
create function manna.backfill_gallery() returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into manna.gallery (user_id, path)
  select user_id, photo_path from manna.places where photo_path is not null
  union
  select user_id, photo_path from manna.people where photo_path is not null
  on conflict (user_id, path) do nothing;
  update manna.places p set picture = 'gallery:' || g.id
    from manna.gallery g where g.user_id = p.user_id and g.path = p.photo_path and p.picture is null;
  update manna.people p set picture = 'gallery:' || g.id
    from manna.gallery g where g.user_id = p.user_id and g.path = p.photo_path and p.picture is null;
end;
$$;
revoke all on function manna.backfill_gallery() from public, anon, authenticated;
select manna.backfill_gallery();
