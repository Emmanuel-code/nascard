-- nascard org identity + payments hardening (2026-12-16).
--
-- MIGRATION ONLY. No application code in this change. Companion doc:
-- docs/ORG-SECURITY-2026-12-16.md (deploy order, env flags, rotation,
-- smoke test). Apply AFTER 20261213000000_phase2.sql.
--
-- Idempotent-ish: safe to re-run. Columns use IF NOT EXISTS, indexes
-- IF NOT EXISTS, functions CREATE OR REPLACE, grants re-applied.
-- The one deliberate exception: unique indexes FAIL LOUDLY if existing
-- data contains duplicates. That is the point — silently keeping
-- duplicate invite codes / org names / payment references would leave
-- the identity and money holes this migration exists to close. If a
-- pre-flight check below raises, run the cleanup queries in the
-- comments, fix the data by hand, then re-run the whole file.
--
-- Nothing here proves production safety. Real-money org balances stay
-- zero and withdrawals stay off until the smoke test in the doc passes
-- on the live database.

create extension if not exists pgcrypto;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Organizations: normalized name, invite + PIN rotation tracking
-- ═══════════════════════════════════════════════════════════════════════
-- name_normalized: lower(trim(collapse-whitespace(name))). The API must
--   maintain it on create/rename with the same normalization (SQL here
--   is an approximation: it collapses ASCII whitespace runs only).
-- invite_expires_at: when the current invite_code stops working.
--   Null = no expiry recorded (legacy rows); rotation must set it.
-- invite_rotated_at / manager_pin_rotated_at: last rotation time.
--   Null = never rotated = legacy credential, must be rotated
--   (see doc). These columns are evidence, not enforcement.

alter table if exists public.organizations
  add column if not exists name_normalized text,
  add column if not exists invite_expires_at timestamptz,
  add column if not exists invite_rotated_at timestamptz,
  add column if not exists manager_pin_rotated_at timestamptz;

-- Backfill only where missing/blank, so re-running never overwrites a
-- value the API maintains with better normalization than this SQL.
update public.organizations
set name_normalized = lower(regexp_replace(btrim(name), '\s+', ' ', 'g'))
where (name_normalized is null or btrim(name_normalized) = '')
  and name is not null
  and btrim(name) <> '';

-- ── Pre-flight duplicate checks (fail loudly, with cleanup queries) ───
-- Cleanup — duplicate normalized org names:
--   select name_normalized, count(*), array_agg(id)
--   from public.organizations
--   where name_normalized is not null and btrim(name_normalized) <> ''
--   group by name_normalized having count(*) > 1;
--   -- Also check the computed form, in case a stored value is stale:
--   select lower(regexp_replace(btrim(name), '\s+', ' ', 'g')) as n,
--          count(*), array_agg(id)
--   from public.organizations where name is not null
--   group by 1 having count(*) > 1;
--   Fix by renaming/merging the duplicate orgs by hand. Do NOT just
--   tweak name_normalized to dodge the index — the display names are
--   what members see and what impersonation abuses.
--
-- Cleanup — duplicate invite codes (case-insensitive: the API looks
-- invite codes up with ILIKE, so 'ABC' and 'abc' are the same code):
--   select lower(invite_code) as code, count(*), array_agg(id)
--   from public.organizations
--   where invite_code is not null and btrim(invite_code) <> ''
--   group by 1 having count(*) > 1;
--   Fix by rotating the invite code on all but one org (and set
--   invite_rotated_at / invite_expires_at when you do).

do $$
declare
  dup_count bigint;
begin
  if to_regclass('public.organizations') is null then
    raise notice 'organizations table absent — skipping org identity checks';
    return;
  end if;

  select count(*) into dup_count from (
    select 1 from public.organizations
    where name_normalized is not null and btrim(name_normalized) <> ''
    group by name_normalized having count(*) > 1
  ) d;
  if dup_count > 0 then
    raise exception
      'DUPLICATE ORG NAMES: % normalized name(s) used by >1 organization. Run the cleanup queries in the header of section 1, rename/merge by hand, then re-run this migration.',
      dup_count;
  end if;

  select count(*) into dup_count from (
    select 1 from public.organizations
    where invite_code is not null and btrim(invite_code) <> ''
    group by lower(invite_code) having count(*) > 1
  ) d;
  if dup_count > 0 then
    raise exception
      'DUPLICATE INVITE CODES: % invite code(s) (case-insensitive) used by >1 organization. Run the cleanup queries in the header of section 1, rotate duplicates by hand, then re-run this migration.',
      dup_count;
  end if;
end $$;

-- Unique invite code, case-insensitive to match the API's ILIKE lookup.
-- Blank codes are excluded (treated as "no code", not a shared code).
create unique index if not exists organizations_invite_code_unique_idx
  on public.organizations (lower(invite_code))
  where invite_code is not null and btrim(invite_code) <> '';

create unique index if not exists organizations_name_normalized_unique_idx
  on public.organizations (name_normalized)
  where name_normalized is not null and btrim(name_normalized) <> '';

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Payments ledger: claim/update timestamps, widened status check
-- ═══════════════════════════════════════════════════════════════════════
-- claimed_at: when the reference was claimed (before the grant).
-- updated_at: last status transition (refund/dispute/failure...).
-- Status lifecycle: claimed -> successful | failed;
--                   successful -> refunded | disputed.
-- Existing rows from phase 2 default to 'successful' and stay valid.
--
-- Cleanup — rows whose status is outside the widened set (adding the
-- check constraint will fail loudly on these):
--   select status, count(*) from public.payments
--   where status not in ('claimed','successful','refunded','disputed','failed')
--   group by status;
--   Map each legacy value to the correct lifecycle state by hand;
--   do not blanket-update money rows without checking Paystack.

do $$
declare
  had_claimed_at boolean;
  con record;
begin
  if to_regclass('public.payments') is null then
    raise notice 'payments table absent — apply phase2 migration first; skipping section 2';
    return;
  end if;

  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'payments'
      and column_name = 'claimed_at'
  ) into had_claimed_at;

  alter table public.payments
    add column if not exists claimed_at timestamptz default now(),
    add column if not exists updated_at timestamptz default now();

  -- First run only: existing rows were claimed when created, not now.
  -- (Guarded so a re-run never rewrites real claim times.)
  if not had_claimed_at then
    update public.payments
    set claimed_at = created_at, updated_at = created_at
    where created_at is not null;
  end if;

  -- Widen the status check carefully: drop any pre-existing CHECK that
  -- constrains status (whatever it was named / however it was phrased
  -- in the live DB), then add the canonical one. Constraints that do
  -- not mention status (kind, amount_pesewas, ...) are left alone.
  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.payments'::regclass
      and contype = 'c'
      and conname <> 'payments_status_check'
      and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.payments drop constraint %I', con.conname);
    raise notice 'dropped legacy payments status check: %', con.conname;
  end loop;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.payments'::regclass
      and conname = 'payments_status_check'
  ) then
    alter table public.payments
      add constraint payments_status_check
      check (status in ('claimed', 'successful', 'refunded', 'disputed', 'failed'));
  end if;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. Pro subscriptions: one row per email, one grant per reference
-- ═══════════════════════════════════════════════════════════════════════
-- Email uniqueness is case-insensitive (the API normalizes email; the
-- index makes the database enforce what the API assumes). Reference
-- uniqueness makes a Paystack reference single-use at the DB level,
-- not just in application checks.
--
-- Cleanup — duplicate pro emails / references:
--   select lower(btrim(email)) as e, count(*), array_agg(reference)
--   from public.pro_subscriptions
--   where email is not null and btrim(email) <> ''
--   group by 1 having count(*) > 1;
--   select reference, count(*), array_agg(email)
--   from public.pro_subscriptions
--   where reference is not null and btrim(reference) <> ''
--   group by reference having count(*) > 1;
--   Keep the row with the latest real expiry per email; a reference
--   appearing under two emails means a replay or a manual edit —
--   check Paystack before deleting anything.

do $$
declare
  dup_count bigint;
begin
  if to_regclass('public.pro_subscriptions') is null then
    raise notice 'pro_subscriptions table absent — skipping section 3';
    return;
  end if;

  select count(*) into dup_count from (
    select 1 from public.pro_subscriptions
    where email is not null and btrim(email) <> ''
    group by lower(btrim(email)) having count(*) > 1
  ) d;
  if dup_count > 0 then
    raise exception
      'DUPLICATE PRO EMAILS: % email(s) (case-insensitive) have >1 pro_subscriptions row. Run the cleanup queries in the header of section 3, merge by hand, then re-run this migration.',
      dup_count;
  end if;

  select count(*) into dup_count from (
    select 1 from public.pro_subscriptions
    where reference is not null and btrim(reference) <> ''
    group by reference having count(*) > 1
  ) d;
  if dup_count > 0 then
    raise exception
      'DUPLICATE PRO REFERENCES: % Paystack reference(s) appear on >1 pro_subscriptions row. Run the cleanup queries in the header of section 3, check Paystack, then re-run this migration.',
      dup_count;
  end if;

  execute 'create unique index if not exists pro_subscriptions_email_unique_idx
             on public.pro_subscriptions (lower(btrim(email)))
             where email is not null and btrim(email) <> ''''';
  execute 'create unique index if not exists pro_subscriptions_reference_unique_idx
             on public.pro_subscriptions (reference)
             where reference is not null and btrim(reference) <> ''''';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. Org members: single-use payment reference, one active pass/email
-- ═══════════════════════════════════════════════════════════════════════
-- paystack_reference unique where present: one payment, one member
-- pass, enforced by the database even if two verify/webhook calls race.
-- (org_id, lower(member_email)) unique among ACTIVE members: the same
-- email cannot hold two live passes in one org; expired/revoked rows
-- do not block a legitimate rejoin.
--
-- Cleanup — duplicate member payment references:
--   select paystack_reference, count(*), array_agg(id)
--   from public.org_members
--   where paystack_reference is not null and btrim(paystack_reference) <> ''
--   group by paystack_reference having count(*) > 1;
-- Cleanup — duplicate active emails in one org:
--   select org_id, lower(btrim(member_email)) as e, count(*), array_agg(id)
--   from public.org_members
--   where status = 'active'
--     and member_email is not null and btrim(member_email) <> ''
--   group by org_id, 2 having count(*) > 1;
--   Expire/revoke the extra passes by hand (keep the paid, latest
--   one). A duplicated reference across two members means one payment
--   minted two passes — reconcile the org balance before deleting.

do $$
declare
  dup_count bigint;
begin
  if to_regclass('public.org_members') is null then
    raise notice 'org_members table absent — skipping section 4';
    return;
  end if;

  select count(*) into dup_count from (
    select 1 from public.org_members
    where paystack_reference is not null and btrim(paystack_reference) <> ''
    group by paystack_reference having count(*) > 1
  ) d;
  if dup_count > 0 then
    raise exception
      'DUPLICATE MEMBER PAYMENT REFERENCES: % Paystack reference(s) minted >1 member pass. Run the cleanup queries in the header of section 4, reconcile balances, then re-run this migration.',
      dup_count;
  end if;

  select count(*) into dup_count from (
    select 1 from public.org_members
    where status = 'active'
      and member_email is not null and btrim(member_email) <> ''
    group by org_id, lower(btrim(member_email)) having count(*) > 1
  ) d;
  if dup_count > 0 then
    raise exception
      'DUPLICATE ACTIVE MEMBER EMAILS: % (org, email) pair(s) hold >1 active pass. Run the cleanup queries in the header of section 4, expire the extras by hand, then re-run this migration.',
      dup_count;
  end if;

  execute 'create unique index if not exists org_members_paystack_reference_unique_idx
             on public.org_members (paystack_reference)
             where paystack_reference is not null and btrim(paystack_reference) <> ''''';
  execute 'create unique index if not exists org_members_active_email_unique_idx
             on public.org_members (org_id, lower(btrim(member_email)))
             where status = ''active''
               and member_email is not null and btrim(member_email) <> ''''';
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 5. RLS + revoke: service-role only, nothing for anon/authenticated
-- ═══════════════════════════════════════════════════════════════════════
-- The API connects with the service-role key (bypasses RLS) and does
-- its own authorization per route. Direct PostgREST access with the
-- anon or authenticated role must get nothing on money/identity
-- tables — no reads of PIN hashes, bank details, balances, emails.
-- Revoking table privileges blocks access even if a permissive policy
-- exists; policies are intentionally NOT dropped here (check them:
--   select tablename, policyname, roles, cmd from pg_policies
--   where schemaname = 'public';
-- and remove any anon/authenticated policy on these tables by hand).

do $$
declare
  t text;
begin
  foreach t in array array[
    'organizations', 'org_members', 'pro_subscriptions',
    'payments', 'share_links', 'manager_pin_resets'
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
-- 6. Atomic money RPCs (service-role only)
-- ═══════════════════════════════════════════════════════════════════════
-- These replace read-modify-write balance updates, which lose money
-- under concurrent verify/webhook calls. All amounts are GHS major
-- units (cedis, matching total_gross_revenue / platform_fee_collected
-- / net_balance), NOT pesewas. The caller converts and rounds first.
--
-- Contract:
--   credit_org_member_payment   — call AFTER inserting the member row
--     (it recounts active members). Raises on unknown org / bad
--     amounts so the caller cannot silently book money nowhere.
--   clawback_org_member_payment — refund/dispute reversal. Floors
--     every counter at 0: a clawback larger than the recorded balance
--     (e.g. after a withdrawal) must not drive the org negative in
--     the DB; the shortfall is a reconciliation item, not a negative
--     balance. Caller marks the member expired/revoked BEFORE calling
--     so the recount is correct, and updates payments.status.
--   reserve_org_withdrawal      — conditional debit: succeeds (true)
--     only if net_balance covers the amount, in one atomic UPDATE, so
--     two concurrent withdrawals cannot both pass a balance check.
--     On true, net_balance is debited AND total_withdrawn incremented:
--     the caller must NOT increment total_withdrawn again. If the
--     payout then fails at Paystack, the caller must re-credit
--     net_balance and decrement total_withdrawn (reconciliation —
--     there is deliberately no silent auto-reversal RPC).
--     Returns false (no exception) for insufficient funds, unknown
--     org, or non-positive amount.
--
-- SECURITY DEFINER + empty search_path + fully qualified names.
-- EXECUTE is revoked from public/anon/authenticated and granted only
-- to service_role: these functions move money and must never be
-- callable through PostgREST with a user JWT or the anon key.

create or replace function public.credit_org_member_payment(
  p_org_id text,
  p_gross numeric,
  p_fee numeric
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_gross is null or p_gross <= 0 then
    raise exception 'credit_org_member_payment: p_gross must be > 0 (got %)', p_gross;
  end if;
  if p_fee is null or p_fee < 0 or p_fee > p_gross then
    raise exception 'credit_org_member_payment: p_fee must be between 0 and p_gross (got fee %, gross %)', p_fee, p_gross;
  end if;

  update public.organizations o
  set total_gross_revenue    = coalesce(o.total_gross_revenue, 0) + p_gross,
      platform_fee_collected = coalesce(o.platform_fee_collected, 0) + p_fee,
      net_balance            = coalesce(o.net_balance, 0) + (p_gross - p_fee),
      active_member_count    = (
        select count(*) from public.org_members m
        where m.org_id::text = p_org_id and m.status = 'active'
      )
  where o.id::text = p_org_id;

  if not found then
    raise exception 'credit_org_member_payment: organization % not found', p_org_id;
  end if;
end;
$$;

create or replace function public.clawback_org_member_payment(
  p_org_id text,
  p_gross numeric,
  p_fee numeric
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_gross is null or p_gross <= 0 then
    raise exception 'clawback_org_member_payment: p_gross must be > 0 (got %)', p_gross;
  end if;
  if p_fee is null or p_fee < 0 or p_fee > p_gross then
    raise exception 'clawback_org_member_payment: p_fee must be between 0 and p_gross (got fee %, gross %)', p_fee, p_gross;
  end if;

  update public.organizations o
  set total_gross_revenue    = greatest(coalesce(o.total_gross_revenue, 0) - p_gross, 0),
      platform_fee_collected = greatest(coalesce(o.platform_fee_collected, 0) - p_fee, 0),
      net_balance            = greatest(coalesce(o.net_balance, 0) - (p_gross - p_fee), 0),
      active_member_count    = (
        select count(*) from public.org_members m
        where m.org_id::text = p_org_id and m.status = 'active'
      )
  where o.id::text = p_org_id;

  if not found then
    raise exception 'clawback_org_member_payment: organization % not found', p_org_id;
  end if;
end;
$$;

create or replace function public.reserve_org_withdrawal(
  p_org_id text,
  p_amount numeric
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_amount is null or p_amount <= 0 then
    return false;
  end if;

  update public.organizations o
  set net_balance     = coalesce(o.net_balance, 0) - p_amount,
      total_withdrawn = coalesce(o.total_withdrawn, 0) + p_amount
  where o.id::text = p_org_id
    and coalesce(o.net_balance, 0) >= p_amount;

  return found;
end;
$$;

create or replace function public.release_org_withdrawal(
  p_org_id text,
  p_amount numeric
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'release_org_withdrawal: p_amount must be > 0';
  end if;
  update public.organizations o
  set net_balance     = coalesce(o.net_balance, 0) + p_amount,
      total_withdrawn = greatest(coalesce(o.total_withdrawn, 0) - p_amount, 0)
  where o.id::text = p_org_id;
  if not found then
    raise exception 'release_org_withdrawal: organization % not found', p_org_id;
  end if;
end;
$$;

-- Optional housekeeping: delete expired share links. Returns rows
-- deleted. Safe to call on a schedule; expired links already return
-- 410, this only keeps the table (and its payloads) from growing.
create or replace function public.purge_expired_share_links()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_count integer;
begin
  if to_regclass('public.share_links') is null then
    return 0;
  end if;
  delete from public.share_links where expires_at < now();
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

revoke all on function public.credit_org_member_payment(text, numeric, numeric)
  from public, anon, authenticated;
revoke all on function public.clawback_org_member_payment(text, numeric, numeric)
  from public, anon, authenticated;
revoke all on function public.reserve_org_withdrawal(text, numeric)
  from public, anon, authenticated;
revoke all on function public.release_org_withdrawal(text, numeric)
  from public, anon, authenticated;
revoke all on function public.purge_expired_share_links()
  from public, anon, authenticated;

grant execute on function public.credit_org_member_payment(text, numeric, numeric)
  to service_role;
grant execute on function public.clawback_org_member_payment(text, numeric, numeric)
  to service_role;
grant execute on function public.reserve_org_withdrawal(text, numeric)
  to service_role;
grant execute on function public.release_org_withdrawal(text, numeric)
  to service_role;
grant execute on function public.purge_expired_share_links()
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- Verification (run by hand after applying; all should hold)
-- ═══════════════════════════════════════════════════════════════════════
--   -- Columns exist:
--   select column_name from information_schema.columns
--   where table_schema='public' and table_name='organizations'
--     and column_name in ('name_normalized','invite_expires_at',
--                         'invite_rotated_at','manager_pin_rotated_at');
--   -- Unique indexes exist:
--   select indexname from pg_indexes where schemaname='public'
--     and indexname like '%_unique_idx';
--   -- RLS on, no anon/authenticated grants:
--   select relname, relrowsecurity from pg_class
--   where relnamespace='public'::regnamespace and relkind='r';
--   select table_name, grantee, privilege_type
--   from information_schema.role_table_grants
--   where table_schema='public' and grantee in ('anon','authenticated');
--   -- (expect zero rows for the six tables in section 5)
--   -- RPCs not executable by anon/authenticated:
--   select routine_name, grantee from information_schema.routine_privileges
--   where routine_schema='public' and grantee in ('anon','authenticated','PUBLIC');
--   -- (expect zero rows for the four functions in section 6)
