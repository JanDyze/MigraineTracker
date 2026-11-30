-- Gallery and pictures. Run: docker exec -i supabase_db_MigraineTracker psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/manna_gallery.sql
begin;
do $$
declare
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  ga uuid; gb uuid; pl uuid; pe uuid; acc uuid; t uuid;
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

  -- deleting a gallery image clears its uses
  delete from manna.gallery where id = ga;
  assert (select picture from manna.places where id = pl) is null, 'place picture cleared';
  assert (select picture from manna.people where id = pe) is null, 'person picture cleared';
  assert (select picture from manna.transactions where id = t) is null, 'entry picture cleared';
end $$;

-- the gallery is owner-only
set local role authenticated;
do $$ begin
  assert (select count(*) from manna.gallery) = 0, 'anonymous-ish session sees no gallery rows';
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
select 'manna_gallery: all checks passed' as result;
