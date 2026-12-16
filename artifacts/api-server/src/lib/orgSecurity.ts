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
