# nascard phase 2 — deploy guide (2026-12-13)

Server-only phase: staged Supabase-JWT org ownership, payments ledger,
org tier expiry, signed rolling QR, expiring share links, manager PIN
email-OTP reset. Nothing here bricks the installed app if deployed in
the order below; every enforcement flip is a separate, later env change.

## What shipped (API contracts)

- **Manager auth** (`MANAGER_AUTH_MODE`, default `dual`): manager routes
  accept a Bearer Supabase JWT whose user id equals
  `organizations.manager_user_id`, and — in `dual` — the existing
  `x-manager-pin` header. In `jwt` mode PIN-only requests get 401
  `MANAGER_JWT_REQUIRED`; a signed-in non-owner gets 403
  `MANAGER_NOT_OWNER`.
- **Claim ownership**: `POST /api/organizations/:id/claim-ownership`
  with BOTH `x-manager-pin` (valid, non-weak) and a Bearer JWT. Sets
  `manager_user_id` if unclaimed/same account; 409
  `ORG_ALREADY_CLAIMED` if another account owns it. Pre-migration: 503
  `MIGRATION_PENDING`.
- **Payments ledger**: every successful pro/org/member grant (verify
  endpoints and the signed webhook share the grant code) claims its
  reference in `payments` (unique `paystack_reference`) before granting.
  Same reference + same identity = idempotent retry (no double grant,
  no extension); same reference + different kind/email/org = 409.
- **Org tier expiry**: grants set `tier_expires_at` (monthly +30d,
  yearly +365d; same-tier renewal extends from current expiry).
  Expired paid tiers read and enforce as `starter` (25 members) in
  DTOs, join, payment-initialize, member-payment and bulk import.
  DTOs now include `tierExpiresAt`; manager DTO adds
  `ownershipClaimed`.
- **Signed rolling QR**: `POST /api/organizations/:id/qr-token`
  `{memberId, verificationToken}` → `{token, expiresAt,
  expiresInSeconds: 60}` where token is
  `nq1.<base64url payload>.<base64url HMAC-SHA256>`. The existing
  `POST /api/organizations/:id/verify` accepts signed tokens
  (signature + expiry + org/member + live status) and, during the
  dual-accept window, static tokens. `STATIC_QR_REVOKED=true` ends
  static acceptance (`STATIC_QR_REVOKED` reason).
- **Share links**: `POST /api/share-links`
  `{payload, expiresInHours?}` (default 24, max 72) →
  `{token, expiresAt, revokeSecret}`. Payload is whitelisted
  server-side (title/nameOnCard/idNumber/cardType/expiryDate/orgName/
  issuer/barcodeFormat/colors + safe customFields; image URIs, notes
  and tokens are dropped; 8 KB cap). Only SHA-256 hashes are stored.
  `GET /api/share-links/:token` → payload, or 410 when
  expired/revoked. `POST /api/share-links/:token/revoke`
  `{revokeSecret}` revokes. Rate-limited.
- **Manager PIN reset**: `POST
  /api/organizations/:id/manager-pin/reset-request` `{email}` — email
  must match `manager_email`; generic response either way (no
  enumeration); 6-digit code hashed, 15 min, sent via Resend, never
  returned. `POST .../reset-confirm` `{email, code, newPin}` — max 5
  attempts, weak PINs rejected, pbkdf2 hash stored, single-use.

## Env (Render; values never in chat)

Existing: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
`PAYSTACK_SECRET_KEY`, `API_SECRET_KEY`, `CORS_ALLOWED_ORIGINS`,
`API_BASE_URL`, `ENABLE_DANGEROUS_ROUTES` (leave unset).

New:

| Var | Default | Meaning |
|---|---|---|
| `MANAGER_AUTH_MODE` | `dual` | `dual` = JWT-owner or PIN; `jwt` = JWT-owner only. Anything else behaves as `dual`. |
| `QR_SIGNING_SECRET` | falls back to `API_SECRET_KEY` | HMAC secret for signed QR. Set a dedicated random value. With neither set, qr-token/verify-signed return 503. |
| `STATIC_QR_REVOKED` | unset (static accepted) | `true` rejects static QR tokens at verify. |
| `PAYMENTS_LEDGER_REQUIRED` | unset (tolerant) | `true` makes a missing/unwritable `payments` table fail grants closed (503). |
| `RESEND_API_KEY` | unset | Resend API key for PIN-reset email. Unset → reset-request 503 `EMAIL_NOT_CONFIGURED`. |
| `RESEND_FROM_EMAIL` | unset | Verified sender, e.g. `nascard <no-reply@nascard.site>`. Domain must be verified in Resend (SPF/DKIM DNS). |

## Deploy order

1. **Migration first** (preferred): run
   `supabase/migrations/20261213000000_phase2.sql` in the Supabase SQL
   editor. It is idempotent. Verify: `payments`, `share_links`,
   `manager_pin_resets` exist with RLS on and no policies;
   `organizations.manager_user_id` / `tier_expires_at` exist.
   - Code-before-migration is survivable by design: dual PIN auth
     keeps working, payment grants continue under legacy replay
     checks with a loud `[PAYMENTS]` log, org grants log missing
     `tier_expires_at` and grant without expiry, and
     claim/share-link/PIN-reset return honest 503 `MIGRATION_PENDING`.
     Do not leave it in that state.
2. **Set env**: `QR_SIGNING_SECRET` (new random secret),
   `RESEND_API_KEY` + `RESEND_FROM_EMAIL` (after Resend domain
   verification). Leave `MANAGER_AUTH_MODE` unset/`dual`,
   `STATIC_QR_REVOKED` unset, `PAYMENTS_LEDGER_REQUIRED` unset.
3. **Deploy API.** Smoke-test: manager roster with PIN (dual), a
   Paystack test payment end-to-end (a `payments` row appears; replay
   of the same reference does not double-grant), qr-token + verify
   with the signed token and with a tampered one (rejected), share
   link create/read/revoke/expire, PIN reset email arrives and the
   code works once.
4. **Backfill legacy paid orgs**: paid tiers granted before phase 2
   have `tier_expires_at = null` and are grandfathered (never
   auto-downgraded). For each, set a real expiry in Supabase based on
   when they actually paid, or leave null only as a deliberate
   lifetime grant. Same for any org that should be claimed by a known
   account: prefer the claim flow over hand-setting `manager_user_id`.
5. **Flip `PAYMENTS_LEDGER_REQUIRED=true`** once step 3 shows ledger
   rows being written. From then on a ledger outage pauses grants
   (503) instead of granting unrecorded — payments are not lost; the
   same reference can be re-verified after recovery.
6. **Ship the app update** (2.6.1, in this phase): claim-ownership +
   PIN-reset screens, signed-QR display refreshing every ~45s,
   expiring share links, SecureStore-wrapped encrypted card vault
   (native; web honestly unencrypted), vault-flash fix, backup screen
   linked from Profile, auth-gated lock/PIN removal. Needs
   `expo-secure-store` install + native rebuild (EAS), not an OTA-only
   update. Managers on default/weak PINs must reset via email before
   they can claim (claim rejects weak PINs).
7. **Flip `MANAGER_AUTH_MODE=jwt`** only after active managers have
   claimed (check `manager_user_id` coverage). PIN-only clients get
   401 from then on. Rollback = set back to `dual` (no data change).
8. **Flip `STATIC_QR_REVOKED=true`** only after the signed-QR app is
   in members' hands and outside any demo/pilot window. Static
   screenshots stop working at gates immediately. Rollback = unset.

## Rotation / rollback notes

- Rotating `QR_SIGNING_SECRET` invalidates outstanding signed tokens
  (max 60s old) — safe at any time. If it ever fell back to
  `API_SECRET_KEY`, rotating that key also rotates QR signing.
- `MANAGER_AUTH_MODE` and `STATIC_QR_REVOKED` flips are env-only and
  reversible. The migration is additive; rolling back code leaves
  harmless extra tables/columns.
- PIN reset does not revoke a claimed `manager_user_id`, and claiming
  does not change the PIN. Ownership transfer is not implemented:
  an already-claimed org returns 409 to everyone else; transfer is a
  manual Supabase update by the operator until a transfer flow ships.

## Residuals (not in this phase)

- Managed-org PIN/bank data in AsyncStorage is still plaintext (cards
  vault is encrypted native-only); ownership transfer manual; share
  revoke secret held in screen state only (link still expires).
- Legacy paid orgs with null `tier_expires_at` stay paid until
  backfilled (step 4).
- `payments` rows are claims, not a double-entry ledger; member
  balance updates are still non-atomic read-modify-write.
- Rate limits are in-memory/per-instance (single Render instance).
- Withdraw/bulk/revoke/upgrade remain kill-switched off; vault and
  Whop remain 503.
