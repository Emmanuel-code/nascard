-- nascard phase 2 (2026-12-13): JWT org ownership, payments ledger,
-- org tier expiry, expiring share links, manager PIN email-OTP reset.
--
-- Idempotent: safe to run more than once (IF NOT EXISTS throughout).
-- Apply in the Supabase SQL editor (or supabase db push) BEFORE setting
-- MANAGER_AUTH_MODE=jwt, PAYMENTS_LEDGER_REQUIRED=true or
-- STATIC_QR_REVOKED=true. The API tolerates this migration being
-- absent (dual PIN auth, legacy replay checks, honest 503s on the new
-- share-link / PIN-reset / claim surfaces), so code and migration can
-- land in either order; migration-first is preferred.
--
-- RLS is enabled on every new table with NO public policies: the anon
-- and authenticated roles get nothing. The API uses the service-role
-- key (which bypasses RLS) and does its own authorization per route.

create extension if not exists pgcrypto;

-- ─── Organizations: ownership + tier expiry ──────────────────────────────────
-- manager_user_id: Supabase Auth user id of the claiming manager.
--   Null = unclaimed (PIN-only in dual mode; claim requires PIN + JWT).
-- tier_expires_at: when a paid tier lapses. Null on a paid tier means
--   legacy/grandfathered (granted before phase 2); the API does not
--   auto-downgrade those rows — backfill an expiry manually per org.

alter table if exists public.organizations
  add column if not exists manager_user_id uuid,
  add column if not exists tier_expires_at timestamptz;

create index if not exists organizations_manager_user_id_idx
  on public.organizations (manager_user_id)
  where manager_user_id is not null;

create index if not exists organizations_tier_expires_at_idx
  on public.organizations (tier_expires_at)
  where tier_expires_at is not null;

-- ─── Payments ledger ─────────────────────────────────────────────────────────
-- One row per successful grant (pro / org / member), claimed before the
-- grant is applied. paystack_reference is UNIQUE: a second claim is a
-- unique-violation, which the API treats as replay (same identity =
-- idempotent retry, different identity = 409 reject).

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  paystack_reference text not null unique,
  kind text not null check (kind in ('pro', 'org', 'member')),
  amount_pesewas bigint not null check (amount_pesewas > 0),
  currency text not null default 'GHS',
  email text,
  org_id text,
  member_id text,
  status text not null default 'successful',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists payments_kind_created_at_idx
  on public.payments (kind, created_at desc);
create index if not exists payments_org_id_idx
  on public.payments (org_id)
  where org_id is not null;
create index if not exists payments_email_idx
  on public.payments (email)
  where email is not null;

alter table public.payments enable row level security;
-- No policies on purpose: service-role only.

-- ─── Expiring share links ────────────────────────────────────────────────────
-- Only SHA-256 hashes of the token and revoke secret are stored; the
-- raw values are returned to the creator exactly once. Payload is a
-- server-whitelisted display subset (no image URIs, notes or tokens).

create table if not exists public.share_links (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  revoke_secret_hash text not null,
  payload jsonb not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists share_links_expires_at_idx
  on public.share_links (expires_at);

alter table public.share_links enable row level security;
-- No policies on purpose: service-role only.

-- ─── Manager PIN resets (email OTP) ──────────────────────────────────────────
-- code_hash = SHA-256(org_id || ':' || 6-digit code). 15-minute expiry,
-- attempts capped at 5 by the API, consumed_at set on use / lockout /
-- supersession (single-use).

create table if not exists public.manager_pin_resets (
  id uuid primary key default gen_random_uuid(),
  org_id text not null,
  email text not null,
  code_hash text not null,
  attempts integer not null default 0 check (attempts >= 0),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists manager_pin_resets_org_created_idx
  on public.manager_pin_resets (org_id, created_at desc);

alter table public.manager_pin_resets enable row level security;
-- No policies on purpose: service-role only.
