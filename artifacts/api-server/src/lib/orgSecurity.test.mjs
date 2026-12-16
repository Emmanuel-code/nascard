import assert from "node:assert/strict";
import test from "node:test";
import {
  inviteAcceptable,
  normalizeOrgName,
  TIER_RANK,
  validateMemberForm,
} from "./orgSecurity.ts";

test("org name normalization defeats spacing/case/diacritic squatting", () => {
  assert.equal(normalizeOrgName("  École   Gym! "), "ecole gym");
  assert.equal(normalizeOrgName("ECOLE-GYM"), normalizeOrgName("école gym"));
});

test("invite requires exact unexpired code; legacy no-expiry rejected", () => {
  const future = new Date(Date.now() + 60_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  assert.equal(inviteAcceptable({ inviteCode: "GYM-ABCD1234", inviteExpiresAt: future }, "gym-abcd1234"), true);
  assert.equal(inviteAcceptable({ inviteCode: "GYM-ABCD1234", inviteExpiresAt: future }, "GYM-WRONG"), false);
  assert.equal(inviteAcceptable({ inviteCode: "GYM-ABCD1234", inviteExpiresAt: past }, "GYM-ABCD1234"), false);
  assert.equal(inviteAcceptable({ inviteCode: "GYM-ABCD1234", inviteExpiresAt: null }, "GYM-ABCD1234"), false);
  assert.equal(inviteAcceptable({ inviteCode: "GYM-ABCD1234", inviteExpiresAt: future }, undefined), false);
});

test("tier rank blocks downgrade ordering", () => {
  assert.ok(TIER_RANK.pro < TIER_RANK.enterprise);
  assert.ok(TIER_RANK.starter < TIER_RANK.pro);
});

test("member form enforces required fields, photo and ID mode", () => {
  const org = {
    customFields: [
      { id: "f1", label: "Student ID", required: true, key: "member_id" },
      { id: "f2", label: "Department", required: false },
    ],
    requirePhoto: true,
    idGenerationMode: "member_provided",
  };
  assert.match(validateMemberForm(org, {}, null), /Student ID/);
  assert.match(validateMemberForm(org, { member_id: "S1" }, null), /photo/);
  assert.equal(validateMemberForm(org, { member_id: "S1" }, "file:///p.jpg"), null);
});

// ─── Re-audit (2026-12-16 second pass) source-level regression guards ────
// The route/middleware modules import express/supabase, so they cannot
// be unit-imported without installed deps. These guards pin the
// security-critical wiring in source; behavior above stays unit-tested.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const orgRoutes = readFileSync(join(here, "../routes/organizations.ts"), "utf8");
const authMw = readFileSync(join(here, "../middlewares/auth.ts"), "utf8");
const migration = readFileSync(
  join(here, "../../../../supabase/migrations/20261216010000_reaudit_fixes.sql"),
  "utf8",
);

test("church/event categories accepted in type, create set and migration", () => {
  assert.match(orgRoutes, /"community" \| "church" \| "event"/);
  assert.match(orgRoutes, /"church",\s*"event",/);
  assert.match(migration, /'church', 'event'/);
});

test("emailConfirmed enforced for create, claim and manager JWT auth", () => {
  assert.match(authMw, /EMAIL_NOT_CONFIRMED/);
  assert.match(authMw, /if \(!user\.emailConfirmed\)/);
  assert.ok((orgRoutes.match(/emailNotConfirmedBody\(\)/g) ?? []).length >= 4);
});

test("refund/dispute: partial, pending-mark-only, idempotent, current-plan only", () => {
  assert.match(orgRoutes, /partially_refunded/);
  assert.match(orgRoutes, /refund_pending/);
  assert.match(orgRoutes, /processed_refund_keys/);
  assert.match(orgRoutes, /clawback_org_member_payment_once/);
  assert.match(orgRoutes, /isCurrentPlanPayment/);
  assert.match(orgRoutes, /current_plan_reference/);
  // Errors throw to the webhook catch -> 500 -> Paystack retry.
  assert.match(orgRoutes, /throw new Error\("clawback failed"\)/);
});

test("stale claimed ledger rows are taken over; initialized rows transition", () => {
  assert.match(orgRoutes, /STALE_CLAIM_MS/);
  assert.match(orgRoutes, /status === "initialized"/);
  assert.match(orgRoutes, /recordInitializedPayment/);
});

test("recover-pass mirrors verify payload; rotate-token exists, both rate limited", () => {
  assert.match(orgRoutes, /"\/organizations\/:id\/recover-pass"/);
  assert.match(orgRoutes, /recoverPassRateLimit/);
  assert.match(orgRoutes, /"\/organizations\/:id\/rotate-token"/);
  assert.match(orgRoutes, /rotateTokenRateLimit/);
  assert.match(orgRoutes, /qrMintByMember/);
});

test("duplicate is email-only; expired renews, revoked blocked", () => {
  assert.doesNotMatch(orgRoutes, /seenNames/);
  assert.match(orgRoutes, /MEMBER_REVOKED/);
  assert.match(orgRoutes, /renewalRow/);
});

test("amount binding, Paystack-fee-aware credit, currency gate", () => {
  assert.match(orgRoutes, /boundAmountPesewas/);
  assert.match(orgRoutes, /Math\.max\(platformFee, paystackFeePesewas/);
  assert.match(orgRoutes, /credit_org_member_payment_once/);
  assert.match(orgRoutes, /CURRENCY_NOT_SUPPORTED/);
  assert.match(migration, /currency = 'GHS'/);
});

test("bulk import never returns tokens; scanner DTO has photo + custom fields", () => {
  assert.match(orgRoutes, /members: records\.map\(rosterMemberDTO\)/);
  assert.match(orgRoutes, /photoUri: member\.photoUri \?\? null,\s*customFieldsData: member\.customFieldsData/);
});

test("pro renewal does not bare-upsert on the expression unique index", () => {
  assert.doesNotMatch(orgRoutes, /\.upsert\(record\)/);
  assert.match(orgRoutes, /fetchProByEmail/);
});

test("dashboard DTOs carry balance/gross/net/active count/invite expiry", () => {
  assert.match(orgRoutes, /balance: org\.netBalance/);
  assert.match(orgRoutes, /grossRevenue: org\.totalGrossRevenue/);
  assert.ok((orgRoutes.match(/inviteExpiresAt: org\.inviteExpiresAt/g) ?? []).length >= 2);
});

test("photo data URIs: jpeg/png base64 capped, kept out of Paystack metadata", () => {
  assert.match(orgRoutes, /MAX_PHOTO_DATA_URI_CHARS = 450_000/);
  assert.match(orgRoutes, /data:image\\\/\(jpeg\|png\);base64/);
  assert.match(orgRoutes, /photoUriForPaystackMetadata/);
  const org = { customFields: [], requirePhoto: true };
  assert.equal(validateMemberForm(org, {}, "data:image/jpeg;base64,/9j/abc="), null);
});

test("withdrawals remain kill-switched off by default", () => {
  assert.match(orgRoutes, /"\/organizations\/:id\/withdraw",\s*managerRateLimit,\s*requireWithdrawalsEnabled/);
  assert.match(migration, /credit_org_member_payment_once/);
  assert.match(migration, /clawback_org_member_payment_once/);
});
