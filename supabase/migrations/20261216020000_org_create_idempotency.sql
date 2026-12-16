-- Org creation idempotency (creation UI/UX audit, 2026-12-16).
-- A retry with the same client-generated key returns the org already
-- created instead of a duplicate / name-taken dead end.
-- Run BEFORE deploying the API code that reads/writes this column
-- (the API also falls back gracefully if it is missing).

alter table public.organizations
  add column if not exists create_idempotency_key text;

create unique index if not exists organizations_create_idempotency_key_uidx
  on public.organizations (create_idempotency_key)
  where create_idempotency_key is not null;
