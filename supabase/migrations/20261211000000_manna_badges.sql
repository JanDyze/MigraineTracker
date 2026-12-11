-- Manna: badges earned. Kept so a badge stays once earned, and so a few can be recorded directly (the secret tap one).
-- ensure_defaults() inserts only user_id, so a new settings row starts with '{}' (nothing earned yet).
alter table manna.settings add column if not exists badges jsonb not null default '{}'::jsonb check (jsonb_typeof(badges) = 'object');
comment on column manna.settings.badges is 'Badges earned: { key: ''YYYY-MM-DD'' } (the day it was earned).';

-- Adds badges to the saved ones in one statement, so two saves at once (two pages, a pat) both keep theirs:
-- a whole-map update would let the last write drop a badge the other had just added. A badge already saved keeps its
-- first date (p || badges: the saved map wins on a repeated key). Returns the map as saved.
create or replace function manna.add_badges(p jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  update manna.settings set badges = p || badges where user_id = auth.uid() returning badges;
$$;

revoke all on function manna.add_badges(jsonb) from public, anon;
grant execute on function manna.add_badges(jsonb) to authenticated;
