-- Gallery and pictures. Run: docker exec -i supabase_db_MigraineTracker psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/manna_gallery.sql
begin;
do $$
declare
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  ga uuid; gb uuid; pl uuid; pe uuid; acc uuid; t uuid; t2 uuid; pl2 uuid; pe2 uuid;
begin
  insert into auth.users (id, email, aud, role) values (a, 'gal-a@example.com', 'authenticated', 'authenticated'), (b, 'gal-b@example.com', 'authenticated', 'authenticated');
  insert into manna.gallery (user_id, path, label) values (a, a || '/x.jpg', 'Store') returning id into ga;
  insert into manna.gallery (user_id, path) values (b, b || '/y.jpg') returning id into gb;

  -- good shapes are accepted
  insert into manna.places (user_id, name, picture) values (a, 'Jollibee', 'brand:jollibee') returning id into pl;
  update manna.places set picture = 'icon:rice' where id = pl;
  update manna.places set picture = 'gallery:' || ga where id = pl;
  insert into manna.people (user_id, name, picture) values (a, 'Mama', 'gallery:' || ga) returning id into pe;

  -- bad shapes are refused
  begin update manna.places set picture = 'http://evil' where id = pl; raise exception 'bad shape accepted';
  exception when check_violation then null; end;
  begin update manna.places set picture = 'icon:Rice!' where id = pl; raise exception 'bad icon name accepted';
  exception when check_violation then null; end;

  -- someone else's gallery image is refused, on a row and inside items
  begin update manna.places set picture = 'gallery:' || gb where id = pl; raise exception 'foreign gallery on place accepted';
  exception when insufficient_privilege then null; end;
  insert into manna.accounts (user_id, name, kind, opening_balance, sort) values (a, 'Wallet', 'cash', 0, 0) returning id into acc;
  begin
    insert into manna.transactions (user_id, kind, amount, account_id, items) values (a, 'expense', 10, acc, jsonb_build_array(jsonb_build_object('name','x','amount',5,'category_id',null,'picture','gallery:' || gb)));
    raise exception 'foreign gallery in items accepted';
  exception when insufficient_privilege then null; end;
  insert into manna.transactions (user_id, kind, amount, account_id, picture, items) values (a, 'expense', 10, acc, 'gallery:' || ga, jsonb_build_array(jsonb_build_object('name','x','amount',5,'category_id',null,'picture','icon:rice'))) returning id into t;

  -- foreign gallery image on a person is refused too
  begin update manna.people set picture = 'gallery:' || gb where id = pe; raise exception 'foreign gallery on person accepted';
  exception when insufficient_privilege then null; end;

  -- an entry using the same image as its picture and in an item
  insert into manna.transactions (user_id, kind, amount, account_id, picture, items) values (a, 'expense', 20, acc, 'gallery:' || ga, jsonb_build_array(jsonb_build_object('name','y','amount',5,'picture','gallery:' || ga), jsonb_build_object('name','z','amount',15,'picture','icon:rice'))) returning id into t2;

  -- older photos pointing at the same file (and one pointing elsewhere)
  insert into manna.places (user_id, name, photo_path, picture) values (a, 'Old photo', a || '/x.jpg', 'icon:rice') returning id into pl2;
  insert into manna.people (user_id, name, photo_path) values (a, 'Other photo', a || '/z.jpg') returning id into pe2;

  -- deleting a gallery image clears its uses
  delete from manna.gallery where id = ga;
  assert (select photo_path from manna.places where id = pl2) is null, 'photo_path at the deleted file cleared';
  assert (select picture from manna.places where id = pl2) = 'icon:rice', 'unrelated picture kept';
  assert (select photo_path from manna.people where id = pe2) = a || '/z.jpg', 'other photo_path kept';
  assert (select picture from manna.transactions where id = t2) is null, 'entry picture cleared (both)';
  assert (select items -> 0 -> 'picture' from manna.transactions where id = t2) = 'null'::jsonb, 'item picture cleared';
  assert (select items -> 1 ->> 'picture' from manna.transactions where id = t2) = 'icon:rice', 'other item kept';
  update manna.transactions set note = 'still editable' where id = t2;
  assert (select picture from manna.places where id = pl) is null, 'place picture cleared';
  assert (select picture from manna.people where id = pe) is null, 'person picture cleared';
  assert (select picture from manna.transactions where id = t) is null, 'entry picture cleared';
end $$;

rollback;

-- the gallery is owner-only
begin;
do $$
declare a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
begin
  insert into auth.users (id, email, aud, role) values (a, 'gal-d@example.com', 'authenticated', 'authenticated'), (b, 'gal-e@example.com', 'authenticated', 'authenticated');
  insert into manna.gallery (user_id, path) values (a, a || '/x.jpg'), (b, b || '/y.jpg');
  perform set_config('test.a', a::text, true);
  perform set_config('test.b', b::text, true);
end $$;
set local role authenticated;
do $$ begin
  assert (select count(*) from manna.gallery) = 0, 'no JWT sees no gallery rows';
end $$;
select set_config('request.jwt.claims', json_build_object('sub', current_setting('test.a'))::text, true);
do $$ begin
  assert (select count(*) from manna.gallery) = 1, 'A sees exactly one gallery row';
  assert (select count(*) from manna.gallery where user_id::text = current_setting('test.a')) = 1, 'and it is A''s';
  begin perform manna.backfill_gallery(); raise exception 'authenticated ran backfill';
  exception when insufficient_privilege then null; end;
  -- A adds to their own folder, but not into B's
  insert into manna.gallery (path) values (current_setting('test.a') || '/mine.jpg');
  begin
    insert into manna.gallery (path) values (current_setting('test.b') || '/theirs.jpg');
    raise exception 'A inserted a gallery row in B''s folder';
  exception when insufficient_privilege then null; end;
  begin
    update manna.gallery set path = current_setting('test.b') || '/moved.jpg' where path = current_setting('test.a') || '/mine.jpg';
    raise exception 'A moved a gallery row into B''s folder';
  exception when insufficient_privilege then null; end;
end $$;
rollback;

-- backfill: photo_path became a gallery row and picture (run against a scratch copy of the logic)
begin;
do $$
declare u uuid := gen_random_uuid(); p uuid;
begin
  insert into auth.users (id, email, aud, role) values (u, 'gal-c@example.com', 'authenticated', 'authenticated');
  insert into manna.places (user_id, name, photo_path) values (u, 'Sari-sari', u || '/old.jpg') returning id into p;
  perform manna.backfill_gallery();
  assert (select picture from manna.places where id = p) = 'gallery:' || (select id from manna.gallery where user_id = u and path = u || '/old.jpg'), 'backfilled';
  perform manna.backfill_gallery();
  assert (select count(*) from manna.gallery where user_id = u) = 1, 'backfill is idempotent';
end $$;
rollback;
-- deleting a person whose gallery images are in use (places, people, entries and items) goes through
begin;
do $$
declare u uuid := gen_random_uuid(); g uuid; acc uuid; cat uuid;
begin
  insert into auth.users (id, email, aud, role) values (u, 'gal-f@example.com', 'authenticated', 'authenticated');
  insert into manna.gallery (user_id, path) values (u, u || '/x.jpg') returning id into g;
  insert into manna.accounts (user_id, name, kind, opening_balance, sort) values (u, 'Wallet', 'cash', 0, 0) returning id into acc;
  insert into manna.categories (user_id, name, kind, icon, sort) values (u, 'Food', 'expense', 'food', 0) returning id into cat;
  insert into manna.places (user_id, name, picture, photo_path) values (u, 'Store', 'gallery:' || g, u || '/x.jpg');
  insert into manna.people (user_id, name, picture) values (u, 'Ana', 'gallery:' || g);
  insert into manna.transactions (user_id, kind, amount, account_id, category_id, picture, items)
    values (u, 'expense', 10, acc, cat, 'gallery:' || g, jsonb_build_array(jsonb_build_object('name','x','amount',5,'category_id',cat,'picture','gallery:' || g)));
  delete from auth.users where id = u;
  assert not exists (select 1 from manna.gallery where user_id = u), 'gallery gone with the user';
  assert not exists (select 1 from manna.places where user_id = u), 'places gone with the user';
  assert not exists (select 1 from manna.transactions where user_id = u), 'entries gone with the user';
end $$;
rollback;
select 'manna_gallery: all checks passed' as result;
