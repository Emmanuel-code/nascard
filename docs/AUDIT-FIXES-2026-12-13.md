# nascard audit fixes — 2026-12-13

Containment + P0/P1 code fixes from the 13 Dec deep audit. Price truth (one table):
Pro GH₵19/mo, GH₵228/yr; org Pro Studio GH₵149/mo, GH₵1,430/yr; org Enterprise
GH₵499/mo, GH₵4,790/yr; Starter free, 25 members. Server catalog is authoritative;
client amounts are ignored.

## Deploy order
1. Deploy API first (backward compatible: public read/join/checkout stay open;
   manager routes now need x-manager-pin; withdraw/bulk/revoke/upgrade 503 unless
   ENABLE_DANGEROUS_ROUTES=true; vault sync/restore and Whop 503 unconditionally).
   Deploy in a quiet window: in-flight old-amount/metadata Paystack transactions
   will fail the new amount/currency/email/metadata binding.
2. Ship the app update next (Pro only on server verification, honest offline
   states, manager PIN header, consent-gated cloud OCR, scrubbed claims).
3. Then: email-OTP manager PIN reset (existing PINs were publicly exposed;
   default-PIN managers are locked out of manager routes until reset), Supabase
   JWT + org ownership, payments table + unique reference index, org tier expiry,
   signed rolling QR, SecureStore-wrapped encrypted vault, persistent
   authenticated vault before re-enabling cloud backup.

## Env (Render, values never in chat)
Existing: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, PAYSTACK_SECRET_KEY,
GEMINI_API_KEY/OPENAI_API_KEY. New/optional: ENABLE_DANGEROUS_ROUTES (leave
unset), API_SECRET_KEY (only to enable server OCR), CORS_ALLOWED_ORIGINS,
API_BASE_URL. Rotate: old hardcoded API secret, bundled Gemini key, all manager PINs.

## Owner taps/decisions
- Confirm Render env presence + Paystack test/live; rotate secrets above.
- Supabase unique constraints (paystack reference, pro email, org name, invite code).
- Play Billing vs Paystack for Pro digital subscription; Whop rail is disabled in
  code — keep disabled or remove.
- Phone test: onboarding PIN persists, lock fail-closed, scan consent, backup
  restore, payment-verify failure honesty, forged QR rejection, manager PIN flows.
- Grandfathering: legacy identity-less Pro flags are dropped; paid users restore
  with purchase email.
