-- Adds a dedicated column to track processed Cakto purchases, so the
-- cakto-webhook function never creates duplicate accounts or sends the
-- welcome e-mail twice for the same sale.
alter table public.purchases
  add column if not exists cakto_order_id text unique;
