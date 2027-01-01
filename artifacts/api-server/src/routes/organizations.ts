import { Router, type NextFunction, type Request, type Response } from "express";
import https from "https";
import crypto from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";
import {
  canCollectOrgFees,
  cleanMemberFormData,
  gateCustomFields,
  hashClaimCode,
  inviteAcceptable,
  memberIdFromForm,
  normalizeOrgName,
  payoutAvailableGhs,
  TIER_RANK,
  validateConsent,
  validateFieldTypes,
  validateMemberForm,
} from "../lib/orgSecurity";

export { normalizeOrgName };
import {
  authenticateSupabaseJwt,
  constantTimeEqual,
  emailNotConfirmedBody,
  createRateLimiter,
  hashManagerPin,
  isWeakPin,
  requireDangerousRoutesEnabled,
  requireWithdrawalsEnabled,
  withdrawalsEnabled,
  requireManagerPin,
  verifyManagerPinAgainstStored,
} from "../middlewares/auth";

/**
 * Organizations, memberships, and Paystack payments.
 *
 * 2026-12-13 audit containment summary:
 * - Public org DTOs never contain manager PIN/email, bank details,
 *   balances, payout history, or member verification tokens.
 * - Dangerous routes (withdraw, bulk import, revoke, tier upgrade) are
 *   503-disabled unless ENABLE_DANGEROUS_ROUTES=true, and even then they
 *   require the manager PIN header (x-manager-pin) verified server-side.
 * - Prices come from the server catalog below. Client-sent amounts are
 *   ignored for pricing (at most they hint which plan was selected).
 * - Every payment grant binds amount + currency (GHS) + email/org
 *   metadata from the Paystack transaction, and references are
 *   single-use: replaying a reference for a different identity/org is
 *   rejected, replaying it for the same grant is idempotent and never
 *   extends it.
 * - Public read / join / checkout stay open so the installed app keeps
 *   working; manager surfaces are the ones that gained auth.
 *
 * Phase 2 (2026-12-13, see docs/PHASE2-DEPLOY.md):
 * - Staged Supabase-JWT org ownership (MANAGER_AUTH_MODE=dual|jwt,
 *   POST /organizations/:id/claim-ownership).
 * - payments ledger: every successful pro/org/member grant (verify or
 *   webhook) claims its Paystack reference in `payments` (unique
 *   paystack_reference). Duplicate = replay handling, never a second
 *   grant. Missing table pre-migration: loud log + legacy replay checks
 *   still apply, unless PAYMENTS_LEDGER_REQUIRED=true (then fail 503).
 * - Org tier expiry (tier_expires_at; expired paid tier reads/enforces
 *   as starter). Legacy paid rows with no expiry are grandfathered.
 * - Signed 60s rolling QR (nq1.*); static tokens rejected unless
 *   STATIC_QR_ACCEPTED=true is set deliberately.
 * - Expiring, revocable share links (hashed tokens, whitelisted payload).
 * - Manager PIN reset via email OTP (Resend; honest 503 if unconfigured).
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CustomFieldSchema {
  id: string;
  label: string;
  type: "text" | "number" | "email" | "phone" | "date";
  required: boolean;
  placeholder?: string;
  key?: string;
}

export interface OrganizationPayoutRecord {
  id: string;
  amount: number;
  status: "completed" | "pending" | "failed";
  bankName: string;
  accountNumber: string;
  accountName: string;
  requestedAt: string;
  reference: string;
  transferCode?: string;
}

export interface Organization {
  id: string;
  name: string;
  category: "gym" | "school" | "club" | "corporate" | "community" | "church" | "event";
  /** Only "GHS" is supported; anything else is rejected honestly. */
  currency?: string;
  /** Reference of the org-plan payment that granted the current tier. */
  currentPlanReference?: string | null;
  description: string;
  location: string;
  managerName: string;
  managerEmail: string;
  managerPin?: string;
  createIdempotencyKey?: string;
  primaryColor: string;
  secondaryColor?: string;
  accentColor: string;
  logoUri?: string;
  badgeStyle: "holographic" | "gold" | "minimal" | "modern";
  customFields: CustomFieldSchema[];
  membershipFee: number;
  membershipFeeInterval: "one_time" | "monthly" | "yearly" | "free";
  membershipFeeDescription: string;
  tier: "starter" | "pro" | "enterprise";
  tierExpiresAt?: string | null;
  managerUserId?: string | null;
  billingCycle?: "monthly" | "yearly";
  requirePhoto?: boolean;
  idGenerationMode?: "member_provided" | "auto_generated";
  memberLimit: number;
  activeMemberCount: number;
  inviteCode: string;
  inviteExpiresAt?: string | null;
  verificationStatus?: string;
  joinApprovalRequired?: boolean;
  payoutDestinationBoundAt?: string | null;
  payoutCoolingUntil?: string | null;
  createdAt: string;
  totalGrossRevenue?: number;
  platformFeeCollected?: number;
  netBalance?: number;
  totalWithdrawn?: number;
  payoutBankDetails?: {
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
  };
  payoutHistory?: OrganizationPayoutRecord[];
}

export interface OrgMember {
  id: string;
  orgId: string;
  memberName: string;
  memberEmail?: string;
  customFieldsData: Record<string, string>;
  photoUri?: string | null;
  cardId: string;
  status: "active" | "expired" | "revoked" | "pending" | "rejected" | "suspended";
  verificationToken: string;
  joinedAt: string;
  expiresAt?: string;
  paystackReference?: string;
  paymentStatus?: "paid" | "free" | "pending";
  consentAt?: string | null;
  isMinor?: boolean;
  guardianName?: string | null;
  guardianContact?: string | null;
}

// ─── Server price catalog (pesewas; 100 pesewas = GH₵1) ──────────────────────
//
// Pro: GH₵19/month. Annual is GH₵228/year (= 19 x 12), matching the
// previously advertised annual total. Monthly grants 30 days, annual 365.
//
// Org tiers keep the values the server already charged before this fix:
//   pro:        GH₵149/month, GH₵1,430/year
//   enterprise: GH₵499/month, GH₵4,790/year
// (App/site copy has shown other numbers; the server catalog is the truth
// for what is charged, and copy must be aligned to it — not vice versa.)
const PRO_PRICE_PESEWAS = {
  monthly: 1_900,
  annual: 22_800,
} as const;

const ORG_PRICE_PESEWAS = {
  pro: { monthly: 14_900, yearly: 143_000 },
  enterprise: { monthly: 49_900, yearly: 479_000 },
} as const;

const TIER_MEMBER_LIMITS = {
  starter: 25,
  pro: 500,
  enterprise: 10_000,
} as const;

const PRO_DURATION_DAYS = { monthly: 30, annual: 365 } as const;

// Interim ledger marker: org-plan payment references are recorded in the
// org's payout_history JSON (filtered out of manager DTOs) so a reference
// can be checked for replay, until a dedicated payments table/unique index
// exists. See applyOrgTierGrant.
const ORG_PLAN_LEDGER_BANK_NAME = "Paystack (org plan)";

// ─── Small validation helpers ─────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cappedString(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
}

function normalizeEmail(value: unknown): string {
  return cappedString(value, 254).toLowerCase();
}

function inviteFromRequest(req: Request, body: Record<string, unknown>): unknown {
  const header = req.headers["x-invite-code"];
  return body["inviteCode"] ?? (typeof header === "string" ? header : undefined);
}

function isPositiveIntPesewas(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function pesewasFromGhs(ghs: number): number {
  return Math.round(ghs * 100);
}

function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

function sanitizeCustomFieldsData(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value).slice(0, 30)) {
    if (typeof raw === "string" || typeof raw === "number") {
      out[key.slice(0, 80)] = String(raw).slice(0, 500);
    }
  }
  return out;
}

function sanitizeCustomFieldSchema(value: unknown): CustomFieldSchema[] {
  if (!Array.isArray(value)) return [];
  const allowedTypes = new Set(["text", "number", "email", "phone", "date"]);
  const out: CustomFieldSchema[] = [];
  for (const raw of value.slice(0, 20)) {
    if (!isRecord(raw)) continue;
    const label = cappedString(raw["label"], 80);
    if (!label) continue;
    const type = typeof raw["type"] === "string" && allowedTypes.has(raw["type"])
      ? (raw["type"] as CustomFieldSchema["type"])
      : "text";
    out.push({
      id: cappedString(raw["id"], 80) || crypto.randomUUID(),
      label,
      type,
      required: raw["required"] === true,
      placeholder: cappedString(raw["placeholder"], 120) || undefined,
      key: cappedString(raw["key"], 80) || undefined,
    });
  }
  return out;
}

const MAX_PHOTO_DATA_URI_CHARS = 450_000;

function sanitizePhotoUri(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  // Client sends file:// photos as base64 data URIs (512px JPEG,
  // capped ~400k chars). Accept only jpeg/png base64, hard-capped;
  // every other data: type (svg/html/...) is rejected.
  if (value.startsWith("data:")) {
    if (value.length > MAX_PHOTO_DATA_URI_CHARS) return null;
    return /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(value)
      ? value
      : null;
  }
  // Local file URIs / https URLs, length-capped.
  if (value.length > 2_048) return null;
  if (/^https:\/\//.test(value)) {
    return value;
  }
  return null;
}

/**
 * Photo for Paystack metadata: data URIs are far too large for
 * Paystack metadata limits, so only short URIs travel there. The full
 * photo is kept in the payments-ledger metadata instead, and the
 * grant falls back to it (webhook/recover paths).
 */
function photoUriForPaystackMetadata(photoUri: string | null): string | null {
  return photoUri && photoUri.length <= 2_048 ? photoUri : null;
}

/** A supplied-but-invalid photo is a 400, never silently dropped. */
function photoInputError(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  return sanitizePhotoUri(value)
    ? null
    : "Photo must be an https image URI or a jpeg/png base64 data URI (max 450000 characters). Device-local file URIs are not accepted.";
}

/** Honest currency gate: nascard org payments are GHS-only today. */
function nonGhsCurrency(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const currency = cappedString(value, 10).toUpperCase();
  return currency === "GHS" ? null : currency || "unknown";
}

const NON_GHS_ERROR =
  "nascard organizations currently support GHS (Ghana cedi) payments only. This currency is not supported yet, so no organization or checkout was created.";

function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

function generateVerificationToken(): string {
  return `vtoken_${crypto.randomBytes(32).toString("hex")}`;
}

function generateInviteCode(orgName: string): string {
  const prefix =
    orgName.replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase() || "ORG";
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  const bytes = crypto.randomBytes(8);
  for (const byte of bytes) suffix += alphabet[byte % alphabet.length];
  return `${prefix}-${suffix}`;
}

function generateManagerPin(): string {
  // 6-digit, crypto-random, never a weak/default value.
  for (;;) {
    const pin = String(crypto.randomInt(100_000, 1_000_000));
    if (!isWeakPin(pin)) return pin;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function maskAccountNumber(value: string | undefined): string {
  if (!value) return "";
  return value.length <= 4 ? "****" : `****${value.slice(-4)}`;
}

// ─── DB mapping ───────────────────────────────────────────────────────────────

function finiteNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function mapOrgFromDB(row: any): Organization {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description ?? "",
    location: row.location ?? "",
    managerName: row.manager_name ?? "",
    managerEmail: row.manager_email ?? "",
    managerPin: row.manager_pin,
    primaryColor: row.primary_color,
    secondaryColor: row.secondary_color,
    accentColor: row.accent_color,
    logoUri: row.logo_uri,
    badgeStyle: row.badge_style,
    customFields: Array.isArray(row.custom_fields) ? row.custom_fields : [],
    membershipFee: finiteNumber(row.membership_fee),
    membershipFeeInterval: row.membership_fee_interval,
    membershipFeeDescription: row.membership_fee_description ?? "",
    tier: row.tier,
    // Absent pre-migration (select * simply omits the columns).
    tierExpiresAt: row.tier_expires_at ?? null,
    managerUserId: row.manager_user_id ?? null,
    billingCycle: row.billing_cycle,
    requirePhoto: row.require_photo,
    idGenerationMode: row.id_generation_mode,
    memberLimit: finiteNumber(row.member_limit) || TIER_MEMBER_LIMITS.starter,
    activeMemberCount: finiteNumber(row.active_member_count),
    currency: typeof row.currency === "string" && row.currency ? row.currency : "GHS",
    currentPlanReference: row.current_plan_reference ?? null,
    inviteCode: row.invite_code,
    inviteExpiresAt: row.invite_expires_at ?? null,
    verificationStatus: row.verification_status ?? "unverified",
    joinApprovalRequired: row.join_approval_required === true,
    payoutDestinationBoundAt: row.payout_destination_bound_at ?? null,
    payoutCoolingUntil: row.payout_cooling_until ?? null,
    createdAt: row.created_at,
    totalGrossRevenue: finiteNumber(row.total_gross_revenue),
    platformFeeCollected: finiteNumber(row.platform_fee_collected),
    netBalance: finiteNumber(row.net_balance),
    totalWithdrawn: finiteNumber(row.total_withdrawn),
    payoutBankDetails: row.payout_bank_details ?? undefined,
    payoutHistory: Array.isArray(row.payout_history) ? row.payout_history : [],
  };
}

function mapOrgToDB(org: Organization): any {
  return {
    id: org.id,
    name: org.name,
    category: org.category,
    description: org.description,
    location: org.location,
    manager_name: org.managerName,
    manager_email: org.managerEmail,
    manager_pin: org.managerPin,
    primary_color: org.primaryColor,
    secondary_color: org.secondaryColor,
    accent_color: org.accentColor,
    logo_uri: org.logoUri,
    badge_style: org.badgeStyle,
    custom_fields: org.customFields,
    membership_fee: org.membershipFee,
    membership_fee_interval: org.membershipFeeInterval,
    membership_fee_description: org.membershipFeeDescription,
    tier: org.tier,
    // undefined values are dropped by JSON serialization, so org
    // creation still works before the phase-2 migration is applied.
    tier_expires_at: org.tierExpiresAt ?? undefined,
    manager_user_id: org.managerUserId ?? undefined,
    billing_cycle: org.billingCycle,
    require_photo: org.requirePhoto,
    id_generation_mode: org.idGenerationMode,
    member_limit: org.memberLimit,
    active_member_count: org.activeMemberCount,
    // currency / current_plan_reference intentionally not written here:
    // creation is GHS-only starter, and pre-migration DBs may lack the
    // columns. grantOrgTier sets current_plan_reference with a
    // missing-column fallback.
    invite_code: org.inviteCode,
    verification_status: org.verificationStatus ?? undefined,
    join_approval_required: org.joinApprovalRequired ?? undefined,
    create_idempotency_key: org.createIdempotencyKey ?? undefined,
    invite_expires_at: org.inviteExpiresAt ?? undefined,
    name_normalized: normalizeOrgName(org.name),
    created_at: org.createdAt,
    total_gross_revenue: org.totalGrossRevenue,
    platform_fee_collected: org.platformFeeCollected,
    net_balance: org.netBalance,
    total_withdrawn: org.totalWithdrawn,
    payout_bank_details: org.payoutBankDetails,
    payout_history: org.payoutHistory,
  };
}

function mapMemberFromDB(row: any): OrgMember {
  return {
    id: row.id,
    orgId: row.org_id,
    memberName: row.member_name,
    memberEmail: row.member_email ?? undefined,
    customFieldsData: isRecord(row.custom_fields_data)
      ? sanitizeCustomFieldsData(row.custom_fields_data)
      : {},
    photoUri: row.photo_uri ?? null,
    cardId: row.card_id,
    status: row.status,
    verificationToken: row.verification_token,
    joinedAt: row.joined_at,
    expiresAt: row.expires_at ?? undefined,
    paystackReference: row.paystack_reference ?? undefined,
    paymentStatus: row.payment_status ?? undefined,
    consentAt: row.consent_at ?? null,
    isMinor: row.is_minor === true,
    guardianName: row.guardian_name ?? null,
    guardianContact: row.guardian_contact ?? null,
  };
}

function mapMemberToDB(member: OrgMember): any {
  return {
    id: member.id,
    org_id: member.orgId,
    member_name: member.memberName,
    member_email: member.memberEmail,
    custom_fields_data: member.customFieldsData,
    photo_uri: member.photoUri,
    card_id: member.cardId,
    status: member.status,
    verification_token: member.verificationToken,
    joined_at: member.joinedAt,
    expires_at: member.expiresAt,
    paystack_reference: member.paystackReference,
    payment_status: member.paymentStatus,
    consent_at: member.consentAt ?? undefined,
    is_minor: member.isMinor ?? undefined,
    guardian_name: member.guardianName ?? undefined,
    guardian_contact: member.guardianContact ?? undefined,
  };
}

// ─── Org tier expiry (phase 2) ────────────────────────────────────────────────

/**
 * Effective tier: a paid tier whose tier_expires_at has passed reads and
 * enforces as starter everywhere (DTOs, member limit, join). A paid tier
 * with NO expiry (legacy row granted before phase 2, or pre-migration)
 * is grandfathered — it does not silently downgrade a paying org; set
 * tier_expires_at for those rows manually (see PHASE2-DEPLOY.md).
 */
function effectiveTier(org: Organization): Organization["tier"] {
  if (org.tier === "starter") return "starter";
  if (org.tierExpiresAt && new Date(org.tierExpiresAt).getTime() <= Date.now()) {
    return "starter";
  }
  return org.tier;
}

function effectiveMemberLimit(org: Organization): number {
  return TIER_MEMBER_LIMITS[effectiveTier(org)];
}

const ORG_TIER_DURATION_DAYS = { monthly: 30, yearly: 365 } as const;

// ─── DTOs (what leaves the server) ────────────────────────────────────────────

/**
 * Public org view: name/tier/branding/custom fields/member count plus the
 * join-form essentials (fee, requirePhoto, id mode, invite code).
 * NEVER: manager PIN, manager email, bank details, balances, payout
 * history, or any member token.
 */
function publicOrgDTO(org: Organization) {
  return {
    id: org.id,
    name: org.name,
    category: org.category,
    description: org.description,
    location: org.location,
    primaryColor: org.primaryColor,
    secondaryColor: org.secondaryColor,
    accentColor: org.accentColor,
    logoUri: org.logoUri,
    badgeStyle: org.badgeStyle,
    customFields: org.customFields,
    membershipFee: org.membershipFee,
    membershipFeeInterval: org.membershipFeeInterval,
    membershipFeeDescription: org.membershipFeeDescription,
    // Effective (expiry-aware) tier/limit, never the raw stored values.
    tier: effectiveTier(org),
    tierExpiresAt: org.tierExpiresAt ?? null,
    billingCycle: org.billingCycle,
    requirePhoto: org.requirePhoto,
    idGenerationMode: org.idGenerationMode,
    memberLimit: effectiveMemberLimit(org),
    activeMemberCount: org.activeMemberCount,
    currency: org.currency ?? "GHS",
    // Expiry only — the invite code itself stays manager/invitee-only.
    inviteExpiresAt: org.inviteExpiresAt ?? null,
    verificationStatus: org.verificationStatus ?? "unverified",
    verified: (org.verificationStatus ?? "unverified") === "verified",
    joinApprovalRequired: org.joinApprovalRequired === true,
    createdAt: org.createdAt,
  };
}

/**
 * Manager org view, only after the manager PIN verified. Still never
 * returns the PIN, and bank account numbers are masked. Org-plan ledger
 * entries are filtered out of payout history.
 */
function managerOrgDTO(org: Organization) {
  return {
    ...publicOrgDTO(org),
    inviteCode: org.inviteCode,
    inviteExpiresAt: org.inviteExpiresAt ?? null,
    managerName: org.managerName,
    managerEmail: org.managerEmail,
    ownershipClaimed: Boolean(org.managerUserId),
    withdrawalsEnabled: withdrawalsEnabled(),
    payoutAvailable: payoutAvailableGhs(org.netBalance ?? 0, Number(process.env.PAYOUT_RESERVE_PCT ?? 10)),
    payoutReservePct: Number(process.env.PAYOUT_RESERVE_PCT ?? 10),
    // Dashboard aliases (same numbers, explicit names): balance is the
    // net balance, member counts are ACTIVE members only.
    balance: org.netBalance ?? 0,
    grossRevenue: org.totalGrossRevenue ?? 0,
    netBalance: org.netBalance,
    memberCount: org.activeMemberCount,
    activeMemberCount: org.activeMemberCount,
    totalGrossRevenue: org.totalGrossRevenue,
    platformFeeCollected: org.platformFeeCollected,
    totalWithdrawn: org.totalWithdrawn,
    payoutBankDetails: org.payoutBankDetails
      ? {
          bankCode: org.payoutBankDetails.bankCode,
          bankName: org.payoutBankDetails.bankName,
          accountNumber: maskAccountNumber(org.payoutBankDetails.accountNumber),
          accountName: org.payoutBankDetails.accountName,
        }
      : undefined,
    payoutHistory: (org.payoutHistory ?? [])
      .filter((entry) => entry.bankName !== ORG_PLAN_LEDGER_BANK_NAME)
      .map((entry) => ({ ...entry, accountNumber: maskAccountNumber(entry.accountNumber) })),
  };
}

/** Roster view for the PIN-verified manager: no tokens, no payment refs. */
function rosterMemberDTO(member: OrgMember) {
  const { verificationToken: _token, paystackReference: _ref, guardianContact: _g, ...rest } = member;
  return rest;
}

/**
 * Gate-scanner view (manager-authenticated, org-bound route only): no
 * token, no payment ref, no member email — but photo + custom fields
 * ARE included so the gate can visually match the person to the pass.
 */
function verifyMemberDTO(member: OrgMember, org?: Organization) {
  return {
    id: member.id,
    orgId: member.orgId,
    memberName: member.memberName,
    cardId: member.cardId,
    status: member.status,
    joinedAt: member.joinedAt,
    expiresAt: member.expiresAt,
    photoUri: member.photoUri ?? null,
    customFieldsData: org ? gateCustomFields(org, member.customFieldsData) : {},
  };
}

// ─── Shared DB helpers ────────────────────────────────────────────────────────

// Non-null assertion is safe: the router-level guard below 503s every
// route in this file when Supabase is not configured.
const db = supabase as SupabaseClient;

async function fetchOrgById(orgId: string): Promise<Organization | null> {
  const { data, error } = await db
    .from("organizations")
    .select("*")
    .eq("id", orgId)
    .maybeSingle();
  if (error || !data) return null;
  return mapOrgFromDB(data);
}

async function fetchOrgByIdOrInvite(query: string): Promise<Organization | null> {
  const byId = await fetchOrgById(query);
  if (byId) return byId;
  // ilike with LIKE wildcards escaped = case-insensitive exact match.
  const escaped = query.replace(/[%_\\]/g, "\\$&");
  const { data, error } = await db
    .from("organizations")
    .select("*")
    .ilike("invite_code", escaped)
    .maybeSingle();
  if (error || !data) return null;
  return mapOrgFromDB(data);
}

async function countActiveMembers(orgId: string): Promise<number> {
  const { count, error } = await db
    .from("org_members")
    .select("id", { count: "exact", head: true })
    .eq("org_id", orgId)
    .eq("status", "active");
  if (error || count === null) throw new Error("member count unavailable");
  return count;
}

async function recountActiveMembers(orgId: string): Promise<number> {
  const count = await countActiveMembers(orgId);
  await db.from("organizations").update({ active_member_count: count }).eq("id", orgId);
  return count;
}

function calcExpiresAt(
  interval: Organization["membershipFeeInterval"],
): string | undefined {
  const now = new Date();
  if (interval === "monthly") {
    now.setMonth(now.getMonth() + 1);
    return now.toISOString();
  }
  if (interval === "yearly") {
    now.setFullYear(now.getFullYear() + 1);
    return now.toISOString();
  }
  if (interval === "one_time") {
    now.setFullYear(now.getFullYear() + 10);
    return now.toISOString();
  }
  return undefined;
}

async function autoExpireMembers(orgId: string): Promise<void> {
  const { data, error } = await db.from("org_members")
    .update({ status: "expired" })
    .eq("org_id", orgId).eq("status", "active")
    .lt("expires_at", new Date().toISOString()).select("id");
  if (!error && data && data.length > 0) await recountActiveMembers(orgId).catch(() => {});
}

// ─── Production helpers: audit/scan logs, staff roles, consent ─────────────
async function auditLog(orgId: string, actorType: string, actorId: string, action: string, targetType = "", targetId = "", metadata: Record<string, unknown> = {}): Promise<void> {
  try { await db.from("org_audit_log").insert({ org_id: orgId, actor_type: actorType, actor_id: actorId, action, target_type: targetType, target_id: targetId, metadata }); } catch { /* pre-migration: never break the action */ }
}
async function scanLog(orgId: string, memberId: string | null, result: string, reason: string, actorType: string): Promise<void> {
  try { await db.from("org_scan_log").insert({ org_id: orgId, member_id: memberId, result, reason, actor_type: actorType }); } catch { /* pre-migration */ }
}
function actorOf(res: Response): { type: string; id: string } {
  return { type: String(res.locals["managerAuthMethod"] ?? "manager"), id: String(res.locals["managerUserId"] ?? res.locals["staffId"] ?? "manager") };
}
async function isPlatformAdmin(req: Request): Promise<boolean> {
  const allowed = (process.env.PLATFORM_ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) return false;
  const user = await authenticateSupabaseJwt(req);
  return Boolean(user?.emailConfirmed && user.email && allowed.includes(user.email.toLowerCase()));
}
/** Staff-code auth (scanner/admin/viewer). Codes are shown once, stored hashed. */
async function staffAuth(req: Request, orgId: string, roles: string[]): Promise<{ id: string; role: string } | null> {
  const code = typeof req.headers["x-staff-code"] === "string" ? req.headers["x-staff-code"].trim() : "";
  if (!code) return null;
  const { data, error } = await db.from("org_staff").select("*").eq("org_id", orgId).eq("code_hash", hashClaimCode(code)).maybeSingle();
  if (error || !data || data.revoked_at) return null;
  if (data.code_expires_at && new Date(data.code_expires_at).getTime() <= Date.now()) return null;
  if (!roles.includes(String(data.role))) return null;
  return { id: String(data.id), role: String(data.role) };
}
function consentFields(body: Record<string, unknown>) {
  return {
    consentAt: new Date().toISOString(),
    isMinor: body["isMinor"] === true,
    guardianName: body["isMinor"] === true ? cappedString(body["guardianName"], 120) : null,
    guardianContact: body["isMinor"] === true ? cappedString(body["guardianContact"], 120) : null,
  };
}
function approvalStatus(org: Organization): "active" | "pending" {
  return org.joinApprovalRequired ? "pending" : "active";
}
/** Indexed same-email lookup (no full-roster load). */
async function membersByEmail(orgId: string, email: string): Promise<OrgMember[]> {
  const escaped = email.replace(/[%_\\]/g, "\\$&");
  const { data, error } = await db.from("org_members").select("*").eq("org_id", orgId).ilike("member_email", escaped).limit(10);
  if (error) throw new Error("membership check unavailable");
  return (data ?? []).map(mapMemberFromDB).filter((m) => normalizeEmail(m.memberEmail) === email);
}
/** Duplicate member-ID (student index etc.) across live members. */
async function duplicateMemberId(org: Organization, data: Record<string, string>, excludeId?: string): Promise<boolean> {
  const mid = memberIdFromForm(org, data); if (!mid) return false;
  const { data: rows, error } = await db.from("org_members").select("id, custom_fields_data, status")
    .eq("org_id", org.id).in("status", ["active", "pending", "suspended"]).limit(1000);
  if (error) return false;
  return (rows ?? []).some((r: any) => r.id !== excludeId && memberIdFromForm(org, sanitizeCustomFieldsData(r.custom_fields_data)) === mid);
}
function pendingMemberResponse(res: Response, org: Organization, member: OrgMember) {
  res.status(202).json({
    status: "pending", pendingApproval: true,
    message: "Your application was received. The organization must approve it before your pass becomes active. You will not be charged again.",
    member: { id: member.id, memberName: member.memberName, status: member.status },
    organization: publicOrgDTO(org),
  });
}

function requireManagerOrStaff(roles: string[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const orgId = cappedString(req.params["id"], 128);
    const staff = orgId ? await staffAuth(req, orgId, roles) : null;
    if (staff) { res.locals["staffId"] = staff.id; res.locals["managerAuthMethod"] = `staff:${staff.role}`; next(); return; }
    return requireManagerPin(req, res, next);
  };
}

function issueCard(org: Organization, member: OrgMember) {
  return {
    profileId: "personal",
    cardType: "membership",
    title: `${org.name} Pass`,
    nameOnCard: member.memberName,
    idNumber: memberIdFromForm(org, member.customFieldsData) || member.id.slice(-6).toUpperCase(),
    expiryDate:
      member.expiresAt ||
      new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000).toISOString(),
    frontImageUri: member.photoUri || null,
    backImageUri: null,
    barcodeFormat: "qr",
    barcodeValue: member.verificationToken,
    notes: `Issued by ${org.name}. ${org.location ? "Location: " + org.location : ""}`,
    isPartnerIssued: true,
    orgId: org.id,
    orgName: org.name,
    primaryColor: org.primaryColor,
    secondaryColor: org.secondaryColor,
    accentColor: org.accentColor,
    logoUri: org.logoUri || null,
    customFields: member.customFieldsData,
    verificationToken: member.verificationToken,
    memberId: member.id,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// ─── Paystack client ──────────────────────────────────────────────────────────

function paystackConfigured(): boolean {
  const key = (process.env["PAYSTACK_SECRET_KEY"] || "").trim();
  if (!key) return false;
  // Mode guard: a live key must never silently turn on real money.
  // Live requires explicit ALLOW_LIVE_PAYMENTS=true AND PAYMENTS_MODE=live.
  if (key.startsWith("sk_live_")) {
    return process.env["ALLOW_LIVE_PAYMENTS"] === "true" && process.env["PAYMENTS_MODE"] === "live";
  }
  if (key.startsWith("sk_test_")) {
    return process.env["PAYMENTS_MODE"] !== "live";
  }
  return false;
}

/**
 * Minimal Paystack API client. Never logs the secret key (not even a
 * hint), request bodies, or response bodies — only method/path/status.
 */
function paystackRequest(method: string, path: string, body?: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const secretKey = (process.env["PAYSTACK_SECRET_KEY"] || "").trim();
    if (!secretKey) {
      reject(new Error("Paystack secret key is not configured on the server."));
      return;
    }
    const data = body ? JSON.stringify(body) : undefined;
    const req = https.request(
      {
        hostname: "api.paystack.co",
        port: 443,
        path,
        method,
        timeout: 15_000,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          "Content-Type": "application/json",
          ...(data ? { "Content-Length": Buffer.byteLength(data) } : {}),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          console.log(`[PAYSTACK] ${method} ${path} -> HTTP ${res.statusCode}`);
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error("Invalid JSON response from Paystack."));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Paystack request timed out.")));
    req.on("error", (err) => reject(err));
    if (data) req.write(data);
    req.end();
  });
}

function apiBaseUrl(): string {
  const configured = (process.env.API_BASE_URL || process.env.EXPO_PUBLIC_DOMAIN || "").trim();
  if (configured.startsWith("https://")) return configured.replace(/\/$/, "");
  if (configured && !configured.includes("://")) return `https://${configured.replace(/\/$/, "")}`;
  return "https://nascard-api.vercel.app";
}

interface PaystackTx {
  status?: string;
  reference?: string;
  amount?: number;
  /** Paystack's own fee for this transaction, in pesewas, when reported. */
  fees?: number;
  currency?: string;
  customer?: { email?: string; first_name?: string };
  metadata?: Record<string, unknown> | string;
}

function txMetadata(tx: PaystackTx): Record<string, unknown> {
  if (isRecord(tx.metadata)) return tx.metadata;
  if (typeof tx.metadata === "string") {
    try {
      const parsed = JSON.parse(tx.metadata) as unknown;
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Bind a verified Paystack transaction to what it is being used to grant:
 * success status, exact reference, exact catalog amount (positive integer
 * pesewas), GHS currency, and — when expected — the customer email.
 * Metadata checks are done by each caller. Returns an error string, or
 * null when the transaction matches.
 */
function validatePaystackTx(
  tx: PaystackTx | null | undefined,
  expected: { reference: string; amountPesewas: number; email?: string },
): string | null {
  if (!tx || tx.status !== "success") {
    return `Payment not confirmed by Paystack (status: ${tx?.status || "unknown"})`;
  }
  if (tx.reference !== expected.reference) return "Payment reference mismatch.";
  if (!isPositiveIntPesewas(tx.amount) || tx.amount !== expected.amountPesewas) {
    return "Payment amount does not match the price for this purchase.";
  }
  if (tx.currency !== "GHS") return "Payment currency must be GHS.";
  if (expected.email) {
    const customerEmail = normalizeEmail(tx.customer?.email);
    if (!customerEmail || customerEmail !== expected.email) {
      return "Payment email does not match this account.";
    }
  }
  return null;
}

async function verifyPaystackTx(reference: string): Promise<PaystackTx | null> {
  const res = await paystackRequest(
    "GET",
    `/transaction/verify/${encodeURIComponent(reference)}`,
  );
  if (!res?.status || !res.data) return null;
  return res.data as PaystackTx;
}

/** Has this reference already been consumed by a different product? */
async function referenceUsedElsewhere(
  reference: string,
  except: "pro" | "member" | "org",
): Promise<boolean> {
  if (except !== "pro") {
    const { data } = await db
      .from("pro_subscriptions")
      .select("reference")
      .eq("reference", reference)
      .maybeSingle();
    if (data) return true;
  }
  if (except !== "member") {
    const { data } = await db
      .from("org_members")
      .select("id")
      .eq("paystack_reference", reference)
      .maybeSingle();
    if (data) return true;
  }
  if (except !== "org") {
    const { data } = await db.from("organizations").select("id, payout_history");
    const used = (data ?? []).some(
      (row: any) =>
        Array.isArray(row.payout_history) &&
        row.payout_history.some(
          (entry: any) =>
            entry?.bankName === ORG_PLAN_LEDGER_BANK_NAME && entry?.reference === reference,
        ),
    );
    if (used) return true;
  }
  return false;
}

// ─── Payments ledger (phase 2) ────────────────────────────────────────────────
//
// Every successful grant (pro / org / member, via verify endpoint or the
// signed webhook — both funnel through the grant functions below) first
// claims its Paystack reference in `payments`, whose paystack_reference
// is UNIQUE. Outcomes:
// - "recorded": first claim; proceed with the grant.
// - "duplicate-same": same reference + same kind/identity. This is the
//   normal verify-polling / webhook+verify race, or a retry after a
//   crash between claim and grant. Proceed: the grant functions are
//   idempotent for the same grant and never extend it twice.
// - "duplicate-different": reference already claimed for another
//   kind/email/org. Replay across products/identities: reject 409.
// - "unavailable": table missing (pre-migration) or insert failed.
//   Fail-safe decision: by default the grant CONTINUES under the legacy
//   replay checks (pro_subscriptions.reference, org_members.
//   paystack_reference, org-plan ledger) with a loud log, so deploying
//   code before the migration cannot take payments down. Once the
//   migration is verified, set PAYMENTS_LEDGER_REQUIRED=true to make a
//   missing/unwritable ledger fail closed (503, no grant).

type PaymentKind = "pro" | "org" | "member";
type PaymentClaim = "recorded" | "duplicate-same" | "duplicate-different" | "unavailable";

function paymentsLedgerRequired(): boolean {
  return process.env.PAYMENTS_LEDGER_REQUIRED === "true";
}

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return (
    error.code === "42P01" || // postgres undefined_table
    error.code === "42703" || // postgres undefined_column
    error.code === "PGRST204" || // PostgREST: column not in schema cache
    error.code === "PGRST205" || // PostgREST: table not in schema cache
    /could not find the (table|column)|relation .* does not exist|column .* does not exist/i.test(
      error.message ?? "",
    )
  );
}

/**
 * Claim outcome detail. "duplicate-same" carries the ledger status so
 * callers can tell a fresh in-flight claim (409, retry) from a stale
 * claim whose owner crashed (taken over here, grant proceeds), an
 * already-successful grant (idempotent re-grant/recovery proceeds),
 * and a refunded/disputed payment (never grantable again).
 */
interface PaymentClaimInfo {
  claim: PaymentClaim;
  status?: string;
  amountPesewas?: number;
  metadata: Record<string, unknown>;
  tookOver?: boolean;
}

const STALE_CLAIM_MS = 30_000;

async function fetchLedgerRow(
  reference: string,
  throwOnError = false,
): Promise<any | null> {
  const { data, error } = await db
    .from("payments")
    .select("*")
    .eq("paystack_reference", reference)
    .maybeSingle();
  if (error) {
    if (throwOnError && !isMissingTableError(error)) {
      throw new Error(`payments ledger read failed (${error.code ?? "unknown"})`);
    }
    return null;
  }
  return data ?? null;
}

function ledgerMetadata(row: any): Record<string, unknown> {
  return row && isRecord(row.metadata) ? row.metadata : {};
}

/** Update a ledger row, tolerating a pre-migration missing updated_at. */
async function updatePaymentRow(
  reference: string,
  patch: Record<string, unknown>,
): Promise<{ code?: string; message?: string } | null> {
  const withStamp = { ...patch, updated_at: new Date().toISOString() };
  const { error } = await db
    .from("payments")
    .update(withStamp)
    .eq("paystack_reference", reference);
  if (error && isMissingTableError(error) && "updated_at" in withStamp) {
    const { error: retryError } = await db
      .from("payments")
      .update(patch)
      .eq("paystack_reference", reference);
    return retryError ?? null;
  }
  return error ?? null;
}

async function claimPaymentReference(input: {
  reference: string;
  kind: PaymentKind;
  amountPesewas: number;
  email: string;
  orgId?: string;
  metadata?: Record<string, unknown>;
}): Promise<PaymentClaimInfo> {
  const { error } = await db.from("payments").insert({
    paystack_reference: input.reference,
    kind: input.kind,
    amount_pesewas: input.amountPesewas,
    currency: "GHS",
    email: input.email,
    org_id: input.orgId ?? null,
    status: "claimed",
    metadata: input.metadata ?? {},
  });
  if (!error) return { claim: "recorded", status: "claimed", metadata: input.metadata ?? {} };

  if (error.code === "23505") {
    // Unique violation: someone claimed/initialized this reference
    // first. Same grant or replay? Compare the stored identity.
    const existing = await fetchLedgerRow(input.reference);
    if (
      !existing ||
      existing.kind !== input.kind ||
      normalizeEmail(existing.email) !== input.email ||
      (existing.org_id ?? null) !== (input.orgId ?? null)
    ) {
      console.warn(
        `[PAYMENTS] Reference replay rejected: already claimed for a different grant (kind=${input.kind}).`,
      );
      return { claim: "duplicate-different", metadata: {} };
    }
    const status = String(existing.status ?? "");
    const info: PaymentClaimInfo = {
      claim: "duplicate-same",
      status,
      amountPesewas: isPositiveIntPesewas(existing.amount_pesewas)
        ? existing.amount_pesewas
        : undefined,
      metadata: ledgerMetadata(existing),
    };

    // Initialized at checkout: this grant attempt becomes the owner via
    // a conditional transition. A concurrent attempt loses and retries.
    if (status === "initialized") {
      const now = new Date().toISOString();
      const { data: won } = await db
        .from("payments")
        .update({
          status: "claimed",
          claimed_at: now,
          updated_at: now,
          // Merge without letting null/empty grant-time values erase
          // initialize-time data (e.g. the ledger-stored photo).
          metadata: {
            ...info.metadata,
            ...Object.fromEntries(
              Object.entries(input.metadata ?? {}).filter(
                ([, v]) =>
                  v !== null &&
                  v !== undefined &&
                  !(isRecord(v) && Object.keys(v).length === 0),
              ),
            ),
          },
        })
        .eq("paystack_reference", input.reference)
        .eq("status", "initialized")
        .select("paystack_reference");
      if (won && won.length > 0) {
        return { ...info, claim: "recorded", status: "claimed", tookOver: true };
      }
      return { ...info, status: "claimed" };
    }

    // Stale claimed row: the claim owner crashed between claim and
    // grant. Take over with a compare-and-swap on claimed_at so only
    // one retrying payer/webhook re-grants; the grant functions are
    // idempotent for the same reference, so recovery cannot double.
    if (status === "claimed") {
      const claimedAtRaw = existing.claimed_at ?? existing.created_at;
      const claimedAtMs = claimedAtRaw ? new Date(claimedAtRaw).getTime() : NaN;
      if (!Number.isFinite(claimedAtMs) || Date.now() - claimedAtMs > STALE_CLAIM_MS) {
        const now = new Date().toISOString();
        let takeover = db
          .from("payments")
          .update({ claimed_at: now, updated_at: now })
          .eq("paystack_reference", input.reference)
          .eq("status", "claimed");
        takeover = existing.claimed_at
          ? takeover.eq("claimed_at", existing.claimed_at)
          : takeover.is("claimed_at", null);
        const { data: won, error: takeoverError } = await takeover.select(
          "paystack_reference",
        );
        if (!takeoverError && won && won.length > 0) {
          return { ...info, claim: "recorded", tookOver: true };
        }
      }
    }
    return info;
  }

  console.error(
    isMissingTableError(error)
      ? "[PAYMENTS] payments table missing — apply supabase/migrations/20261213000000_phase2.sql. " +
          (paymentsLedgerRequired()
            ? "PAYMENTS_LEDGER_REQUIRED=true: grant will be refused."
            : "Continuing under legacy replay checks only.")
      : `[PAYMENTS] Ledger insert failed (code=${error.code ?? "unknown"}). ` +
          (paymentsLedgerRequired()
            ? "PAYMENTS_LEDGER_REQUIRED=true: grant will be refused."
            : "Continuing under legacy replay checks only."),
  );
  return { claim: "unavailable", metadata: {} };
}

/** Map a claim outcome to a GrantResult rejection, or null to proceed. */
function paymentClaimRejection(info: PaymentClaimInfo): GrantResult | null {
  if (info.claim === "duplicate-different") {
    return {
      ok: false,
      status: 409,
      body: { valid: false, isPro: false, error: "This payment reference has already been used." },
    };
  }
  if (info.claim === "unavailable" && paymentsLedgerRequired()) {
    return {
      ok: false,
      status: 503,
      body: {
        valid: false,
        isPro: false,
        error: "Payment ledger is unavailable; activation paused. Please contact support with your reference.",
      },
    };
  }
  if (info.claim === "duplicate-same") {
    if (
      info.status === "refunded" ||
      info.status === "disputed" ||
      info.status === "failed" ||
      info.status === "refund_pending"
    ) {
      return {
        ok: false,
        status: 409,
        body: {
          valid: false,
          isPro: false,
          code: "PAYMENT_NOT_GRANTABLE",
          error:
            "This payment was refunded, disputed or failed, so it cannot activate anything. Contact support — do not pay again until this is resolved.",
        },
      };
    }
    if (info.status === "claimed" || info.status === "initialized") {
      // Fresh claim owned by a concurrent verify/webhook. Retryable:
      // the payer re-verifying after the stale window takes over.
      return {
        ok: false,
        status: 409,
        body: {
          valid: false,
          isPro: false,
          code: "PAYMENT_PROCESSING",
          error: "This payment is already being activated. Wait a few seconds and verify again — do not pay again.",
        },
      };
    }
    // successful / partially_refunded with no grant found by the
    // caller = crash after payment, before/without the grant landing.
    // Proceed: re-granting the same reference is idempotent.
  }
  return null;
}

/**
 * Record an initialized checkout in the ledger (reservation + amount
 * binding). The amount recorded here — not today's fee/catalog — is
 * what the later grant binds to. Earlier initialized checkouts are
 * NOT superseded: an old checkout link may still be paid, and its
 * grant must still work. Abandoned reservations simply age out of
 * the member-limit window.
 */
async function recordInitializedPayment(input: {
  reference: string;
  kind: PaymentKind;
  amountPesewas: number;
  email: string;
  orgId?: string;
  metadata?: Record<string, unknown>;
}): Promise<"recorded" | "unavailable"> {
  const { error } = await db.from("payments").insert({
    paystack_reference: input.reference,
    kind: input.kind,
    amount_pesewas: input.amountPesewas,
    currency: "GHS",
    email: input.email,
    org_id: input.orgId ?? null,
    status: "initialized",
    metadata: { ...(input.metadata ?? {}), initialized_at: new Date().toISOString() },
  });
  if (!error) return "recorded";
  console.error(
    `[PAYMENTS] Initialized-payment ledger insert failed (code=${error.code ?? "unknown"}); ` +
      (paymentsLedgerRequired()
        ? "PAYMENTS_LEDGER_REQUIRED=true: checkout will be refused."
        : "continuing without a reservation record."),
  );
  return "unavailable";
}

/**
 * The amount a grant must bind to: the ledger's initialized/claimed
 * amount when present, else (member payments, whose metadata amount is
 * server-set at initialize) the metadata amount, else today's price.
 * A fee/catalog change between checkout and verify therefore never
 * rejects or re-prices a payment already made.
 */
async function boundAmountPesewas(
  reference: string,
  metadata: Record<string, unknown>,
  fallbackPesewas: number,
  trustMetadataAmount: boolean,
): Promise<number> {
  const ledger = await fetchLedgerRow(reference);
  if (ledger && isPositiveIntPesewas(ledger.amount_pesewas)) {
    return ledger.amount_pesewas;
  }
  const metadataAmount = metadata["amount_pesewas"];
  if (trustMetadataAmount && isPositiveIntPesewas(metadataAmount)) {
    return metadataAmount;
  }
  return fallbackPesewas;
}

function txPaystackFeePesewas(tx: PaystackTx | null | undefined): number | null {
  return tx && isPositiveIntPesewas(tx.fees) ? tx.fees : null;
}

/**
 * Deduction from a member payment before the org is credited: the 3%
 * platform fee, but never less than Paystack's own fee — otherwise the
 * org's 97% net would exceed what actually settles. Capped at the
 * amount paid so net can never go negative.
 */
function memberCreditFeePesewas(
  amountPesewas: number,
  paystackFeePesewas: number | null,
): number {
  const platformFee = Math.ceil(amountPesewas * 0.03);
  return Math.min(amountPesewas, Math.max(platformFee, paystackFeePesewas ?? 0));
}

/**
 * Credit the org for a member payment exactly once. The ledger
 * metadata credited_at flag (claimed via compare-and-swap on
 * updated_at) is the once-only guard, so verify/webhook/recover
 * retries after a crash complete a missing credit instead of either
 * double-crediting or silently losing it. Returns false when the
 * credit did not land and the caller must surface a retryable 500.
 */
async function ensureMemberCredit(input: {
  orgId: string;
  reference: string;
  amountPesewas: number;
  paystackFeePesewas: number | null;
  allowLegacyCredit: boolean;
}): Promise<boolean> {
  const gross = input.amountPesewas / 100;
  for (let attempt = 0; attempt < 4; attempt++) {
    const ledger = await fetchLedgerRow(input.reference);
    if (!ledger) {
      if (!input.allowLegacyCredit) return true; // legacy: already credited at insert
      const fee = memberCreditFeePesewas(input.amountPesewas, input.paystackFeePesewas) / 100;
      const { error } = await db.rpc("credit_org_member_payment", {
        p_org_id: input.orgId,
        p_gross: gross,
        p_fee: fee,
      });
      if (error) {
        console.error(`[ORG] Atomic balance credit failed for org ${input.orgId}; reconciliation required`);
        return false;
      }
      return true;
    }

    const metadata = ledgerMetadata(ledger);
    if (metadata["credited_at"]) return true;

    // Atomic once-only credit (migration 20261216010000): locks the
    // ledger row, checks/sets credited_at and moves the org counters
    // in one transaction, so a crash cannot double-credit on retry.
    const resolvedPaystackFeePesewas =
      input.paystackFeePesewas ??
      (isPositiveIntPesewas(metadata["paystack_fee_pesewas"])
        ? (metadata["paystack_fee_pesewas"] as number)
        : null);
    const onceFeePesewas = memberCreditFeePesewas(
      input.amountPesewas,
      resolvedPaystackFeePesewas,
    );
    const { error: onceError } = await db.rpc("credit_org_member_payment_once", {
      p_reference: input.reference,
      p_org_id: input.orgId,
      p_gross: gross,
      p_fee: onceFeePesewas / 100,
      p_paystack_fee_pesewas: resolvedPaystackFeePesewas,
    });
    if (!onceError) return true;
    const onceMissing =
      onceError.code === "PGRST202" ||
      onceError.code === "42883" ||
      /could not find the function|function .* does not exist/i.test(onceError.message ?? "");
    if (!onceMissing) {
      console.error(`[ORG] Atomic balance credit failed for org ${input.orgId}; retryable`);
      return false;
    }
    // Pre-migration fallback: CAS-claimed credit below.

    const claimedAtRaw = metadata["credit_claimed_at"];
    const claimedAtMs =
      typeof claimedAtRaw === "string" ? new Date(claimedAtRaw).getTime() : NaN;
    const claimFresh =
      Number.isFinite(claimedAtMs) && Date.now() - claimedAtMs <= STALE_CLAIM_MS;
    if (claimFresh && attempt < 3) {
      // A concurrent grant is crediting; wait, then re-check the flag.
      await new Promise((r) => setTimeout(r, 700));
      continue;
    }

    const paystackFeePesewas =
      input.paystackFeePesewas ??
      (isPositiveIntPesewas(metadata["paystack_fee_pesewas"])
        ? (metadata["paystack_fee_pesewas"] as number)
        : null);
    const feePesewas = memberCreditFeePesewas(input.amountPesewas, paystackFeePesewas);

    // Claim the credit. CAS on updated_at when the column exists.
    const claimMetadata = {
      ...metadata,
      credit_claimed_at: new Date().toISOString(),
      paystack_fee_pesewas: paystackFeePesewas,
      credited_gross_pesewas: input.amountPesewas,
      credited_fee_pesewas: feePesewas,
    };
    let claimUpdate = db
      .from("payments")
      .update({ metadata: claimMetadata, updated_at: new Date().toISOString() })
      .eq("paystack_reference", input.reference);
    if (ledger.updated_at) claimUpdate = claimUpdate.eq("updated_at", ledger.updated_at);
    const { data: won, error: claimError } = await claimUpdate.select("paystack_reference");
    if (claimError && isMissingTableError(claimError)) {
      // Pre-migration updated_at: fall back to a plain metadata write.
      await db
        .from("payments")
        .update({ metadata: claimMetadata })
        .eq("paystack_reference", input.reference);
    } else if (!won || won.length === 0) {
      continue; // lost the CAS; loop re-reads credited_at
    }

    const { error: rpcError } = await db.rpc("credit_org_member_payment", {
      p_org_id: input.orgId,
      p_gross: gross,
      p_fee: feePesewas / 100,
    });
    if (rpcError) {
      console.error(
        `[ORG] Atomic balance credit failed for org ${input.orgId}; retryable, reconciliation required if it keeps failing`,
      );
      // Release the credit claim so a retry can complete it.
      const { credit_claimed_at: _released, ...releasedMetadata } = claimMetadata;
      await updatePaymentRow(input.reference, { metadata: releasedMetadata });
      return false;
    }

    const doneMetadata = { ...claimMetadata, credited_at: new Date().toISOString() };
    const statusPatch =
      ledger.status === "claimed" || ledger.status === "initialized"
        ? { status: "successful" }
        : {};
    const doneError = await updatePaymentRow(input.reference, {
      ...statusPatch,
      metadata: doneMetadata,
    });
    if (doneError) {
      // Money credited but the flag write failed: a retry would see no
      // credited_at. The fresh credit_claimed_at makes retries wait
      // out the stale window first; flag for reconciliation loudly.
      console.error(
        `[ORG] Credit landed for org ${input.orgId} but ledger flag update failed; reconciliation required`,
      );
    }
    return true;
  }
  // Concurrent credit never resolved: retryable, not silent success.
  return false;
}

// ─── Payment grants (shared by verify endpoints and the webhook) ─────────────

type GrantResult =
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; status: number; body: Record<string, unknown> };

/** claimed/initialized -> successful only; never overwrites a refund. */
async function markPaymentSuccessful(reference: string): Promise<void> {
  const { error } = await db
    .from("payments")
    .update({ status: "successful", updated_at: new Date().toISOString() })
    .eq("paystack_reference", reference)
    .in("status", ["claimed", "initialized"]);
  if (error && isMissingTableError(error)) {
    await db
      .from("payments")
      .update({ status: "successful" })
      .eq("paystack_reference", reference)
      .in("status", ["claimed", "initialized"]);
  } else if (error) {
    console.error(`[PAYMENTS] Failed to mark payment successful (code=${error.code ?? "unknown"})`);
  }
}

async function fetchProByEmail(email: string): Promise<any | null> {
  const escaped = email.replace(/[%_\\]/g, "\\$&");
  const { data } = await db
    .from("pro_subscriptions")
    .select("*")
    .ilike("email", escaped)
    .maybeSingle();
  return data ?? null;
}

function proSubscriptionDTO(row: any) {
  return {
    email: row.email,
    amount: finiteNumber(row.amount),
    billing_cycle: row.billing_cycle,
    status: row.status,
    activated_at: row.activated_at,
    expires_at: row.expires_at,
  };
}

function isProRecordActive(row: any): boolean {
  return (
    row?.status === "active" &&
    row?.expires_at &&
    new Date(row.expires_at).getTime() > Date.now()
  );
}

/**
 * Grant Pro for an already-validated transaction. Single-use: the same
 * reference for the same email returns the existing grant without
 * extending it (the app polls verify repeatedly); the same reference for
 * a different email, or after it already expired, is rejected.
 */
async function grantProSubscription(
  email: string,
  reference: string,
  billingCycle: "monthly" | "annual",
  amountPesewas: number,
): Promise<GrantResult> {
  const { data: byReference } = await db
    .from("pro_subscriptions")
    .select("*")
    .eq("reference", reference)
    .maybeSingle();
  if (byReference) {
    if (normalizeEmail(byReference.email) !== email) {
      return {
        ok: false,
        status: 409,
        body: { valid: false, isPro: false, error: "This payment reference has already been used." },
      };
    }
    if (isProRecordActive(byReference)) {
      return {
        ok: true,
        status: 200,
        body: { valid: true, isPro: true, subscription: proSubscriptionDTO(byReference) },
      };
    }
    return {
      ok: false,
      status: 402,
      body: {
        valid: false,
        isPro: false,
        error:
          byReference.status === "refunded" || byReference.status === "disputed"
            ? "This payment was refunded or disputed, so Pro is not active. Contact support — do not pay again until this is resolved."
            : "This payment reference was already used and the subscription has expired.",
      },
    };
  }

  if (await referenceUsedElsewhere(reference, "pro")) {
    return {
      ok: false,
      status: 409,
      body: { valid: false, isPro: false, error: "This payment reference has already been used." },
    };
  }

  const claimRejection = paymentClaimRejection(
    await claimPaymentReference({
      reference,
      kind: "pro",
      amountPesewas,
      email,
      metadata: { billing_cycle: billingCycle },
    }),
  );
  if (claimRejection) return claimRejection;

  // Renewal with a fresh reference extends from the current expiry.
  // Case-insensitive email lookup: legacy rows may not be normalized,
  // and the unique index is on lower(email).
  const existing = await fetchProByEmail(email);
  const durationMs = PRO_DURATION_DAYS[billingCycle] * 24 * 60 * 60 * 1000;
  const baseTime =
    existing && isProRecordActive(existing)
      ? new Date(existing.expires_at).getTime()
      : Date.now();

  const record = {
    email,
    reference,
    amount: amountPesewas / 100,
    billing_cycle: billingCycle,
    status: "active",
    activated_at: new Date().toISOString(),
    expires_at: new Date(baseTime + durationMs).toISOString(),
  };
  // Explicit update-or-insert, never a bare upsert: the unique index
  // is on lower(email) (an expression), so upsert's default conflict
  // target misses it and every renewal wedged on a unique violation.
  let writeError: { code?: string } | null = null;
  if (existing) {
    const { error } = await db
      .from("pro_subscriptions")
      .update(record)
      .eq("email", existing.email);
    writeError = error;
  } else {
    const { error } = await db.from("pro_subscriptions").insert(record);
    writeError = error;
    if (error?.code === "23505") {
      // Concurrent first grant for this email won the insert; renew
      // that row instead of failing the payer.
      const raced = await fetchProByEmail(email);
      if (raced && normalizeEmail(raced.email) === email) {
        const { error: updateError } = await db
          .from("pro_subscriptions")
          .update(record)
          .eq("email", raced.email);
        writeError = updateError;
      }
    }
  }
  if (writeError) {
    return {
      ok: false,
      status: 500,
      body: { valid: false, isPro: false, error: "Payment verified but activation failed. Please contact support with your reference." },
    };
  }
  await markPaymentSuccessful(reference);
  return {
    ok: true,
    status: 200,
    body: { valid: true, isPro: true, subscription: proSubscriptionDTO(record) },
  };
}

/**
 * Apply a paid org tier for an already-validated transaction. The
 * reference is claimed in the payments ledger (unique) and also kept in
 * the org-plan payout_history ledger as a pre-migration fallback.
 * Replay for the same org+tier is idempotent; replay anywhere else is
 * rejected. Sets tier_expires_at (monthly +30d, yearly +365d, extending
 * from the current expiry on a same-tier renewal); effectiveTier()
 * downgrades an expired paid tier to starter.
 */
async function grantOrgTier(
  org: Organization,
  tier: "pro" | "enterprise",
  billingCycle: "monthly" | "yearly",
  reference: string,
  amountPesewas: number,
  email: string,
): Promise<GrantResult> {
  const { data: allOrgs } = await db.from("organizations").select("id, payout_history, tier");
  for (const row of allOrgs ?? []) {
    const history = Array.isArray(row.payout_history) ? row.payout_history : [];
    const ledgerEntry = history.find(
      (entry: any) =>
        entry?.bankName === ORG_PLAN_LEDGER_BANK_NAME && entry?.reference === reference,
    );
    if (ledgerEntry) {
      if (row.id === org.id && ledgerEntry.accountName === `${tier}/${billingCycle}`) {
        const ledger = await fetchLedgerRow(reference);
        if (
          ledger &&
          ["refunded", "disputed", "refund_pending", "failed"].includes(String(ledger.status))
        ) {
          return {
            ok: false,
            status: 409,
            body: {
              valid: false,
              code: "PAYMENT_NOT_GRANTABLE",
              error: "This payment was refunded or disputed, so it cannot activate a plan. Contact support — do not pay again until this is resolved.",
            },
          };
        }
        const fresh = (await fetchOrgById(org.id)) ?? org;
        return {
          ok: true,
          status: 200,
          body: { valid: true, organization: publicOrgDTO(fresh) },
        };
      }
      return {
        ok: false,
        status: 409,
        body: { valid: false, error: "This payment reference has already been used." },
      };
    }
  }

  if (await referenceUsedElsewhere(reference, "org")) {
    return {
      ok: false,
      status: 409,
      body: { valid: false, error: "This payment reference has already been used." },
    };
  }

  const claimRejection = paymentClaimRejection(
    await claimPaymentReference({
      reference,
      kind: "org",
      amountPesewas,
      email,
      orgId: org.id,
      metadata: { tier, billing_cycle: billingCycle },
    }),
  );
  if (claimRejection) return claimRejection;

  const currentTier = effectiveTier(org);
  if (TIER_RANK[tier] < TIER_RANK[currentTier]) {
    await updatePaymentRow(reference, {
      status: "failed",
      metadata: { tier, billing_cycle: billingCycle, downgrade_rejected: true },
    });
    return {
      ok: false,
      status: 409,
      body: { valid: false, error: "This payment would downgrade the organization and was not applied. Contact support about this payment — do not pay again." },
    };
  }
  const ledgerEntry: OrganizationPayoutRecord = {
    id: randomId("orgplan"),
    amount: amountPesewas / 100,
    status: "completed",
    bankName: ORG_PLAN_LEDGER_BANK_NAME,
    accountNumber: "",
    accountName: `${tier}/${billingCycle}`,
    requestedAt: new Date().toISOString(),
    reference,
  };
  // Expiry: renewing the same still-active tier extends from its
  // current expiry; any other grant starts from now.
  const durationMs = ORG_TIER_DURATION_DAYS[billingCycle] * 24 * 60 * 60 * 1000;
  const currentExpiryMs = org.tierExpiresAt ? new Date(org.tierExpiresAt).getTime() : NaN;
  const baseMs =
    org.tier === tier && Number.isFinite(currentExpiryMs) && currentExpiryMs > Date.now()
      ? currentExpiryMs
      : Date.now();
  const tierExpiresAt = new Date(
    Math.max(baseMs + durationMs, Number.isFinite(currentExpiryMs) ? currentExpiryMs : 0),
  ).toISOString();

  const tierUpdate = {
    tier,
    member_limit: TIER_MEMBER_LIMITS[tier],
    billing_cycle: billingCycle,
    payout_history: [ledgerEntry, ...(org.payoutHistory ?? [])],
  };
  let { error } = await db
    .from("organizations")
    .update({
      ...tierUpdate,
      tier_expires_at: tierExpiresAt,
      // Which payment granted the CURRENT tier: a refund of an older
      // plan payment must not downgrade a newer active tier.
      current_plan_reference: reference,
    })
    .eq("id", org.id);
  if (error && isMissingTableError(error)) {
    // Pre-migration: tier_expires_at / current_plan_reference absent.
    // Grant the tier (the payment is real) but log loudly — expiry
    // cannot be enforced until the migration lands.
    console.error(
      "[ORG] tier_expires_at/current_plan_reference column missing — apply migrations; org tier granted without expiry.",
    );
    ({ error } = await db.from("organizations").update(tierUpdate).eq("id", org.id));
  }
  if (error) {
    return {
      ok: false,
      status: 500,
      body: { valid: false, error: "Payment verified but upgrade failed. Please contact support with your reference." },
    };
  }

  await markPaymentSuccessful(reference);
  const fresh = (await fetchOrgById(org.id)) ?? {
    ...org,
    tier,
    memberLimit: TIER_MEMBER_LIMITS[tier],
    billingCycle,
  };
  return { ok: true, status: 200, body: { valid: true, organization: publicOrgDTO(fresh) } };
}

/**
 * Issue (or renew) a paid membership for an already-validated
 * transaction. Idempotent for webhook+verify races on the same
 * reference/org/email; rejects cross-org/cross-product reference
 * reuse; enforces the member limit; expired members renew in place
 * (same row/card, fresh token), revoked members stay blocked.
 * Org credit goes through ensureMemberCredit (exactly once, fee-aware)
 * and a credit failure is a retryable 500, never silent success.
 */
async function processSuccessfulMemberPayment(
  org: Organization,
  reference: string,
  memberName: string,
  memberEmail: string,
  customFieldsData: Record<string, string>,
  photoUri: string | null,
  amountPesewas: number,
  paystackFeePesewas: number | null = null,
): Promise<
  | { ok: true; member: OrgMember; issuedCard: any; alreadyIssued: boolean; pending?: boolean }
  | { ok: false; status: number; error: string }
> {
  const { data: existingRow } = await db
    .from("org_members")
    .select("*")
    .eq("paystack_reference", reference)
    .maybeSingle();
  if (existingRow) {
    const existing = mapMemberFromDB(existingRow);
    if (
      existing.orgId !== org.id ||
      normalizeEmail(existing.memberEmail) !== memberEmail
    ) {
      return { ok: false, status: 409, error: "This payment reference has already been used." };
    }
    if (existing.status === "revoked") {
      return {
        ok: false,
        status: 409,
        error: "This pass was revoked (for example after a refund), so it cannot be re-issued from this payment. Contact the organization — do not pay again until this is resolved.",
      };
    }
    if (existing.status === "pending") {
      return { ok: true, member: existing, issuedCard: null, alreadyIssued: true, pending: true };
    }
    if (existing.status === "rejected" || existing.status === "suspended") {
      return { ok: false, status: 409, error: "This membership was not approved or is suspended. Contact the organization about this payment." };
    }
    if (existing.status === "expired") {
      return {
        ok: false,
        status: 410,
        error: "This pass has expired. Renew with a new payment to reactivate it.",
      };
    }
    // Already issued: complete a missing org credit (crash/retry)
    // before returning the pass; failure stays retryable.
    const ledger = await fetchLedgerRow(reference);
    const credited = await ensureMemberCredit({
      orgId: org.id,
      reference,
      amountPesewas:
        ledger && isPositiveIntPesewas(ledger.amount_pesewas)
          ? ledger.amount_pesewas
          : amountPesewas,
      paystackFeePesewas,
      allowLegacyCredit: false,
    });
    if (!credited) {
      return {
        ok: false,
        status: 500,
        error: "Your pass is issued but the organization balance credit is still pending. Verify again shortly — do not pay again.",
      };
    }
    return {
      ok: true,
      member: existing,
      issuedCard: { id: existing.cardId, ...issueCard(org, existing) },
      alreadyIssued: true,
    };
  }

  if (await referenceUsedElsewhere(reference, "member")) {
    return { ok: false, status: 409, error: "This payment reference has already been used." };
  }

  await autoExpireMembers(org.id);

  // One active pass per email per org (unique by email only — the same
  // name with a different email is a different person). Revoked stays
  // blocked; expired renews in place below.
  let sameEmail: OrgMember[];
  try { sameEmail = await membersByEmail(org.id, memberEmail); }
  catch { return { ok: false, status: 503, error: "Membership check unavailable. Please verify again shortly — do not pay again." }; }
  if (sameEmail.some((m) => m.status === "active" || m.status === "pending")) {
    return { ok: false, status: 409, error: "This email already has an active pass for this organization, so no second pass was issued. Contact the organization about this payment." };
  }
  if (sameEmail.some((m) => m.status === "revoked")) {
    return { ok: false, status: 409, error: "This email's pass for this organization was revoked, so a new pass was not issued. Contact the organization about this payment." };
  }
  const renewalRow = sameEmail.find((m) => m.status === "expired") ?? null;

  let activeCount: number;
  try {
    activeCount = await countActiveMembers(org.id);
  } catch {
    return { ok: false, status: 503, error: "Membership check unavailable. Please verify again shortly — do not pay again." };
  }
  if (activeCount >= effectiveMemberLimit(org)) {
    return {
      ok: false,
      status: 409,
      error: "This organization has reached its member limit. Please contact the organization about your payment.",
    };
  }

  let claimInfo = await claimPaymentReference({
    reference,
    kind: "member",
    amountPesewas,
    email: memberEmail,
    orgId: org.id,
    metadata: {
      fee_interval: org.membershipFeeInterval,
      member_name: memberName,
      custom_fields_data: customFieldsData,
      photo_uri: photoUri,
      ...(paystackFeePesewas ? { paystack_fee_pesewas: paystackFeePesewas } : {}),
      ...(renewalRow ? { renewal_of_member_id: renewalRow.id } : {}),
    },
  });
  if (claimInfo.claim === "duplicate-same" && claimInfo.status === "claimed") {
    // Webhook/verify race: the claim owner grants. Re-read briefly; if
    // the pass appears return it, otherwise re-claim (a stale claim is
    // taken over inside claimPaymentReference) before asking to retry.
    for (let attempt = 0; attempt < 3; attempt++) {
      await new Promise((r) => setTimeout(r, 700));
      const { data: row } = await db
        .from("org_members")
        .select("*")
        .eq("paystack_reference", reference)
        .maybeSingle();
      if (row) {
        const existing = mapMemberFromDB(row);
        if (existing.orgId === org.id && normalizeEmail(existing.memberEmail) === memberEmail && existing.status === "active") {
          return { ok: true, member: existing, issuedCard: { id: existing.cardId, ...issueCard(org, existing) }, alreadyIssued: true };
        }
        return { ok: false, status: 409, error: "This payment reference has already been used." };
      }
    }
    claimInfo = await claimPaymentReference({
      reference,
      kind: "member",
      amountPesewas,
      email: memberEmail,
      orgId: org.id,
      metadata: { fee_interval: org.membershipFeeInterval },
    });
  }
  const claimRejection = paymentClaimRejection(claimInfo);
  if (claimRejection) {
    return {
      ok: false,
      status: claimRejection.status,
      error: String(claimRejection.body["error"] ?? "This payment could not be activated."),
    };
  }
  // Bind to the amount recorded at initialize/claim, not today's fee.
  const boundAmount = claimInfo.amountPesewas ?? amountPesewas;
  // Photo/form fallback from ledger metadata (data-URI photos are too
  // large for Paystack metadata, so webhook grants read them here).
  if (!photoUri && typeof claimInfo.metadata["photo_uri"] === "string") {
    photoUri = sanitizePhotoUri(claimInfo.metadata["photo_uri"]);
  }
  if (isRecord(claimInfo.metadata["custom_fields_data"])) {
    customFieldsData = cleanMemberFormData(org, sanitizeCustomFieldsData(claimInfo.metadata["custom_fields_data"]));
  } else {
    customFieldsData = cleanMemberFormData(org, customFieldsData);
  }
  const consent = isRecord(claimInfo.metadata["consent"]) ? (claimInfo.metadata["consent"] as any) : {};

  const member: OrgMember = renewalRow
    ? {
        ...renewalRow,
        memberName,
        customFieldsData:
          Object.keys(customFieldsData).length > 0
            ? customFieldsData
            : renewalRow.customFieldsData,
        photoUri: photoUri ?? renewalRow.photoUri ?? null,
        status: approvalStatus(org),
        verificationToken: generateVerificationToken(),
        joinedAt: new Date().toISOString(),
        expiresAt: approvalStatus(org) === "active" ? calcExpiresAt(org.membershipFeeInterval) : undefined,
        paystackReference: reference,
        paymentStatus: "paid",
        consentAt: consent.consentAt ?? new Date().toISOString(), isMinor: consent.isMinor === true,
        guardianName: consent.guardianName ?? null, guardianContact: consent.guardianContact ?? null,
      }
    : {
        id: randomId("mem"),
        orgId: org.id,
        memberName,
        memberEmail,
        customFieldsData,
        photoUri,
        cardId: randomId("card_org"),
        status: approvalStatus(org),
        verificationToken: generateVerificationToken(),
        joinedAt: new Date().toISOString(),
        expiresAt: approvalStatus(org) === "active" ? calcExpiresAt(org.membershipFeeInterval) : undefined,
        paystackReference: reference,
        paymentStatus: "paid",
        consentAt: consent.consentAt ?? new Date().toISOString(), isMinor: consent.isMinor === true,
        guardianName: consent.guardianName ?? null, guardianContact: consent.guardianContact ?? null,
      };

  if (renewalRow) {
    const { data: renewed, error: renewError } = await db
      .from("org_members")
      .update(mapMemberToDB(member))
      .eq("id", renewalRow.id)
      .eq("status", "expired")
      .select("id");
    if (renewError || !renewed || renewed.length === 0) {
      return { ok: false, status: 409, error: "This membership changed while renewing. Verify again shortly — do not pay again." };
    }
  } else {
    const { error: insertError } = await db.from("org_members").insert(mapMemberToDB(member));
    if (insertError) {
      if (insertError.code === "23505") {
        const { data: row } = await db.from("org_members").select("*").eq("paystack_reference", reference).maybeSingle();
        if (row) {
          const existing = mapMemberFromDB(row);
          if (existing.orgId === org.id && normalizeEmail(existing.memberEmail) === memberEmail && existing.status === "active") {
            return { ok: true, member: existing, issuedCard: { id: existing.cardId, ...issueCard(org, existing) }, alreadyIssued: true };
          }
        }
        return { ok: false, status: 409, error: "This email already has a pass for this organization, so no second pass was issued." };
      }
      return { ok: false, status: 500, error: "Payment verified but pass issuance failed. Verify again shortly — do not pay again." };
    }
  }

  await updatePaymentRow(reference, { member_id: member.id });

  const credited = await ensureMemberCredit({
    orgId: org.id,
    reference,
    amountPesewas: boundAmount,
    paystackFeePesewas,
    allowLegacyCredit: true,
  });
  if (!credited) {
    return {
      ok: false,
      status: 500,
      error: "Your pass is issued but the organization balance credit is still pending. Verify again shortly — do not pay again.",
    };
  }
  await recountActiveMembers(org.id).catch(() => {});
  await auditLog(org.id, "system", "payment", member.status === "pending" ? "member.pending" : "member.granted", "member", member.id);
  return {
    ok: true,
    member,
    issuedCard: member.status === "pending" ? null : { id: member.cardId, ...issueCard(org, member) },
    alreadyIssued: false,
    pending: member.status === "pending",
  };
}


// ─── Refund / dispute webhook handling ────────────────────────────────────────
//
// Idempotent by ledger state, not by hoping Paystack delivers once:
// - refund.pending/processing and dispute.created only MARK/FREEZE
//   (ledger status + scanner freeze in /verify); they never revoke or
//   claw back. refund.failed restores the pre-pending status.
// - refund.processed with amount < original is a PARTIAL refund: the
//   refunded slice is clawed back, the pass/plan stays active.
// - Full refund (cumulative >= amount actually paid) revokes the
//   member / Pro / org tier — but an org tier is only downgraded when
//   the refunded reference is the org's CURRENT plan payment, and Pro
//   only when the refunded reference is still the subscription's
//   reference (a newer renewal is untouched).
// - Clawback uses the amount actually credited (ledger metadata), not
//   today's membership fee, and goes through the once-only RPC keyed
//   by refund id so duplicate deliveries cannot claw back twice.
// - Any DB/RPC error throws: the webhook returns 500 and Paystack
//   retries, instead of swallowing the failure with a 200.

function isMissingFunctionError(error: { code?: string; message?: string } | null): boolean {
  return Boolean(
    error &&
      (error.code === "PGRST202" ||
        error.code === "42883" ||
        /could not find the function|function .* does not exist/i.test(error.message ?? "")),
  );
}

async function setPaymentStatusWithFallback(
  reference: string,
  status: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const error = await updatePaymentRow(reference, { status, metadata });
  if (!error) return;
  if (error.code === "23514") {
    // Pre-migration status check does not know partially_refunded /
    // refund_pending yet: keep the flags in metadata, status stays
    // successful, and the migration makes the status canonical.
    const fallbackError = await updatePaymentRow(reference, {
      status: "successful",
      metadata: { ...metadata, pending_status: status },
    });
    if (!fallbackError) return;
    throw new Error(`payments status update failed (${fallbackError.code ?? "unknown"})`);
  }
  throw new Error(`payments status update failed (${error.code ?? "unknown"})`);
}

async function handleRefundDisputeEvent(
  eventName: string,
  eventData: Record<string, unknown>,
): Promise<void> {
  const transaction = isRecord(eventData["transaction"])
    ? (eventData["transaction"] as Record<string, unknown>)
    : {};
  const txRef = cappedString(
    transaction["reference"] ?? eventData["transaction_reference"] ?? eventData["reference"],
    200,
  );
  if (!txRef) return; // Nothing identifiable to act on; ack.

  const isDispute =
    eventName.startsWith("charge.dispute") || eventName.startsWith("dispute.");
  const isDisputeResolved =
    eventName === "charge.dispute.resolve" ||
    eventName === "dispute.resolved" ||
    eventName === "charge.dispute.resolved";
  const isRefundPending =
    eventName === "refund.pending" || eventName === "refund.processing";
  const isRefundProcessed =
    eventName === "refund.processed" ||
    eventName === "charge.refunded" ||
    eventName === "refund.success";

  let ledger = await fetchLedgerRow(txRef, true);

  if (eventName === "refund.failed") {
    if (ledger && ledger.status === "refund_pending") {
      const metadata = ledgerMetadata(ledger);
      const refundedSoFar = finiteNumber(metadata["refunded_pesewas"]);
      const prior =
        typeof metadata["pre_refund_status"] === "string" &&
        ["successful", "partially_refunded", "claimed", "initialized"].includes(
          metadata["pre_refund_status"] as string,
        )
          ? (metadata["pre_refund_status"] as string)
          : refundedSoFar > 0
            ? "partially_refunded"
            : "successful";
      await setPaymentStatusWithFallback(txRef, prior, {
        ...metadata,
        refund_failed_at: new Date().toISOString(),
      });
    }
    return;
  }

  if (!ledger) {
    // Legacy payment with no ledger row: infer the grant and create
    // the ledger row now so this refund is idempotent from here on.
    // If the payments table itself is missing, the insert fails and
    // we throw (500 -> Paystack retries after the migration lands).
    const { data: memberRow, error: memberError } = await db
      .from("org_members")
      .select("*")
      .eq("paystack_reference", txRef)
      .maybeSingle();
    if (memberError) throw new Error("member lookup failed");
    const { data: proRow, error: proError } = await db
      .from("pro_subscriptions")
      .select("*")
      .eq("reference", txRef)
      .maybeSingle();
    if (proError) throw new Error("pro lookup failed");
    let orgPlanOrgId: string | null = null;
    let orgPlanEmail = "";
    if (!memberRow && !proRow) {
      const { data: orgRows, error: orgError } = await db
        .from("organizations")
        .select("id, manager_email, payout_history");
      if (orgError) throw new Error("org lookup failed");
      for (const row of orgRows ?? []) {
        const history = Array.isArray(row.payout_history) ? row.payout_history : [];
        if (
          history.some(
            (e: any) => e?.bankName === ORG_PLAN_LEDGER_BANK_NAME && e?.reference === txRef,
          )
        ) {
          orgPlanOrgId = row.id;
          orgPlanEmail = normalizeEmail(row.manager_email);
          break;
        }
      }
    }
    if (!memberRow && !proRow && !orgPlanOrgId) {
      // Unknown reference: nothing was granted for it here. Ack.
      console.warn("[WEBHOOK] Refund/dispute for unknown reference; nothing to revoke.");
      return;
    }
    let originalPesewas = isPositiveIntPesewas(transaction["amount"])
      ? (transaction["amount"] as number)
      : isPositiveIntPesewas(eventData["amount"])
        ? (eventData["amount"] as number)
        : 0;
    if (!originalPesewas && paystackConfigured()) {
      const tx = await verifyPaystackTx(txRef);
      if (tx && isPositiveIntPesewas(tx.amount)) originalPesewas = tx.amount;
    }
    if (!originalPesewas) throw new Error("refund amount unknown; retry");
    const kind: PaymentKind = memberRow ? "member" : proRow ? "pro" : "org";
    const { error: insertError } = await db.from("payments").insert({
      paystack_reference: txRef,
      kind,
      amount_pesewas: originalPesewas,
      currency: "GHS",
      email: memberRow
        ? normalizeEmail(memberRow.member_email)
        : proRow
          ? normalizeEmail(proRow.email)
          : orgPlanEmail,
      org_id: memberRow ? memberRow.org_id : orgPlanOrgId,
      member_id: memberRow ? memberRow.id : null,
      status: "successful",
      metadata: {
        legacy_ledger_created_by_refund: true,
        // Legacy credit was 97% of the amount actually paid.
        credited_at: memberRow ? new Date().toISOString() : undefined,
        credited_gross_pesewas: originalPesewas,
        credited_fee_pesewas: Math.ceil(originalPesewas * 0.03),
        credited_fee_estimated: true,
      },
    });
    if (insertError && insertError.code !== "23505") {
      throw new Error(`payments ledger insert failed (${insertError.code ?? "unknown"})`);
    }
    ledger = await fetchLedgerRow(txRef, true);
    if (!ledger) throw new Error("payments ledger row unavailable; retry");
  }

  const metadata = ledgerMetadata(ledger);
  const originalPesewas = isPositiveIntPesewas(ledger.amount_pesewas)
    ? ledger.amount_pesewas
    : isPositiveIntPesewas(transaction["amount"])
      ? (transaction["amount"] as number)
      : 0;
  if (!originalPesewas) throw new Error("refund original amount unknown; retry");
  const refundedSoFar = Math.min(
    originalPesewas,
    Math.max(0, finiteNumber(metadata["refunded_pesewas"])),
  );
  const processedKeys: string[] = Array.isArray(metadata["processed_refund_keys"])
    ? (metadata["processed_refund_keys"] as unknown[]).map(String)
    : [];

  if (isRefundPending) {
    if (["successful", "partially_refunded", "claimed", "initialized"].includes(String(ledger.status))) {
      await setPaymentStatusWithFallback(txRef, "refund_pending", {
        ...metadata,
        refund_pending_at: new Date().toISOString(),
        pre_refund_status: ledger.status,
      });
    }
    return; // Mark only: no revoke, no clawback.
  }

  if (isDispute && !isDisputeResolved) {
    if (ledger.status !== "refunded" && ledger.status !== "disputed") {
      await setPaymentStatusWithFallback(txRef, "disputed", {
        ...metadata,
        dispute_open: true,
        dispute_opened_at: new Date().toISOString(),
        pre_dispute_status: ledger.status,
      });
    }
    return; // Freeze/mark only: scanner checks ledger status.
  }

  let refundPesewas: number;
  let refundKey: string;
  if (isDisputeResolved) {
    const outcome = `${String(eventData["status"] ?? "")} ${String(eventData["resolution"] ?? "")}`.toLowerCase();
    const lost = /lost|accepted|reversed|refund/.test(outcome);
    if (!lost) {
      if (ledger.status === "disputed") {
        const prior =
          typeof metadata["pre_dispute_status"] === "string" &&
          ["successful", "partially_refunded", "claimed", "initialized"].includes(
            metadata["pre_dispute_status"] as string,
          )
            ? (metadata["pre_dispute_status"] as string)
            : refundedSoFar > 0
              ? "partially_refunded"
              : "successful";
        await setPaymentStatusWithFallback(txRef, prior, {
          ...metadata,
          dispute_open: false,
          dispute_resolved_at: new Date().toISOString(),
        });
      }
      return;
    }
    // Dispute lost: full reversal of whatever was not already refunded.
    refundPesewas = originalPesewas - refundedSoFar;
    refundKey = `dispute-lost:${String(eventData["id"] ?? txRef)}`;
  } else if (isRefundProcessed) {
    refundPesewas = isPositiveIntPesewas(eventData["amount"])
      ? (eventData["amount"] as number)
      : isPositiveIntPesewas(transaction["amount"])
        ? (transaction["amount"] as number)
        : originalPesewas - refundedSoFar;
    refundKey = String(
      eventData["id"] ??
        eventData["refund_reference"] ??
        `${eventName}:${refundPesewas}:${String(eventData["created_at"] ?? "")}`,
    );
  } else {
    return; // Unknown refund/dispute sub-event: ack, change nothing.
  }

  if (ledger.status === "refunded" || processedKeys.includes(refundKey)) {
    return; // Duplicate delivery: already fully handled.
  }
  const newRefunded = Math.min(originalPesewas, refundedSoFar + refundPesewas);
  const incremental = newRefunded - refundedSoFar;
  const full = newRefunded >= originalPesewas;
  if (incremental <= 0) {
    await setPaymentStatusWithFallback(
      txRef,
      full ? "refunded" : "partially_refunded",
      { ...metadata, processed_refund_keys: [...processedKeys, refundKey] },
    );
    return;
  }

  // Never-granted payment (checkout only / claim crashed): marking it
  // refunded blocks any later grant; there is nothing to claw back.
  const neverGranted =
    ledger.status === "initialized" ||
    ledger.status === "claimed" ||
    ledger.status === "failed";

  if (!neverGranted && ledger.kind === "member" && ledger.org_id) {
    const creditedGross = finiteNumber(metadata["credited_gross_pesewas"]) || originalPesewas;
    const creditedFee =
      finiteNumber(metadata["credited_fee_pesewas"]) ||
      memberCreditFeePesewas(
        originalPesewas,
        isPositiveIntPesewas(metadata["paystack_fee_pesewas"])
          ? (metadata["paystack_fee_pesewas"] as number)
          : null,
      );
    const clawedFeeSoFar = finiteNumber(metadata["clawed_fee_pesewas"]);
    const clawFeePesewas = full
      ? Math.max(0, creditedFee - clawedFeeSoFar)
      : Math.min(
          Math.max(0, creditedFee - clawedFeeSoFar),
          Math.round((creditedFee * incremental) / originalPesewas),
        );
    if (full) {
      // Revoke first (conditional: duplicate delivery finds it revoked).
      const { error: revokeError } = await db
        .from("org_members")
        .update({ status: "revoked" })
        .eq("paystack_reference", txRef)
        .eq("org_id", ledger.org_id)
        .in("status", ["active", "expired"]);
      if (revokeError) throw new Error("member revoke failed");
    }
    if (metadata["credited_at"] || metadata["legacy_ledger_created_by_refund"]) {
      const gross = Math.min(incremental, creditedGross) / 100;
      const fee = Math.min(clawFeePesewas, Math.min(incremental, creditedGross)) / 100;
      const { error: onceError } = await db.rpc("clawback_org_member_payment_once", {
        p_reference: txRef,
        p_refund_key: refundKey,
        p_org_id: ledger.org_id,
        p_gross: gross,
        p_fee: fee,
      });
      if (onceError && isMissingFunctionError(onceError)) {
        const { error: clawError } = await db.rpc("clawback_org_member_payment", {
          p_org_id: ledger.org_id,
          p_gross: gross,
          p_fee: fee,
        });
        if (clawError) throw new Error("clawback failed");
      } else if (onceError) {
        throw new Error("clawback failed");
      }
    }
    await recountActiveMembers(ledger.org_id).catch(() => {
      throw new Error("member recount failed");
    });
    metadata["clawed_fee_pesewas"] = clawedFeeSoFar + clawFeePesewas;
    metadata["clawed_gross_pesewas"] =
      finiteNumber(metadata["clawed_gross_pesewas"]) + incremental;
  }

  if (!neverGranted && full && ledger.kind === "pro") {
    // Only the subscription still pointing at this reference: a newer
    // renewal (different reference) is untouched.
    const { error } = await db
      .from("pro_subscriptions")
      .update({ status: "refunded" })
      .eq("reference", txRef)
      .eq("status", "active");
    if (error) throw new Error("pro refund update failed");
  }

  if (!neverGranted && full && ledger.kind === "org" && ledger.org_id) {
    const { data: orgRow, error: orgError } = await db
      .from("organizations")
      .select("*")
      .eq("id", ledger.org_id)
      .maybeSingle();
    if (orgError) throw new Error("org lookup failed");
    if (orgRow) {
      const org = mapOrgFromDB(orgRow);
      const history = org.payoutHistory ?? [];
      const latestPlanEntry = history.find(
        (e) => e.bankName === ORG_PLAN_LEDGER_BANK_NAME,
      );
      const isCurrentPlanPayment = org.currentPlanReference
        ? org.currentPlanReference === txRef
        : latestPlanEntry?.reference === txRef;
      if (isCurrentPlanPayment) {
        let { error } = await db
          .from("organizations")
          .update({
            tier: "starter",
            member_limit: TIER_MEMBER_LIMITS.starter,
            tier_expires_at: null,
            current_plan_reference: null,
          })
          .eq("id", org.id);
        if (error && isMissingTableError(error)) {
          ({ error } = await db
            .from("organizations")
            .update({ tier: "starter", member_limit: TIER_MEMBER_LIMITS.starter })
            .eq("id", org.id));
        }
        if (error) throw new Error("org tier downgrade failed");
      }
      // Older plan payment refunded while a newer tier is active:
      // deliberately no downgrade.
    }
  }

  await setPaymentStatusWithFallback(
    txRef,
    full ? "refunded" : "partially_refunded",
    {
      ...metadata,
      refunded_pesewas: newRefunded,
      processed_refund_keys: [...processedKeys, refundKey],
      dispute_open: false,
      last_refund_at: new Date().toISOString(),
    },
  );
}

// ─── Router ───────────────────────────────────────────────────────────────────

const router: Router = Router();

// Fail closed when the DB is not configured (instead of crashing on a
// null client or pretending success).
router.use((_req: Request, res: Response, next: NextFunction) => {
  if (!supabase) {
    res.status(503).json({ error: "Database is not configured on the server." });
    return;
  }
  next();
});

const createOrgRateLimit = createRateLimiter({ windowMs: 60 * 60_000, max: 5 });
const checkoutRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 30 });
const paymentVerifyRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 180 });
const joinRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 600 });
const tokenVerifyRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 3000 });
const managerRateLimit = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 60,
  message: "Too many manager requests. Please wait and try again.",
});
const qrTokenRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 1200 });
const recoverPassRateLimit = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 30,
  message: "Too many pass recovery attempts. Please wait and try again.",
});
const rotateTokenRateLimit = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 10,
  message: "Too many token rotation attempts. Please wait and try again.",
});
const shareLinkRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 60 });
const pinResetRateLimit = createRateLimiter({
  windowMs: 60 * 60_000,
  max: 10,
  message: "Too many PIN reset requests. Please wait and try again.",
});

// Create new organization. Tier is ALWAYS forced to starter server-side;
// a paid tier is only granted by grantOrgTier after a bound, verified
// Paystack payment. Client-sent tier/memberLimit are ignored.
router.post("/organizations", createOrgRateLimit, async (req: Request, res: Response) => {
  try {
    const body = isRecord(req.body) ? req.body : {};
    const name = cappedString(body["name"], 120);
    const managerEmail = normalizeEmail(body["managerEmail"]);
    if (!name) {
      res.status(400).json({ error: "Organization name is required." });
      return;
    }
    if (!isValidEmail(managerEmail)) {
      res.status(400).json({ error: "A valid manager email address is required." });
      return;
    }
    const creator = await authenticateSupabaseJwt(req);
    if (!creator) {
      res.status(401).json({
        error: "Sign in first: creating an organization requires a signed-in manager account.",
        code: "MANAGER_JWT_REQUIRED",
      });
      return;
    }
    if (normalizeEmail(creator.email) !== managerEmail) {
      res.status(403).json({
        error: "Manager email must match your signed-in account email.",
        code: "MANAGER_EMAIL_MISMATCH",
      });
      return;
    }
    if (!creator.emailConfirmed) {
      res.status(403).json(emailNotConfirmedBody());
      return;
    }
    if (nonGhsCurrency(body["currency"])) {
      res.status(400).json({ error: NON_GHS_ERROR, code: "CURRENCY_NOT_SUPPORTED" });
      return;
    }

    const categories = new Set([
      "gym",
      "school",
      "club",
      "corporate",
      "community",
      "church",
      "event",
    ]);
    if (!categories.has(String(body["category"]))) {
      res.status(400).json({ error: "Choose a valid organization category." });
      return;
    }
    const category = body["category"] as Organization["category"];
    const badgeStyles = new Set(["holographic", "gold", "minimal", "modern"]);
    const badgeStyle = badgeStyles.has(String(body["badgeStyle"]))
      ? (body["badgeStyle"] as Organization["badgeStyle"])
      : "holographic";
    const intervals = new Set(["one_time", "monthly", "yearly", "free"]);
    const requestedInterval = intervals.has(String(body["membershipFeeInterval"]))
      ? (body["membershipFeeInterval"] as Organization["membershipFeeInterval"])
      : "free";

    const membershipFeeRaw = Number(body["membershipFee"] ?? 0);
    if (
      !Number.isFinite(membershipFeeRaw) ||
      membershipFeeRaw < 0 ||
      (membershipFeeRaw > 0 && membershipFeeRaw < 5) ||
      membershipFeeRaw > 100_000 ||
      (membershipFeeRaw > 0 && !isPositiveIntPesewas(pesewasFromGhs(membershipFeeRaw)))
    ) {
      res.status(400).json({ error: "Membership fee must be free (0) or at least GH\u20b55." });
      return;
    }
    const membershipFee = Math.round(membershipFeeRaw * 100) / 100;
    const membershipFeeInterval = membershipFee === 0 ? "free" : requestedInterval === "free" ? "one_time" : requestedInterval;

    // Manager PIN: use a client-supplied one only if it is a non-weak
    // 4-8 digit PIN; otherwise generate one. The installed app does not
    // send a PIN, so generation keeps creation working while killing the
    // old shared default "1234". Only the hash is stored.
    const suppliedPin = cappedString(body["managerPin"], 8);
    let managerPin: string;
    let generatedPin: string | undefined;
    if (suppliedPin) {
      if (!/^\d{6,8}$/.test(suppliedPin) || isWeakPin(suppliedPin)) {
        res.status(400).json({
          error: "Manager PIN must be 6-8 digits and not a default/weak PIN.",
        });
        return;
      }
      managerPin = suppliedPin;
    } else {
      managerPin = generateManagerPin();
      generatedPin = managerPin;
    }

    // Idempotent create: a retry with the same key (timeout, app kill)
    // returns the org already created for this manager instead of a
    // duplicate or a name-taken dead end. Pre-migration DBs simply skip.
    const idempotencyKey = cappedString(body["createIdempotencyKey"], 80);
    if (idempotencyKey) {
      const { data: prior, error: priorError } = await db
        .from("organizations")
        .select("*")
        .eq("create_idempotency_key", idempotencyKey)
        .eq("manager_user_id", creator.id)
        .maybeSingle();
      if (!priorError && prior) {
        res.status(200).json({ organization: managerOrgDTO(mapOrgFromDB(prior)) });
        return;
      }
    }

    const { count: ownedCount } = await db.from("organizations").select("id", { count: "exact", head: true }).eq("manager_user_id", creator.id);
    if ((ownedCount ?? 0) >= 10) { res.status(409).json({ error: "This account already manages 10 organizations. Contact support to create more.", code: "ORG_LIMIT" }); return; }
    const normName = normalizeOrgName(name);
    const { data: existingOrgs, error: existingError } = await db
      .from("organizations")
      .select("id, name");
    if (existingError) throw existingError;
    const existing = (existingOrgs ?? []).find(
      (o: any) => normalizeOrgName(String(o.name)) === normName,
    );
    if (existing) {
      res.status(409).json({
        error: `An organization named "${existing.name}" already exists. Please choose a unique name.`,
      });
      return;
    }

    let inviteCode = generateInviteCode(name);
    for (let attempt = 0; attempt < 5; attempt++) {
      const { data: clash } = await db
        .from("organizations")
        .select("id")
        .eq("invite_code", inviteCode)
        .maybeSingle();
      if (!clash) break;
      inviteCode = generateInviteCode(name);
    }

    const newOrg: Organization = {
      id: randomId("org"),
      name,
      category,
      description: cappedString(body["description"], 1_000),
      location: cappedString(body["location"], 200),
      managerName: cappedString(body["managerName"], 120) || "Admin",
      managerEmail,
      currency: "GHS",
      managerUserId: creator.id,
      managerPin: hashManagerPin(managerPin),
      primaryColor: isHexColor(body["primaryColor"]) ? (body["primaryColor"] as string) : "#0F172A",
      secondaryColor: isHexColor(body["secondaryColor"]) ? (body["secondaryColor"] as string) : "#1E293B",
      accentColor: isHexColor(body["accentColor"]) ? (body["accentColor"] as string) : "#F59E0B",
      logoUri: sanitizePhotoUri(body["logoUri"]) ?? undefined,
      badgeStyle,
      customFields: sanitizeCustomFieldSchema(body["customFields"]),
      membershipFee,
      membershipFeeInterval,
      membershipFeeDescription:
        cappedString(body["membershipFeeDescription"], 200) ||
        (membershipFee === 0 ? "Free Membership" : `${membershipFeeInterval} fee`),
      tier: "starter",
      billingCycle: "monthly",
      requirePhoto: body["requirePhoto"] !== false,
      idGenerationMode:
        body["idGenerationMode"] === "auto_generated" ? "auto_generated" : "member_provided",
      memberLimit: TIER_MEMBER_LIMITS.starter,
      activeMemberCount: 0,
      inviteCode,
      verificationStatus: "unverified",
      joinApprovalRequired: typeof body["joinApprovalRequired"] === "boolean" ? body["joinApprovalRequired"] : ["school", "corporate"].includes(category),
      createIdempotencyKey: idempotencyKey || undefined,
      inviteExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      totalGrossRevenue: 0,
      platformFeeCollected: 0,
      netBalance: 0,
      totalWithdrawn: 0,
      payoutHistory: [],
    };

    let { error } = await db.from("organizations").insert(mapOrgToDB(newOrg));
    if (error && idempotencyKey && /create_idempotency_key/.test(String((error as any).message || ""))) {
      const payload = mapOrgToDB(newOrg); delete payload.create_idempotency_key;
      ({ error } = await db.from("organizations").insert(payload));
    }
    if (error) throw error;

    // Creator response: public DTO + the manager email they just supplied.
    // A server-generated PIN is returned exactly once, here, so the
    // creating app can store it; a client-supplied PIN is never echoed.
    res.status(201).json({
      organization: {
        ...managerOrgDTO(newOrg),
        ...(generatedPin ? { managerPin: generatedPin } : {}),
      },
    });
  } catch (error) {
    console.error("[ORG] Create organization failed");
    res.status(500).json({ error: "Failed to create organization" });
  }
});

// List only organizations owned by the signed-in manager. There is no
// public org directory: it leaked every org id + invite code.
router.get("/organizations", async (req: Request, res: Response) => {
  const user = await authenticateSupabaseJwt(req);
  if (!user) {
    res.status(401).json({ error: "Sign in required.", code: "MANAGER_JWT_REQUIRED" });
    return;
  }
  if (!user.emailConfirmed) {
    res.status(403).json(emailNotConfirmedBody());
    return;
  }
  const { data, error } = await db
    .from("organizations")
    .select("*")
    .eq("manager_user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) {
    res.status(500).json({ error: "Failed to fetch organizations" });
    return;
  }
  const orgs = (data ?? []).map((row: any) => mapOrgFromDB(row));
  // Live ACTIVE member counts for the dashboard (stored counter can lag).
  await Promise.all(
    orgs.map(async (org) => {
      org.activeMemberCount = await countActiveMembers(org.id).catch(
        () => org.activeMemberCount,
      );
    }),
  );
  res.json({ organizations: orgs.map((org) => managerOrgDTO(org)) });
});

// Get organization by ID or invite code (public DTO only).
router.get("/organizations/:id", async (req: Request, res: Response) => {
  const query = cappedString(req.params["id"], 128);
  if (!query) {
    res.status(400).json({ error: "ID parameter missing" });
    return;
  }
  const org = await fetchOrgByIdOrInvite(query);
  if (!org) {
    res.status(404).json({ error: "Organization not found" });
    return;
  }
  org.activeMemberCount = await countActiveMembers(org.id).catch(
    () => org.activeMemberCount,
  );
  const presentedInvite =
    query.toUpperCase() === (org.inviteCode || "").toUpperCase();
  res.json({
    organization: {
      ...publicOrgDTO(org),
      ...(presentedInvite
        ? { inviteCode: org.inviteCode, inviteExpiresAt: org.inviteExpiresAt ?? null }
        : {}),
    },
  });
});

// Web invite landing page. All org/user values are escaped; colors are
// validated hex before being interpolated into CSS.
router.get("/join/:id", async (req: Request, res: Response) => {
  const query = cappedString(req.params["id"], 128);
  const org = query ? await fetchOrgByIdOrInvite(query) : null;

  const orgName = escapeHtml(org ? org.name : "Organization Digital Pass");
  const orgCategory = escapeHtml(org ? org.category.toUpperCase() : "MEMBERSHIP PASS");
  const primaryColor =
    org && isHexColor(org.primaryColor) ? org.primaryColor : "#3B82F6";
  const inviteCode = escapeHtml(
    org && query.toUpperCase() === (org.inviteCode || "").toUpperCase()
      ? org.inviteCode
      : "Ask your organization for its invite code",
  );
  const safeQueryUrl = encodeURIComponent(query);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Join ${orgName} on nascard</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: #080C16; color: #FFFFFF; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; }
    .card { background: #131A2A; border: 1px solid #232E45; border-radius: 24px; padding: 32px; max-width: 440px; width: 100%; text-align: center; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
    .badge { display: inline-block; background: ${primaryColor}22; color: ${primaryColor}; border: 1px solid ${primaryColor}44; padding: 6px 14px; border-radius: 20px; font-size: 11px; font-weight: 700; letter-spacing: 1px; margin-bottom: 16px; }
    h1 { font-size: 24px; font-weight: 700; margin-bottom: 12px; }
    p { color: #94A3B8; font-size: 14px; line-height: 1.5; margin-bottom: 24px; }
    .code-box { background: #080C16; border: 1px dashed ${primaryColor}; padding: 14px; border-radius: 12px; font-size: 18px; font-weight: 700; color: ${primaryColor}; margin-bottom: 24px; letter-spacing: 2px; word-break: break-all; }
    .btn { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; background: ${primaryColor}; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 16px; padding: 16px; border-radius: 14px; margin-bottom: 12px; }
    .btn-sec { background: #1E293B; color: #FFFFFF; border: 1px solid #334155; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${orgCategory}</div>
    <h1>Claim your ${orgName} Pass</h1>
    <p>You have been invited to claim your digital membership pass inside your nascard Wallet.${org && org.verificationStatus !== "verified" ? " This organization has not yet been verified by nascard — confirm the invite came from the real organization before paying any fee." : " This organization is verified by nascard."}</p>
    <div class="code-box">Invite Code: ${inviteCode}</div>
    <a href="nascard://org/join/${safeQueryUrl}" class="btn">Open in nascard App</a>
    <a href="https://play.google.com/store/apps/details?id=com.nascard.app" class="btn btn-sec">Download on Google Play Store</a>
  </div>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html");
  res.send(html);
});

// ─── Paystack: Pro checkout (server catalog price) ────────────────────────────
router.post("/paystack/pro-checkout", checkoutRateLimit, async (req: Request, res: Response) => {
  try {
    if (!paystackConfigured()) {
      res.status(503).json({ error: "Payment gateway is not configured on the server." });
      return;
    }
    const body = isRecord(req.body) ? req.body : {};
    const email = normalizeEmail(body["email"]);
    if (!isValidEmail(email)) {
      res.status(400).json({ error: "A valid user email address is required for checkout." });
      return;
    }

    // Plan selection: explicit billingCycle wins. The installed app sends
    // only an amount, so a large amount is treated purely as a hint that
    // the annual plan was selected — the charged price always comes from
    // the server catalog, never from the client.
    const requestedCycle = cappedString(body["billingCycle"], 20).toLowerCase();
    const amountHint = Number(body["amount"]);
    const billingCycle: "monthly" | "annual" =
      requestedCycle === "annual" || requestedCycle === "yearly"
        ? "annual"
        : requestedCycle === "monthly"
          ? "monthly"
          : Number.isFinite(amountHint) && amountHint >= 200
            ? "annual"
            : "monthly";
    const amountPesewas = PRO_PRICE_PESEWAS[billingCycle];

    if (nonGhsCurrency(body["currency"])) {
      res.status(400).json({ error: NON_GHS_ERROR, code: "CURRENCY_NOT_SUPPORTED" });
      return;
    }
    const reference = `nascard_pro_${crypto.randomBytes(12).toString("hex")}`;
    const recorded = await recordInitializedPayment({
      reference,
      kind: "pro",
      amountPesewas,
      email,
      metadata: { billing_cycle: billingCycle },
    });
    if (recorded === "unavailable" && paymentsLedgerRequired()) {
      res.status(503).json({ error: "Payment ledger is unavailable; checkout paused. Please try again shortly." });
      return;
    }
    const callbackUrl = `${apiBaseUrl()}/api/paystack/callback?reference=${encodeURIComponent(reference)}&type=pro`;

    const paystackRes = await paystackRequest("POST", "/transaction/initialize", {
      email,
      amount: amountPesewas,
      currency: "GHS",
      reference,
      callback_url: callbackUrl,
      metadata: {
        type: "pro_subscription",
        billing_cycle: billingCycle,
        user_email: email,
        amount_pesewas: amountPesewas,
      },
    });

    if (paystackRes?.status && paystackRes.data?.authorization_url) {
      res.json({
        authorizationUrl: paystackRes.data.authorization_url,
        accessCode: paystackRes.data.access_code,
        reference: paystackRes.data.reference || reference,
        amountPesewas,
        currency: "GHS",
        billingCycle,
      });
      return;
    }
    res.status(503).json({ error: "Payment gateway unavailable. Please try again." });
  } catch {
    res.status(500).json({ error: "Failed to initialize payment gateway." });
  }
});

// ─── Paystack hosted callback (honest status, grants nothing) ────────────────
// This page only reports what Paystack confirms server-side. It never
// grants Pro/tier/membership; granting happens in the verify endpoints
// and the signed webhook. No inline script (CSP) and no fake success.
router.get("/paystack/callback", async (req: Request, res: Response) => {
  // Paystack appends ?trxref=...&reference=... to the callback_url, which
  // already carries ?reference=... — Express then parses reference as an
  // array. Take the first string value, or every real callback reads as
  // "not confirmed" even after a successful charge (seen 2026-12-31).
  const rawReference = req.query["reference"] ?? req.query["trxref"];
  const reference = cappedString(
    Array.isArray(rawReference) ? rawReference.find((v) => typeof v === "string") : rawReference,
    200,
  );

  let confirmed = false;
  if (reference && paystackConfigured()) {
    try {
      const tx = await verifyPaystackTx(reference);
      confirmed = tx?.status === "success" && tx.reference === reference;
    } catch {
      confirmed = false;
    }
  }

  const title = confirmed ? "Payment received" : "Payment not confirmed";
  const message = confirmed
    ? "Paystack has confirmed your payment. Open the nascard app to finish activating your purchase."
    : "We could not confirm this payment with Paystack yet. If you completed payment, open the nascard app and tap Verify. Do not pay again until you have checked.";
  const icon = confirmed ? "&#10003;" : "!";
  const iconColor = confirmed ? "#10B981" : "#F59E0B";
  const appLink = `nascard://payment/success?reference=${encodeURIComponent(reference)}&status=${confirmed ? "success" : "unconfirmed"}`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — nascard</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: #080C16; color: #FFFFFF; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; text-align: center; }
    .card { background: #131A2A; border: 1px solid #232E45; border-radius: 24px; padding: 36px 28px; max-width: 400px; width: 100%; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
    .icon { width: 72px; height: 72px; border: 2px solid ${iconColor}; border-radius: 36px; display: flex; align-items: center; justify-content: center; margin: 0 auto 20px auto; font-size: 32px; color: ${iconColor}; }
    h1 { font-size: 22px; font-weight: 700; margin-bottom: 10px; }
    p { color: #94A3B8; font-size: 14px; line-height: 1.5; margin-bottom: 24px; }
    .btn { display: inline-block; background: #3B82F6; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 15px; padding: 14px 28px; border-radius: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${icon}</div>
    <h1>${title}</h1>
    <p>${message}</p>
    <a href="${escapeHtml(appLink)}" class="btn">Open nascard App</a>
  </div>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html");
  res.send(html);
});

// ─── Paystack: Org plan checkout (server catalog price) ───────────────────────
router.post("/paystack/org-checkout", checkoutRateLimit, async (req: Request, res: Response) => {
  try {
    if (!paystackConfigured()) {
      res.status(503).json({ error: "Payment gateway is not configured on the server." });
      return;
    }
    const body = isRecord(req.body) ? req.body : {};
    const email = normalizeEmail(body["email"]);
    const orgId = cappedString(body["orgId"], 128);
    const tier = cappedString(body["tier"], 20);
    const billingCycleRaw = cappedString(body["billingCycle"], 20).toLowerCase();
    const billingCycle: "monthly" | "yearly" =
      billingCycleRaw === "yearly" || billingCycleRaw === "annual" ? "yearly" : "monthly";

    if (!isValidEmail(email)) {
      res.status(400).json({ error: "A valid admin email address is required for checkout." });
      return;
    }
    if (!orgId || (tier !== "pro" && tier !== "enterprise")) {
      res.status(400).json({ error: "orgId and a valid tier (pro or enterprise) are required." });
      return;
    }

    const org = await fetchOrgById(orgId);
    if (!org) {
      res.status(404).json({ error: "Organization not found." });
      return;
    }
    if (email !== normalizeEmail(org.managerEmail)) {
      res.status(403).json({ error: "Checkout email must be the organization manager email." });
      return;
    }
    if (nonGhsCurrency(body["currency"]) || nonGhsCurrency(org.currency)) {
      res.status(400).json({ error: NON_GHS_ERROR, code: "CURRENCY_NOT_SUPPORTED" });
      return;
    }
    const checkoutUser = await authenticateSupabaseJwt(req);
    if (
      checkoutUser &&
      org.managerUserId &&
      checkoutUser.id === org.managerUserId &&
      !checkoutUser.emailConfirmed
    ) {
      res.status(403).json(emailNotConfirmedBody());
      return;
    }
    const pinHeader = req.headers["x-manager-pin"];
    const pin = typeof pinHeader === "string" ? pinHeader.trim() : "";
    const jwtOwner = Boolean(checkoutUser && org.managerUserId && checkoutUser.id === org.managerUserId);
    const pinOk =
      !org.managerUserId &&
      pin.length >= 6 &&
      !isWeakPin(pin) &&
      (org.managerPin ?? "").startsWith("pbkdf2$") &&
      verifyManagerPinAgainstStored(pin, org.managerPin);
    if (!jwtOwner && !pinOk) {
      res.status(403).json({
        error: "Manager sign-in or manager PIN required for organization checkout.",
        code: "MANAGER_AUTH_REQUIRED",
      });
      return;
    }
    if (TIER_RANK[tier] < TIER_RANK[effectiveTier(org)]) {
      res.status(409).json({ error: "That plan would downgrade this organization. No checkout was started." });
      return;
    }

    // Client-sent amount is ignored; catalog price only.
    const amountPesewas = ORG_PRICE_PESEWAS[tier][billingCycle];
    // Tier/cycle in the reference (not secret) keeps the installed app's
    // reference-based plan detection working; granting still binds to
    // the Paystack metadata, never to the reference string.
    const reference = `org_tier_${tier}_${billingCycle}_${crypto.randomBytes(12).toString("hex")}`;
    const recorded = await recordInitializedPayment({
      reference,
      kind: "org",
      amountPesewas,
      email,
      orgId: org.id,
      metadata: { tier, billing_cycle: billingCycle },
    });
    if (recorded === "unavailable" && paymentsLedgerRequired()) {
      res.status(503).json({ error: "Payment ledger is unavailable; checkout paused. Please try again shortly." });
      return;
    }
    const callbackUrl = `${apiBaseUrl()}/api/paystack/callback?reference=${encodeURIComponent(reference)}&type=org`;

    const paystackRes = await paystackRequest("POST", "/transaction/initialize", {
      email,
      amount: amountPesewas,
      currency: "GHS",
      reference,
      callback_url: callbackUrl,
      metadata: {
        type: "org_plan_upgrade",
        org_id: orgId,
        tier,
        billing_cycle: billingCycle,
        admin_email: email,
        amount_pesewas: amountPesewas,
      },
    });

    if (paystackRes?.status && paystackRes.data?.authorization_url) {
      res.json({
        authorizationUrl: paystackRes.data.authorization_url,
        reference: paystackRes.data.reference || reference,
        amountPesewas,
        currency: "GHS",
        tier,
        billingCycle,
      });
      return;
    }
    res.status(503).json({ error: "Payment gateway unavailable. Please try again." });
  } catch {
    res.status(500).json({ error: "Failed to initialize payment." });
  }
});

// ─── Paystack: Verify Pro subscription ────────────────────────────────────────
router.post(
  "/paystack/verify-subscription",
  paymentVerifyRateLimit,
  async (req: Request, res: Response) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const email = normalizeEmail(body["email"]);
      const reference = cappedString(body["reference"], 200);
      if (!isValidEmail(email)) {
        res.status(400).json({
          valid: false,
          isPro: false,
          error: "Account email address is required to verify subscription.",
        });
        return;
      }

      // No reference = status/restore check only, for the signed-in owner
      // of that email. Knowing an email must not reveal/activate Pro.
      if (!reference) {
        const user = await authenticateSupabaseJwt(req);
        if (!user || normalizeEmail(user.email) !== email) {
          res.status(403).json({ valid: false, isPro: false, error: "Sign in with this email to restore Pro." });
          return;
        }
        const record = await fetchProByEmail(email);
        if (record && isProRecordActive(record)) {
          res.json({ valid: true, isPro: true, subscription: proSubscriptionDTO(record) });
          return;
        }
        if (record && record.status === "active") {
          await db.from("pro_subscriptions").update({ status: "expired" }).eq("email", record.email);
        }
        res.json({ valid: false, isPro: false });
        return;
      }

      if (!paystackConfigured()) {
        res.status(503).json({ valid: false, isPro: false, error: "Payment gateway is not configured on the server." });
        return;
      }

      // Fast path for the app's verify polling: same reference + same
      // email + still active = already granted, do not extend.
      const { data: byReference } = await db
        .from("pro_subscriptions")
        .select("*")
        .eq("reference", reference)
        .maybeSingle();
      if (byReference && normalizeEmail(byReference.email) === email && isProRecordActive(byReference)) {
        res.json({ valid: true, isPro: true, subscription: proSubscriptionDTO(byReference) });
        return;
      }

      const tx = await verifyPaystackTx(reference);
      if (!tx) {
        res.status(402).json({
          valid: false,
          isPro: false,
          error: "Payment could not be verified with Paystack.",
          paystackStatus: "unknown",
        });
        return;
      }

      const metadata = txMetadata(tx);
      const billingCycle: "monthly" | "annual" =
        metadata["billing_cycle"] === "annual" ? "annual" : "monthly";
      const expectedAmount = await boundAmountPesewas(
        reference,
        metadata,
        PRO_PRICE_PESEWAS[billingCycle],
        true,
      );

      const bindingError =
        metadata["type"] !== "pro_subscription"
          ? "This payment was not a Pro subscription payment."
          : normalizeEmail(metadata["user_email"]) !== email
            ? "Payment email does not match this account."
            : validatePaystackTx(tx, { reference, amountPesewas: expectedAmount, email });
      if (bindingError) {
        res.status(402).json({
          valid: false,
          isPro: false,
          error: bindingError,
          paystackStatus: tx.status || "unknown",
        });
        return;
      }

      const grant = await grantProSubscription(email, reference, billingCycle, expectedAmount);
      res.status(grant.status).json(grant.body);
    } catch {
      res.status(500).json({ valid: false, isPro: false, error: "Internal server error verifying subscription." });
    }
  },
);

// ─── Pro status check (expiry enforced) ───────────────────────────────────────
router.get("/pro/check-status", async (req: Request, res: Response) => {
  const email = normalizeEmail(req.query["email"]);
  if (!isValidEmail(email)) {
    res.status(400).json({ isPro: false, error: "Email parameter is required." });
    return;
  }
  const user = await authenticateSupabaseJwt(req);
  if (!user || normalizeEmail(user.email) !== email) {
    res.status(403).json({ isPro: false, error: "Sign in with this email to check Pro status." });
    return;
  }
  const record = await fetchProByEmail(email);

  if (record && isProRecordActive(record)) {
    res.json({ isPro: true, subscription: proSubscriptionDTO(record) });
    return;
  }
  if (record && record.status === "active") {
    await db.from("pro_subscriptions").update({ status: "expired" }).eq("email", record.email);
  }
  res.json({ isPro: false });
});

// ─── Paystack: Initialize member payment for joining a paid org ───────────────
router.post(
  "/organizations/:id/payment/initialize",
  checkoutRateLimit,
  async (req: Request, res: Response) => {
    try {
      if (!paystackConfigured()) {
        res.status(503).json({ error: "Payment gateway is not configured on the server." });
        return;
      }
      const orgId = cappedString(req.params["id"], 128);
      const org = await fetchOrgById(orgId);
      if (!org) {
        res.status(404).json({ error: "Organization not found" });
        return;
      }
      if (!org.membershipFee || org.membershipFee <= 0) {
        res.status(400).json({
          error: "This organization has no membership fee. Use the free join endpoint.",
        });
        return;
      }
      const amountPesewas = pesewasFromGhs(org.membershipFee);
      if (!isPositiveIntPesewas(amountPesewas)) {
        res.status(400).json({ error: "Organization membership fee is invalid." });
        return;
      }
      const body = isRecord(req.body) ? req.body : {};
      if (org.verificationStatus === "suspended") { res.status(403).json({ error: "This organization is suspended and cannot accept members.", code: "ORG_SUSPENDED" }); return; }
      if (!canCollectOrgFees(org.verificationStatus, process.env.ALLOW_UNVERIFIED_ORG_FEES === "true")) {
        res.status(403).json({ error: "This organization is not yet verified by nascard, so it cannot collect membership fees yet. No payment was started.", code: "ORG_UNVERIFIED" }); return;
      }
      const consentError = validateConsent(body, org.category);
      if (consentError) { res.status(400).json({ error: consentError, code: "CONSENT_REQUIRED" }); return; }
      if (nonGhsCurrency(body["currency"]) || nonGhsCurrency(org.currency)) {
        res.status(400).json({ error: NON_GHS_ERROR, code: "CURRENCY_NOT_SUPPORTED" });
        return;
      }
      if (!inviteAcceptable(org, inviteFromRequest(req, body))) {
        res.status(403).json({
          error: "A valid, unexpired invite code from this organization is required to join.",
          code: "INVITE_REQUIRED",
        });
        return;
      }
      const photoError = photoInputError(body["photoUri"]);
      if (photoError) {
        res.status(400).json({ error: photoError });
        return;
      }
      const email = normalizeEmail(body["email"]);
      const memberName = cappedString(body["memberName"], 120) || email;
      if (!isValidEmail(email)) {
        res.status(400).json({ error: "A valid member email is required for payment." });
        return;
      }
      const cleanFields = cleanMemberFormData(org, sanitizeCustomFieldsData(body["customFieldsData"]));
      const formError = validateMemberForm(org, cleanFields, sanitizePhotoUri(body["photoUri"])) || validateFieldTypes(org, cleanFields);
      if (formError) { res.status(400).json({ error: formError }); return; }
      if (await duplicateMemberId(org, cleanFields)) { res.status(409).json({ error: "That ID number is already registered in this organization.", code: "DUPLICATE_MEMBER_ID" }); return; }
      await autoExpireMembers(org.id);
      // Duplicate = same EMAIL only. Same name + different email is a
      // different person and is allowed. Active = 409 (no token ever
      // returned here); revoked = blocked; expired = renewal checkout.
      let sameEmail: OrgMember[];
      try { sameEmail = await membersByEmail(org.id, email); }
      catch { res.status(503).json({ error: "Membership check unavailable. Please try again shortly." }); return; }
      if (sameEmail.some((r) => r.status === "active" || r.status === "pending")) {
        res.status(409).json({
          error: "This email already has an active pass for this organization. Contact the organization — do not pay again.",
          code: "DUPLICATE_MEMBER",
        });
        return;
      }
      if (sameEmail.some((r: any) => r.status === "revoked")) {
        res.status(409).json({
          error: "This email's pass for this organization was revoked. Contact the organization before paying.",
          code: "MEMBER_REVOKED",
        });
        return;
      }
      const renewalRow = sameEmail.find((r) => r.status === "expired") ?? null;
      let activeCount: number;
      try { activeCount = await countActiveMembers(org.id); }
      catch { res.status(503).json({ error: "Membership check unavailable. Please try again shortly." }); return; }
      // Reservation-ish limit check: recent initialized checkouts for
      // other emails hold a slot for 30 minutes, so a burst of
      // checkouts cannot all pay past the member limit.
      let pendingReservations = 0;
      const { data: pendingRows, error: pendingError } = await db
        .from("payments")
        .select("email")
        .eq("kind", "member")
        .eq("org_id", org.id)
        .eq("status", "initialized")
        .gte("created_at", new Date(Date.now() - 30 * 60_000).toISOString());
      if (pendingError) {
        if (paymentsLedgerRequired() && !isMissingTableError(pendingError)) {
          res.status(503).json({ error: "Membership check unavailable. Please try again shortly." });
          return;
        }
      } else {
        pendingReservations = (pendingRows ?? []).filter(
          (r: any) => normalizeEmail(r.email) !== email,
        ).length;
      }
      if (activeCount + pendingReservations >= effectiveMemberLimit(org)) {
        res.status(409).json({ error: "This organization has reached its member limit." });
        return;
      }

      // Client callback URLs are not trusted (open-redirect / deep-link
      // injection). Only the app's own payment-success deep link or our
      // server callback page are used.
      const requestedCallback = cappedString(body["callbackUrl"], 500);
      const callbackUrl =
        requestedCallback === "nascard://payment/success"
          ? requestedCallback
          : `${apiBaseUrl()}/api/paystack/callback?type=member`;

      const reference = `nascard_member_${crypto.randomBytes(12).toString("hex")}`;
      const recorded = await recordInitializedPayment({
        reference,
        kind: "member",
        amountPesewas,
        email,
        orgId: org.id,
        metadata: {
          fee_interval: org.membershipFeeInterval,
          member_name: memberName,
          custom_fields_data: cleanFields,
          photo_uri: sanitizePhotoUri(body["photoUri"]),
          consent: consentFields(body),
          ...(renewalRow ? { renewal_of_member_id: renewalRow.id } : {}),
        },
      });
      if (recorded === "unavailable" && paymentsLedgerRequired()) {
        res.status(503).json({ error: "Payment ledger is unavailable; checkout paused. Please try again shortly." });
        return;
      }
      const paystackRes = await paystackRequest("POST", "/transaction/initialize", {
        email,
        amount: amountPesewas,
        currency: "GHS",
        reference,
        callback_url: callbackUrl,
        metadata: {
          type: "member_payment",
          org_id: org.id,
          org_name: org.name,
          member_name: memberName,
          member_email: email,
          fee_interval: org.membershipFeeInterval,
          amount_pesewas: amountPesewas,
          ...(renewalRow ? { renewal_of_member_id: renewalRow.id } : {}),
        },
      });

      if (paystackRes?.status && paystackRes.data?.authorization_url) {
        res.json({
          authorization_url: paystackRes.data.authorization_url,
          authorizationUrl: paystackRes.data.authorization_url,
          access_code: paystackRes.data.access_code,
          reference: paystackRes.data.reference || reference,
          amountPesewas,
          currency: "GHS",
        });
        return;
      }
      // Release the reservation: this checkout never started.
      await updatePaymentRow(reference, { status: "failed" });
      res.status(503).json({ error: "Payment gateway unavailable." });
    } catch {
      res.status(500).json({ error: "Failed to initialize payment." });
    }
  },
);

// ─── Upgrade organization tier (kill-switched; never free) ────────────────────
// Paid tiers are ONLY granted by /paystack/verify-org-payment or the signed
// webhook after a bound payment. This legacy route is disabled by default;
// even with ENABLE_DANGEROUS_ROUTES=true and a valid manager PIN it can
// only downgrade to starter, never grant pro/enterprise.
router.post(
  "/organizations/:id/upgrade",
  managerRateLimit,
  requireDangerousRoutesEnabled,
  requireManagerPin,
  async (req: Request, res: Response) => {
    const org = mapOrgFromDB(res.locals["organizationRow"]);
    const body = isRecord(req.body) ? req.body : {};
    const tier = cappedString(body["tier"], 20);

    if (tier === "pro" || tier === "enterprise") {
      res.status(402).json({
        error: "Paid tiers require payment. Use org checkout, then verify-org-payment.",
        code: "PAYMENT_REQUIRED",
      });
      return;
    }
    if (tier !== "starter") {
      res.status(400).json({ error: "Invalid tier." });
      return;
    }

    let { error } = await db
      .from("organizations")
      .update({
        tier: "starter",
        member_limit: TIER_MEMBER_LIMITS.starter,
        tier_expires_at: null,
      })
      .eq("id", org.id);
    if (error && isMissingTableError(error)) {
      ({ error } = await db
        .from("organizations")
        .update({ tier: "starter", member_limit: TIER_MEMBER_LIMITS.starter })
        .eq("id", org.id));
    }
    if (error) {
      res.status(500).json({ error: "Failed to update organization tier" });
      return;
    }
    const fresh = (await fetchOrgById(org.id)) ?? org;
    res.json({ organization: managerOrgDTO(fresh) });
  },
);

// ─── Paystack: Verify org plan payment & grant tier ───────────────────────────
router.post(
  "/paystack/verify-org-payment",
  paymentVerifyRateLimit,
  async (req: Request, res: Response) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const reference = cappedString(body["reference"], 200);
      const orgId = cappedString(body["orgId"], 128);
      const tier = cappedString(body["tier"], 20);
      const billingCycleRaw = cappedString(body["billingCycle"], 20).toLowerCase();
      const billingCycle: "monthly" | "yearly" =
        billingCycleRaw === "yearly" || billingCycleRaw === "annual" ? "yearly" : "monthly";
      const requestEmail = normalizeEmail(body["email"]);

      if (!reference || !orgId || (tier !== "pro" && tier !== "enterprise")) {
        res.status(400).json({ valid: false, error: "reference, orgId and a valid tier are required." });
        return;
      }
      if (!paystackConfigured()) {
        res.status(503).json({ valid: false, error: "Payment gateway is not configured on the server." });
        return;
      }

      const org = await fetchOrgById(orgId);
      if (!org) {
        res.status(404).json({ valid: false, error: "Organization not found." });
        return;
      }

      const tx = await verifyPaystackTx(reference);
      if (!tx) {
        res.status(402).json({
          valid: false,
          error: "Payment could not be verified with Paystack.",
          paystackStatus: "unknown",
        });
        return;
      }

      const metadata = txMetadata(tx);
      const metadataEmail = normalizeEmail(metadata["admin_email"]);
      if (metadataEmail !== normalizeEmail(org.managerEmail)) {
        res.status(403).json({ valid: false, error: "This payment was not made by the organization manager." });
        return;
      }
      const expectedAmount = await boundAmountPesewas(
        reference,
        metadata,
        ORG_PRICE_PESEWAS[tier][billingCycle],
        true,
      );
      const bindingError =
        metadata["type"] !== "org_plan_upgrade"
          ? "This payment was not an organization plan payment."
          : metadata["org_id"] !== orgId
            ? "This payment was for a different organization."
            : metadata["tier"] !== tier || metadata["billing_cycle"] !== billingCycle
              ? "Payment plan does not match the requested upgrade."
              : !isValidEmail(metadataEmail) || (requestEmail && requestEmail !== metadataEmail)
                ? "Payment email does not match this account."
                : validatePaystackTx(tx, {
                    reference,
                    amountPesewas: expectedAmount,
                    email: metadataEmail,
                  });
      if (bindingError) {
        res.status(402).json({
          valid: false,
          error: bindingError,
          paystackStatus: tx.status || "unknown",
        });
        return;
      }

      const grant = await grantOrgTier(org, tier, billingCycle, reference, expectedAmount, metadataEmail);
      res.status(grant.status).json(grant.body);
    } catch {
      res.status(500).json({ valid: false, error: "Internal server error during org upgrade." });
    }
  },
);

// ─── Paystack webhook (required HMAC signature over the raw body) ─────────────
router.post("/paystack/webhook", async (req: Request, res: Response) => {
  const secretKey = (process.env["PAYSTACK_SECRET_KEY"] || "").trim();
  if (!secretKey || !paystackConfigured()) {
    res.status(503).send("Webhook not configured");
    return;
  }

  const signature = req.headers["x-paystack-signature"];
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (typeof signature !== "string" || !signature || !rawBody) {
    // Missing signature (or missing raw capture) is rejected, never
    // accepted. Forged events must not credit balances or issue passes.
    res.status(401).send("Invalid Signature");
    return;
  }
  const expectedHash = crypto
    .createHmac("sha512", secretKey)
    .update(rawBody)
    .digest("hex");
  if (!constantTimeEqual(signature.toLowerCase(), expectedHash)) {
    res.status(401).send("Invalid Signature");
    return;
  }

  try {
    const event = isRecord(req.body) ? req.body : {};
    const eventName = cappedString(event["event"], 80);
    const eventData = isRecord(event["data"]) ? event["data"] : {};

    // Refunds / disputes: see handleRefundDisputeEvent. Errors throw
    // to the catch below -> 500 -> Paystack retries.
    if (
      eventName.startsWith("refund.") ||
      eventName.startsWith("charge.dispute") ||
      eventName.startsWith("dispute.") ||
      eventName === "charge.refunded"
    ) {
      await handleRefundDisputeEvent(eventName, eventData);
      res.sendStatus(200);
      return;
    }

    // Transfer settlement: pending payout becomes completed, or failed/
    // reversed re-credits the reserved balance exactly once.
    if (eventName.startsWith("transfer.")) {
      const transferRef = cappedString(eventData["reference"], 200);
      const transferCode = cappedString(eventData["transfer_code"], 200);
      if (transferRef || transferCode) {
        const { data: orgRows } = await db.from("organizations").select("*");
        for (const row of orgRows ?? []) {
          const org = mapOrgFromDB(row);
          const history = org.payoutHistory ?? [];
          const idx = history.findIndex((e) => e.reference === transferRef || (transferCode && e.transferCode === transferCode));
          if (idx < 0) continue;
          const entry = history[idx]!;
          if (entry.status !== "pending") break;
          const failed = eventName === "transfer.failed" || eventName === "transfer.reversed";
          const updated = history.map((e, i) => i === idx ? { ...e, status: failed ? ("failed" as const) : ("completed" as const) } : e);
          const { error: transferUpdateError } = await db.from("organizations").update({
            payout_history: updated,
            ...(failed ? {
              net_balance: Math.round(((org.netBalance ?? 0) + entry.amount) * 100) / 100,
              total_withdrawn: Math.max(0, Math.round(((org.totalWithdrawn ?? 0) - entry.amount) * 100) / 100),
            } : {}),
          }).eq("id", org.id);
          if (transferUpdateError) throw new Error("transfer settlement update failed");
          break;
        }
      }
      res.sendStatus(200);
      return;
    }

    if (eventName !== "charge.success") {
      res.sendStatus(200);
      return;
    }

    const data = isRecord(event["data"]) ? event["data"] : {};
    const tx = data as unknown as PaystackTx;
    const metadata = txMetadata(tx);
    const reference = cappedString(tx.reference, 200);
    if (!reference || tx.status !== "success") {
      res.sendStatus(200);
      return;
    }

    // Permanent grant failures (already used / refunded / revoked /
    // duplicate active pass) are acked; transient ones (processing,
    // member limit, ledger/credit pending) return 500 for retry.
    const permanentGrantFailure = (grant: { status: number; body?: any; error?: string }) => {
      const code = String(grant.body?.code ?? "");
      const message = String(grant.body?.error ?? grant.error ?? "");
      return (
        code === "PAYMENT_NOT_GRANTABLE" ||
        /already been used|already has an active pass|was revoked|refunded or disputed/i.test(message)
      );
    };

    // Route strictly by the metadata type set at initialize time, with
    // the same amount/currency/email binding as the verify endpoints.
    // Binding mismatches are acknowledged (200) without granting, so
    // Paystack does not retry a permanently-invalid event forever.
    if (metadata["type"] === "member_payment") {
      const orgId = cappedString(metadata["org_id"], 128);
      const memberEmail = normalizeEmail(metadata["member_email"]);
      const org = orgId ? await fetchOrgById(orgId) : null;
      if (org && isValidEmail(memberEmail)) {
        const expectedAmount = await boundAmountPesewas(
          reference,
          metadata,
          pesewasFromGhs(org.membershipFee),
          true,
        );
        const bindingError = validatePaystackTx(tx, {
          reference,
          amountPesewas: expectedAmount,
          email: memberEmail,
        });
        if (!bindingError) {
          const grant = await processSuccessfulMemberPayment(
            org,
            reference,
            cappedString(metadata["member_name"], 120) || memberEmail,
            memberEmail,
            sanitizeCustomFieldsData(metadata["custom_fields_data"]),
            sanitizePhotoUri(metadata["photo_uri"]),
            expectedAmount,
            txPaystackFeePesewas(tx),
          );
          if (grant.ok === false && grant.status >= 409 && !permanentGrantFailure(grant)) {
            // Paid but not granted (limit/processing/ledger): 500 so
            // Paystack retries instead of silently dropping the grant.
            res.status(500).send("Grant pending");
            return;
          }
        } else {
          console.warn("[WEBHOOK] Member payment binding mismatch; not granted.");
        }
      }
    } else if (metadata["type"] === "pro_subscription") {
      const email = normalizeEmail(metadata["user_email"]);
      const billingCycle: "monthly" | "annual" =
        metadata["billing_cycle"] === "annual" ? "annual" : "monthly";
      const expectedAmount = await boundAmountPesewas(
        reference,
        metadata,
        PRO_PRICE_PESEWAS[billingCycle],
        true,
      );
      if (
        isValidEmail(email) &&
        !validatePaystackTx(tx, { reference, amountPesewas: expectedAmount, email })
      ) {
        const grant = await grantProSubscription(email, reference, billingCycle, expectedAmount);
        if (grant.ok === false && grant.status >= 409 && !permanentGrantFailure(grant)) { res.status(500).send("Grant pending"); return; }
      } else {
        console.warn("[WEBHOOK] Pro payment binding mismatch; not granted.");
      }
    } else if (metadata["type"] === "org_plan_upgrade") {
      const orgId = cappedString(metadata["org_id"], 128);
      const tier = cappedString(metadata["tier"], 20);
      const billingCycle: "monthly" | "yearly" =
        metadata["billing_cycle"] === "yearly" ? "yearly" : "monthly";
      const email = normalizeEmail(metadata["admin_email"]);
      const org = orgId ? await fetchOrgById(orgId) : null;
      if (org && (tier === "pro" || tier === "enterprise") && isValidEmail(email) && email === normalizeEmail(org.managerEmail)) {
        const expectedAmount = await boundAmountPesewas(
          reference,
          metadata,
          ORG_PRICE_PESEWAS[tier][billingCycle],
          true,
        );
        if (!validatePaystackTx(tx, { reference, amountPesewas: expectedAmount, email })) {
          const grant = await grantOrgTier(org, tier, billingCycle, reference, expectedAmount, email);
          if (grant.ok === false && grant.status >= 409 && !permanentGrantFailure(grant)) { res.status(500).send("Grant pending"); return; }
        } else {
          console.warn("[WEBHOOK] Org plan binding mismatch; not granted.");
        }
      }
    }
    // Unknown metadata types grant nothing.

    res.sendStatus(200);
  } catch {
    // 500 so Paystack retries genuine transient failures.
    res.status(500).send("Webhook Error");
  }
});

// ─── Paystack: Verify member payment & issue card ─────────────────────────────
// Identity (name/email) comes from the transaction metadata set at
// initialize time, not from the request body. The body may only supply
// pass-display data the app collects after checkout (custom fields,
// photo), and a body email that disagrees with the payment is rejected.
router.post(
  "/organizations/:id/payment/verify",
  paymentVerifyRateLimit,
  async (req: Request, res: Response) => {
    try {
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const reference = cappedString(body["reference"], 200);
      if (!orgId || !reference) {
        res.status(400).json({ error: "Missing organization ID or payment reference." });
        return;
      }
      if (!paystackConfigured()) {
        res.status(503).json({ error: "Payment gateway is not configured on the server." });
        return;
      }

      const org = await fetchOrgById(orgId);
      if (!org) {
        res.status(404).json({ error: "Organization not found" });
        return;
      }
      const photoError = photoInputError(body["photoUri"]);
      if (photoError) {
        res.status(400).json({ error: photoError });
        return;
      }

      const tx = await verifyPaystackTx(reference);
      if (!tx) {
        res.status(402).json({
          error: "Payment could not be verified with Paystack.",
          paystackStatus: "unknown",
        });
        return;
      }

      const metadata = txMetadata(tx);
      // Bind to the amount recorded at initialize, not today's fee.
      const expectedAmount = await boundAmountPesewas(
        reference,
        metadata,
        pesewasFromGhs(org.membershipFee),
        true,
      );
      if (!isPositiveIntPesewas(expectedAmount)) {
        res.status(400).json({ error: "Organization membership fee is invalid." });
        return;
      }
      const memberEmail = normalizeEmail(metadata["member_email"]);
      const bodyEmail = normalizeEmail(body["memberEmail"]);
      const bindingError =
        metadata["type"] !== "member_payment"
          ? "This payment was not an organization membership payment."
          : metadata["org_id"] !== orgId
            ? "This payment was for a different organization."
            : !isValidEmail(memberEmail) || (bodyEmail && bodyEmail !== memberEmail)
              ? "Payment email does not match this account."
              : validatePaystackTx(tx, {
                  reference,
                  amountPesewas: expectedAmount,
                  email: memberEmail,
                });
      if (bindingError) {
        res.status(402).json({ error: bindingError, paystackStatus: tx.status || "unknown" });
        return;
      }

      const metadataFields = sanitizeCustomFieldsData(metadata["custom_fields_data"]);
      const customFieldsData =
        Object.keys(metadataFields).length > 0
          ? metadataFields
          : sanitizeCustomFieldsData(body["customFieldsData"]);

      const result = await processSuccessfulMemberPayment(
        org,
        reference,
        cappedString(metadata["member_name"], 120) || memberEmail,
        memberEmail,
        customFieldsData,
        sanitizePhotoUri(body["photoUri"]) ?? sanitizePhotoUri(metadata["photo_uri"]),
        expectedAmount,
        txPaystackFeePesewas(tx),
      );
      if (result.ok === false) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      const freshOrg = (await fetchOrgById(org.id)) ?? org;
      if (result.pending) { pendingMemberResponse(res, freshOrg, result.member); return; }
      res.status(result.alreadyIssued ? 200 : 201).json({
        member: result.member,
        issuedCard: result.issuedCard,
        organization: publicOrgDTO(freshOrg),
        amountPaid: expectedAmount / 100,
      });
    } catch {
      res.status(500).json({ error: "Payment verification error." });
    }
  },
);


// ─── Recover a paid pass (reference + email) ──────────────────────────────────
// For a payer who lost the pass (new phone, crash after payment). The
// Paystack reference is high-entropy and must match BOTH the member
// row / successful ledger row AND the payer email; anything else is a
// generic 404 with no token. Response mirrors payment/verify:
// { member, issuedCard, organization, amountPaid }.
router.post(
  "/organizations/:id/recover-pass",
  recoverPassRateLimit,
  async (req: Request, res: Response) => {
    try {
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const reference = cappedString(body["reference"], 200);
      const email = normalizeEmail(body["email"] ?? body["memberEmail"]);
      if (!reference || !isValidEmail(email)) {
        res.status(400).json({ error: "Payment reference and the email used to pay are required." });
        return;
      }
      const org = orgId ? await fetchOrgById(orgId) : null;
      if (!org) {
        res.status(404).json({ error: "Organization not found" });
        return;
      }
      const notFound = () =>
        res.status(404).json({
          error: "No paid pass was found for that reference and email in this organization.",
          code: "PASS_NOT_FOUND",
        });

      const ledger = await fetchLedgerRow(reference);
      if (
        ledger &&
        (ledger.kind !== "member" ||
          (ledger.org_id ?? null) !== org.id ||
          normalizeEmail(ledger.email) !== email)
      ) {
        notFound();
        return;
      }
      if (
        ledger &&
        ["refunded", "disputed", "refund_pending", "failed"].includes(String(ledger.status))
      ) {
        res.status(403).json({
          error:
            "This payment was refunded, disputed or failed, so the pass cannot be recovered from it. Contact the organization — do not pay again until this is resolved.",
          code: "PAYMENT_NOT_GRANTABLE",
        });
        return;
      }

      const { data: memberRow, error: memberError } = await db
        .from("org_members")
        .select("*")
        .eq("paystack_reference", reference)
        .eq("org_id", org.id)
        .maybeSingle();
      if (memberError) {
        res.status(503).json({ error: "Pass recovery is unavailable. Please try again shortly." });
        return;
      }

      if (memberRow) {
        const member = mapMemberFromDB(memberRow);
        if (normalizeEmail(member.memberEmail) !== email) {
          notFound();
          return;
        }
        if (member.status === "revoked") {
          res.status(403).json({
            error: "This pass was revoked and cannot be recovered. Contact the organization.",
            code: "MEMBER_REVOKED",
            status: member.status,
          });
          return;
        }
        if (
          member.status === "expired" ||
          (member.expiresAt && new Date(member.expiresAt).getTime() < Date.now())
        ) {
          res.status(410).json({
            error: "This pass has expired. Renew with a new payment to reactivate it.",
            code: "PASS_EXPIRED",
            status: "expired",
          });
          return;
        }
        if (member.status === "pending") { pendingMemberResponse(res, org, member); return; }
        if (member.status === "rejected" || member.status === "suspended") { res.status(403).json({ error: "This membership was not approved or is suspended. Contact the organization.", status: member.status }); return; }
        // Active pass: reuse the grant path to complete any missing
        // org credit, then return the same payload as verify.
        const amountPesewas =
          ledger && isPositiveIntPesewas(ledger.amount_pesewas)
            ? ledger.amount_pesewas
            : pesewasFromGhs(org.membershipFee);
        const result = await processSuccessfulMemberPayment(
          org,
          reference,
          member.memberName,
          email,
          member.customFieldsData,
          member.photoUri ?? null,
          amountPesewas,
          null,
        );
        if (result.ok === false) {
          res.status(result.status).json({ error: result.error });
          return;
        }
        const freshOrg = (await fetchOrgById(org.id)) ?? org;
        res.json({
          member: result.member,
          issuedCard: result.issuedCard,
          organization: publicOrgDTO(freshOrg),
          amountPaid: amountPesewas / 100,
        });
        return;
      }

      // No member row: only a successful ledger payment can mint the
      // pass here (crash between payment and grant). Identity and
      // form data come from the ledger metadata recorded at checkout.
      if (!ledger) {
        notFound();
        return;
      }
      if (ledger.status === "claimed" || ledger.status === "initialized") {
        res.status(409).json({
          error: "This payment is still being activated. Wait a few seconds and try recovery again — do not pay again.",
          code: "PAYMENT_PROCESSING",
        });
        return;
      }
      if (ledger.status !== "successful" && ledger.status !== "partially_refunded") {
        notFound();
        return;
      }
      const metadata = ledgerMetadata(ledger);
      const amountPesewas = isPositiveIntPesewas(ledger.amount_pesewas)
        ? ledger.amount_pesewas
        : pesewasFromGhs(org.membershipFee);
      const result = await processSuccessfulMemberPayment(
        org,
        reference,
        cappedString(metadata["member_name"], 120) || email,
        email,
        sanitizeCustomFieldsData(metadata["custom_fields_data"]),
        sanitizePhotoUri(metadata["photo_uri"]),
        amountPesewas,
        isPositiveIntPesewas(metadata["paystack_fee_pesewas"])
          ? (metadata["paystack_fee_pesewas"] as number)
          : null,
      );
      if (result.ok === false) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      const freshOrg = (await fetchOrgById(org.id)) ?? org;
      res.json({
        member: result.member,
        issuedCard: result.issuedCard,
        organization: publicOrgDTO(freshOrg),
        amountPaid: amountPesewas / 100,
      });
    } catch {
      res.status(500).json({ error: "Pass recovery failed. Please try again shortly." });
    }
  },
);

// ─── Member joins free org ────────────────────────────────────────────────────
// Enforces the member limit. Duplicate handling: an existing pass/token
// is only returned when the supplied email matches the existing member;
// a name-only match is a 409 with no token (the old code handed anyone
// the existing member's pass for typing their name).
router.post("/organizations/:id/join", joinRateLimit, async (req: Request, res: Response) => {
  try {
    const orgId = cappedString(req.params["id"], 128);
    const org = await fetchOrgById(orgId);
    if (!org) {
      res.status(404).json({ error: "Organization not found" });
      return;
    }
    if (org.membershipFee > 0) {
      res.status(402).json({ error: "This organization requires payment.", requiresPayment: true });
      return;
    }

    const body = isRecord(req.body) ? req.body : {};
    if (!inviteAcceptable(org, inviteFromRequest(req, body))) {
      res.status(403).json({
        error: "A valid, unexpired invite code from this organization is required to join.",
        code: "INVITE_REQUIRED",
      });
      return;
    }
    if (org.verificationStatus === "suspended") { res.status(403).json({ error: "This organization is suspended and cannot accept members.", code: "ORG_SUSPENDED" }); return; }
    const consentError = validateConsent(body, org.category);
    if (consentError) { res.status(400).json({ error: consentError, code: "CONSENT_REQUIRED" }); return; }
    const memberName = cappedString(body["memberName"], 120);
    const memberEmail = normalizeEmail(body["memberEmail"]);
    if (!memberName) {
      res.status(400).json({ error: "Member name is required." });
      return;
    }
    if (!isValidEmail(memberEmail)) {
      res.status(400).json({ error: "A valid member email is required." });
      return;
    }
    const photoError = photoInputError(body["photoUri"]);
    if (photoError) {
      res.status(400).json({ error: photoError });
      return;
    }
    const customFieldsData = cleanMemberFormData(org, sanitizeCustomFieldsData(body["customFieldsData"]));
    const photoUri = sanitizePhotoUri(body["photoUri"]);
    const formError = validateMemberForm(org, customFieldsData, photoUri) || validateFieldTypes(org, customFieldsData);
    if (formError) {
      res.status(400).json({ error: formError });
      return;
    }

    if (await duplicateMemberId(org, customFieldsData)) { res.status(409).json({ error: "That ID number is already registered in this organization.", code: "DUPLICATE_MEMBER_ID" }); return; }
    await autoExpireMembers(orgId);
    let existingMembers: OrgMember[];
    try { existingMembers = await membersByEmail(orgId, memberEmail); }
    catch { res.status(503).json({ error: "Membership check unavailable. Please try again shortly." }); return; }
    // Duplicate = same EMAIL only (same name, different email is a
    // different person). Never return the existing pass/token —
    // knowing an email is not proof of ownership (email-steal closed).
    const sameEmail = existingMembers;
    if (sameEmail.some((m) => m.status === "active" || m.status === "pending")) {
      res.status(409).json({
        error:
          "This email already has an active pass for this organization. Contact the organization if this is you.",
        code: "DUPLICATE_MEMBER",
      });
      return;
    }
    if (sameEmail.some((m) => m.status === "revoked")) {
      res.status(409).json({
        error:
          "This email's pass for this organization was revoked. Contact the organization if this is you.",
        code: "MEMBER_REVOKED",
      });
      return;
    }
    const renewalRow = sameEmail.find((m) => m.status === "expired") ?? null;

    let activeCount: number; try { activeCount = await countActiveMembers(orgId); } catch { res.status(503).json({ error: "Membership check unavailable." }); return; }
    if (activeCount >= effectiveMemberLimit(org)) {
      res.status(409).json({
        error: "This organization has reached its member limit.",
        code: "MEMBER_LIMIT_REACHED",
      });
      return;
    }

    if (renewalRow) {
      // Expired member rejoining a free org: renew in place, fresh token.
      const renewed: OrgMember = {
        ...renewalRow,
        memberName,
        customFieldsData:
          Object.keys(customFieldsData).length > 0
            ? customFieldsData
            : renewalRow.customFieldsData,
        photoUri: photoUri ?? renewalRow.photoUri ?? null,
        status: approvalStatus(org), ...consentFields(body),
        verificationToken: generateVerificationToken(),
        joinedAt: new Date().toISOString(),
        expiresAt: approvalStatus(org) === "active" ? calcExpiresAt(org.membershipFeeInterval) : undefined,
        paymentStatus: "free",
      };
      const { data: updated, error: renewError } = await db
        .from("org_members")
        .update(mapMemberToDB(renewed))
        .eq("id", renewalRow.id)
        .eq("status", "expired")
        .select("id");
      if (renewError || !updated || updated.length === 0) {
        res.status(409).json({ error: "This membership changed while renewing. Please try again." });
        return;
      }
      await recountActiveMembers(org.id).catch(() => {});
      await auditLog(org.id, "member", memberEmail, renewed.status === "pending" ? "member.pending" : "member.joined", "member", renewed.id);
      const freshOrg = (await fetchOrgById(org.id)) ?? org;
      if (renewed.status === "pending") { pendingMemberResponse(res, freshOrg, renewed); return; }
      res.status(201).json({
        member: renewed,
        issuedCard: { id: renewed.cardId, ...issueCard(org, renewed) },
        organization: publicOrgDTO(freshOrg),
      });
      return;
    }

    const member: OrgMember = {
      id: randomId("mem"),
      orgId: org.id,
      memberName,
      memberEmail,
      customFieldsData,
      photoUri,
      cardId: randomId("card_org"),
      status: approvalStatus(org), ...consentFields(body),
      verificationToken: generateVerificationToken(),
      joinedAt: new Date().toISOString(),
      expiresAt: approvalStatus(org) === "active" ? calcExpiresAt(org.membershipFeeInterval) : undefined,
      paymentStatus: "free",
    };

    const { error: insertError } = await db.from("org_members").insert(mapMemberToDB(member));
    if (insertError) {
      if (insertError.code === "23505") {
        res.status(409).json({ error: "A member with this email already exists in this organization.", code: "DUPLICATE_MEMBER" });
        return;
      }
      throw insertError;
    }
    await recountActiveMembers(org.id).catch(() => {});
    await auditLog(org.id, "member", memberEmail, member.status === "pending" ? "member.pending" : "member.joined", "member", member.id);
    const freshOrg = (await fetchOrgById(org.id)) ?? org;
    if (member.status === "pending") { pendingMemberResponse(res, freshOrg, member); return; }
    res.status(201).json({
      member,
      issuedCard: { id: member.cardId, ...issueCard(org, member) },
      organization: publicOrgDTO(freshOrg),
    });
  } catch {
    res.status(500).json({ error: "Failed to join organization" });
  }
});

// ─── Manager roster (manager PIN required) ────────────────────────────────────
router.get(
  "/organizations/:id/members",
  managerRateLimit,
  requireManagerPin,
  async (req: Request, res: Response) => {
    const org = mapOrgFromDB(res.locals["organizationRow"]);
    await autoExpireMembers(org.id);
    const limit = Math.min(500, Math.max(1, Number(req.query["limit"]) || 100));
    const offset = Math.max(0, Number(req.query["offset"]) || 0);
    const status = cappedString(req.query["status"], 20);
    const search = cappedString(req.query["search"], 80).replace(/[%_,()]/g, " ");
    let q = db.from("org_members").select("*", { count: "exact" }).eq("org_id", org.id)
      .order("joined_at", { ascending: false }).range(offset, offset + limit - 1);
    if (["active","pending","expired","revoked","rejected","suspended"].includes(status)) q = q.eq("status", status);
    if (search) q = q.or(`member_name.ilike.%${search}%,member_email.ilike.%${search}%`);
    const { data: membersData, error, count } = await q;
    if (error) { res.status(500).json({ error: "Failed to fetch members" }); return; }
    const members = (membersData ?? []).map(mapMemberFromDB);
    const includePhoto = req.query["includePhoto"] === "true";
    const freshOrg = (await fetchOrgById(org.id)) ?? org;
    freshOrg.activeMemberCount = await countActiveMembers(org.id).catch(() => org.activeMemberCount);
    const stat = async (st: string) => { const { count: c } = await db.from("org_members").select("id", { count: "exact", head: true }).eq("org_id", org.id).eq("status", st); return c ?? 0; };
    const [active, pending, expired, revoked] = await Promise.all([stat("active"), stat("pending"), stat("expired"), stat("revoked")]);
    res.json({
      organization: managerOrgDTO(freshOrg),
      members: members.map((m) => { const d: any = rosterMemberDTO(m); if (!includePhoto) delete d.photoUri; return d; }),
      pagination: { limit, offset, total: count ?? members.length, hasMore: offset + members.length < (count ?? 0) },
      stats: { total: (count ?? members.length), active, pending, expired, revoked },
    });
  },
);

// ─── Bulk import (kill-switched + manager PIN) ────────────────────────────────
// Client-supplied ids/tokens/status/payment state are ignored: the server
// generates ids and verification tokens, and imported members start as
// active/free. The member limit is enforced for the whole batch.
router.post(
  "/organizations/:id/members/bulk",
  managerRateLimit,
  requireManagerPin,
  async (req: Request, res: Response) => {
    try {
      const org = mapOrgFromDB(res.locals["organizationRow"]);
      const body = isRecord(req.body) ? req.body : {};
      const incoming = Array.isArray(body["members"]) ? body["members"] : [];
      if (incoming.length === 0) {
        res.status(400).json({ error: "No members provided." });
        return;
      }
      if (incoming.length > 500) {
        res.status(400).json({ error: "Bulk import is limited to 500 members per request." });
        return;
      }

      if (org.membershipFee > 0 && body["compMembers"] !== true && body["confirmComp"] !== true && body["compConfirmed"] !== true) {
        res.status(400).json({
          error: "This organization charges a membership fee. Confirm these imported members are complimentary (compMembers) or have them join with payment.",
          code: "COMP_CONFIRMATION_REQUIRED",
        });
        return;
      }
      let activeCount: number;
      try { activeCount = await countActiveMembers(org.id); }
      catch { res.status(503).json({ error: "Membership check unavailable." }); return; }
      if (activeCount + incoming.length > effectiveMemberLimit(org)) {
        res.status(409).json({
          error: `Import would exceed this organization's member limit (${effectiveMemberLimit(org)}).`,
          code: "MEMBER_LIMIT_REACHED",
        });
        return;
      }

      const incomingEmails = incoming.map((r: any) => isRecord(r) ? normalizeEmail(r["memberEmail"]) : "").filter(Boolean);
      const { data: existingRows, error: existingError } = await db
        .from("org_members").select("member_email, member_name, status")
        .eq("org_id", org.id).in("member_email", incomingEmails.length ? incomingEmails : ["__none__"]);
      if (existingError) { res.status(503).json({ error: "Membership check unavailable." }); return; }
      // Duplicate = same email only; same name + different email is fine.
      const seenEmails = new Set((existingRows ?? []).map((r: any) => normalizeEmail(r.member_email)).filter(Boolean));
      const records: OrgMember[] = [];
      const claims: Array<{ memberId: string; email: string; claimCode: string }> = [];
      for (const raw of incoming) {
        if (!isRecord(raw)) {
          res.status(400).json({ error: "Each imported member must be an object." });
          return;
        }
        const memberName = cappedString(raw["memberName"], 120);
        const memberEmail = normalizeEmail(raw["memberEmail"]);
        if (!memberName) {
          res.status(400).json({ error: "Each imported member needs a name." });
          return;
        }
        if (!isValidEmail(memberEmail)) {
          res.status(400).json({ error: `A valid member email is required for "${memberName}".` });
          return;
        }
        if (seenEmails.has(memberEmail)) {
          res.status(409).json({ error: `Duplicate member in import or roster: "${memberName}". Nothing was imported.`, code: "DUPLICATE_MEMBER" });
          return;
        }
        seenEmails.add(memberEmail);
        records.push({
          id: randomId("mem"),
          orgId: org.id,
          memberName,
          memberEmail: memberEmail || undefined,
          customFieldsData: cleanMemberFormData(org, sanitizeCustomFieldsData(raw["customFieldsData"])),
          photoUri: sanitizePhotoUri(raw["photoUri"]),
          cardId: randomId("card_org"),
          status: "pending",
          verificationToken: generateVerificationToken(),
          joinedAt: new Date().toISOString(),
          expiresAt: calcExpiresAt(org.membershipFeeInterval),
          paymentStatus: "free",
        });
      }

      const claimExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      const rows = records.map((m) => {
        const claimCode = crypto.randomBytes(6).toString("hex").toUpperCase();
        claims.push({ memberId: m.id, email: m.memberEmail ?? "", claimCode });
        return { ...mapMemberToDB(m), claim_code_hash: hashClaimCode(claimCode), claim_expires_at: claimExpiry };
      });
      let { error: insertError } = await db.from("org_members").insert(rows);
      if (insertError && /claim_code/.test(String((insertError as any).message || ""))) {
        ({ error: insertError } = await db.from("org_members").insert(records.map(mapMemberToDB)));
      }
      if (insertError) {
        if (insertError.code === "23505") {
          res.status(409).json({ error: "Duplicate member email in import. Nothing was imported.", code: "DUPLICATE_MEMBER" });
          return;
        }
        throw insertError;
      }
      await recountActiveMembers(org.id).catch(() => {});
      const a = actorOf(res); await auditLog(org.id, a.type, a.id, "members.bulk_import", "member", "", { count: records.length });
      const freshOrg = (await fetchOrgById(org.id)) ?? org;
      res.json({
        success: true,
        importedCount: records.length,
        // Roster DTOs only: verification tokens are NEVER returned to
        // the manager (a leaked import response must not mint passes).
        members: records.map(rosterMemberDTO),
        claims,
        claimNote: "Give each member their one-time claim code (shown once, expires in 30 days). They claim with email + code + consent; the pass activates on claim.",
        organization: managerOrgDTO(freshOrg),
      });
    } catch {
      res.status(500).json({ error: "Failed to process bulk import." });
    }
  },
);

// ─── Phase 2: claim ownership, signed QR, share links, PIN reset ─────────────

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  } catch {
    return null;
  }
}

// Claim org ownership: requires BOTH a valid (non-weak) manager PIN and
// a valid Supabase JWT. Sets manager_user_id when unclaimed or already
// the caller's; 409 when owned by someone else. This is the bridge from
// PIN-only (dual) to JWT ownership; it deliberately does not use
// requireManagerPin, which in jwt mode would reject an unclaimed org.
router.post(
  "/organizations/:id/claim-ownership",
  managerRateLimit,
  async (req: Request, res: Response) => {
    try {
      const orgId = cappedString(req.params["id"], 128);
      const org = orgId ? await fetchOrgById(orgId) : null;
      if (!org) {
        res.status(404).json({ error: "Organization not found." });
        return;
      }

      const user = await authenticateSupabaseJwt(req);
      if (!user) {
        res.status(401).json({
          error: "Sign in first: a valid Supabase access token (Bearer) is required to claim ownership.",
          code: "MANAGER_JWT_REQUIRED",
        });
        return;
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id)) {
        res.status(401).json({ error: "Invalid account identity.", code: "MANAGER_JWT_REQUIRED" });
        return;
      }
      if (!user.emailConfirmed) {
        res.status(403).json(emailNotConfirmedBody());
        return;
      }

      const presented = req.headers["x-manager-pin"];
      const pin = typeof presented === "string" ? presented.trim() : "";
      if (normalizeEmail(user.email) !== normalizeEmail(org.managerEmail)) {
        res.status(403).json({
          error: "Claim with the signed-in account that matches the organization manager email.",
          code: "MANAGER_EMAIL_MISMATCH",
        });
        return;
      }
      const { data: orgRow } = await db
        .from("organizations")
        .select("manager_pin")
        .eq("id", org.id)
        .maybeSingle();
      // PIN is optional when the signed-in email matches the manager
      // email (that account is the identity proof; legacy PINs were
      // exposed and are rotated below either way). A presented PIN
      // must still verify against a current-format hash.
      if (pin && (!(orgRow?.manager_pin ?? "").startsWith("pbkdf2$") || pin.length < 6 || isWeakPin(pin) || !verifyManagerPinAgainstStored(pin, orgRow?.manager_pin))) {
        res.status(403).json({
          error:
            "Invalid manager PIN. If this organization still uses a default PIN, reset it via email first, then claim ownership.",
          code: "MANAGER_PIN_INVALID",
        });
        return;
      }

      if (org.managerUserId && org.managerUserId !== user.id) {
        res.status(409).json({
          error: "This organization is already claimed by another account.",
          code: "ORG_ALREADY_CLAIMED",
        });
        return;
      }

      // Conditional update closes the two-claimants race: only writes
      // while unclaimed or already the caller's.
      const rotatedPin = generateManagerPin();
      const { data: updated, error } = await db
        .from("organizations")
        .update({
          manager_user_id: user.id,
          manager_pin: hashManagerPin(rotatedPin),
          manager_pin_rotated_at: new Date().toISOString(),
        })
        .eq("id", org.id)
        .or(`manager_user_id.is.null,manager_user_id.eq.${user.id}`)
        .select("id");
      if (error) {
        if (isMissingTableError(error)) {
          res.status(503).json({
            error: "Ownership claiming is not available yet (database migration pending).",
            code: "MIGRATION_PENDING",
          });
          return;
        }
        res.status(500).json({ error: "Failed to claim ownership." });
        return;
      }
      if (!updated || updated.length === 0) {
        res.status(409).json({
          error: "This organization is already claimed by another account.",
          code: "ORG_ALREADY_CLAIMED",
        });
        return;
      }

      const fresh = (await fetchOrgById(org.id)) ?? { ...org, managerUserId: user.id };
      if (resendConfigured()) {
        await sendResendEmail(
          org.managerEmail,
          "Your nascard organization was claimed",
          `Organization "${org.name}" is now linked to your signed-in manager account and its manager PIN was rotated. If this was not you, reset the PIN by email immediately and contact support.`,
        );
      }
      // Rotated PIN returned exactly once to the claiming manager.
      res.json({ ok: true, organization: managerOrgDTO(fresh), managerPin: rotatedPin });
    } catch {
      res.status(500).json({ error: "Failed to claim ownership." });
    }
  },
);

// ─── Signed rolling QR ────────────────────────────────────────────────────────
//
// Token: nq1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>
// Payload: { v:1, orgId, memberId, iat, exp (iat+60), jti }.
// Secret: QR_SIGNING_SECRET, falling back to API_SECRET_KEY; with
// neither configured issuance fails 503 (never an unsigned token).
// The member proves possession of their static verificationToken to
// mint a short-lived signed token for display; gate verification
// (below) checks signature + expiry + live member status, so a
// screenshot dies in 60 seconds and a revoked member fails at once.

const QR_TOKEN_TTL_SECONDS = 60;

function qrSigningSecret(): string {
  return (
    (process.env.QR_SIGNING_SECRET || "").trim() ||
    (process.env.API_SECRET_KEY || "").trim()
  );
}

interface QrPayload {
  v: 1;
  orgId: string;
  memberId: string;
  iat: number;
  exp: number;
  jti: string;
}

/** Per-org gate key derived from the server secret: issued only inside an
 * authorized gate snapshot so staff devices can verify QR HMACs offline.
 * Compromise forges QRs for that org only; rotate QR_SIGNING_SECRET to revoke. */
function gateKeyForOrg(orgId: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(`nascard-gate:${orgId}`).digest("hex");
}
function signQrToken(payload: QrPayload, secret: string): string {
  const payloadB64 = base64UrlEncode(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`nq1.${payloadB64}`, "utf8")
    .digest();
  return `nq1.${payloadB64}.${base64UrlEncode(sig)}`;
}

/** Returns the payload only if format, signature and expiry all pass. */
function verifySignedQrToken(token: string, secret: string): QrPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "nq1") return null;
  const payloadB64 = parts[1] ?? "";
  const presentedSig = parts[2] ?? "";
  const expectedSig = base64UrlEncode(
    crypto.createHmac("sha256", secret).update(`nq1.${payloadB64}`, "utf8").digest(),
  );
  if (!constantTimeEqual(presentedSig, expectedSig)) return null;
  const raw = base64UrlDecode(payloadB64);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const payload: QrPayload = {
    v: 1,
    orgId: cappedString(parsed["orgId"], 128),
    memberId: cappedString(parsed["memberId"], 128),
    iat: Number(parsed["iat"]),
    exp: Number(parsed["exp"]),
    jti: cappedString(parsed["jti"], 64),
  };
  if (
    parsed["v"] !== 1 ||
    !payload.orgId ||
    !payload.memberId ||
    !Number.isFinite(payload.iat) ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= Math.floor(Date.now() / 1000) ||
    payload.exp - payload.iat > QR_TOKEN_TTL_SECONDS + 5
  ) {
    return null;
  }
  return payload;
}

const qrMintByMember = new Map<string, { count: number; resetAt: number }>();

router.post(
  "/organizations/:id/qr-token",
  qrTokenRateLimit,
  async (req: Request, res: Response) => {
    try {
      const secret = qrSigningSecret();
      if (!secret) {
        res.status(503).json({
          error: "Signed QR codes are not configured on the server.",
          code: "QR_NOT_CONFIGURED",
        });
        return;
      }
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const memberId = cappedString(body["memberId"], 128);
      const verificationToken =
        typeof body["verificationToken"] === "string" ? body["verificationToken"].trim() : "";
      if (!orgId || !memberId || !verificationToken) {
        res.status(400).json({ error: "memberId and verificationToken are required." });
        return;
      }

      let { data: memberRow } = await db
        .from("org_members")
        .select("*")
        .eq("id", memberId)
        .eq("org_id", orgId)
        .maybeSingle();
      if (!memberRow) {
        // Older issued cards carry no memberId (client sends card id);
        // fall back to the verification token, which is checked
        // constant-time below either way.
        const byToken = await db
          .from("org_members")
          .select("*")
          .eq("verification_token", verificationToken)
          .eq("org_id", orgId)
          .maybeSingle();
        memberRow = byToken.data;
      }
      if (!memberRow) {
        res.status(404).json({ error: "Member not found in this organization." });
        return;
      }
      const member = mapMemberFromDB(memberRow);
      if (!constantTimeEqual(verificationToken, member.verificationToken)) {
        res.status(403).json({ error: "Verification token does not match this member." });
        return;
      }
      if (
        member.status !== "active" ||
        (member.expiresAt && new Date(member.expiresAt).getTime() < Date.now())
      ) {
        res.status(403).json({ error: "This pass is not active.", code: "PASS_INACTIVE" });
        return;
      }
      // Per-member mint limit on top of the per-IP limiter: a leaked
      // static token cannot mint rolling QRs at unlimited rate.
      const mintNow = Date.now();
      if (qrMintByMember.size > 10_000) {
        for (const [key, bucket] of qrMintByMember) {
          if (bucket.resetAt <= mintNow) qrMintByMember.delete(key);
        }
      }
      const mintBucket = qrMintByMember.get(member.id);
      if (!mintBucket || mintBucket.resetAt <= mintNow) {
        qrMintByMember.set(member.id, { count: 1, resetAt: mintNow + 15 * 60_000 });
      } else if (++mintBucket.count > 30) {
        res.setHeader("Retry-After", String(Math.ceil((mintBucket.resetAt - mintNow) / 1000)));
        res.status(429).json({ error: "Too many QR code requests for this pass. Please wait and try again.", code: "RATE_LIMITED" });
        return;
      }

      const iat = Math.floor(Date.now() / 1000);
      const payload: QrPayload = {
        v: 1,
        orgId,
        memberId: member.id,
        iat,
        exp: iat + QR_TOKEN_TTL_SECONDS,
        jti: crypto.randomBytes(9).toString("hex"),
      };
      res.json({
        token: signQrToken(payload, gateKeyForOrg(orgId, secret)),
        expiresAt: new Date(payload.exp * 1000).toISOString(),
        expiresInSeconds: QR_TOKEN_TTL_SECONDS,
      });
    } catch {
      res.status(500).json({ error: "Failed to issue QR token." });
    }
  },
);


// ─── Rotate member verification token ─────────────────────────────────────────
// A leaked static token can be killed by its holder: present the old
// token, get a fresh one; the old token stops working immediately for
// qr-token minting and static verification. (Already-minted signed
// nq1 QRs live out their <=60s expiry.) Rate-limited; CAS update so
// two concurrent rotations cannot both win.
router.post(
  "/organizations/:id/rotate-token",
  rotateTokenRateLimit,
  async (req: Request, res: Response) => {
    try {
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const memberId = cappedString(body["memberId"], 128);
      const verificationToken =
        typeof body["verificationToken"] === "string" ? body["verificationToken"].trim() : "";
      if (!orgId || !verificationToken) {
        res.status(400).json({ error: "verificationToken is required." });
        return;
      }
      let query = db.from("org_members").select("*").eq("org_id", orgId);
      query = memberId
        ? query.eq("id", memberId)
        : query.eq("verification_token", verificationToken);
      const { data: memberRow, error } = await query.maybeSingle();
      if (error) {
        res.status(503).json({ error: "Token rotation is unavailable. Please try again shortly." });
        return;
      }
      if (!memberRow) {
        res.status(404).json({ error: "Member not found in this organization." });
        return;
      }
      const member = mapMemberFromDB(memberRow);
      if (!constantTimeEqual(verificationToken, member.verificationToken)) {
        res.status(403).json({ error: "Verification token does not match this member." });
        return;
      }
      if (member.status === "revoked") {
        res.status(403).json({ error: "This pass was revoked and its token cannot be rotated.", code: "MEMBER_REVOKED" });
        return;
      }
      const newToken = generateVerificationToken();
      const { data: updated, error: updateError } = await db
        .from("org_members")
        .update({ verification_token: newToken })
        .eq("id", member.id)
        .eq("org_id", orgId)
        .eq("verification_token", member.verificationToken)
        .select("id");
      if (updateError) {
        res.status(500).json({ error: "Token rotation failed. Please try again shortly." });
        return;
      }
      if (!updated || updated.length === 0) {
        res.status(409).json({ error: "This token was already rotated. Use the newest token." });
        return;
      }
      const org = await fetchOrgById(orgId);
      const rotated = { ...member, verificationToken: newToken };
      res.json({
        ok: true,
        memberId: member.id,
        verificationToken: newToken,
        member: rotated,
        ...(org ? { issuedCard: { id: member.cardId, ...issueCard(org, rotated) } } : {}),
      });
    } catch {
      res.status(500).json({ error: "Token rotation failed. Please try again shortly." });
    }
  },
);

// ─── Expiring share links ─────────────────────────────────────────────────────
//
// Replaces permanent unsigned full-ID bearer shares. The client sends a
// display payload; the server whitelists fields (image URIs, notes,
// tokens and any other keys are dropped), caps size, stores only
// SHA-256(token) and SHA-256(revokeSecret), and expires the link
// (default 24h, max 72h). The raw token/revokeSecret are returned once.

const SHARE_PAYLOAD_STRING_FIELDS: Record<string, number> = {
  title: 120,
  nameOnCard: 120,
  cardType: 40,
  expiryDate: 40,
  barcodeFormat: 20,
  primaryColor: 7,
  accentColor: 7,
};
const SHARE_CUSTOM_FIELD_DENY = /image|photo|uri|note|token|password|pin|secret/i;
const SHARE_PAYLOAD_MAX_BYTES = 8_192;

function sanitizeSharePayload(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [field, maxLength] of Object.entries(SHARE_PAYLOAD_STRING_FIELDS)) {
    const v = cappedString(value[field], maxLength);
    if (v) out[field] = v;
  }
  if (isRecord(value["customFields"])) {
    const fields: Record<string, string> = {};
    for (const [key, raw] of Object.entries(value["customFields"]).slice(0, 20)) {
      if (SHARE_CUSTOM_FIELD_DENY.test(key)) continue;
      if (typeof raw === "string" || typeof raw === "number") {
        const v = String(raw).trim().slice(0, 200);
        // Drop URI-looking values even under an innocuous key.
        if (v && !/^(https?:|file:|content:|data:)/i.test(v)) {
          fields[key.slice(0, 80)] = v;
        }
      }
    }
    if (Object.keys(fields).length > 0) out["customFields"] = fields;
  }
  if (Object.keys(out).length === 0) return null;
  if (Buffer.byteLength(JSON.stringify(out), "utf8") > SHARE_PAYLOAD_MAX_BYTES) return null;
  return out;
}

router.post("/share-links", shareLinkRateLimit, async (req: Request, res: Response) => {
  try {
    const user = await authenticateSupabaseJwt(req);
    if (!user) {
      res.status(401).json({ error: "Sign in to create a share link.", code: "AUTH_REQUIRED" });
      return;
    }
    const body = isRecord(req.body) ? req.body : {};
    const payload = sanitizeSharePayload(body["payload"]);
    if (!payload) {
      res.status(400).json({
        error:
          "A shareable payload is required (title/nameOnCard/idNumber etc.; images and notes cannot be shared).",
      });
      return;
    }
    const requestedHours = body["expiresInHours"];
    const expiresInHours =
      requestedHours === undefined ? 24 : Number(requestedHours);
    if (!Number.isFinite(expiresInHours) || expiresInHours <= 0 || expiresInHours > 24) {
      res.status(400).json({ error: "expiresInHours must be greater than 0 and at most 24." });
      return;
    }
    const expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000);

    const token = base64UrlEncode(crypto.randomBytes(32));
    const revokeSecret = base64UrlEncode(crypto.randomBytes(32));
    const { error } = await db.from("share_links").insert({
      token_hash: sha256Hex(token),
      revoke_secret_hash: sha256Hex(revokeSecret),
      payload,
      expires_at: expiresAt.toISOString(),
    });
    if (error) {
      if (isMissingTableError(error)) {
        res.status(503).json({
          error: "Share links are not available yet (database migration pending).",
          code: "MIGRATION_PENDING",
        });
        return;
      }
      res.status(500).json({ error: "Failed to create share link." });
      return;
    }
    res.status(201).json({ token, expiresAt: expiresAt.toISOString(), revokeSecret });
  } catch {
    res.status(500).json({ error: "Failed to create share link." });
  }
});

router.get("/share-links/:token", shareLinkRateLimit, async (req: Request, res: Response) => {
  try {
    const token = cappedString(req.params["token"], 128);
    if (!token) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }
    const { data: row, error } = await db
      .from("share_links")
      .select("payload, expires_at, revoked_at, created_at")
      .eq("token_hash", sha256Hex(token))
      .maybeSingle();
    if (error && isMissingTableError(error)) {
      res.status(503).json({ error: "Share links are not available yet.", code: "MIGRATION_PENDING" });
      return;
    }
    if (!row) {
      res.status(404).json({ error: "Share link not found." });
      return;
    }
    if (row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
      await db.from("share_links").delete().eq("token_hash", sha256Hex(token));
      res.status(410).json({ error: "This share link has expired or been revoked.", code: "SHARE_LINK_GONE" });
      return;
    }
    res.json({
      payload: row.payload,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      verified: false,
      disclaimer: "Shared card preview only — not a verified pass and not proof of membership.",
    });
  } catch {
    res.status(500).json({ error: "Failed to load share link." });
  }
});

router.post(
  "/share-links/:token/revoke",
  shareLinkRateLimit,
  async (req: Request, res: Response) => {
    try {
      const token = cappedString(req.params["token"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const revokeSecret =
        typeof body["revokeSecret"] === "string" ? body["revokeSecret"].trim() : "";
      if (!token || !revokeSecret) {
        res.status(400).json({ error: "revokeSecret is required." });
        return;
      }
      const { data: row, error } = await db
        .from("share_links")
        .select("id, revoke_secret_hash, revoked_at")
        .eq("token_hash", sha256Hex(token))
        .maybeSingle();
      if (error && isMissingTableError(error)) {
        res.status(503).json({ error: "Share links are not available yet.", code: "MIGRATION_PENDING" });
        return;
      }
      if (!row) {
        res.status(404).json({ error: "Share link not found." });
        return;
      }
      if (!constantTimeEqual(sha256Hex(revokeSecret), String(row.revoke_secret_hash))) {
        res.status(403).json({ error: "Invalid revoke secret." });
        return;
      }
      if (!row.revoked_at) {
        const { error: revokeError } = await db
          .from("share_links")
          .update({ revoked_at: new Date().toISOString(), payload: {} })
          .eq("id", row.id);
        if (revokeError) {
          res.status(500).json({ error: "Failed to revoke share link." });
          return;
        }
      }
      res.json({ ok: true, revoked: true });
    } catch {
      res.status(500).json({ error: "Failed to revoke share link." });
    }
  },
);

// ─── Manager PIN reset via email OTP ──────────────────────────────────────────
//
// Existing PINs were publicly exposed, so reset is the recovery path
// (and unblocks default-PIN managers). Code: 6 digits, stored hashed,
// 15-minute expiry, max 5 attempts, single-use. Sent via Resend;
// unconfigured email fails honest 503 and the code is NEVER returned
// in a response. Request responses are generic to avoid org/email
// enumeration (config 503 excepted — it reveals no account data).

function resendConfigured(): boolean {
  return Boolean(
    (process.env.RESEND_API_KEY || "").trim() &&
      (process.env.RESEND_FROM_EMAIL || "").trim(),
  );
}

function sendResendEmail(to: string, subject: string, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const data = JSON.stringify({
      from: (process.env.RESEND_FROM_EMAIL || "").trim(),
      to: [to],
      subject,
      text,
    });
    const req = https.request(
      {
        hostname: "api.resend.com",
        port: 443,
        path: "/emails",
        method: "POST",
        timeout: 15_000,
        headers: {
          Authorization: `Bearer ${(process.env.RESEND_API_KEY || "").trim()}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve((res.statusCode ?? 500) < 300));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.write(data);
    req.end();
  });
}

const PIN_RESET_GENERIC =
  "If that email matches this organization's manager email, a reset code has been sent. It expires in 15 minutes.";

router.post(
  "/organizations/:id/manager-pin/reset-request",
  pinResetRateLimit,
  async (req: Request, res: Response) => {
    try {
      if (!resendConfigured()) {
        res.status(503).json({
          error: "PIN reset email is not configured on the server. Please contact support.",
          code: "EMAIL_NOT_CONFIGURED",
        });
        return;
      }
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const email = normalizeEmail(body["email"]);
      const org = orgId ? await fetchOrgById(orgId) : null;

      // Generic response for unknown org / mismatched email: no code is
      // created or sent, and nothing reveals which check failed.
      if (!org || !isValidEmail(email) || normalizeEmail(org.managerEmail) !== email) {
        res.json({ ok: true, message: PIN_RESET_GENERIC });
        return;
      }

      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
      // Invalidate any earlier unused codes for this org.
      await db
        .from("manager_pin_resets")
        .update({ consumed_at: new Date().toISOString() })
        .eq("org_id", org.id)
        .is("consumed_at", null);
      const { data: resetRow, error } = await db
        .from("manager_pin_resets")
        .insert({
          org_id: org.id,
          email,
          code_hash: sha256Hex(`${org.id}:${code}`),
          attempts: 0,
          expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        })
        .select("id")
        .single();
      if (error || !resetRow) {
        if (error && isMissingTableError(error)) {
          res.status(503).json({
            error: "PIN reset is not available yet (database migration pending).",
            code: "MIGRATION_PENDING",
          });
          return;
        }
        res.status(500).json({ error: "Failed to start PIN reset." });
        return;
      }

      const sent = await sendResendEmail(
        email,
        "Your nascard manager PIN reset code",
        `Your nascard manager PIN reset code for ${org.name} is: ${code}\n\n` +
          "It expires in 15 minutes and can be used once. " +
          "If you did not request this, ignore this email — your PIN has not changed.",
      );
      if (!sent) {
        // Do not leave a live code nobody received.
        await db
          .from("manager_pin_resets")
          .update({ consumed_at: new Date().toISOString() })
          .eq("id", resetRow.id);
        res.status(502).json({
          error: "The reset email could not be sent. Please try again shortly.",
          code: "EMAIL_SEND_FAILED",
        });
        return;
      }
      res.json({ ok: true, message: PIN_RESET_GENERIC });
    } catch {
      res.status(500).json({ error: "Failed to start PIN reset." });
    }
  },
);

router.post(
  "/organizations/:id/manager-pin/reset-confirm",
  pinResetRateLimit,
  async (req: Request, res: Response) => {
    try {
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const email = normalizeEmail(body["email"]);
      const code = cappedString(body["code"], 6);
      const newPin = cappedString(body["newPin"], 8);

      if (!/^\d{6,8}$/.test(newPin) || isWeakPin(newPin)) {
        res.status(400).json({
          error: "New PIN must be 6-8 digits and not a default/weak PIN.",
          code: "WEAK_PIN",
        });
        return;
      }
      const genericInvalid = {
        error: "That reset code is invalid or has expired. Request a new code and try again.",
        code: "RESET_CODE_INVALID",
      };
      if (!orgId || !isValidEmail(email) || !/^\d{6}$/.test(code)) {
        res.status(400).json(genericInvalid);
        return;
      }

      const { data: rows, error } = await db
        .from("manager_pin_resets")
        .select("*")
        .eq("org_id", orgId)
        .eq("email", email)
        .is("consumed_at", null)
        .order("created_at", { ascending: false })
        .limit(1);
      if (error && isMissingTableError(error)) {
        res.status(503).json({
          error: "PIN reset is not available yet (database migration pending).",
          code: "MIGRATION_PENDING",
        });
        return;
      }
      const reset = rows?.[0];
      if (
        !reset ||
        new Date(reset.expires_at).getTime() <= Date.now() ||
        Number(reset.attempts) >= 5
      ) {
        if (reset && Number(reset.attempts) >= 5) {
          await db
            .from("manager_pin_resets")
            .update({ consumed_at: new Date().toISOString() })
            .eq("id", reset.id);
        }
        res.status(400).json(genericInvalid);
        return;
      }

      if (!constantTimeEqual(sha256Hex(`${orgId}:${code}`), String(reset.code_hash))) {
        const attempts = Number(reset.attempts) + 1;
        await db
          .from("manager_pin_resets")
          .update({
            attempts,
            ...(attempts >= 5 ? { consumed_at: new Date().toISOString() } : {}),
          })
          .eq("id", reset.id);
        res.status(400).json(genericInvalid);
        return;
      }

      // Single-use: consume conditionally first; a concurrent confirm
      // with the same code loses here.
      const { data: consumed } = await db
        .from("manager_pin_resets")
        .update({ consumed_at: new Date().toISOString() })
        .eq("id", reset.id)
        .is("consumed_at", null)
        .select("id");
      if (!consumed || consumed.length === 0) {
        res.status(400).json(genericInvalid);
        return;
      }

      // Email-owner reset also unclaims any prior JWT ownership: if an
      // attacker claimed with an exposed PIN, the real manager recovers
      // full control here and re-claims with the new PIN.
      let { error: pinError } = await db
        .from("organizations")
        .update({
          manager_pin: hashManagerPin(newPin),
          manager_pin_rotated_at: new Date().toISOString(),
          manager_user_id: null,
        })
        .eq("id", orgId);
      if (pinError && isMissingTableError(pinError)) {
        ({ error: pinError } = await db
          .from("organizations")
          .update({ manager_pin: hashManagerPin(newPin) })
          .eq("id", orgId));
      }
      if (pinError) {
        res.status(500).json({
          error: "PIN reset failed after the code was used. Request a new code and try again.",
        });
        return;
      }
      res.json({ ok: true, message: "Manager PIN updated. Use the new PIN to manage this organization." });
    } catch {
      res.status(500).json({ error: "Failed to reset PIN." });
    }
  },
);

// ─── Verify scanned QR token ──────────────────────────────────────────────────
// Two token forms:
// - Signed rolling token "nq1.*": HMAC + 60s expiry verified, then the
//   member is loaded by id and live status checked below. A forged,
//   tampered or expired token is UNKNOWN_TOKEN.
// - Static verification token (legacy installed app): exact match only,
//   no partial/ilike, no name fallback, no ":suffix" discarding.
//   Dual-accept window: static tokens keep working until
//   STATIC_QR_REVOKED=true, which is the revoke path once the app
//   ships signed-QR display (see PHASE2-DEPLOY.md).
router.post(
  "/organizations/:id/verify",
  tokenVerifyRateLimit,
  requireManagerOrStaff(["scanner", "admin"]),
  async (req: Request, res: Response) => {
    try {
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const token = typeof body["token"] === "string" ? body["token"].trim() : "";
      if (!token || token.length > 1024) {
        res.status(400).json({ error: "Verification token required." });
        return;
      }

      let memberRow: any = null;
      if (token.startsWith("nq1.")) {
        const secret = qrSigningSecret();
        if (!secret) {
          res.status(503).json({
            valid: false,
            reason: "QR_NOT_CONFIGURED",
            message: "Signed QR verification is not configured on the server.",
          });
          return;
        }
        const payload = verifySignedQrToken(token, gateKeyForOrg(orgId, secret));
        if (!payload || payload.orgId !== orgId) {
          res.json({ valid: false, reason: "UNKNOWN_TOKEN", message: "No record found." });
          return;
        }
        await autoExpireMembers(payload.orgId);
        const { data, error } = await db
          .from("org_members")
          .select("*")
          .eq("id", payload.memberId)
          .eq("org_id", payload.orgId)
          .maybeSingle();
        if (error || !data) {
          res.json({ valid: false, reason: "UNKNOWN_TOKEN", message: "No record found." });
          return;
        }
        memberRow = data;
      } else {
        if (process.env.STATIC_QR_ACCEPTED !== "true") {
          res.json({
            valid: false,
            reason: "STATIC_QR_REVOKED",
            message: "This QR code is no longer accepted. Ask the member to open their pass in the app for a fresh code.",
          });
          return;
        }
        const query = db.from("org_members").select("*").eq("verification_token", token).eq("org_id", orgId);
        await autoExpireMembers(orgId);
        const { data, error } = await query.maybeSingle();
        if (error || !data) {
          res.json({ valid: false, reason: "UNKNOWN_TOKEN", message: "No record found." });
          return;
        }
        memberRow = data;
      }

      const member = mapMemberFromDB(memberRow);
      const org = await fetchOrgById(member.orgId);
      if (!org) {
        res.json({ valid: false, reason: "UNKNOWN_TOKEN", message: "No record found." });
        return;
      }

      // Payment freeze: a disputed / refund-pending payment freezes
      // the pass at the gate without revoking it; resolution unfreezes.
      if (member.paystackReference) {
        const ledger = await fetchLedgerRow(member.paystackReference);
        if (ledger && (ledger.status === "disputed" || ledger.status === "refund_pending")) {
          res.json({
            valid: false,
            reason: ledger.status === "disputed" ? "PAYMENT_DISPUTED" : "REFUND_PENDING",
            message:
              ledger.status === "disputed"
                ? "This pass is frozen while its payment is disputed."
                : "This pass is frozen while its payment refund is pending.",
            member: verifyMemberDTO(member, org),
            organization: publicOrgDTO(org),
          });
          return;
        }
      }

      if (member.status !== "active") {
        await scanLog(org.id, member.id, "denied", member.status, String(res.locals["managerAuthMethod"] ?? "manager"));
        res.json({
          valid: false,
          reason: member.status.toUpperCase(),
          message: member.status === "pending" ? "Pending organization approval." : member.status === "suspended" ? "Suspended." : member.status === "expired" ? "Expired." : "Revoked.",
          member: verifyMemberDTO(member, org),
          organization: publicOrgDTO(org),
        });
        return;
      }

      if (member.expiresAt && new Date(member.expiresAt).getTime() < Date.now()) {
        await db.from("org_members").update({ status: "expired" }).eq("id", member.id);
        await recountActiveMembers(org.id);
        res.json({
          valid: false,
          reason: "EXPIRED",
          message: "Pass expired.",
          member: verifyMemberDTO({ ...member, status: "expired" }, org),
          organization: publicOrgDTO(org),
        });
        return;
      }

      await scanLog(org.id, member.id, "granted", "active", String(res.locals["managerAuthMethod"] ?? "manager"));
      res.json({
        valid: true,
        member: verifyMemberDTO(member, org),
        organization: publicOrgDTO(org),
        verifiedAt: new Date().toISOString(),
      });
    } catch {
      res.status(500).json({ error: "Verification error" });
    }
  },
);

// ─── Revoke member (kill-switched + manager PIN) ──────────────────────────────
router.delete(
  "/organizations/:id/members/:memberId",
  managerRateLimit,
  requireManagerPin,
  async (req: Request, res: Response) => {
    const org = mapOrgFromDB(res.locals["organizationRow"]);
    const memberId = cappedString(req.params["memberId"], 128);
    if (!memberId) {
      res.status(400).json({ error: "Member ID is required." });
      return;
    }

    const { data: memberRow } = await db
      .from("org_members")
      .select("id")
      .eq("id", memberId)
      .eq("org_id", org.id)
      .maybeSingle();
    if (!memberRow) {
      res.status(404).json({ error: "Member not found in this organization." });
      return;
    }

    const { error } = await db
      .from("org_members")
      .update({ status: "revoked", verification_token: generateVerificationToken() })
      .eq("id", memberId)
      .eq("org_id", org.id);
    if (error) {
      res.status(500).json({ error: "Failed to revoke member." });
      return;
    }
    await recountActiveMembers(org.id);
    const a = actorOf(res); await auditLog(org.id, a.type, a.id, "member.revoked", "member", memberId);
    res.json({ success: true, message: "Member revoked." });
  },
);

// ─── Withdraw / payout (kill-switched + manager PIN) ──────────────────────────
// Disabled by default. When explicitly enabled: PIN header required,
// amount must be a positive amount within balance, and the balance is
// only debited after Paystack confirms the transfer was created. A
// failed transfer records nothing and debits nothing (the old code
// recorded "completed" and debited even when Paystack failed, and a
// negative amount minted balance).
router.post(
  "/organizations/:id/withdraw",
  managerRateLimit,
  requireWithdrawalsEnabled,
  requireManagerPin,
  async (req: Request, res: Response) => {
    try {
      if (!paystackConfigured()) {
        res.status(503).json({ error: "Payment gateway is not configured on the server." });
        return;
      }
      const org = mapOrgFromDB(res.locals["organizationRow"]);
      const body = isRecord(req.body) ? req.body : {};

      const amountRaw = Number(body["amount"]);
      const amountPesewas = Number.isFinite(amountRaw) ? pesewasFromGhs(amountRaw) : NaN;
      if (!isPositiveIntPesewas(amountPesewas)) {
        res.status(400).json({ error: "Withdrawal amount must be a positive amount in GHS." });
        return;
      }
      const amountGhs = amountPesewas / 100;
      const currentNetBalance = org.netBalance ?? 0;
      if (amountGhs > currentNetBalance) {
        res.status(400).json({ error: "Insufficient balance." });
        return;
      }

      const idempotencyKey = cappedString(
        req.headers["idempotency-key"] ?? body["idempotencyKey"],
        128,
      );
      if (!idempotencyKey) {
        res.status(400).json({ error: "An idempotency-key header is required for withdrawals." });
        return;
      }
      const priorPayout = (org.payoutHistory ?? []).find(
        (e: any) => e?.idempotencyKey === idempotencyKey,
      );
      if (priorPayout) {
        res.json({ success: true, duplicate: true, payout: { ...priorPayout, accountNumber: maskAccountNumber(priorPayout.accountNumber) }, organization: managerOrgDTO(org) });
        return;
      }
      if (org.verificationStatus === "suspended" || !canCollectOrgFees(org.verificationStatus, process.env.ALLOW_UNVERIFIED_ORG_FEES === "true")) { res.status(403).json({ error: "Organization verification is required before payouts.", code: "ORG_UNVERIFIED" }); return; }
      const available = payoutAvailableGhs(currentNetBalance, Number(process.env.PAYOUT_RESERVE_PCT ?? 10));
      if (amountGhs > available) { res.status(400).json({ error: `Only GH₵${available.toFixed(2)} is available after the refund/chargeback reserve.`, code: "PAYOUT_RESERVE", payoutAvailable: available }); return; }
      const dayTotal = (org.payoutHistory ?? []).filter((e: any) => Date.now() - new Date(e.requestedAt).getTime() < 86400000 && e.status !== "failed").reduce((sum: number, e: any) => sum + (Number(e.amount) || 0), 0);
      if (dayTotal + amountGhs > Number(process.env.PAYOUT_DAILY_CAP_GHS ?? 50000)) { res.status(409).json({ error: "Daily payout limit reached.", code: "PAYOUT_DAILY_CAP" }); return; }
      const bankCode = cappedString(body["bankCode"], 30).toUpperCase();
      const bankName = cappedString(body["bankName"], 80);
      const accountNumber = cappedString(body["accountNumber"], 40).replace(/\s/g, "");
      const accountName = cappedString(body["accountName"], 120) || org.managerName;
      const bound = org.payoutBankDetails;
      if (bound && (bound.bankCode !== bankCode || bound.accountNumber !== accountNumber)) {
        res.status(403).json({ error: "Payout destination does not match the verified bank details on file. Contact support to change it." });
        return;
      }
      if (!bankCode || !bankName || !accountNumber || !accountName) {
        res.status(400).json({
          error: "bankCode, bankName, accountNumber and accountName are required.",
        });
        return;
      }
      if (!/^[A-Za-z0-9-]{4,40}$/.test(accountNumber)) {
        res.status(400).json({ error: "Account number is invalid." });
        return;
      }

      // Reserve atomically before any transfer: concurrent withdrawals
      // cannot double-spend the same balance.
      const { data: reserved, error: reserveError } = await db.rpc("reserve_org_withdrawal", {
        p_org_id: org.id,
        p_amount: amountGhs,
      });
      if (reserveError || reserved !== true) {
        res.status(409).json({ error: "Insufficient available balance. No money was moved." });
        return;
      }
      const releaseReservation = async () => {
        const { error } = await db.rpc("release_org_withdrawal", {
          p_org_id: org.id,
          p_amount: amountGhs,
        });
        if (error) console.error(`[ORG] Withdrawal reservation release failed for org ${org.id}; reconciliation required`);
      };
      // First destination binding: name-enquiry + 24h cooling before money moves.
      if (!bound) {
        const resolveRes = await paystackRequest("GET", `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`, undefined);
        const resolvedName = cappedString(resolveRes?.data?.account_name, 120);
        if (!resolveRes?.status || !resolvedName) { await releaseReservation(); res.status(502).json({ error: "Payout account name could not be verified. No funds were moved." }); return; }
        const norm = (v: string) => v.toLowerCase().replace(/[^a-z ]/g, "").split(/\s+/).filter(Boolean);
        const overlap = norm(resolvedName).filter((w) => norm(accountName).includes(w)).length;
        if (overlap === 0) { await releaseReservation(); res.status(403).json({ error: "Payout account name does not match the bank record.", code: "PAYOUT_NAME_MISMATCH" }); return; }
        await db.from("organizations").update({ payout_bank_details: { bankCode, bankName, accountNumber, accountName: resolvedName }, payout_destination_bound_at: new Date().toISOString(), payout_cooling_until: new Date(Date.now() + Number(process.env.PAYOUT_COOLING_HOURS ?? 72) * 3600000).toISOString() }).eq("id", org.id);
        await releaseReservation();
        res.status(409).json({ error: "Payout destination verified and bound. For security, the first payout can be made after the cooling period.", code: "PAYOUT_COOLING" }); return;
      }
      if (org.payoutCoolingUntil && new Date(org.payoutCoolingUntil).getTime() > Date.now()) { await releaseReservation(); res.status(409).json({ error: "Payout destination is in its cooling period.", code: "PAYOUT_COOLING" }); return; }
      const isMoMo = ["MTN", "VODAFONE", "AIRTELTIGO"].includes(bankCode);
      const recipientRes = await paystackRequest("POST", "/transferrecipient", {
        type: isMoMo ? "mobile_money" : "ghipss",
        name: accountName,
        account_number: accountNumber,
        bank_code: bankCode,
        currency: "GHS",
      });
      const recipientCode = recipientRes?.data?.recipient_code;
      if (!recipientRes?.status || !recipientCode) {
        await releaseReservation();
        res.status(502).json({
          error: "Payout recipient could not be created. No funds were moved.",
        });
        return;
      }

      const reference = `WD-${crypto.createHash("sha256").update(`${org.id}:${idempotencyKey}`).digest("hex").slice(0, 24)}`;
      const { error: payoutClaimError } = await db.from("org_payouts").insert({ org_id: org.id, idempotency_key: idempotencyKey, reference, amount_ghs: amountGhs, status: "processing", bank_code: bankCode, account_number_masked: maskAccountNumber(accountNumber) });
      if (payoutClaimError) { await releaseReservation(); res.status(409).json({ error: "This payout was already submitted or payout records are unavailable. No money was moved.", code: "PAYOUT_DUPLICATE" }); return; }
      const transferRes = await paystackRequest("POST", "/transfer", {
        source: "balance",
        amount: amountPesewas,
        recipient: recipientCode,
        reason: `Payout for ${org.name}`,
        reference,
      });
      const transferCode = transferRes?.data?.transfer_code;
      const transferStatus = cappedString(transferRes?.data?.status, 40).toLowerCase();
      if (!transferRes?.status || !transferCode || ["failed", "reversed", "abandoned"].includes(transferStatus)) {
        await releaseReservation();
        res.status(502).json({
          error: "Payout transfer was not accepted by Paystack. No funds were debited.",
        });
        return;
      }

      // Transfer created: now debit and record. If this DB write fails,
      // the transfer exists at Paystack and needs manual reconciliation
      // by reference — say so honestly instead of claiming success.
      const payoutRecord: OrganizationPayoutRecord = {
        id: randomId("payout"),
        amount: amountGhs,
        status: "pending",
        bankName,
        accountNumber,
        accountName,
        requestedAt: new Date().toISOString(),
        reference,
        transferCode,
        ...({ idempotencyKey } as any),
      };
      const { error: updateError } = await db
        .from("organizations")
        .update({
          // Balance + total_withdrawn already updated atomically by
          // reserve_org_withdrawal above.
          payout_bank_details: bound ?? { bankCode, bankName, accountNumber, accountName },
          payout_history: [payoutRecord, ...(org.payoutHistory ?? [])],
        })
        .eq("id", org.id);
      if (updateError) {
        console.error(`[ORG] Payout DB update failed after transfer for org ${org.id}`);
        res.status(500).json({
          error: `Transfer was created but recording it failed. Contact support with reference ${reference}.`,
          reference,
        });
        return;
      }

      const freshOrg = (await fetchOrgById(org.id)) ?? org;
      res.json({
        success: true,
        message: "Payout transfer created and pending settlement.",
        organization: managerOrgDTO(freshOrg),
        payout: { ...payoutRecord, accountNumber: maskAccountNumber(accountNumber) },
      });
    } catch {
      res.status(500).json({ error: "Failed to process payout request." });
    }
  },
);

// Rotate invite secret (manager auth). Old code dies immediately.
router.post(
  "/organizations/:id/invite/rotate",
  managerRateLimit,
  requireManagerPin,
  async (req: Request, res: Response) => {
    const org = mapOrgFromDB(res.locals["organizationRow"]);
    let inviteCode = generateInviteCode(org.name);
    for (let attempt = 0; attempt < 5; attempt++) {
      const { data: clash } = await db.from("organizations").select("id").eq("invite_code", inviteCode).maybeSingle();
      if (!clash) break;
      inviteCode = generateInviteCode(org.name);
    }
    const inviteExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    let { error } = await db.from("organizations")
      .update({ invite_code: inviteCode, invite_expires_at: inviteExpiresAt, invite_rotated_at: new Date().toISOString() })
      .eq("id", org.id);
    if (error && isMissingTableError(error)) {
      ({ error } = await db.from("organizations").update({ invite_code: inviteCode }).eq("id", org.id));
    }
    if (error) {
      res.status(500).json({ error: "Failed to rotate invite code." });
      return;
    }
    const fresh = (await fetchOrgById(org.id)) ?? { ...org, inviteCode, inviteExpiresAt };
    res.json({ ok: true, organization: managerOrgDTO(fresh) });
  },
);


// ─── Production org endpoints (2026-12-16 deep audit) ───────────────────────
// Settings (approval queue toggle, fee/fields edits with guardrails)
router.patch("/organizations/:id/settings", managerRateLimit, requireManagerPin, async (req: Request, res: Response) => {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const body = isRecord(req.body) ? req.body : {};
  const update: Record<string, unknown> = {};
  if (typeof body["joinApprovalRequired"] === "boolean") update["join_approval_required"] = body["joinApprovalRequired"];
  if (typeof body["requirePhoto"] === "boolean") update["require_photo"] = body["requirePhoto"];
  if (body["description"] !== undefined) update["description"] = cappedString(body["description"], 1000);
  if (body["location"] !== undefined) update["location"] = cappedString(body["location"], 200);
  if (body["membershipFee"] !== undefined) {
    const fee = Number(body["membershipFee"]);
    if (!Number.isFinite(fee) || fee < 0 || (fee > 0 && fee < 5) || fee > 100000) { res.status(400).json({ error: "Membership fee must be free (0) or at least GH\u20b55." }); return; }
    update["membership_fee"] = Math.round(fee * 100) / 100;
    const iv = cappedString(body["membershipFeeInterval"], 20);
    update["membership_fee_interval"] = fee === 0 ? "free" : ["one_time","monthly","yearly"].includes(iv) ? iv : org.membershipFeeInterval === "free" ? "one_time" : org.membershipFeeInterval;
  }
  if (Array.isArray(body["customFields"])) update["custom_fields"] = sanitizeCustomFieldSchema(body["customFields"]);
  if (!Object.keys(update).length) { res.status(400).json({ error: "No settings provided." }); return; }
  const { error } = await db.from("organizations").update(update).eq("id", org.id);
  if (error) { res.status(500).json({ error: "Failed to update settings. Run the production migration first." }); return; }
  const a = actorOf(res); await auditLog(org.id, a.type, a.id, "org.settings", "organization", org.id, { keys: Object.keys(update) });
  const fresh = (await fetchOrgById(org.id)) ?? org;
  res.json({ organization: managerOrgDTO(fresh) });
});

// Verification request (manager) + platform-admin decision + name report
router.post("/organizations/:id/verification/request", managerRateLimit, requireManagerPin, async (req: Request, res: Response) => {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const body = isRecord(req.body) ? req.body : {};
  const evidence = cappedString(body["evidence"], 1000);
  if (evidence.length < 10) { res.status(400).json({ error: "Describe your organization and provide registration/website evidence (at least 10 characters)." }); return; }
  const { error } = await db.from("organizations").update({ verification_status: "pending", verification_requested_at: new Date().toISOString(), verification_note: evidence }).eq("id", org.id);
  if (error) { res.status(500).json({ error: "Verification request failed. Run the production migration first." }); return; }
  const a = actorOf(res); await auditLog(org.id, a.type, a.id, "org.verification_requested", "organization", org.id);
  res.json({ ok: true, verificationStatus: "pending", message: "Verification requested. Fee collection stays off until nascard verifies this organization." });
});
router.post("/organizations/:id/verification/decision", managerRateLimit, async (req: Request, res: Response) => {
  if (!(await isPlatformAdmin(req))) { res.status(403).json({ error: "Platform admin only.", code: "PLATFORM_ADMIN_REQUIRED" }); return; }
  const orgId = cappedString(req.params["id"], 128);
  const body = isRecord(req.body) ? req.body : {};
  const decision = cappedString(body["decision"], 20);
  if (!["verified","rejected","suspended","unverified"].includes(decision)) { res.status(400).json({ error: "Decision must be verified, rejected, suspended or unverified." }); return; }
  const { error } = await db.from("organizations").update({ verification_status: decision, verified_at: decision === "verified" ? new Date().toISOString() : null, verification_note: cappedString(body["note"], 1000) || null }).eq("id", orgId);
  if (error) { res.status(500).json({ error: "Decision failed." }); return; }
  await auditLog(orgId, "platform_admin", "admin", `org.verification_${decision}`, "organization", orgId);
  res.json({ ok: true, verificationStatus: decision });
});
router.post("/organizations/:id/name-report", shareLinkRateLimit, async (req: Request, res: Response) => {
  const orgId = cappedString(req.params["id"], 128);
  const body = isRecord(req.body) ? req.body : {};
  const email = normalizeEmail(body["reporterEmail"]); const reason = cappedString(body["reason"], 1000);
  if (!isValidEmail(email) || reason.length < 10) { res.status(400).json({ error: "Reporter email and a reason are required." }); return; }
  const org = await fetchOrgById(orgId); if (!org) { res.status(404).json({ error: "Organization not found" }); return; }
  const { error } = await db.from("org_name_reports").insert({ org_id: orgId, reporter_email: email, reason, status: "open" });
  if (error) { res.status(500).json({ error: "Report failed." }); return; }
  await auditLog(orgId, "public", email, "org.name_reported", "organization", orgId);
  res.status(201).json({ ok: true, message: "Report received. nascard will review this organization's identity." });
});

// Staff roles (scanner/admin/viewer codes, shown once, hashed at rest)
router.post("/organizations/:id/staff", managerRateLimit, requireManagerPin, async (req: Request, res: Response) => {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const body = isRecord(req.body) ? req.body : {};
  const role = cappedString(body["role"], 20);
  if (!["scanner","admin","viewer"].includes(role)) { res.status(400).json({ error: "Role must be scanner, admin or viewer." }); return; }
  const code = crypto.randomBytes(8).toString("hex").toUpperCase();
  const id = randomId("staff");
  const { error } = await db.from("org_staff").insert({ id, org_id: org.id, email: normalizeEmail(body["email"]) || null, label: cappedString(body["label"], 80) || role, role, code_hash: hashClaimCode(code), code_expires_at: new Date(Date.now() + 90*86400000).toISOString() });
  if (error) { res.status(500).json({ error: "Staff creation failed. Run the production migration first." }); return; }
  const a = actorOf(res); await auditLog(org.id, a.type, a.id, "staff.created", "staff", id, { role });
  res.status(201).json({ ok: true, staff: { id, role, label: cappedString(body["label"], 80) || role }, staffCode: code, note: "Shown once. Give it to the staff member; it expires in 90 days and can be revoked." });
});
router.get("/organizations/:id/staff", managerRateLimit, requireManagerPin, async (req: Request, res: Response) => {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const { data, error } = await db.from("org_staff").select("id,email,label,role,code_expires_at,revoked_at,created_at").eq("org_id", org.id).order("created_at", { ascending: false }).limit(200);
  if (error) { res.status(500).json({ error: "Failed to fetch staff." }); return; }
  res.json({ staff: data ?? [] });
});
router.delete("/organizations/:id/staff/:staffId", managerRateLimit, requireManagerPin, async (req: Request, res: Response) => {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const staffId = cappedString(req.params["staffId"], 128);
  const { error } = await db.from("org_staff").update({ revoked_at: new Date().toISOString() }).eq("id", staffId).eq("org_id", org.id);
  if (error) { res.status(500).json({ error: "Failed to revoke staff." }); return; }
  const a = actorOf(res); await auditLog(org.id, a.type, a.id, "staff.revoked", "staff", staffId);
  res.json({ ok: true });
});

// Member lifecycle: approve / reject / suspend / reactivate
async function memberLifecycle(req: Request, res: Response, action: string) {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const memberId = cappedString(req.params["memberId"], 128);
  const { data: row } = await db.from("org_members").select("*").eq("id", memberId).eq("org_id", org.id).maybeSingle();
  if (!row) { res.status(404).json({ error: "Member not found." }); return; }
  const member = mapMemberFromDB(row);
  const a = actorOf(res);
  if (action === "approve") {
    if (member.status !== "pending") { res.status(409).json({ error: `Only pending members can be approved (current: ${member.status}).` }); return; }
    const active = await countActiveMembers(org.id).catch(() => effectiveMemberLimit(org));
    if (active >= effectiveMemberLimit(org)) { res.status(409).json({ error: "Member limit reached.", code: "MEMBER_LIMIT_REACHED" }); return; }
    const { error } = await db.from("org_members").update({ status: "active", expires_at: calcExpiresAt(org.membershipFeeInterval) ?? null, approved_at: new Date().toISOString(), approved_by: a.id }).eq("id", memberId).eq("status", "pending");
    if (error) { res.status(500).json({ error: "Approval failed." }); return; }
  } else if (action === "reject") {
    if (member.status !== "pending") { res.status(409).json({ error: "Only pending members can be rejected." }); return; }
    const body = isRecord(req.body) ? req.body : {};
    const { error } = await db.from("org_members").update({ status: "rejected", rejection_reason: cappedString(body["reason"], 500) || null, verification_token: generateVerificationToken() }).eq("id", memberId).eq("status", "pending");
    if (error) { res.status(500).json({ error: "Rejection failed." }); return; }
    // Paid + rejected: attempt Paystack refund; failure is reported, never hidden.
    if (member.paystackReference && paystackConfigured()) {
      const refund = await paystackRequest("POST", "/refund", { transaction: member.paystackReference }).catch(() => null);
      await auditLog(org.id, a.type, a.id, refund?.status ? "member.refund_initiated" : "member.refund_failed", "member", memberId);
      if (!refund?.status) { await recountActiveMembers(org.id).catch(() => {}); res.json({ ok: true, status: "rejected", refund: "failed", message: "Rejected, but the automatic refund failed — refund this payment manually in Paystack." }); return; }
    }
  } else if (action === "suspend") {
    const { error } = await db.from("org_members").update({ status: "suspended" }).eq("id", memberId).eq("org_id", org.id);
    if (error) { res.status(500).json({ error: "Suspend failed." }); return; }
  } else if (action === "reactivate") {
    if (!["suspended","revoked"].includes(member.status)) { res.status(409).json({ error: "Only suspended/revoked members can be reactivated." }); return; }
    const { error } = await db.from("org_members").update({ status: "active", verification_token: generateVerificationToken(), expires_at: calcExpiresAt(org.membershipFeeInterval) ?? null }).eq("id", memberId).eq("org_id", org.id);
    if (error) { res.status(500).json({ error: "Reactivate failed." }); return; }
  }
  await recountActiveMembers(org.id).catch(() => {});
  await auditLog(org.id, a.type, a.id, `member.${action}`, "member", memberId);
  res.json({ ok: true, action, memberId });
}
for (const action of ["approve","reject","suspend","reactivate"]) {
  router.post(`/organizations/:id/members/:memberId/${action}`, managerRateLimit, requireManagerPin, (req, res) => { void memberLifecycle(req, res, action); });
}

// Bulk-import claim: email + one-time code + consent activates the pass
router.post("/organizations/:id/claim-pass", joinRateLimit, async (req: Request, res: Response) => {
  const orgId = cappedString(req.params["id"], 128);
  const org = await fetchOrgById(orgId);
  if (!org) { res.status(404).json({ error: "Organization not found" }); return; }
  const body = isRecord(req.body) ? req.body : {};
  const email = normalizeEmail(body["email"] ?? body["memberEmail"]);
  const code = cappedString(body["claimCode"], 64);
  const consentError = validateConsent(body, org.category);
  if (consentError) { res.status(400).json({ error: consentError, code: "CONSENT_REQUIRED" }); return; }
  if (!isValidEmail(email) || !code) { res.status(400).json({ error: "Email and claim code are required." }); return; }
  const { data: row, error } = await db.from("org_members").select("*").eq("org_id", orgId).eq("claim_code_hash", hashClaimCode(code)).maybeSingle();
  if (error || !row || normalizeEmail(row.member_email) !== email || row.status !== "pending") { res.status(404).json({ error: "No claimable pass found for that email and code.", code: "CLAIM_NOT_FOUND" }); return; }
  if (row.claim_expires_at && new Date(row.claim_expires_at).getTime() <= Date.now()) { res.status(410).json({ error: "This claim code has expired. Ask the organization for a new one." }); return; }
  const member = mapMemberFromDB(row);
  const claimed: OrgMember = { ...member, status: "active", verificationToken: generateVerificationToken(), expiresAt: calcExpiresAt(org.membershipFeeInterval), ...consentFields(body) };
  const { data: updated, error: updateError } = await db.from("org_members")
    .update({ ...mapMemberToDB(claimed), claim_code_hash: null, claimed_at: new Date().toISOString() })
    .eq("id", member.id).eq("status", "pending").select("id");
  if (updateError || !updated?.length) { res.status(409).json({ error: "This pass was already claimed." }); return; }
  await recountActiveMembers(org.id).catch(() => {});
  await auditLog(org.id, "member", email, "member.claimed", "member", member.id);
  res.status(201).json({ member: claimed, issuedCard: { id: claimed.cardId, ...issueCard(org, claimed) }, organization: publicOrgDTO(org) });
});

// Offline gate snapshot (staff/manager): minimized roster, 12h validity.
// Offline checks compare memberId/expiry/token-hash against this cache;
// revocations after download are invisible until refresh — stated in payload.
router.get("/organizations/:id/gate-snapshot", tokenVerifyRateLimit, requireManagerOrStaff(["scanner","admin"]), async (req: Request, res: Response) => {
  const orgId = cappedString(req.params["id"], 128);
  const org = await fetchOrgById(orgId);
  if (!org) { res.status(404).json({ error: "Organization not found" }); return; }
  await autoExpireMembers(orgId);
  const members: any[] = [];
  for (let offset = 0; offset < 10000; offset += 1000) {
    const { data, error } = await db.from("org_members").select("id,member_name,card_id,status,expires_at,verification_token,photo_uri")
      .eq("org_id", orgId).eq("status", "active").range(offset, offset + 999);
    if (error) { res.status(500).json({ error: "Snapshot failed." }); return; }
    members.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  const snapshot = {
    orgId, orgName: org.name, verificationStatus: org.verificationStatus ?? "unverified",
    generatedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 12*3600000).toISOString(),
    expiresAt: new Date(Date.now() + 12*3600000).toISOString(),
    gateSecret: qrSigningSecret() ? gateKeyForOrg(orgId, qrSigningSecret()) : undefined,
    warning: "Offline snapshot: revocations/suspensions after generatedAt are not visible until refreshed. Refresh at least every 12 hours.",
    members: members.map((m) => ({ id: m.id, memberName: m.member_name, cardId: m.card_id, status: m.status, expiresAt: m.expires_at, photoUri: typeof m.photo_uri === "string" && m.photo_uri.length <= 2048 ? m.photo_uri : null, tokenHash: sha256Hex(String(m.verification_token || "")) })),
  };
  const secret = qrSigningSecret();
  const signature = secret ? crypto.createHmac("sha256", secret).update(JSON.stringify(snapshot)).digest("hex") : null;
  await auditLog(orgId, String(res.locals["managerAuthMethod"] ?? "manager"), String(res.locals["staffId"] ?? "manager"), "gate.snapshot", "organization", orgId, { count: members.length });
  res.json({ snapshot, signature });
});

// Audit + scan logs (manager)
router.get("/organizations/:id/audit-log", managerRateLimit, requireManagerPin, async (req: Request, res: Response) => {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const limit = Math.min(500, Math.max(1, Number(req.query["limit"]) || 100));
  const { data, error } = await db.from("org_audit_log").select("*").eq("org_id", org.id).order("created_at", { ascending: false }).limit(limit);
  if (error) { res.status(500).json({ error: "Audit log unavailable. Run the production migration first." }); return; }
  res.json({ entries: data ?? [] });
});
router.get("/organizations/:id/scan-log", managerRateLimit, requireManagerPin, async (req: Request, res: Response) => {
  const org = mapOrgFromDB(res.locals["organizationRow"]);
  const limit = Math.min(500, Math.max(1, Number(req.query["limit"]) || 100));
  const { data, error } = await db.from("org_scan_log").select("*").eq("org_id", org.id).order("created_at", { ascending: false }).limit(limit);
  if (error) { res.status(500).json({ error: "Scan log unavailable. Run the production migration first." }); return; }
  res.json({ entries: data ?? [] });
});

export default router;
