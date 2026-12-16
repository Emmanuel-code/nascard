# nascard org security — deploy guide (2026-12-16)

Org identity + payments hardening: unique org names / invite codes,
single-use payment references, one active pass per email per org,
atomic balance RPCs, RLS + privilege revocation on money/identity
tables, legacy credential rotation.

**Status honesty:** this is code- and migration-ready work, **not
production-proven**. Nothing in this document may be presented to
partners, funders, or pilot orgs as production-secure. Real-money org
balances stay **zero** and withdrawals stay **off** until the smoke
test below passes against the live database with a test org and
Paystack test payments. Companion: `docs/PHASE2-DEPLOY.md`
(2026-12-13, still governs manager JWT auth, share links, PIN reset).

Migration: `supabase/migrations/20261216000000_org_identity_payments.sql`
(apply after `20261213000000_phase2.sql`). It is idempotent-ish and
**fails loudly** on duplicate data that would violate the new unique
indexes — that failure is the feature. Cleanup queries are in the
migration comments, section by section.

## What the migration adds

- `organizations.name_normalized` (backfilled lower/trim/collapse
  spaces), `invite_expires_at`, `invite_rotated_at`,
  `manager_pin_rotated_at`.
- Unique indexes: `lower(invite_code)` and `name_normalized` on
  organizations (blank/null excluded); `lower(btrim(email))` and
  `reference` on `pro_subscriptions`; `paystack_reference` and
  `(org_id, lower(btrim(member_email)))` among active members on
  `org_members`.
- `payments.claimed_at` / `updated_at` (default `now()`; existing
  rows backfilled from `created_at` on first run) and a widened
  status check: `claimed / successful / refunded / disputed / failed`.
  Any legacy status check is dropped and replaced with the canonical
  `payments_status_check`; rows outside the set fail the migration.
- RLS enabled and **all privileges revoked from `anon`,
  `authenticated`, and `public`** on `organizations`, `org_members`,
  `pro_subscriptions`, `payments`, `share_links`,
  `manager_pin_resets` (each guarded: absent tables are skipped with
  a notice). The API's service-role key bypasses RLS; direct
  PostgREST access with a user JWT or anon key gets nothing.
- Atomic money RPCs, `security definer`, empty `search_path`,
  EXECUTE revoked from `public`/`anon`/`authenticated`, granted only
  to `service_role`. Amounts are GHS major units, not pesewas.
  - `credit_org_member_payment(p_org_id, p_gross, p_fee)` — atomic
    increment of gross / platform fee / net balance + active-member
    recount. Call **after** inserting the member row. Raises on
    unknown org or invalid amounts.
  - `clawback_org_member_payment(p_org_id, p_gross, p_fee)` —
    refund/dispute reversal, every counter floored at 0, recount.
    Caller expires/revokes the member first and updates
    `payments.status` to `refunded`/`disputed`. A shortfall (money
    already withdrawn) is a reconciliation item, never a negative
    balance.
  - `reserve_org_withdrawal(p_org_id, p_amount) → boolean` — one
    conditional UPDATE: debits `net_balance` and increments
    `total_withdrawn` only if the balance covers it. `false` =
    insufficient funds / unknown org / non-positive amount. The
    caller must **not** increment `total_withdrawn` again, and if
    the Paystack payout then fails, must re-credit `net_balance` and
    decrement `total_withdrawn` as an explicit reconciliation step.
  - `purge_expired_share_links() → integer` — optional housekeeping
    for expired share links.

## Env flags (Render; values never in chat)

| Var | Default | Meaning |
|---|---|---|
| `ENABLE_WITHDRAWALS` | unset = **off** | The only switch that may enable org withdrawals. Deliberately **separate** from `ENABLE_DANGEROUS_ROUTES`: turning on dangerous/debug routes must never turn on money-out, and vice versa. Only the exact value the code checks (e.g. `true`) enables it; anything else is off. |
| `ENABLE_DANGEROUS_ROUTES` | unset = off | Existing kill-switch for dangerous routes. Leave unset. It does **not** enable withdrawals. |
| `STATIC_QR_ACCEPTED` | unset = **not accepted** | Static (screenshot-able) QR tokens are accepted **only** when this is explicitly set to the enabling value during a deliberate dual-accept window. Default posture is signed rolling QR only. Note: phase-2 code gates this via `STATIC_QR_REVOKED`; do not set both flags in conflicting states — whichever the deployed code reads is the one that governs, and the end state must be static tokens rejected. |
| `PAYMENTS_LEDGER_REQUIRED` | unset (tolerant) | Set to `true` **only after** this migration is applied and verified (step 3 below). From then on a missing/unwritable `payments` ledger fails grants closed (503) instead of granting unrecorded. |
| `MANAGER_AUTH_MODE` | `dual` | `dual` = JWT-owner or manager PIN; `jwt` = JWT-owner only. Flip to `jwt` only after active managers have claimed ownership **and** legacy PINs are rotated (below). Rollback = back to `dual`. |

## Deploy order

1. **Back up / snapshot the Supabase database.** Then run the
   duplicate-check cleanup queries from the migration comments
   (sections 1, 3, 4) read-only. If any return rows, fix the data by
   hand first — rename/merge duplicate orgs, rotate duplicate invite
   codes, expire duplicate active passes, reconcile any payment
   reference that minted two passes. Do not edit `name_normalized`
   just to dodge the index.
2. **Apply the migration** in the Supabase SQL editor (or
   `supabase db push`). If a pre-flight check raises, stop, clean the
   named duplicates, re-run the whole file. Re-running after success
   is safe.
3. **Verify** with the queries at the bottom of the migration:
   new columns exist; the six `*_unique_idx` indexes exist; RLS is on
   for all six tables; zero `anon`/`authenticated` table grants; zero
   `anon`/`authenticated`/`PUBLIC` execute grants on the four RPCs.
   Also check `pg_policies` and hand-remove any anon/authenticated
   policy on these tables (the migration revokes privileges but does
   not drop policies).
4. **Deploy the API code** that maintains `name_normalized` on
   org create/rename, sets invite expiry/rotation timestamps, and
   calls the RPCs instead of read-modify-write balance updates.
   Leave every flag above at its default (withdrawals off, static QR
   not accepted, ledger tolerant, manager auth `dual`).
5. **Smoke-test on a test org with Paystack test payments** (below).
   Balances on real orgs stay zero throughout.
6. **Rotate legacy credentials** (below) and confirm
   `invite_rotated_at` / `manager_pin_rotated_at` are set for every
   real org. Null rotation timestamps = not done.
7. **Flip `PAYMENTS_LEDGER_REQUIRED=true`** once smoke tests show
   ledger rows moving `claimed → successful` correctly.
8. **Flip `MANAGER_AUTH_MODE=jwt`** only after managers have claimed
   ownership and PINs are rotated. PIN-only clients get 401 from
   then on; rollback is env-only.
9. **`ENABLE_WITHDRAWALS` stays off** until containment is proven:
   smoke test green, ledger required, rotation complete, and a
   deliberate decision to enable money-out. Enabling it is its own
   change, never bundled with `ENABLE_DANGEROUS_ROUTES`.

## Legacy PIN / invite rotation (required, not optional)

Every invite code and manager PIN issued before this change must be
treated as potentially shared, screenshotted, default, or weak.
Uniqueness in the database does not un-share a leaked code.

- Rotate **every** org's invite code; set `invite_rotated_at = now()`
  and a real `invite_expires_at`. Old codes must stop working
  immediately — verify one old code is rejected.
- Force **every** manager PIN reset (email-OTP flow from phase 2);
  weak/default PINs rejected. Set `manager_pin_rotated_at` on
  completion. Verify an old PIN is rejected.
- Any org that cannot complete rotation stays in `dual` mode with
  withdrawals off; it does not block other orgs, but it is not
  cleared for real money.

## Smoke test (all must pass before real balances move)

On a throwaway test org, Paystack test mode:

1. Create org; duplicate name with different case/spacing is rejected;
   duplicate invite code (different case) is rejected.
2. Member payment end-to-end: `payments` row `claimed → successful`,
   member pass issued, balances increment exactly once via
   `credit_org_member_payment`; replaying the same reference (verify
   retry + webhook) does not double-grant or double-credit.
3. Same email joining twice: second active pass rejected.
4. Refund/dispute simulation: `clawback_org_member_payment` floors at
   zero, member expired, `payments.status` updated.
5. `reserve_org_withdrawal` above balance returns `false` and changes
   nothing; at/below balance returns `true` exactly once under two
   concurrent calls.
6. Anon key and a normal user JWT via PostgREST: reads/writes on all
   six tables denied; RPC calls denied. Service role still works.
7. Old invite code and old manager PIN rejected after rotation;
   static QR token rejected with `STATIC_QR_ACCEPTED` unset.

Until every line passes on the live stack: **not production-proven,
real-money org balances remain zero, `ENABLE_WITHDRAWALS` remains
off**, and no partner/funder-facing claim of production security.

## His taps (operator-only steps)

- Supabase: run backup, cleanup queries, migration, verification
  queries; hand-fix any duplicates the pre-flight checks name;
  remove any anon/authenticated RLS policies the check surfaces.
- Render: set/confirm env flags in the order above. Secret values
  are entered there directly, never in chat.
- Rotation: trigger invite-code rotation and manager PIN resets for
  real orgs; chase managers who don't complete them.
- The explicit decision to flip `PAYMENTS_LEDGER_REQUIRED=true`,
  then `MANAGER_AUTH_MODE=jwt`, and — separately, later —
  `ENABLE_WITHDRAWALS`.

## Residuals

- `name_normalized` SQL backfill collapses ASCII whitespace only;
  the API's normalization is authoritative going forward and must
  match (lowercase, trim, collapse internal whitespace) or renames
  can drift from the unique index.
- Failed-payout reversal after a successful
  `reserve_org_withdrawal` is a manual reconciliation step, not an
  RPC; it must be logged wherever payout history is kept.
- RLS policies are not dropped by the migration (privileges are
  revoked instead); the `pg_policies` check in step 3 is part of the
  deploy, not optional.
- Rate limits remain in-memory/per-instance; ownership transfer
  remains manual (phase-2 residuals still apply).
