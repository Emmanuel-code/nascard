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

Migrations, in order: `20261213000000_phase2.sql`, then
`20261216000000_org_identity_payments.sql`, then
`20261216010000_reaudit_fixes.sql` (re-audit second pass, below), then
`20261216020000_org_create_idempotency.sql` (creation UI/UX pass:
`organizations.create_idempotency_key` unique index so a create retry
returns the same org; API falls back gracefully pre-migration).
Apply migrations BEFORE deploying the matching API code: initialized
checkout rows and the `partially_refunded` / `refund_pending` ledger
statuses need the widened status check, and the once-only money RPCs
need to exist for atomic credit/clawback (the API falls back to
CAS-guarded legacy RPCs pre-migration, which is weaker). It is idempotent-ish and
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

## Re-audit second pass (2026-12-16, later same day)

Code + migration `20261216010000_reaudit_fixes.sql`. Same status
honesty as above: **not production-proven, balances zero,
withdrawals off** until the smoke test passes live.

- **Categories:** `church` and `event` accepted (API type + create
  set + DB check).
- **Email confirmation:** org creation, claim-ownership, manager JWT
  auth, org list and org checkout require a confirmed email;
  unconfirmed gets 403 `EMAIL_NOT_CONFIRMED` with a clear message.
- **Currency:** GHS only, honestly. Creating an org or starting a
  checkout with a non-GHS currency is rejected 400
  `CURRENCY_NOT_SUPPORTED` (this includes free non-GHS orgs — the
  client must not offer other currencies until multi-currency ships).
  DB check `currency = 'GHS'`.
- **Initialized checkouts:** pro/org/member checkout records an
  `initialized` ledger row (amount + identity + form data). Grants
  bind to that recorded amount, not today's fee/catalog, so a price
  change between checkout and verify neither rejects nor re-prices a
  paid payment. Member initialize pre-checks duplicate-by-email and
  the member limit counting recent (30 min) initialized checkouts of
  other emails as reservations. Earlier checkout links are not
  superseded; they can still be paid and granted.
- **Claim wedge:** a `claimed` ledger row older than 30s is taken
  over by CAS on `claimed_at`; `initialized` rows transition to
  `claimed` by CAS; `successful` rows with no grant re-grant
  idempotently. A payer retrying verify after a crash recovers
  instead of being wedged on 409 forever. Refunded/disputed/failed
  payments can never grant again (`PAYMENT_NOT_GRANTABLE`).
- **Member credit:** deduction is max(3% platform fee, Paystack's
  own fee from the transaction), so the org's net never exceeds
  settlement. Credit is once-only via
  `credit_org_member_payment_once` (ledger-row lock + `credited_at`
  + counters in one transaction). A credit failure returns a
  retryable 500 ("verify again — do not pay again"), never silent
  success; the retry completes the missing credit.
- **Refunds/disputes:** duplicate deliveries are no-ops
  (`processed_refund_keys` + `clawback_org_member_payment_once`).
  Partial refunds claw back only the refunded slice (of the amount
  actually credited, not today's fee) and keep the pass/plan active.
  `refund.pending` and `dispute.created` only mark/freeze (ledger
  status; scanner `/verify` returns `PAYMENT_DISPUTED` /
  `REFUND_PENDING`); `refund.failed` restores the prior status;
  dispute resolved in the merchant's favour unfreezes, lost means
  full reversal. Full refunds revoke the member/Pro and downgrade
  the org tier **only when the refunded reference is still current**
  (`organizations.current_plan_reference`, falling back to the
  latest org-plan ledger entry; Pro only when the reference is still
  the subscription's). Handler errors throw → webhook 500 →
  Paystack retries. Permanent grant failures on `charge.success`
  (already used/refunded/revoked) are acked instead of retrying
  forever; transient ones still 500.
- **Duplicates/renewal:** duplicate means same **email** only; same
  name + different email is allowed everywhere (join, initialize,
  bulk). Expired members renew in place (same row/card, fresh
  verification token, new expiry) via paid initialize/verify or free
  rejoin. **Revoked members stay blocked** (409 `MEMBER_REVOKED`) —
  rejoin after revoke is a manager/support decision, not self-serve.
  Join duplicate responses never contain a token.
- **Recover pass:** `POST /organizations/:id/recover-pass`
  `{reference, email}` (rate limited) returns the verify-shaped
  `{member, issuedCard, organization, amountPaid}` only when the
  reference matches a successful/partially-refunded ledger row
  and/or the member's `paystack_reference`, the email matches, and
  the pass is active. A successful ledger row with no member row
  (crash after payment) mints the pass from checkout metadata.
  Refunded/disputed/expired/revoked return no token.
- **Bulk import** responses contain roster DTOs only — verification
  tokens are never returned to the manager. Residual: imported
  members still need a member-side activation path to receive their
  pass; do not re-expose tokens to solve it.
- **Scanner verify** (manager-authenticated, org-bound) now includes
  `photoUri` + `customFieldsData` for visual ID. Still no token,
  payment reference, or member email.
- **Photos:** `data:image/jpeg|png;base64` URIs up to 450,000 chars
  accepted (client sends 512px JPEG ~400k); other `data:` types and
  oversize/invalid photos are 400, never silently dropped. Data-URI
  photos are stored in the ledger metadata/member row, **not** in
  Paystack metadata (size limits); webhook/recover grants read them
  from the ledger.
- **Pro renewal:** explicit update-or-insert by case-insensitive
  email; the old bare upsert missed the `lower(email)` expression
  unique index and wedged every renewal.
- **Dashboard:** manager DTOs carry `balance` (= net), `grossRevenue`,
  `netBalance`, active-only member counts counted live on the org
  list and roster endpoints, and `inviteExpiresAt`. Public DTO also
  carries `inviteExpiresAt` (expiry only, never the code) and
  `currency`.
- **QR/token:** qr-token minting keeps the per-IP limit and adds a
  per-member limit (30/15 min). `POST /organizations/:id/rotate-token`
  `{memberId?, verificationToken}` (rate limited, CAS) issues a fresh
  token and kills the old one immediately; already-minted signed QRs
  live out their ≤60s expiry.

### Re-audit residuals

- Dispute freeze is enforced at scanner verify and recover-pass;
  the member's own app still displays the pass until resolution.
- Paystack dispute payload shapes vary; if a dispute event carries
  no transaction reference the handler acks and changes nothing —
  check Paystack's dispute webhook payload in the smoke test.
- Legacy payments with no ledger row get one created by the first
  refund/dispute event (credited fee estimated at 3%); if the
  payments table itself is absent the webhook 500s until the
  migration lands, by design.
- Bulk-imported expired emails create a fresh active row alongside
  the expired one (roster shows both); paid/free renewal reuses the
  expired row.
- Rate limits and the per-member QR mint map are in-memory/per
  instance, as before.
