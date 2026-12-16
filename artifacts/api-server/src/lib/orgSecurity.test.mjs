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
