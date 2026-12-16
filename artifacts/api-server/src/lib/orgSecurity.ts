import crypto from "crypto";

/** Pure org-security helpers (unit-tested in orgSecurity.test.mjs). */

export function normalizeOrgName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export const TIER_RANK: Record<string, number> = {
  starter: 0,
  pro: 1,
  enterprise: 2,
};

function constantTimeEqual(a: string, b: string): boolean {
  const aHash = crypto.createHash("sha256").update(a, "utf8").digest();
  const bHash = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

export interface InviteOrg {
  inviteCode: string;
  inviteExpiresAt?: string | null;
}

/** Invite secret check: exact code (case-insensitive), unexpired. Legacy
 * orgs with no expiry must rotate their invite before members can join. */
export function inviteAcceptable(org: InviteOrg, presented: unknown): boolean {
  const code = typeof presented === "string" ? presented.trim().slice(0, 128) : "";
  if (!code || !org.inviteCode) return false;
  if (!constantTimeEqual(code.toUpperCase(), org.inviteCode.toUpperCase())) return false;
  if (!org.inviteExpiresAt) return false;
  return new Date(org.inviteExpiresAt).getTime() > Date.now();
}

export interface MemberFormOrg {
  customFields?: Array<{
    id: string;
    label: string;
    required: boolean;
    key?: string;
  }>;
  requirePhoto?: boolean;
  idGenerationMode?: string;
}

/** Server-side join-form validation: required fields, photo, ID mode. */
export function validateMemberForm(
  org: MemberFormOrg,
  customFieldsData: Record<string, string>,
  photoUri: string | null,
): string | null {
  for (const field of org.customFields ?? []) {
    if (!field.required) continue;
    const keys = [field.key, field.id, field.label].filter(Boolean) as string[];
    if (!keys.some((k) => (customFieldsData[k] ?? "").trim())) {
      return `Please enter your ${field.label}.`;
    }
  }
  if (org.requirePhoto && !photoUri) return "A passport photo is required for this pass.";
  if (org.idGenerationMode === "member_provided") {
    const idFields = (org.customFields ?? []).filter((f) =>
      /id/i.test(`${f.key ?? ""} ${f.label}`),
    );
    if (
      idFields.length > 0 &&
      !idFields.some((f) =>
        [f.key, f.id, f.label, "member_id", "Student ID"].some(
          (k) => k && (customFieldsData[k] ?? "").trim(),
        ),
      )
    ) {
      return "Please enter your ID number.";
    }
  }
  return null;
}

// ─── Production org helpers (2026-12-16 deep audit) ─────────────────────────
export type VerificationStatus = "unverified"|"pending"|"verified"|"rejected"|"suspended";
export function canCollectOrgFees(status: string|undefined|null, allowUnverified: boolean): boolean {
  return status === "verified" || allowUnverified;
}
export interface ConsentInput { consentAccepted?: unknown; isMinor?: unknown; guardianName?: unknown; guardianContact?: unknown; guardianConsent?: unknown; }
export function validateConsent(body: ConsentInput, category?: string): string|null {
  if (body.consentAccepted !== true) return "Please accept the privacy notice and terms to join.";
  if (typeof body.isMinor !== "boolean") return "Please declare whether the member is under 18.";
  if (body.isMinor) {
    if (typeof body.guardianName !== "string" || body.guardianName.trim().length < 2) return "A parent/guardian name is required for members under 18.";
    if (typeof body.guardianContact !== "string" || body.guardianContact.trim().length < 7) return "A parent/guardian phone or email is required for members under 18.";
    if (body.guardianConsent !== true) return "Parent/guardian consent is required for members under 18.";
  }
  void category; return null;
}
const SENSITIVE_FIELD = /ghana\s*card|national\s*id|passport|date\s*of\s*birth|\bdob\b|health|blood|password|\bpin\b|nin|ssnit/i;
export function isSensitiveField(label: string, key?: string): boolean { return SENSITIVE_FIELD.test(`${key??""} ${label}`); }
/** Whitelist + normalize submitted data to the org schema; unknown keys dropped. */
export function cleanMemberFormData(org: MemberFormOrg & {customFields?: Array<{id:string;label:string;required:boolean;key?:string;type?:string}>}, data: Record<string,string>): Record<string,string> {
  const out: Record<string,string> = {};
  for (const f of org.customFields ?? []) {
    const keys=[f.key,f.id,f.label,"member_id","Student ID"].filter(Boolean) as string[];
    const hit=keys.find(k=>(data[k]??"").trim());
    if (hit) out[f.key||f.id]=data[hit].trim().slice(0,500);
  }
  return out;
}
export function validateFieldTypes(org: MemberFormOrg & {customFields?: Array<{id:string;label:string;required:boolean;key?:string;type?:string}>}, data: Record<string,string>): string|null {
  for (const f of org.customFields ?? []) {
    const v=(data[f.key||f.id]??"").trim(); if(!v) continue;
    if (f.type==="number" && !/^-?\d+(\.\d+)?$/.test(v)) return `${f.label} must be a number.`;
    if (f.type==="email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return `${f.label} must be a valid email.`;
    if (f.type==="phone" && !/^\+?[\d\s()-]{7,20}$/.test(v)) return `${f.label} must be a valid phone number.`;
    if (f.type==="date" && (Number.isNaN(Date.parse(v)) || !/^\d{4}-\d{2}-\d{2}/.test(v))) return `${f.label} must be a date (YYYY-MM-DD).`;
    if (/ghana\s*card/i.test(f.label) && !/^GHA-\d{9}-\d$/i.test(v)) return `${f.label} must look like GHA-123456789-0.`;
  }
  return null;
}
export function memberIdFromForm(org: MemberFormOrg, data: Record<string,string>): string|null {
  for (const f of org.customFields ?? []) {
    if (/id/i.test(`${f.key??""} ${f.label}`)) { const v=(data[f.key||f.id]??"").trim(); if(v) return v; }
  }
  return (data["member_id"]||data["Student ID"]||"").trim()||null;
}
/** Gate DTO fields: non-sensitive only, max 4 — never national ID/DOB/health. */
export function gateCustomFields(org: MemberFormOrg, data: Record<string,string>): Record<string,string> {
  const out: Record<string,string>={};
  for (const f of org.customFields ?? []) {
    if (Object.keys(out).length>=4) break;
    if (isSensitiveField(f.label,f.key)) continue;
    const v=(data[f.key||f.id]??data[f.label]??"").trim(); if(v) out[f.label]=v;
  }
  return out;
}
/** Payout available after refund/chargeback reserve (default 10%). */
export function payoutAvailableGhs(balance: number, reservePct = 10): number {
  if (!Number.isFinite(balance)||balance<=0) return 0;
  return Math.floor(balance*(1-Math.min(90,Math.max(0,reservePct))/100)*100)/100;
}
export function hashClaimCode(code: string): string { return crypto.createHash("sha256").update(code.trim().toUpperCase(),"utf8").digest("hex"); }
