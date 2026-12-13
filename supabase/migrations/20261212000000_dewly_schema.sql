-- Dewly: a skincare journal (daily skin check-ins with photos, routines, and a product shelf).
--
-- Dewly shares the OneDyze Supabase project with Might and Manna, so its tables live in their own `dewly`
-- schema and logins (auth.users) are shared. The schema must be listed under the API's exposed schemas:
-- `schemas` in supabase/config.toml locally, and Project Settings → Data API → Exposed schemas in the cloud.
--
-- Scores are what the person recorded, never a diagnosis: each concern is 0 (none) to 4 (a lot), and
-- `overall` is 1 (rough) to 5 (glowing). Every row belongs to one user and only they can see it.

create schema if not exists dewly;
grant usage on schema dewly to authenticated, service_role;

create function dewly.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- One row per person, made by dewly.ensure_defaults() on first sign-in.
create table dewly.settings (
  user_id       uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  skin_type     text check (skin_type is null or skin_type in ('dry', 'oily', 'combination', 'normal', 'sensitive')),
  focus         text[] not null default '{}',          -- the concerns they most want to watch
  angles        text[] not null default '{front}',     -- which photos the check-in asks for
  onboarded_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint settings_angles_shape check (angles <@ array['front', 'left', 'right', 'close']::text[] and cardinality(angles) between 1 and 4),
  constraint settings_focus_shape check (focus <@ array['acne', 'redness', 'oiliness', 'dryness', 'texture', 'pigmentation']::text[])
);

-- The daily check-in: one per day (saving again the same day updates it).
create table dewly.checkins (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  day           date not null default current_date,
  logged_at     timestamptz not null default now(),
  overall       smallint check (overall is null or overall between 1 and 5),
  acne          smallint check (acne is null or acne between 0 and 4),
  redness       smallint check (redness is null or redness between 0 and 4),
  oiliness      smallint check (oiliness is null or oiliness between 0 and 4),
  dryness       smallint check (dryness is null or dryness between 0 and 4),
  texture       smallint check (texture is null or texture between 0 and 4),
  pigmentation  smallint check (pigmentation is null or pigmentation between 0 and 4),
  tags          text[] not null default '{}',          -- short extras: 'period', 'travel', 'poor sleep', 'new product'…
  note          text check (note is null or length(note) <= 2000),
  lighting      text check (lighting is null or lighting in ('daylight', 'indoor', 'mixed')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (user_id, day)
);
create index checkins_user_day_idx on dewly.checkins (user_id, day desc);

-- Skin photos. Files live in the private `dewly-photos` bucket under <user id>/…
create table dewly.photos (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  checkin_id  uuid not null references dewly.checkins (id) on delete cascade,
  day         date not null,
  angle       text not null default 'front' check (angle in ('front', 'left', 'right', 'close')),
  path        text not null check (length(path) between 3 and 300),
  taken_at    timestamptz not null default now(),
  created_at  timestamptz not null default now(),
  unique (checkin_id, angle)
);
create index photos_user_day_idx on dewly.photos (user_id, day desc);

-- The product shelf.
create table dewly.products (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name         text not null check (length(trim(name)) between 1 and 80),
  brand        text check (brand is null or length(brand) <= 60),
  category     text not null default 'other' check (category in
                 ('cleanser', 'toner', 'serum', 'moisturizer', 'sunscreen', 'treatment', 'exfoliant', 'mask', 'oil', 'eye', 'lip', 'other')),
  icon         text check (icon is null or icon ~ '^[a-z0-9-]{1,40}$'),     -- one of Dewly's icons; null = the category's
  tone         text check (tone is null or tone in ('peach', 'blush', 'sage', 'sand', 'sky', 'lilac')),
  ingredients  text check (ingredients is null or length(ingredients) <= 4000),
  started_on   date,
  stopped_on   date,
  effect       text check (effect is null or effect in ('helping', 'neutral', 'unsure', 'irritating')),
  notes        text check (notes is null or length(notes) <= 4000),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint products_dates check (stopped_on is null or started_on is null or stopped_on >= started_on)
);
create index products_user_idx on dewly.products (user_id);

-- Routine steps, morning ('am') or evening ('pm'). `days` lists the weekdays it's due (0 = Sunday).
create table dewly.routine_steps (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  slot        text not null check (slot in ('am', 'pm')),
  label       text not null check (length(trim(label)) between 1 and 60),
  product_id  uuid references dewly.products (id) on delete set null,
  days        smallint[] not null default '{0,1,2,3,4,5,6}',
  sort        smallint not null default 0,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint routine_days_shape check (days <@ array[0, 1, 2, 3, 4, 5, 6]::smallint[] and cardinality(days) between 1 and 7)
);
create index routine_steps_user_idx on dewly.routine_steps (user_id, slot, sort);

-- A step ticked off on a day. No row = not done; a due step with no row on a past day counts as missed.
create table dewly.routine_logs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  step_id     uuid not null references dewly.routine_steps (id) on delete cascade,
  day         date not null default current_date,
  done_at     timestamptz not null default now(),
  unique (step_id, day)
);
create index routine_logs_user_day_idx on dewly.routine_logs (user_id, day desc);

-- updated_at, owner-only row-level security and grants, the same for every table.
do $$
declare t text;
begin
  foreach t in array array['settings', 'checkins', 'photos', 'products', 'routine_steps', 'routine_logs'] loop
    if t in ('settings', 'checkins', 'products', 'routine_steps') then
      execute format('create trigger %1$s_touch_updated_at before update on dewly.%1$s
                      for each row execute function dewly.touch_updated_at()', t);
    end if;
    execute format('alter table dewly.%s enable row level security', t);
    execute format('create policy "Owner reads" on dewly.%s for select to authenticated
                    using ((select auth.uid()) = user_id)', t);
    execute format('create policy "Owner inserts" on dewly.%s for insert to authenticated
                    with check ((select auth.uid()) = user_id)', t);
    execute format('create policy "Owner updates" on dewly.%s for update to authenticated
                    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id)', t);
    execute format('create policy "Owner deletes" on dewly.%s for delete to authenticated
                    using ((select auth.uid()) = user_id)', t);
    execute format('revoke all on dewly.%s from anon', t);
    execute format('grant select, insert, update, delete on dewly.%s to authenticated', t);
    execute format('grant all on dewly.%s to service_role', t);
  end loop;
end;
$$;

-- A photo's file must sit in the owner's own folder.
alter table dewly.photos add constraint photos_path_owner check (split_part(path, '/', 1) = user_id::text);

-- RLS checks each row's owner, but a row could still point at someone else's row by id.
create function dewly.check_same_owner() returns trigger
language plpgsql set search_path = '' as $$
declare
  ok boolean := true;
begin
  -- each branch only reads the columns its own table has (a record field is resolved when the line runs)
  if tg_table_name = 'photos' then
    select exists (select 1 from dewly.checkins c where c.id = new.checkin_id and c.user_id = new.user_id and c.day = new.day) into ok;
  elsif tg_table_name = 'routine_steps' then
    if new.product_id is not null then
      select exists (select 1 from dewly.products p where p.id = new.product_id and p.user_id = new.user_id) into ok;
    end if;
  elsif tg_table_name = 'routine_logs' then
    select exists (select 1 from dewly.routine_steps s where s.id = new.step_id and s.user_id = new.user_id) into ok;
  end if;
  if not ok then
    raise exception 'dewly: % points at a row that is not this user''s', tg_table_name using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger photos_same_owner before insert or update on dewly.photos
  for each row execute function dewly.check_same_owner();
create trigger routine_steps_same_owner before insert or update on dewly.routine_steps
  for each row execute function dewly.check_same_owner();
create trigger routine_logs_same_owner before insert or update on dewly.routine_logs
  for each row execute function dewly.check_same_owner();

-- First sign-in: a settings row and a gentle starter routine. Safe to call every time; it does nothing
-- once the person has settings. Runs as the caller, so RLS still applies.
create function dewly.ensure_defaults() returns void
language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    raise exception 'dewly: not signed in' using errcode = '42501';
  end if;
  if exists (select 1 from dewly.settings where user_id = me) then
    return;
  end if;
  insert into dewly.settings (user_id) values (me);
  insert into dewly.routine_steps (user_id, slot, label, sort) values
    (me, 'am', 'Cleanse', 0),
    (me, 'am', 'Moisturize', 1),
    (me, 'am', 'Sunscreen', 2),
    (me, 'pm', 'Cleanse', 0),
    (me, 'pm', 'Treat', 1),
    (me, 'pm', 'Moisturize', 2);
end;
$$;
revoke all on function dewly.ensure_defaults() from public, anon;
grant execute on function dewly.ensure_defaults() to authenticated;

-- Photos: a private bucket, each person's files in their own folder.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dewly-photos', 'dewly-photos', false, 6291456, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy "Dewly: owner reads photos" on storage.objects for select to authenticated
  using (bucket_id = 'dewly-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Dewly: owner adds photos" on storage.objects for insert to authenticated
  with check (bucket_id = 'dewly-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Dewly: owner changes photos" on storage.objects for update to authenticated
  using (bucket_id = 'dewly-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Dewly: owner deletes photos" on storage.objects for delete to authenticated
  using (bucket_id = 'dewly-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
