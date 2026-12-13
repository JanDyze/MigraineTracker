-- Dewly becomes a simple tracker: the products on the shelf and the routine. A product can now carry its own photo
-- (taken when it's added, and read by the dewly-analyze function to fill in the form) and its size.
-- Additive only: the journal tables from earlier stay, unused, with their data.

alter table dewly.products
  add column photo_path text check (photo_path is null or (split_part(photo_path, '/', 1) = user_id::text and length(photo_path) <= 200)),
  add column size text check (size is null or length(size) <= 40);
