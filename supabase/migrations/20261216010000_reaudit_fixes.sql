-- nascard server re-audit fixes (2026-12-16, second pass).
--
-- Apply AFTER 20261213000000_phase2.sql and
-- 20261216000000_org_identity_payments.sql. Idempotent-ish: safe to
-- re-run. Companion doc: docs/ORG-SECURITY-2026-12-16.md.
--
-- Nothing here proves production safety. Real-money org balances stay
-- zero and withdrawals stay off until the smoke test in the doc
-- passes on the live database.

create extension if not exists pgcrypto;

-- ═══════════════════════════════════════════════════════════════════════
-- 1. Organizations: church/event categories, GHS-only currency,
--    current plan payment reference
-- ═══════════════════════════════════════════════════════════════════════
-- category: the client offers church/event; any legacy CHECK that
--   constrains category is replaced with the canonical set. Adding
--   the check FAILS LOUDLY if existing rows hold other values — fix
--   those rows by hand first:
--     select category, count(*) from public.organizations group by 1;
-- currency: nascard org payments are GHS-only today. The column
--   defaults to GHS and the check rejects anything else, matching
--   the API's honest CURRENCY_NOT_SUPPORTED rejection. Widening this
--   check is part of any future multi-currency launch, not a toggle.
-- current_plan_reference: Paystack reference that granted the
--   org's CURRENT tier. A refund of an older plan payment must not
--   downgrade a newer active tier; the API compares against this
--   (falling back to the latest org-plan payout_history entry for
--   rows granted before this column existed).
do $$
declare
  con record;
begin
  if to_regclass('public.organizations') is null then
    raise notice 'organizations table absent — skipping section 1';
    return;
  end if;

  alter table public.organizations
    add column if not exists currency text not null default 'GHS',
    add column if not exists current_plan_reference text;

  update public.organizations
  set currency = 'GHS'
  where currency is null or btrim(currency) = '';

  for con in
    select conname
    from pg_constraint
    where conrelid = 'public.organizations'::regclass
      and contype = 'c'
      and conname not in ('organizations_category_check', 'organizations_currency_check')
      and pg_get_constraintdef(oid) ilike '%category%'
  loop
    execute format('alter table public.organizations drop constraint %I', con.conname);
    raise notice 'dropped legacy organizations category check: %', con.conname;
  end loop;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.organizations'::regclass
      and conname = 'organizations_category_check'
  ) then
    alter table public.organizations
      add constraint organizations_category_check
      check (category in (
        'gym', 'school', 'club', 'corporate', 'community', 'church', 'event'
      ));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.organizations'::regclass
      and conname = 'organizations_currency_check'
  ) then
    alter table public.organizations
      add constraint organizations_currency_check
      check (currency = 'GHS');
  end if;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 2. Payments ledger: widened status lifecycle
-- ═══════════════════════════════════════════════════════════════════════
-- Lifecycle: initialized -> claimed -> successful
--            successful -> refund_pending -> refunded | partially_refunded
--            successful -> partially_refunded -> refunded
--            successful -> disputed -> (restored | refunded)
--            initialized/claimed -> failed (superseded checkout,
--            downgrade-rejected grant)
-- Cleanup — rows outside the widened set fail the check loudly:
--   select status, count(*) from public.payments group by status;
do $$
declare
  con record;
begin
  if to_regclass('public.payments') is null then
    raise notice 'payments table absent — apply phase2 migration first; skipping section 2';
    return;
  end if;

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

  -- The canonical check from the previous migration has a narrower
  -- set; replace it unconditionally with the widened one.
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.payments'::regclass
      and conname = 'payments_status_check'
  ) then
    alter table public.payments drop constraint payments_status_check;
  end if;
  alter table public.payments
    add constraint payments_status_check
    check (status in (
      'initialized', 'claimed', 'successful', 'partially_refunded',
      'refund_pending', 'refunded', 'disputed', 'failed'
    ));
end $$;

-- Reservation / duplicate lookups: pending checkouts per org, and
-- member identity checks across active/revoked/expired rows.
do $$
begin
  if to_regclass('public.payments') is not null then
    execute 'create index if not exists payments_kind_org_status_created_idx
             on public.payments (kind, org_id, status, created_at desc)';
  end if;
  if to_regclass('public.org_members') is not null then
    execute 'create index if not exists org_members_org_email_idx
             on public.org_members (org_id, lower(btrim(member_email)))
             where member_email is not null and btrim(member_email) <> ''''';
  end if;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- 3. Once-only money RPCs (service-role only)
-- ═══════════════════════════════════════════════════════════════════════
-- credit_org_member_payment_once / clawback_org_member_payment_once
-- lock the payments row, check-and-set the once-only marker in its
-- metadata, and move the org counters in ONE transaction. A crash or
-- duplicate webhook/verify delivery therefore cannot double-credit
-- or double-clawback. Amounts are GHS major units, not pesewas.
-- Return true when this call moved money, false when it had already
-- been moved for this reference/refund key.
--
-- SECURITY DEFINER + empty search_path + fully qualified names.
-- EXECUTE revoked from public/anon/authenticated, granted only to
-- service_role, same as the RPCs in the previous migration.

create or replace function public.credit_org_member_payment_once(
  p_reference text,
  p_org_id text,
  p_gross numeric,
  p_fee numeric,
  p_paystack_fee_pesewas bigint default null
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_metadata jsonb;
  v_status text;
begin
  if p_gross is null or p_gross <= 0 then
    raise exception 'credit_org_member_payment_once: p_gross must be > 0 (got %)', p_gross;
  end if;
  if p_fee is null or p_fee < 0 or p_fee > p_gross then
    raise exception 'credit_org_member_payment_once: p_fee must be between 0 and p_gross (got fee %, gross %)', p_fee, p_gross;
  end if;

  select metadata, status into v_metadata, v_status
  from public.payments
  where paystack_reference = p_reference
  for update;
  if not found then
    raise exception 'credit_org_member_payment_once: payment % not found', p_reference;
  end if;
  if v_metadata ? 'credited_at' then
    return false; -- already credited exactly once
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
    raise exception 'credit_org_member_payment_once: organization % not found', p_org_id;
  end if;

  update public.payments
  set status = case
        when v_status in ('claimed', 'initialized') then 'successful'
        else v_status
      end,
      metadata = v_metadata || jsonb_build_object(
        'credited_at', to_jsonb(now()),
        'credited_gross_pesewas', round(p_gross * 100)::bigint,
        'credited_fee_pesewas', round(p_fee * 100)::bigint,
        'paystack_fee_pesewas', p_paystack_fee_pesewas
      ),
      updated_at = now()
  where paystack_reference = p_reference;

  return true;
end;
$$;

create or replace function public.clawback_org_member_payment_once(
  p_reference text,
  p_refund_key text,
  p_org_id text,
  p_gross numeric,
  p_fee numeric
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_metadata jsonb;
  v_keys jsonb;
begin
  if p_gross is null or p_gross <= 0 then
    raise exception 'clawback_org_member_payment_once: p_gross must be > 0 (got %)', p_gross;
  end if;
  if p_fee is null or p_fee < 0 or p_fee > p_gross then
    raise exception 'clawback_org_member_payment_once: p_fee must be between 0 and p_gross (got fee %, gross %)', p_fee, p_gross;
  end if;

  select metadata into v_metadata
  from public.payments
  where paystack_reference = p_reference
  for update;
  if not found then
    raise exception 'clawback_org_member_payment_once: payment % not found', p_reference;
  end if;
  v_keys := coalesce(v_metadata -> 'clawed_refund_keys', '[]'::jsonb);
  if v_keys @> to_jsonb(array[p_refund_key]) then
    return false; -- this refund already clawed back exactly once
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
    raise exception 'clawback_org_member_payment_once: organization % not found', p_org_id;
  end if;

  update public.payments
  set metadata = v_metadata || jsonb_build_object(
        'clawed_refund_keys', v_keys || to_jsonb(array[p_refund_key])
      ),
      updated_at = now()
  where paystack_reference = p_reference;

  return true;
end;
$$;

revoke all on function public.credit_org_member_payment_once(text, text, numeric, numeric, bigint)
  from public, anon, authenticated;
revoke all on function public.clawback_org_member_payment_once(text, text, text, numeric, numeric)
  from public, anon, authenticated;

grant execute on function public.credit_org_member_payment_once(text, text, numeric, numeric, bigint)
  to service_role;
grant execute on function public.clawback_org_member_payment_once(text, text, text, numeric, numeric)
  to service_role;

-- ═══════════════════════════════════════════════════════════════════════
-- 4. RLS + revoke re-assert (new columns inherit table privileges,
--    but re-assert so this file is safe standalone after phase 2)
-- ═══════════════════════════════════════════════════════════════════════
do $$
declare
  t text;
begin
  foreach t in array array['organizations', 'payments'] loop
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
-- Verification (run by hand after applying; all should hold)
-- ═══════════════════════════════════════════════════════════════════════
--   select column_name from information_schema.columns
--   where table_schema='public' and table_name='organizations'
--     and column_name in ('currency','current_plan_reference');
--   select pg_get_constraintdef(oid) from pg_constraint
--   where conname in ('organizations_category_check',
--                     'organizations_currency_check',
--                     'payments_status_check');
--   -- Once-only RPCs not executable by anon/authenticated/PUBLIC:
--   select routine_name, grantee from information_schema.routine_privileges
--   where routine_schema='public'
--     and routine_name like '%_once'
--     and grantee in ('anon','authenticated','PUBLIC');
--   -- (expect zero rows)
