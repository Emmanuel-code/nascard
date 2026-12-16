-- nascard org production slice (2026-12-16, fourth migration).
--
-- MIGRATION + DOCS ONLY. Companion doc:
-- docs/ORG-PRODUCTION-2026-12-16.md (deploy order, env flags,
-- verification ops, legal/licensing flags, offline gate limits).
-- Apply AFTER, in order:
--   20261213000000_phase2.sql
--   20261216000000_org_identity_payments.sql
--   20261216010000_reaudit_fixes.sql
--   20261216020000_org_create_idempotency.sql
-- and BEFORE deploying API code that reads/writes these columns,
-- tables, or RPCs.
--
-- Idempotent: safe to re-run. Columns/tables/indexes use
-- IF NOT EXISTS, functions CREATE OR REPLACE, grants re-applied,
-- check constraints are dropped-if-exists and re-added canonically.
-- The deliberate exceptions fail LOUDLY: rows outside a widened
-- status set, duplicate claim/staff codes, or an organizations.id
-- type this file does not expect. Fix the data by hand (cleanup
-- queries in the section comments), then re-run the whole file.
--
-- ═══════════════════════════════════════════════════════════════════
-- ⚠️  NOTHING HERE MAKES ORGS PRODUCTION-SAFE BY ITSELF.
-- ⚠️  Withdrawals stay OFF (ENABLE_WITHDRAWALS unset) and real-money
-- ⚠️  org balances stay zero until the doc's smoke test passes on
-- ⚠️  the live database AND the legal/licensing flags in the doc
-- ⚠️  (Bank of Ghana PSP/e-money custody, Data Protection Act,
-- ⚠️  Play Billing, account deletion) are cleared by a human.
-- ⚠️  Code cannot clear those. Do not present this slice to
-- ⚠️  partners/funders/pilots as production-secure.
-- ═══════════════════════════════════════════════════════════════════
--
-- ID types: organizations.id / org_members.id / org_members.org_id
-- are TEXT in this codebase (API cappedString ids, RPCs take
-- p_org_id text and compare o.id::text). New org_id columns are
-- therefore text with a real FK to organizations(id). Section 0
-- verifies that assumption and raises instead of guessing.

create extension if not exists pgcrypto;

-- ═══════════════════════════════════════════════════════════════════════
-- 0. Preflight: base tables + id type (fail loudly, never guess)
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  v_id_type text;
begin
  if to_regclass('public.organizations') is null then
    raise exception
      'organizations table absent — apply the earlier migrations / base schema first, then re-run this file.';
  end if;
  if to_regclass('public.org_members') is null then
    raise exception
      'org_members table absent — apply the earlier migrations / base schema first, then re-run this file.';
  end if;

  select data_type into v_id_type
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'organizations'
    and column_name = 'id';

  if v_id_type not in ('text', 'character varying') then
    raise exception
      'organizations.id is type %, expected text/varchar. The org_id FK columns in this migration are text; adjust them to match organizations.id before re-running. Do NOT drop the FKs to make it pass.',
      v_id_type;
  end if;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Organizations: verification, join approval, payout cooling
-- ═══════════════════════════════════════════════════════════════════════
-- verification_status lifecycle:
--   unverified -> pending (manager requested, verification_requested_at)
--   pending    -> verified (platform admin; verified_at + note)
--   pending    -> rejected (note carries the reason shown to manager)
--   verified   -> suspended (fraud/abuse/name-report action)
--   rejected/suspended -> pending (re-request after fixing the cause)
-- Existing orgs land on 'unverified'. They are NOT grandfathered to
-- verified: fee collection for unverified orgs is an explicit env
-- decision (ALLOW_UNVERIFIED_ORG_FEES, see doc), never a silent
-- default this migration smuggles in.
-- join_approval_required: manager must approve each join (members
--   land in status 'pending') instead of instant activation.
-- payout_destination_bound_at / payout_cooling_until: when the
--   payout bank/MoMo destination was bound/changed, and until when
--   payouts to it are blocked (cooling-off against account-takeover
--   payout redirection). The API sets cooling on every destination
--   change; reserve_org_payout() enforces it in the database too.
alter table public.organizations
  add column if not exists verification_status text not null default 'unverified',
  add column if not exists verification_requested_at timestamptz,
  add column if not exists verified_at timestamptz,
  add column if not exists verification_note text,
  add column if not exists join_approval_required boolean not null default false,
  add column if not exists payout_destination_bound_at timestamptz,
  add column if not exists payout_cooling_until timestamptz;

-- Backfill if a column pre-existed as nullable (re-run safe).
update public.organizations
set verification_status = 'unverified'
where verification_status is null or btrim(verification_status) = '';
update public.organizations
set join_approval_required = false
where join_approval_required is null;

-- Canonical verification_status check. No prior migration defined
-- one (checked 20261213/20261216000000/010000/020000); drop any
-- legacy check mentioning verification_status, whatever it was
-- named, then add the canonical one — same pattern the payments
-- status widening used. Rows outside the set fail loudly:
--   select verification_status, count(*) from public.organizations
--   group by 1;
do $$
declare
  con record;
begin
  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.organizations'::regclass
      and contype = 'c'
      and conname <> 'organizations_verification_status_check'
      and pg_get_constraintdef(oid) ilike '%verification_status%'
  loop
    execute format('alter table public.organizations drop constraint %I', con.conname);
    raise notice 'dropped legacy organizations verification_status check: %', con.conname;
  end loop;

  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.organizations'::regclass
      and conname = 'organizations_verification_status_check'
  ) then
    alter table public.organizations
      drop constraint organizations_verification_status_check;
  end if;
  alter table public.organizations
    add constraint organizations_verification_status_check
    check (verification_status in (
      'unverified', 'pending', 'verified', 'rejected', 'suspended'
    ));
end $$;

create index if not exists organizations_verification_status_idx
  on public.organizations (verification_status);

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Org members: widened status, consent, minors, claim, approval
-- ═══════════════════════════════════════════════════════════════════════
-- Status lifecycle (existing values preserved, three added):
--   pending   -> active (manager approval when join_approval_required,
--                or claim-code redemption) | rejected
--   active    -> expired | revoked | suspended
--   suspended -> active (reinstate) | revoked
--   rejected/expired/revoked are terminal for that row; a rejoin is
--   a new row (the active-email unique index already allows that).
-- consent_at / privacy_version: when the member accepted, and which
--   privacy notice version they accepted. Evidence, not decoration:
--   a member row with consent_at null was created by a path that did
--   not record consent — treat as a bug, not a backfill candidate.
-- is_minor + guardian_*: school/club orgs enrol minors. Guardian
--   name/contact/consent time are recorded at join; the API must
--   refuse a minor join without them (DB stores, API enforces —
--   a CHECK here would break legacy rows, so it is deliberately
--   not one; see doc).
-- claim_code_hash / claim_expires_at / claimed_at: single-use code
--   (hash only, never the raw code) letting a member created by the
--   manager claim their pass. Hash is unique where present.
-- approved_at / approved_by / rejection_reason: join-approval audit
--   trail on the row itself (org_audit_log carries the full trail).
alter table public.org_members
  add column if not exists consent_at timestamptz,
  add column if not exists privacy_version text,
  add column if not exists is_minor boolean not null default false,
  add column if not exists guardian_name text,
  add column if not exists guardian_contact text,
  add column if not exists guardian_consent_at timestamptz,
  add column if not exists claim_code_hash text,
  add column if not exists claim_expires_at timestamptz,
  add column if not exists claimed_at timestamptz,
  add column if not exists approved_at timestamptz,
  add column if not exists approved_by text,
  add column if not exists rejection_reason text;

update public.org_members
set is_minor = false
where is_minor is null;

-- Widen the member status check. No prior migration in this repo
-- defines one (the base org_members table predates the migrations;
-- the API writes active/expired/revoked today), so the live DB may
-- hold a check under any name — or none. Drop every CHECK that
-- mentions status (payments-widening pattern), then add the
-- canonical org_members_status_check. Rows outside the widened set
-- fail loudly; inspect first:
--   select status, count(*) from public.org_members group by 1;
-- Map each legacy value by hand; do not blanket-update member rows.
do $$
declare
  con record;
begin
  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.org_members'::regclass
      and contype = 'c'
      and conname <> 'org_members_status_check'
      and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.org_members drop constraint %I', con.conname);
    raise notice 'dropped legacy org_members status check: %', con.conname;
  end loop;

  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.org_members'::regclass
      and conname = 'org_members_status_check'
  ) then
    alter table public.org_members drop constraint org_members_status_check;
  end if;
  alter table public.org_members
    add constraint org_members_status_check
    check (status in (
      'active', 'expired', 'revoked',
      'pending', 'rejected', 'suspended'
    ));
end $$;

-- Indexes: approval queue + status filters, email lookup across ALL
-- statuses (the earlier org_members_org_email_idx keys on
-- lower(btrim(member_email)); this one is lower(member_email) as
-- specified — keep both, they serve different query shapes), and
-- claim-code redemption. Claim hash is UNIQUE where present: one
-- live code, one member; duplicates fail loudly:
--   select claim_code_hash, count(*), array_agg(id)
--   from public.org_members
--   where claim_code_hash is not null and btrim(claim_code_hash) <> ''
--   group by 1 having count(*) > 1;
create index if not exists org_members_org_status_idx
  on public.org_members (org_id, status);
create index if not exists org_members_org_lower_email_idx
  on public.org_members (org_id, lower(member_email));
create unique index if not exists org_members_claim_code_hash_unique_idx
  on public.org_members (claim_code_hash)
  where claim_code_hash is not null and btrim(claim_code_hash) <> '';

-- ═══════════════════════════════════════════════════════════════════════
-- 3. org_staff: delegated scanner/admin/viewer access per org
-- ═══════════════════════════════════════════════════════════════════════
-- A staff row is a named delegate (gate scanner, co-admin, viewer)
-- who does NOT hold the manager PIN/JWT. code_hash is the hash of
-- their short-lived access code (raw code shown once, never stored);
-- code_expires_at + revoked_at bound it. role is checked in the DB.
-- email may be null for label-only gate staff ("Gate 2 scanner").
-- (org_id, code_hash) is UNIQUE where a code exists: two staff rows
-- in one org must never share a code, or scan attribution is a lie.
create table if not exists public.org_staff (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references public.organizations (id) on delete cascade,
  email text,
  label text,
  role text not null check (role in ('scanner', 'admin', 'viewer')),
  code_hash text,
  code_expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists org_staff_org_code_hash_unique_idx
  on public.org_staff (org_id, code_hash)
  where code_hash is not null and btrim(code_hash) <> '';
create index if not exists org_staff_org_created_idx
  on public.org_staff (org_id, created_at desc);

-- ═══════════════════════════════════════════════════════════════════════
-- 4. org_audit_log: who did what to an org (append-only by policy)
-- ═══════════════════════════════════════════════════════════════════════
-- actor_type suggested values: 'manager' | 'staff' | 'platform_admin'
-- | 'member' | 'system' | 'anonymous'. Deliberately NO check
-- constraint: a new actor type must never make an audit insert fail
-- (losing the audit row is worse than a new label). Same reasoning
-- for action/target_type free text. metadata is jsonb — NEVER put
-- raw PINs, codes, tokens, full account numbers, or guardian
-- contacts in it; ids, statuses, and masked values only.
-- Append-only is enforced by the API never updating/deleting and by
-- service-role-only access (section 8); there is no DB trigger
-- pretending otherwise.
create table if not exists public.org_audit_log (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references public.organizations (id) on delete cascade,
  actor_type text not null,
  actor_id text,
  action text not null,
  target_type text,
  target_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists org_audit_log_org_created_idx
  on public.org_audit_log (org_id, created_at desc);

-- ═══════════════════════════════════════════════════════════════════════
-- 5. org_scan_log: gate scan outcomes (incl. offline-synced scans)
-- ═══════════════════════════════════════════════════════════════════════
-- result suggested values: 'admitted' | 'denied' | 'duplicate' |
-- 'expired' | 'revoked' | 'suspended' | 'unknown'. reason carries
-- the human/API detail. actor_type: 'manager' | 'staff' | 'system'.
-- member_id is plain text with NO FK on purpose: scan evidence must
-- survive member deletion, and offline scans may reference a member
-- the server has since removed. created_at is server receipt time;
-- if the API records device scan time, it belongs in reason/metadata
-- of a future column, not backdated into created_at.
create table if not exists public.org_scan_log (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references public.organizations (id) on delete cascade,
  member_id text,
  result text not null,
  reason text,
  actor_type text,
  created_at timestamptz not null default now()
);

create index if not exists org_scan_log_org_created_idx
  on public.org_scan_log (org_id, created_at desc);
create index if not exists org_scan_log_member_created_idx
  on public.org_scan_log (member_id, created_at desc)
  where member_id is not null;

-- ═══════════════════════════════════════════════════════════════════════
-- 6. org_payouts: one row per payout attempt, idempotent by key
-- ═══════════════════════════════════════════════════════════════════════
-- idempotency_key UNIQUE and reference UNIQUE (both global): a
-- retried payout request can never mint a second payout row, and a
-- Paystack transfer reference can never be booked twice. This table
-- plus reserve_org_payout() (section 9) is the ONLY payout path —
-- never debit net_balance for a payout without a row here.
-- status lifecycle: reserved -> processing -> settled
--                   reserved/processing -> failed | reversed
-- (free text, no check: provider states evolve; the API owns the
-- state machine, the unique keys own idempotency).
-- amount_ghs is GHS major units (cedis), matching net_balance.
-- account_number_masked only — the full destination lives with
-- Paystack / the org's bound destination, never in this log table.
create table if not exists public.org_payouts (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references public.organizations (id) on delete cascade,
  idempotency_key text not null unique,
  reference text not null unique,
  amount_ghs numeric(12, 2) not null check (amount_ghs > 0),
  status text not null default 'reserved',
  transfer_code text,
  bank_code text,
  account_number_masked text,
  created_at timestamptz not null default now(),
  settled_at timestamptz
);

create index if not exists org_payouts_org_created_idx
  on public.org_payouts (org_id, created_at desc);
create index if not exists org_payouts_org_status_idx
  on public.org_payouts (org_id, status);

-- ═══════════════════════════════════════════════════════════════════════
-- 7. org_name_reports: impersonation / name-abuse reports
-- ═══════════════════════════════════════════════════════════════════════
-- Anyone can report an org name (school/church/club impersonation).
-- status lifecycle: open -> reviewing -> actioned | dismissed
-- (free text, default 'open'; platform-admin ops own transitions —
-- see doc). reporter_email is PII: service-role only (section 8),
-- never expose it to the reported org's manager.
create table if not exists public.org_name_reports (
  id uuid primary key default gen_random_uuid(),
  org_id text not null references public.organizations (id) on delete cascade,
  reporter_email text,
  reason text,
  status text not null default 'open',
  created_at timestamptz not null default now()
);

create index if not exists org_name_reports_org_created_idx
  on public.org_name_reports (org_id, created_at desc);
create index if not exists org_name_reports_status_created_idx
  on public.org_name_reports (status, created_at desc);

-- ═══════════════════════════════════════════════════════════════════════
-- 8. RLS + revoke: service-role only, nothing for anon/authenticated
-- ═══════════════════════════════════════════════════════════════════════
-- Same posture as every money/identity table before this: RLS on,
-- NO policies, all privileges revoked from anon/authenticated/public.
-- The API uses the service-role key (bypasses RLS) and authorizes
-- per route. Staff code hashes, claim hashes, guardian contacts,
-- payout rows, audit/scan logs, and reporter emails must never be
-- reachable through PostgREST with a user JWT or the anon key.
-- organizations/org_members are re-asserted too (new columns inherit
-- table privileges, but this file must be safe standalone).
do $$
declare
  t text;
begin
  foreach t in array array[
    'organizations', 'org_members',
    'org_staff', 'org_audit_log', 'org_scan_log',
    'org_payouts', 'org_name_reports'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on table public.%I from anon', t);
      execute format('revoke all on table public.%I from authenticated', t);
      execute format('revoke all on table public.%I from public', t);
    else
      raise notice 'table public.% absent — skipping RLS/revoke', t;
    end if;
  end loop;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 9. Payout RPCs (service-role only): available balance + atomic reserve
-- ═══════════════════════════════════════════════════════════════════════
-- Amounts are GHS major units, NOT pesewas (matching net_balance).
--
-- org_available_payout_balance(p_org_id, p_reserve_pct default 10)
--   -> numeric
--   What may leave the org right now: net_balance minus a reserve
--   holdback (default 10%, env PAYOUT_RESERVE_PCT — the API
--   passes its configured value; the DB default is only a floor
--   for direct calls). The reserve exists so refunds/disputes
--   landing after a payout have something to claw back from.
--   Floored to the pesewa, never negative, 0 for unknown org.
--   In-flight payouts are already debited from net_balance by
--   reserve_org_payout, so they are not subtracted twice.
--
-- reserve_org_payout(p_org_id, p_amount, p_idempotency_key,
--                    p_reference, p_bank_code, p_account_number_masked,
--                    p_reserve_pct default 10) -> text
--   ONE transaction: claim the idempotency key + reference, check
--   verification + cooling + available balance, debit net_balance,
--   increment total_withdrawn, insert the org_payouts row as
--   'reserved'. Returns exactly one of:
--     'reserved'     — this call reserved it; caller may now call
--                      Paystack. Do NOT debit again. On provider
--                      failure: mark the row 'failed' AND call
--                      release_org_withdrawal(p_org_id, p_amount)
--                      as an explicit reconciliation step.
--     'replay'       — idempotency_key or reference already exists;
--                      NO money moved by this call. Caller must read
--                      the existing org_payouts row and return its
--                      state, never start a second transfer.
--     'unverified'   — org verification_status <> 'verified'.
--     'cooling'      — payout_cooling_until is in the future.
--     'insufficient' — amount exceeds available balance (after the
--                      reserve holdback).
--     'not_found'    — no such org.
--   Raises only on programmer error (null/non-positive amount,
--   blank key/reference, reserve pct outside 0..90) so those can
--   never be mistaken for a business outcome.
--   NOTE: this RPC does not check ENABLE_WITHDRAWALS — that env
--   gate lives in the API and must be checked BEFORE calling.
--   The DB gates (verified + cooling + reserve) are defence in
--   depth, not a substitute for the env switch staying off.
--
-- SECURITY DEFINER + empty search_path + fully qualified names.
-- EXECUTE revoked from public/anon/authenticated, granted only to
-- service_role: these move money and must never be callable through
-- PostgREST with a user JWT or the anon key.

create or replace function public.org_available_payout_balance(
  p_org_id text,
  p_reserve_pct numeric default 10
) returns numeric
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_net numeric;
begin
  if p_reserve_pct is null or p_reserve_pct < 0 or p_reserve_pct > 90 then
    raise exception 'org_available_payout_balance: p_reserve_pct must be 0..90 (got %)', p_reserve_pct;
  end if;

  select coalesce(o.net_balance, 0) into v_net
  from public.organizations o
  where o.id::text = p_org_id;

  if not found then
    return 0;
  end if;

  return floor(greatest(v_net, 0) * (1 - p_reserve_pct / 100) * 100) / 100;
end;
$$;

create or replace function public.reserve_org_payout(
  p_org_id text,
  p_amount numeric,
  p_idempotency_key text,
  p_reference text,
  p_bank_code text default null,
  p_account_number_masked text default null,
  p_reserve_pct numeric default 10
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org record;
  v_available numeric;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'reserve_org_payout: p_amount must be > 0 (got %)', p_amount;
  end if;
  if p_idempotency_key is null or btrim(p_idempotency_key) = '' then
    raise exception 'reserve_org_payout: p_idempotency_key must be non-blank';
  end if;
  if p_reference is null or btrim(p_reference) = '' then
    raise exception 'reserve_org_payout: p_reference must be non-blank';
  end if;
  if p_reserve_pct is null or p_reserve_pct < 0 or p_reserve_pct > 90 then
    raise exception 'reserve_org_payout: p_reserve_pct must be 0..90 (got %)', p_reserve_pct;
  end if;

  -- Replay first: an existing key/reference means this payout was
  -- already claimed. Move no money, whatever state it is in.
  if exists (
    select 1 from public.org_payouts p
    where p.idempotency_key = p_idempotency_key
       or p.reference = p_reference
  ) then
    return 'replay';
  end if;

  -- Lock the org row so concurrent reserves serialize on balance,
  -- verification, and cooling state.
  select o.id, o.net_balance, o.verification_status, o.payout_cooling_until
    into v_org
  from public.organizations o
  where o.id::text = p_org_id
  for update;

  if not found then
    return 'not_found';
  end if;
  if coalesce(v_org.verification_status, 'unverified') <> 'verified' then
    return 'unverified';
  end if;
  if v_org.payout_cooling_until is not null
     and v_org.payout_cooling_until > now() then
    return 'cooling';
  end if;

  v_available := floor(
    greatest(coalesce(v_org.net_balance, 0), 0)
    * (1 - p_reserve_pct / 100) * 100
  ) / 100;
  if p_amount > v_available then
    return 'insufficient';
  end if;

  -- Claim + debit in this same transaction. The unique constraints
  -- are the backstop if two reserves race past the replay check:
  -- the loser's insert raises unique_violation and its debit rolls
  -- back with the transaction. Callers must treat a unique
  -- violation from this RPC as 'replay' and re-read the row.
  insert into public.org_payouts (
    org_id, idempotency_key, reference, amount_ghs, status,
    bank_code, account_number_masked
  ) values (
    p_org_id, p_idempotency_key, p_reference, p_amount, 'reserved',
    p_bank_code, p_account_number_masked
  );

  update public.organizations o
  set net_balance     = coalesce(o.net_balance, 0) - p_amount,
      total_withdrawn = coalesce(o.total_withdrawn, 0) + p_amount
  where o.id::text = p_org_id;

  return 'reserved';
end;
$$;

revoke all on function public.org_available_payout_balance(text, numeric)
  from public, anon, authenticated;
revoke all on function public.reserve_org_payout(text, numeric, text, text, text, text, numeric)
  from public, anon, authenticated;

grant execute on function public.org_available_payout_balance(text, numeric)
  to service_role;
grant execute on function public.reserve_org_payout(text, numeric, text, text, text, text, numeric)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- Verification (run by hand after applying; all should hold)
-- ═══════════════════════════════════════════════════════════════════════
--   -- New columns exist:
--   select column_name from information_schema.columns
--   where table_schema = 'public' and table_name = 'organizations'
--     and column_name in ('verification_status',
--       'verification_requested_at', 'verified_at', 'verification_note',
--       'join_approval_required', 'payout_destination_bound_at',
--       'payout_cooling_until');
--   select column_name from information_schema.columns
--   where table_schema = 'public' and table_name = 'org_members'
--     and column_name in ('consent_at', 'privacy_version', 'is_minor',
--       'guardian_name', 'guardian_contact', 'guardian_consent_at',
--       'claim_code_hash', 'claim_expires_at', 'claimed_at',
--       'approved_at', 'approved_by', 'rejection_reason');
--   -- Canonical checks:
--   select pg_get_constraintdef(oid) from pg_constraint
--   where conname in ('organizations_verification_status_check',
--                     'org_members_status_check');
--   -- New tables exist, RLS on:
--   select relname, relrowsecurity from pg_class
--   where relnamespace = 'public'::regnamespace
--     and relname in ('org_staff', 'org_audit_log', 'org_scan_log',
--                     'org_payouts', 'org_name_reports');
--   -- No anon/authenticated/PUBLIC table grants on the new tables:
--   select table_name, grantee, privilege_type
--   from information_schema.role_table_grants
--   where table_schema = 'public'
--     and table_name in ('org_staff', 'org_audit_log', 'org_scan_log',
--                        'org_payouts', 'org_name_reports')
--     and grantee in ('anon', 'authenticated', 'PUBLIC');
--   -- (expect zero rows)
--   -- Payout RPCs not executable by anon/authenticated/PUBLIC:
--   select routine_name, grantee from information_schema.routine_privileges
--   where routine_schema = 'public'
--     and routine_name in ('org_available_payout_balance',
--                          'reserve_org_payout')
--     and grantee in ('anon', 'authenticated', 'PUBLIC');
--   -- (expect zero rows)
--   -- Every existing org starts unverified (no silent grandfathering):
--   select verification_status, count(*) from public.organizations
--   group by 1;
