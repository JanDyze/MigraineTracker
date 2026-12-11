-- Manna: badges earned. Kept so a badge stays once earned, and so a few can be recorded directly (the secret tap one).
-- ensure_defaults() inserts only user_id, so a new settings row starts with '{}' (nothing earned yet).
alter table manna.settings add column if not exists badges jsonb not null default '{}'::jsonb check (jsonb_typeof(badges) = 'object');
comment on column manna.settings.badges is 'Badges earned: { key: ''YYYY-MM-DD'' } (the day it was earned).';
