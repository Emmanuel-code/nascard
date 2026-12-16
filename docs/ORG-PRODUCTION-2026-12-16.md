# nascard org production — deploy + ops guide (2026-12-16)

Org verification, join approval, member consent/minors/claim codes,
delegated staff (scanner/admin/viewer), audit + scan logs, idempotent
payouts with reserve + cooling, and org name reports.

**Status honesty:** this is code- and migration-ready work, **not
production-proven**. Nothing here may be presented to partners,
funders, or pilot orgs as production-secure. Real-money org balances
stay **zero** and withdrawals stay **off** until (a) the smoke test
below passes against the live database with a test org and Paystack
test payments, **and** (b) the legal/licensing flags below are
cleared by a human. Companions: `docs/ORG-SECURITY-2026-12-16.md`
(identity/payments hardening, still governs) and
`docs/PHASE2-DEPLOY.md` (manager JWT auth, share links, PIN reset).

## Deploy order

1. **Migrations first, in order** (Supabase SQL editor or
   `supabase db push`), each idempotent and safe to re-run:
   1. `20261213000000_phase2.sql`
   2. `20261216000000_org_identity_payments.sql`
   3. `20261216010000_reaudit_fixes.sql`
   4. `20261216020000_org_create_idempotency.sql`
   5. `20261216030000_org_production.sql` ← this slice
2. **Then deploy the API** that reads/writes the new columns, tables,
   and RPCs. Migration-first is required here, not just preferred:
   the widened `org_members` status check must exist before any code
   writes `pending`/`rejected`/`suspended`, and
   `reserve_org_payout()` must exist before any payout path calls it.
3. **Then ship the app build** that surfaces verification, approval,
   staff, and claim flows.
4. Run the verification queries at the bottom of the migration, then
   the smoke test below. Confirm every existing org shows
   `verification_status = 'unverified'` — nobody is grandfathered.

The migration **fails loudly** on: member/org rows outside the
widened status sets, duplicate claim-code or staff-code hashes, or an
`organizations.id` type that is not text/varchar. That failure is the
feature. Cleanup queries are in the migration comments; fix data by
hand, re-run the whole file. Never drop a check or an FK to make it
pass.

Rollback: there is no down-migration. The slice is additive (new
columns default safely, new tables, new RPCs), so rolling back the
API/app leaves the schema harmless. Do **not** drop the new tables
to "undo" — `org_payouts`/`org_audit_log` rows are money/audit
evidence once they exist.

## What the migration adds

- `organizations`: `verification_status`
  (`unverified/pending/verified/rejected/suspended`, default
  `unverified`, checked), `verification_requested_at`, `verified_at`,
  `verification_note`, `join_approval_required` (default `false`),
  `payout_destination_bound_at`, `payout_cooling_until`.
- `org_members`: status check widened to
  `active/expired/revoked/pending/rejected/suspended` (canonical
  `org_members_status_check`; any legacy status check, whatever its
  name, is dropped and replaced — no prior migration defined one),
  plus `consent_at`, `privacy_version`, `is_minor`, `guardian_name`,
  `guardian_contact`, `guardian_consent_at`, `claim_code_hash`,
  `claim_expires_at`, `claimed_at`, `approved_at`, `approved_by`,
  `rejection_reason`. Indexes: `(org_id, status)`,
  `(org_id, lower(member_email))`, unique `claim_code_hash` where
  present.
- `org_staff` (`org_id` FK, email, label, `role` checked
  `scanner/admin/viewer`, `code_hash`, `code_expires_at`,
  `revoked_at`, `created_at`); unique `(org_id, code_hash)` where a
  code exists.
- `org_audit_log` (actor/action/target + `metadata` jsonb) and
  `org_scan_log` (member, result, reason, actor), each indexed
  `(org_id, created_at desc)`. `member_id` has no FK on purpose:
  scan evidence survives member deletion.
- `org_payouts`: `idempotency_key` and `reference` both UNIQUE,
  `amount_ghs > 0`, status, `transfer_code`, `bank_code`,
  `account_number_masked` (never the full account number),
  `settled_at`.
- `org_name_reports`: reporter email, reason, status
  (`open → reviewing → actioned/dismissed`).
- RLS enabled, no policies, all privileges revoked from
  `anon`/`authenticated`/`public` on every new table (and re-asserted
  on `organizations`/`org_members`). Service-role only, API
  authorizes per route — same posture as the earlier slices.
- Payout RPCs (service-role only, GHS major units):
  - `org_available_payout_balance(p_org_id, p_reserve_pct = 10)` —
    `net_balance` minus the reserve holdback, floored to the pesewa,
    never negative. In-flight payouts are already debited, so they
    are not subtracted twice.
  - `reserve_org_payout(p_org_id, p_amount, p_idempotency_key,
    p_reference, p_bank_code, p_account_number_masked,
    p_reserve_pct = 10)` — one transaction: replay check, org row
    lock, verified + cooling + available-balance gates, payout row
    insert, `net_balance` debit + `total_withdrawn` increment.
    Returns `reserved | replay | unverified | cooling |
    insufficient | not_found`. On `reserved` the caller may call
    Paystack and must not debit again; on provider failure it marks
    the row `failed` **and** calls `release_org_withdrawal()` as an
    explicit reconciliation step. On `replay` (including a unique
    violation from a lost race) it re-reads the existing row and
    never starts a second transfer.

## Env flags (Render; values never in chat)

| Var | Default | Meaning |
|---|---|---|
| `ENABLE_WITHDRAWALS` | unset = **off** | The only switch that may enable org withdrawals. **Stays off** until the smoke test passes *and* the legal flags below clear. Separate from `ENABLE_DANGEROUS_ROUTES` — neither implies the other. The API must check it **before** calling `reserve_org_payout()`; the RPC's verified/cooling/reserve gates are defence in depth, not a substitute. |
| `PLATFORM_ADMIN_EMAILS` | unset = no platform admins | Comma-separated allowlist of emails allowed to verify/reject/suspend orgs and action name reports. Unset/empty must fail closed: verification queue unreachable, nobody auto-verified. Changes take effect on redeploy/restart; treat edits like credential changes (audit-log them). |
| `ALLOW_UNVERIFIED_ORG_FEES` | unset = **off** | When off, unverified/pending/rejected/suspended orgs cannot collect member fees. Turning it on is a deliberate risk decision (impersonation + custody exposure), time-boxed and recorded — never a quiet default to unblock a pilot. |
| `PAYOUT_RESERVE_PCT` | `10` | Percent of `net_balance` held back from every payout so post-payout refunds/disputes have something to claw back from. Passed to both payout RPCs. Lowering it increases clawback-shortfall risk; never set `0` while real balances exist. |
| `PAYOUT_COOLING_HOURS` | `72` | Hours payouts stay blocked (`payout_cooling_until`) after a payout destination is first bound or changed. This is the account-takeover defence: a hijacked manager session cannot redirect and drain in one sitting. Shortening it weakens that; lengthening delays legitimate first payouts. |
| `PAYMENTS_LEDGER_REQUIRED` | per ORG-SECURITY doc | Unchanged by this slice; keep as that doc directs. |

`PAYOUT_RESERVE_PCT`, `PLATFORM_ADMIN_EMAILS`, and
`ALLOW_UNVERIFIED_ORG_FEES` match the API slice. is proposed here; if the API lands a different name or a hardcoded
value, update this table in the same change that ships — a doc that
names flags the code does not read is worse than no doc.

## Verification ops process

Verification is a human decision with a paper trail, not a formality:

1. **Request:** manager requests verification from the app →
   `verification_status = 'pending'`,
   `verification_requested_at = now()`, audit-log row
   (`actor_type='manager'`, action `verification_requested`).
2. **Evidence:** collect, out of band (email/WhatsApp to a platform
   admin, never stored in `verification_note`): org registration or
   school/church/club authority letter, manager Ghana Card, proof
   the manager controls the payout destination (account name match),
   and a reachable phone number. Store evidence in the ops drive,
   not the database.
3. **Decide:** a `PLATFORM_ADMIN_EMAILS` admin sets `verified`
   (`verified_at`, note = evidence summary + admin identity) or
   `rejected` (note = reason the manager will see, written plainly).
   Audit-log every transition (`actor_type='platform_admin'`).
   Target: decide within 2 business days; a stale `pending` queue
   is how managers route around the system.
4. **Fees:** only `verified` orgs collect fees, unless
   `ALLOW_UNVERIFIED_ORG_FEES` was deliberately turned on (above).
5. **Suspend:** on a credible name report, fraud signal, or chargeback
   pattern, set `suspended` first, investigate second. Suspension
   blocks fees and payouts (`reserve_org_payout` returns
   `unverified` for any non-`verified` status) but must not delete
   members or balances. Reinstatement goes through `pending` again.
6. **Name reports:** triage `org_name_reports` daily while pilots
   run: `open → reviewing → actioned/dismissed`. Never reveal
   `reporter_email` to the reported org. An `actioned` report that
   confirms impersonation ends in suspension (step 5) plus a rename
   or removal decision recorded in `verification_note`.
7. **Payout destination changes** reset
   `payout_destination_bound_at` and `payout_cooling_until`
   (now + cooling hours) and audit-log the change with masked
   old/new destinations. No admin override shortens cooling without
   a second admin confirming out of band — that override is exactly
   what a social-engineering attack asks for.

Join approval (`join_approval_required`): joins land `pending`;
manager approves (`active`, `approved_at/approved_by`) or rejects
(`rejected`, `rejection_reason`). Pending/rejected/suspended members
must never scan as admitted, online or offline. Minors: the API must
refuse a join flagged `is_minor` without guardian name/contact and
`guardian_consent_at`; every join records `consent_at` +
`privacy_version`. Claim codes are single-use, hashed, expiring —
a redeemed or expired code is dead even if the member row remains.

## ⚠️ Legal / licensing flags — code cannot clear these

Each item below needs a named human decision (and likely paid advice)
before real-money org fees/payouts. Shipping the schema does not
ship permission:

- **Bank of Ghana PSP / e-money custody.** Collecting member fees
  into a platform balance (`net_balance`) and paying out later is
  holding other people's money. That plausibly requires a Payment
  Service Provider licence / e-money issuer arrangement under the
  Payment Systems and Services Act, 2019 (Act 987), or a structure
  where funds settle directly to the org via Paystack subaccounts/
  splits so nascard never custodies them. **Get a written opinion
  before enabling fees for third-party orgs; `ENABLE_WITHDRAWALS`
  stays off until then.** This is the single biggest gate in this
  document.
- **Data Protection Act, 2012 (Act 843).** Guardian contacts,
  member emails/photos, reporter emails, and scan logs are personal
  data. Register with the Data Protection Commission, publish a
  privacy notice (version it — `privacy_version` records which one
  each member accepted), define retention for scan/audit logs, and
  honour access/erasure requests. Minors' data raises the bar
  further; guardian consent is recorded in schema, but the lawful
  basis and retention policy are legal work.
- **Play Billing / store policy.** If any org/member fee is for
  digital goods or services consumed in-app, Google Play may require
  Play Billing instead of Paystack; physical-world membership
  (gym/school/club access) is the usual exception, but the line is
  Google's to draw. Confirm the classification before charging
  through the Android app; a policy strike costs the listing.
- **Account deletion.** Play requires an in-app + web account-deletion
  path for apps with accounts. Deletion must reconcile with money
  and audit evidence: delete/anonymize personal data, retain
  payout/audit rows in anonymized form where law requires, and never
  let deletion erase an unsettled payout or an open dispute.
- **KYC/AML + tax.** Verified-org evidence (above) is a start, not a
  KYC programme. Payouts to orgs may carry withholding/reporting
  duties; platform fees are taxable income. Accountant + lawyer,
  before volume, not after.

## Offline gate limits (know them, say them)

Offline scanning is a convenience with hard limits — never sell it
as equivalent to online verification:

- **Staleness:** a scanner's cached member list is only as fresh as
  its last sync. Revocations, suspensions, expiries, and rejections
  after that sync **will not be seen**; a revoked pass can admit
  offline until the next sync. Bound the cache lifetime in the app
  and show staff the "last synced" time at the gate.
- **No new truth offline:** joins, approvals, claim-code redemption,
  staff-code issue/revoke, and verification changes cannot happen
  offline. A `pending` member is denied offline even if the manager
  approved them a minute ago on another device.
- **Staff codes:** an expired/revoked staff code may still work on a
  device that has not synced since revocation. Short code lifetimes
  + sync-before-event are the mitigation, not a guarantee.
- **Scan log sync:** offline scans upload later; duplicates and
  out-of-order arrival are expected. `org_scan_log.created_at` is
  server receipt time — do not backdate it to device time, and do
  not treat offline scan counts as real-time attendance or revenue
  evidence.
- **Clock skew:** device clocks lie. Expiry decisions made offline
  against a wrong clock are wrong in whichever direction hurts;
  server time decides on sync, and disputes resolve in the member's
  favour only by explicit ops decision, not by default.
- **Signed QR still required:** offline admission must still verify
  the signed QR payload locally; an unsigned/static code is never
  admissible, online or off (see ORG-SECURITY doc).

## Smoke test (live DB, test org, Paystack test mode)

1. Apply migrations in order; run the migration's verification
   queries. Expect: new columns/tables present, RLS on, zero
   anon/authenticated grants, all orgs `unverified`.
2. Create a test org; confirm fees are refused while `unverified`
   (with `ALLOW_UNVERIFIED_ORG_FEES` off), request verification
   (`pending`), verify as a `PLATFORM_ADMIN_EMAILS` admin, confirm
   the audit rows exist for both transitions.
3. Enable `join_approval_required`; join as a member → `pending`,
   scan denied; approve → `active`, scan admitted; suspend →
   scan denied. Join a minor without guardian fields → refused;
   with them → `consent_at`/`privacy_version`/guardian fields set.
4. Issue a claim code; redeem once → claimed; redeem again →
   refused. Issue staff scanner code; scan as staff → admitted and
   attributed in `org_scan_log`; revoke staff → online scan refused.
5. Bind a payout destination → cooling set. With
   `ENABLE_WITHDRAWALS` still off, confirm the API refuses payout
   before any RPC call. In a test-only window with it on: payout
   during cooling → `cooling`; after cooling, payout above
   available (net − 10% reserve) → `insufficient`; valid payout →
   `reserved`, balance debited once; retry same idempotency key →
   `replay`, no second debit, no second transfer.
6. Report the test org's name; action the report; suspend the org;
   confirm fees and payouts both refuse, members/balances intact.
7. Turn `ENABLE_WITHDRAWALS` back **off**. It stays off until the
   legal flags above clear — passing this smoke test alone does not
   authorize real-money payouts.
