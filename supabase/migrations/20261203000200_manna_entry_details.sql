-- Manna: an entry's details. The short note stays its title ("Caramel macchiato", "Lunch"); details are a few
-- lines of context to keep with it ("split with Ana, she pays me back Friday"), shown in full when it's opened.
alter table manna.transactions
  add column details text check (details is null or length(details) <= 2000);

comment on column manna.transactions.details is 'Longer context kept with an entry; the short note stays its title.';
