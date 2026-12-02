-- KATY's past conversations. Run: docker exec -i supabase_db_MigraineTracker psql -U postgres -v ON_ERROR_STOP=1 < supabase/tests/manna_katy_chats.sql
begin;
do $$
declare
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  c uuid;
begin
  insert into auth.users (id, email, aud, role) values (a, 'chat-a@example.com', 'authenticated', 'authenticated'), (b, 'chat-b@example.com', 'authenticated', 'authenticated');
  insert into manna.katy_chats (user_id, title, lines) values (a, 'lunch 180', '[{"role":"user","text":"lunch 180","at":"2026-12-02T01:00:00Z"}]') returning id into c;
  insert into manna.katy_chats (user_id, title) values (b, 'B''s chat');

  -- an empty conversation is allowed; lines must be a list
  assert (select lines from manna.katy_chats where id = c) is not null, 'lines kept';
  begin insert into manna.katy_chats (user_id, lines) values (a, '{"role":"user"}'); raise exception 'non-array lines accepted';
  exception when check_violation then null; end;
  begin insert into manna.katy_chats (user_id, title) values (a, repeat('x', 121)); raise exception 'long title accepted';
  exception when check_violation then null; end;

  -- updated_at moves on change
  update manna.katy_chats set updated_at = '2000-01-01' where id = c;
  update manna.katy_chats set lines = lines || '[{"role":"katy","text":"Got it.","at":"2026-12-02T01:00:02Z"}]' where id = c;
  assert (select updated_at from manna.katy_chats where id = c) > '2000-01-02', 'updated_at should move';

  perform set_config('test.a', a::text, true);
  perform set_config('test.b', b::text, true);
end $$;

-- owner-only
set local role authenticated;
do $$ begin
  assert (select count(*) from manna.katy_chats) = 0, 'no JWT sees no chats';
end $$;
select set_config('request.jwt.claims', json_build_object('sub', current_setting('test.a'))::text, true);
do $$ begin
  assert (select count(*) from manna.katy_chats) = 1, 'A sees only their own chat';
  insert into manna.katy_chats (title) values ('new');
  assert (select count(*) from manna.katy_chats) = 2, 'A can add a chat';
  begin
    insert into manna.katy_chats (user_id, title) values (current_setting('test.b')::uuid, 'sneaky');
    raise exception 'A added a chat for B';
  exception when insufficient_privilege then null; end;
  update manna.katy_chats set title = 'mine now' where user_id::text = current_setting('test.b');
  delete from manna.katy_chats where user_id::text = current_setting('test.b');
end $$;
reset role;
do $$ begin
  assert (select title from manna.katy_chats where user_id::text = current_setting('test.b')) = 'B''s chat', 'B''s chat untouched by A';
end $$;
rollback;
