import { Router, type NextFunction, type Request, type Response } from "express";
import https from "https";
import crypto from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";
import {
  constantTimeEqual,
  createRateLimiter,
  hashManagerPin,
  isWeakPin,
  requireDangerousRoutesEnabled,
  requireManagerPin,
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
  category: "gym" | "school" | "club" | "corporate" | "community";
  description: string;
  location: string;
  managerName: string;
  managerEmail: string;
  managerPin?: string;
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
  billingCycle?: "monthly" | "yearly";
  requirePhoto?: boolean;
  idGenerationMode?: "member_provided" | "auto_generated";
  memberLimit: number;
  activeMemberCount: number;
  inviteCode: string;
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
  status: "active" | "expired" | "revoked";
  verificationToken: string;
  joinedAt: string;
  expiresAt?: string;
  paystackReference?: string;
  paymentStatus?: "paid" | "free" | "pending";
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

/** Amounts that move money must be positive integer pesewas. */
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

function sanitizePhotoUri(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  // Local file URIs / https URLs only, length-capped. No giant data: blobs
  // into the database via this field.
  if (value.length > 2_048) return null;
  if (/^(https:\/\/|file:\/\/|content:\/\/|ph:\/\/|assets-library:\/\/)/.test(value)) {
    return value;
  }
  return null;
}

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
    billingCycle: row.billing_cycle,
    requirePhoto: row.require_photo,
    idGenerationMode: row.id_generation_mode,
    memberLimit: finiteNumber(row.member_limit) || TIER_MEMBER_LIMITS.starter,
    activeMemberCount: finiteNumber(row.active_member_count),
    inviteCode: row.invite_code,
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
    billing_cycle: org.billingCycle,
    require_photo: org.requirePhoto,
    id_generation_mode: org.idGenerationMode,
    member_limit: org.memberLimit,
    active_member_count: org.activeMemberCount,
    invite_code: org.inviteCode,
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
  };
}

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
    tier: org.tier,
    billingCycle: org.billingCycle,
    requirePhoto: org.requirePhoto,
    idGenerationMode: org.idGenerationMode,
    memberLimit: org.memberLimit,
    activeMemberCount: org.activeMemberCount,
    inviteCode: org.inviteCode,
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
    managerName: org.managerName,
    managerEmail: org.managerEmail,
    totalGrossRevenue: org.totalGrossRevenue,
    platformFeeCollected: org.platformFeeCollected,
    netBalance: org.netBalance,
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
  const { verificationToken: _token, paystackReference: _ref, ...rest } = member;
  return rest;
}

/** Gate-scanner view: no token, no payment ref, no member email. */
function verifyMemberDTO(member: OrgMember) {
  const {
    verificationToken: _token,
    paystackReference: _ref,
    memberEmail: _email,
    ...rest
  } = member;
  return rest;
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
  if (error || count === null) return 0;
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
  const { data: members, error } = await db
    .from("org_members")
    .select("id, status, expires_at")
    .eq("org_id", orgId)
    .eq("status", "active");
  if (error || !members) return;

  const now = Date.now();
  let expiredCount = 0;
  for (const row of members) {
    if (row.expires_at && new Date(row.expires_at).getTime() < now) {
      const { error: updateError } = await db
        .from("org_members")
        .update({ status: "expired" })
        .eq("id", row.id);
      if (!updateError) expiredCount++;
    }
  }
  if (expiredCount > 0) await recountActiveMembers(orgId);
}

function issueCard(org: Organization, member: OrgMember) {
  return {
    profileId: "personal",
    cardType: "membership",
    title: `${org.name} Pass`,
    nameOnCard: member.memberName,
    idNumber:
      member.customFieldsData["member_id"] ||
      member.customFieldsData["Student ID"] ||
      member.id.slice(-6).toUpperCase(),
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
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// ─── Paystack client ──────────────────────────────────────────────────────────

function paystackConfigured(): boolean {
  return Boolean((process.env["PAYSTACK_SECRET_KEY"] || "").trim());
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
  return "https://nascard-api.onrender.com";
}

interface PaystackTx {
  status?: string;
  reference?: string;
  amount?: number;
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

// ─── Payment grants (shared by verify endpoints and the webhook) ─────────────

type GrantResult =
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; status: number; body: Record<string, unknown> };

function proSubscriptionDTO(row: any) {
  return {
    email: row.email,
    reference: row.reference,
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
        error: "This payment reference was already used and the subscription has expired.",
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

  // Renewal with a fresh reference extends from the current expiry.
  const { data: existing } = await db
    .from("pro_subscriptions")
    .select("*")
    .eq("email", email)
    .maybeSingle();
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
  const { error } = await db.from("pro_subscriptions").upsert(record);
  if (error) {
    return {
      ok: false,
      status: 500,
      body: { valid: false, isPro: false, error: "Payment verified but activation failed. Please contact support with your reference." },
    };
  }
  return {
    ok: true,
    status: 200,
    body: { valid: true, isPro: true, subscription: proSubscriptionDTO(record) },
  };
}

/**
 * Apply a paid org tier for an already-validated transaction. The
 * reference is recorded in the org-plan ledger (payout_history JSON,
 * filtered from DTOs) so replay can be detected until a payments table
 * with a unique reference index exists. Replay for the same org+tier is
 * idempotent; replay anywhere else is rejected. Note the schema has no
 * org-tier expiry column, so tier does not auto-expire yet — that needs
 * a migration (see residual risks).
 */
async function grantOrgTier(
  org: Organization,
  tier: "pro" | "enterprise",
  billingCycle: "monthly" | "yearly",
  reference: string,
  amountPesewas: number,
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
  const { error } = await db
    .from("organizations")
    .update({
      tier,
      member_limit: TIER_MEMBER_LIMITS[tier],
      billing_cycle: billingCycle,
      payout_history: [ledgerEntry, ...(org.payoutHistory ?? [])],
    })
    .eq("id", org.id);
  if (error) {
    return {
      ok: false,
      status: 500,
      body: { valid: false, error: "Payment verified but upgrade failed. Please contact support with your reference." },
    };
  }

  const fresh = (await fetchOrgById(org.id)) ?? {
    ...org,
    tier,
    memberLimit: TIER_MEMBER_LIMITS[tier],
    billingCycle,
  };
  return { ok: true, status: 200, body: { valid: true, organization: publicOrgDTO(fresh) } };
}

/**
 * Issue a paid membership for an already-validated transaction.
 * Idempotent for webhook+verify races on the same reference/org/email;
 * rejects cross-org/cross-product reference reuse and enforces the
 * member limit. Balance updates are targeted field updates on a fresh
 * row (still not atomic under concurrency — needs a DB function/ledger).
 */
async function processSuccessfulMemberPayment(
  org: Organization,
  reference: string,
  memberName: string,
  memberEmail: string,
  customFieldsData: Record<string, string>,
  photoUri: string | null,
  amountPesewas: number,
): Promise<
  | { ok: true; member: OrgMember; issuedCard: any; alreadyIssued: boolean }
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

  const activeCount = await countActiveMembers(org.id);
  if (activeCount >= org.memberLimit) {
    return {
      ok: false,
      status: 409,
      error: "This organization has reached its member limit. Please contact the organization about your payment.",
    };
  }

  const member: OrgMember = {
    id: randomId("mem"),
    orgId: org.id,
    memberName,
    memberEmail,
    customFieldsData,
    photoUri,
    cardId: randomId("card_org"),
    status: "active",
    verificationToken: generateVerificationToken(),
    joinedAt: new Date().toISOString(),
    expiresAt: calcExpiresAt(org.membershipFeeInterval),
    paystackReference: reference,
    paymentStatus: "paid",
  };

  const { error: insertError } = await db.from("org_members").insert(mapMemberToDB(member));
  if (insertError) {
    return { ok: false, status: 500, error: "Payment verified but pass issuance failed. Please contact support with your reference." };
  }

  const gross = amountPesewas / 100;
  const platformFee = Math.round(gross * 0.03 * 100) / 100;
  const fresh = (await fetchOrgById(org.id)) ?? org;
  const { error: orgUpdateError } = await db
    .from("organizations")
    .update({
      total_gross_revenue: (fresh.totalGrossRevenue ?? 0) + gross,
      platform_fee_collected: (fresh.platformFeeCollected ?? 0) + platformFee,
      net_balance: (fresh.netBalance ?? 0) + (gross - platformFee),
      active_member_count: activeCount + 1,
    })
    .eq("id", org.id);
  if (orgUpdateError) {
    // Member pass exists; balance bookkeeping needs manual reconciliation.
    console.error(`[ORG] Balance update failed after member payment for org ${org.id}`);
  }

  return {
    ok: true,
    member,
    issuedCard: { id: member.cardId, ...issueCard(org, member) },
    alreadyIssued: false,
  };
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

const createOrgRateLimit = createRateLimiter({ windowMs: 60 * 60_000, max: 20 });
const checkoutRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 30 });
const paymentVerifyRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 180 });
const joinRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 60 });
const tokenVerifyRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 300 });
const managerRateLimit = createRateLimiter({
  windowMs: 15 * 60_000,
  max: 60,
  message: "Too many manager requests. Please wait and try again.",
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

    const categories = new Set(["gym", "school", "club", "corporate", "community"]);
    const category = categories.has(String(body["category"]))
      ? (body["category"] as Organization["category"])
      : "gym";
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
      membershipFeeRaw > 100_000 ||
      (membershipFeeRaw > 0 && !isPositiveIntPesewas(pesewasFromGhs(membershipFeeRaw)))
    ) {
      res.status(400).json({ error: "Membership fee must be a valid amount in GHS." });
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
      if (!/^\d{4,8}$/.test(suppliedPin) || isWeakPin(suppliedPin)) {
        res.status(400).json({
          error: "Manager PIN must be 4-8 digits and not a default/weak PIN like 1234.",
        });
        return;
      }
      managerPin = suppliedPin;
    } else {
      managerPin = generateManagerPin();
      generatedPin = managerPin;
    }

    const normName = name.toLowerCase();
    const { data: existingOrgs } = await db.from("organizations").select("id, name");
    const existing = (existingOrgs ?? []).find(
      (o: any) => String(o.name).trim().toLowerCase() === normName,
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
      createdAt: new Date().toISOString(),
      totalGrossRevenue: 0,
      platformFeeCollected: 0,
      netBalance: 0,
      totalWithdrawn: 0,
      payoutHistory: [],
    };

    const { error } = await db.from("organizations").insert(mapOrgToDB(newOrg));
    if (error) throw error;

    // Creator response: public DTO + the manager email they just supplied.
    // A server-generated PIN is returned exactly once, here, so the
    // creating app can store it; a client-supplied PIN is never echoed.
    res.status(201).json({
      organization: {
        ...publicOrgDTO(newOrg),
        managerEmail,
        ...(generatedPin ? { managerPin: generatedPin } : {}),
      },
    });
  } catch (error) {
    console.error("[ORG] Create organization failed");
    res.status(500).json({ error: "Failed to create organization" });
  }
});

// List organizations (public DTOs only — no PINs, emails, bank, balances).
router.get("/organizations", async (_req: Request, res: Response) => {
  const { data, error } = await db
    .from("organizations")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) {
    res.status(500).json({ error: "Failed to fetch organizations" });
    return;
  }
  res.json({ organizations: (data ?? []).map((row: any) => publicOrgDTO(mapOrgFromDB(row))) });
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
  res.json({ organization: publicOrgDTO(org) });
});

// Web invite landing page. All org/user values are escaped; colors are
// validated hex before being interpolated into CSS.
router.get("/join/:id", async (req: Request, res: Response) => {
  const query = cappedString(req.params["id"], 128);
  const org = query ? await fetchOrgByIdOrInvite(query) : null;

  const orgName = escapeHtml(org ? org.name : "Organization Digital Pass");
  const orgCategory = escapeHtml(org ? org.category.toUpperCase() : "OFFICIAL PASS");
  const primaryColor =
    org && isHexColor(org.primaryColor) ? org.primaryColor : "#3B82F6";
  const inviteCode = escapeHtml(org?.inviteCode || query);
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
    <p>You have been invited to claim your official digital membership ID pass inside your nascard Wallet.</p>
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

    const reference = `nascard_pro_${crypto.randomBytes(12).toString("hex")}`;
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
  const reference = cappedString(req.query["reference"] || req.query["trxref"], 200);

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

    // Client-sent amount is ignored; catalog price only.
    const amountPesewas = ORG_PRICE_PESEWAS[tier][billingCycle];
    // Tier/cycle in the reference (not secret) keeps the installed app's
    // reference-based plan detection working; granting still binds to
    // the Paystack metadata, never to the reference string.
    const reference = `org_tier_${tier}_${billingCycle}_${crypto.randomBytes(12).toString("hex")}`;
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

      // No reference = status/restore check only. Expiry is enforced.
      if (!reference) {
        const { data: record } = await db
          .from("pro_subscriptions")
          .select("*")
          .eq("email", email)
          .maybeSingle();
        if (record && isProRecordActive(record)) {
          res.json({ valid: true, isPro: true, subscription: proSubscriptionDTO(record) });
          return;
        }
        if (record && record.status === "active") {
          await db.from("pro_subscriptions").update({ status: "expired" }).eq("email", email);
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
      const expectedAmount = PRO_PRICE_PESEWAS[billingCycle];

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
  const { data: record } = await db
    .from("pro_subscriptions")
    .select("*")
    .eq("email", email)
    .maybeSingle();

  if (record && isProRecordActive(record)) {
    res.json({ isPro: true, subscription: proSubscriptionDTO(record) });
    return;
  }
  if (record && record.status === "active") {
    await db.from("pro_subscriptions").update({ status: "expired" }).eq("email", email);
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
      if ((await countActiveMembers(org.id)) >= org.memberLimit) {
        res.status(409).json({ error: "This organization has reached its member limit." });
        return;
      }

      const body = isRecord(req.body) ? req.body : {};
      const email = normalizeEmail(body["email"]);
      const memberName = cappedString(body["memberName"], 120) || email;
      if (!isValidEmail(email)) {
        res.status(400).json({ error: "A valid member email is required for payment." });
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
          custom_fields_data: sanitizeCustomFieldsData(body["customFieldsData"]),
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

    const { error } = await db
      .from("organizations")
      .update({ tier: "starter", member_limit: TIER_MEMBER_LIMITS.starter })
      .eq("id", org.id);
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
      const expectedAmount = ORG_PRICE_PESEWAS[tier][billingCycle];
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

      const grant = await grantOrgTier(org, tier, billingCycle, reference, expectedAmount);
      res.status(grant.status).json(grant.body);
    } catch {
      res.status(500).json({ valid: false, error: "Internal server error during org upgrade." });
    }
  },
);

// ─── Paystack webhook (required HMAC signature over the raw body) ─────────────
router.post("/paystack/webhook", async (req: Request, res: Response) => {
  const secretKey = (process.env["PAYSTACK_SECRET_KEY"] || "").trim();
  if (!secretKey) {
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
    if (event["event"] !== "charge.success") {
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

    // Route strictly by the metadata type set at initialize time, with
    // the same amount/currency/email binding as the verify endpoints.
    // Binding mismatches are acknowledged (200) without granting, so
    // Paystack does not retry a permanently-invalid event forever.
    if (metadata["type"] === "member_payment") {
      const orgId = cappedString(metadata["org_id"], 128);
      const memberEmail = normalizeEmail(metadata["member_email"]);
      const org = orgId ? await fetchOrgById(orgId) : null;
      if (org && isValidEmail(memberEmail)) {
        const expectedAmount = pesewasFromGhs(org.membershipFee);
        const bindingError = validatePaystackTx(tx, {
          reference,
          amountPesewas: expectedAmount,
          email: memberEmail,
        });
        if (!bindingError) {
          await processSuccessfulMemberPayment(
            org,
            reference,
            cappedString(metadata["member_name"], 120) || memberEmail,
            memberEmail,
            sanitizeCustomFieldsData(metadata["custom_fields_data"]),
            null,
            expectedAmount,
          );
        } else {
          console.warn("[WEBHOOK] Member payment binding mismatch; not granted.");
        }
      }
    } else if (metadata["type"] === "pro_subscription") {
      const email = normalizeEmail(metadata["user_email"]);
      const billingCycle: "monthly" | "annual" =
        metadata["billing_cycle"] === "annual" ? "annual" : "monthly";
      const expectedAmount = PRO_PRICE_PESEWAS[billingCycle];
      if (
        isValidEmail(email) &&
        !validatePaystackTx(tx, { reference, amountPesewas: expectedAmount, email })
      ) {
        await grantProSubscription(email, reference, billingCycle, expectedAmount);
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
      if (org && (tier === "pro" || tier === "enterprise") && isValidEmail(email)) {
        const expectedAmount = ORG_PRICE_PESEWAS[tier][billingCycle];
        if (!validatePaystackTx(tx, { reference, amountPesewas: expectedAmount, email })) {
          await grantOrgTier(org, tier, billingCycle, reference, expectedAmount);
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
      const expectedAmount = pesewasFromGhs(org.membershipFee);
      if (!isPositiveIntPesewas(expectedAmount)) {
        res.status(400).json({ error: "Organization membership fee is invalid." });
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
        sanitizePhotoUri(body["photoUri"]),
        expectedAmount,
      );
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      const freshOrg = (await fetchOrgById(org.id)) ?? org;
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
    const memberName = cappedString(body["memberName"], 120);
    const memberEmail = normalizeEmail(body["memberEmail"]);
    if (!memberName) {
      res.status(400).json({ error: "Member name is required." });
      return;
    }
    if (memberEmail && !isValidEmail(memberEmail)) {
      res.status(400).json({ error: "Member email is invalid." });
      return;
    }

    const { data: existingRows } = await db
      .from("org_members")
      .select("*")
      .eq("org_id", orgId)
      .eq("status", "active");
    const existingMembers = (existingRows ?? []).map(mapMemberFromDB);

    const emailMatch = memberEmail
      ? existingMembers.find((m) => normalizeEmail(m.memberEmail) === memberEmail)
      : undefined;
    if (emailMatch) {
      res.status(200).json({
        member: emailMatch,
        issuedCard: { id: emailMatch.cardId, ...issueCard(org, emailMatch) },
        organization: publicOrgDTO(org),
        alreadyMember: true,
      });
      return;
    }

    const nameMatch = existingMembers.find(
      (m) => m.memberName.trim().toLowerCase() === memberName.toLowerCase(),
    );
    if (nameMatch) {
      res.status(409).json({
        error:
          "A member with this name already exists in this organization. If that is you, join with the email address you originally used, or contact the organization.",
        code: "DUPLICATE_MEMBER",
      });
      return;
    }

    if (existingMembers.length >= org.memberLimit) {
      res.status(409).json({
        error: "This organization has reached its member limit.",
        code: "MEMBER_LIMIT_REACHED",
      });
      return;
    }

    const member: OrgMember = {
      id: randomId("mem"),
      orgId: org.id,
      memberName,
      memberEmail: memberEmail || undefined,
      customFieldsData: sanitizeCustomFieldsData(body["customFieldsData"]),
      photoUri: sanitizePhotoUri(body["photoUri"]),
      cardId: randomId("card_org"),
      status: "active",
      verificationToken: generateVerificationToken(),
      joinedAt: new Date().toISOString(),
      expiresAt: calcExpiresAt(org.membershipFeeInterval),
      paymentStatus: "free",
    };

    const { error: insertError } = await db.from("org_members").insert(mapMemberToDB(member));
    if (insertError) throw insertError;
    await recountActiveMembers(org.id);

    const freshOrg = (await fetchOrgById(org.id)) ?? org;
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

    const { data: membersData, error } = await db
      .from("org_members")
      .select("*")
      .eq("org_id", org.id);
    if (error) {
      res.status(500).json({ error: "Failed to fetch members" });
      return;
    }
    const members = (membersData ?? []).map(mapMemberFromDB);
    const freshOrg = (await fetchOrgById(org.id)) ?? org;

    res.json({
      organization: managerOrgDTO(freshOrg),
      // Roster never includes verification tokens or payment references,
      // even for the manager: a leaked roster must not mint valid passes.
      members: members.map(rosterMemberDTO),
      stats: {
        total: members.length,
        active: members.filter((m) => m.status === "active").length,
        expired: members.filter((m) => m.status === "expired").length,
        revoked: members.filter((m) => m.status === "revoked").length,
      },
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
  requireDangerousRoutesEnabled,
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

      const activeCount = await countActiveMembers(org.id);
      if (activeCount + incoming.length > org.memberLimit) {
        res.status(409).json({
          error: `Import would exceed this organization's member limit (${org.memberLimit}).`,
          code: "MEMBER_LIMIT_REACHED",
        });
        return;
      }

      const records: OrgMember[] = [];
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
        if (memberEmail && !isValidEmail(memberEmail)) {
          res.status(400).json({ error: `Invalid member email for "${memberName}".` });
          return;
        }
        records.push({
          id: randomId("mem"),
          orgId: org.id,
          memberName,
          memberEmail: memberEmail || undefined,
          customFieldsData: sanitizeCustomFieldsData(raw["customFieldsData"]),
          photoUri: sanitizePhotoUri(raw["photoUri"]),
          cardId: randomId("card_org"),
          status: "active",
          verificationToken: generateVerificationToken(),
          joinedAt: new Date().toISOString(),
          expiresAt: calcExpiresAt(org.membershipFeeInterval),
          paymentStatus: "free",
        });
      }

      const { error: insertError } = await db
        .from("org_members")
        .insert(records.map(mapMemberToDB));
      if (insertError) throw insertError;
      await recountActiveMembers(org.id);

      const freshOrg = (await fetchOrgById(org.id)) ?? org;
      res.json({
        success: true,
        importedCount: records.length,
        organization: managerOrgDTO(freshOrg),
      });
    } catch {
      res.status(500).json({ error: "Failed to process bulk import." });
    }
  },
);

// ─── Verify scanned QR token (exact match only) ───────────────────────────────
// The full verification token must match exactly. No partial/ilike match,
// no name fallback, and no discarding of a ":suffix" — a rolling-code
// suffix is not accepted until signed rolling tokens actually exist, so
// `token:anything` is simply an unknown token.
router.post(
  "/organizations/:id/verify",
  tokenVerifyRateLimit,
  async (req: Request, res: Response) => {
    try {
      const orgId = cappedString(req.params["id"], 128);
      const body = isRecord(req.body) ? req.body : {};
      const token = typeof body["token"] === "string" ? body["token"].trim() : "";
      if (!token || token.length > 256) {
        res.status(400).json({ error: "Verification token required." });
        return;
      }

      let query = db.from("org_members").select("*").eq("verification_token", token);
      if (orgId && orgId !== "global") {
        query = query.eq("org_id", orgId);
        await autoExpireMembers(orgId);
      }
      const { data: memberRow, error } = await query.maybeSingle();
      if (error || !memberRow) {
        res.json({ valid: false, reason: "UNKNOWN_TOKEN", message: "No record found." });
        return;
      }

      const member = mapMemberFromDB(memberRow);
      const org = await fetchOrgById(member.orgId);
      if (!org) {
        res.json({ valid: false, reason: "UNKNOWN_TOKEN", message: "No record found." });
        return;
      }

      if (member.status !== "active") {
        res.json({
          valid: false,
          reason: member.status.toUpperCase(),
          message: member.status === "expired" ? "Expired." : "Revoked.",
          member: verifyMemberDTO(member),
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
          member: verifyMemberDTO({ ...member, status: "expired" }),
          organization: publicOrgDTO(org),
        });
        return;
      }

      res.json({
        valid: true,
        member: verifyMemberDTO(member),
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
  requireDangerousRoutesEnabled,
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
      .update({ status: "revoked" })
      .eq("id", memberId)
      .eq("org_id", org.id);
    if (error) {
      res.status(500).json({ error: "Failed to revoke member." });
      return;
    }
    await recountActiveMembers(org.id);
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
  requireDangerousRoutesEnabled,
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

      const bankCode = cappedString(body["bankCode"], 30).toUpperCase();
      const bankName = cappedString(body["bankName"], 80);
      const accountNumber = cappedString(body["accountNumber"], 40).replace(/\s/g, "");
      const accountName = cappedString(body["accountName"], 120) || org.managerName;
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
        res.status(502).json({
          error: "Payout recipient could not be created. No funds were moved.",
        });
        return;
      }

      const reference = `WD-${crypto.randomBytes(8).toString("hex")}`;
      const transferRes = await paystackRequest("POST", "/transfer", {
        source: "balance",
        amount: amountPesewas,
        recipient: recipientCode,
        reason: `Payout for ${org.name}`,
        reference,
      });
      const transferCode = transferRes?.data?.transfer_code;
      if (!transferRes?.status || !transferCode) {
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
      };
      const { error: updateError } = await db
        .from("organizations")
        .update({
          net_balance: Math.round((currentNetBalance - amountGhs) * 100) / 100,
          total_withdrawn: Math.round(((org.totalWithdrawn ?? 0) + amountGhs) * 100) / 100,
          payout_bank_details: { bankCode, bankName, accountNumber, accountName },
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

export default router;
