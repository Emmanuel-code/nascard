import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Card, CustomFieldSchema, Organization, OrgMember } from '@/types/card';
import {
  cacheGateSnapshot,
  clearStaffCode,
  getCachedGateSnapshot,
  getStaffCode,
  saveStaffCode,
  verifySignedQrOffline,
  type GateSnapshot,
  type GateVerifyResult,
} from '@/lib/orgGate';
import { useCards } from './CardContext';
import { useAuth } from './AuthContext';

// Re-export so consumers importing from OrgContext continue to work
export type { CustomFieldSchema } from '@/types/card';

export const THEME_PRESETS = [
  { name: 'Ivy League Gold', primary: '#1E3A8A', secondary: '#1E293B', accent: '#F59E0B' },
  { name: 'Cyber Titanium', primary: '#0F172A', secondary: '#1E293B', accent: '#06B6D4' },
  { name: 'Corporate Onyx', primary: '#111827', secondary: '#1F2937', accent: '#8B5CF6' },
  { name: 'VIP Velvet Gold', primary: '#18181B', secondary: '#27272A', accent: '#EAB308' },
  { name: 'Emerald Shield', primary: '#064E3B', secondary: '#047857', accent: '#10B981' },
];

// Unified storage key. Older builds wrote managed orgs under '@cardo:managed_orgs'
// while the payment screen wrote upgrades under '@nascard:managed_orgs', so paid
// tier upgrades vanished. We now read BOTH keys, merge, write the unified key,
// and remove the legacy one (read-old-write-new migration).
const MANAGED_ORGS_KEY = '@nascard:managed_orgs';
const MANAGED_ORGS_KEY_LEGACY = '@cardo:managed_orgs';

// Production API is the default on every platform. EXPO_PUBLIC_DOMAIN may
// override it for local development; it must never silently fall back to
// localhost in a shipped build (that made every org call fail offline).
const RAW_API_BASE = (process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com').replace(/\/+$/, '');
const API_BASE_URL = RAW_API_BASE.endsWith('/api') ? RAW_API_BASE : `${RAW_API_BASE}/api`;

// The API host cold-starts (~50s). Give requests room, then fail honestly
// instead of spinning forever or pretending the action worked offline.
const REQUEST_TIMEOUT_MS = 60000;

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(
        'The nascard server took too long to respond (it can take up to a minute to wake up). Nothing was saved — please try again.',
      );
    }
    throw new Error(
      'Could not reach the nascard server. Check your connection and try again — nothing was saved.',
    );
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonSafe(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── Pending payment recovery ────────────────────────────────────────────────
// Persisted BEFORE the Paystack checkout opens. If the app is killed, the
// WebView dies, or verification never runs, the join/payment screens can
// offer recovery with this reference instead of the member paying twice.
export const PENDING_PAYMENT_KEY = '@nascard:pending_payment';

export interface PendingPayment {
  reference: string;
  // Member payments: the organization id. Org-plan upgrades: the org id
  // (without the org_plan_ route prefix). Pro: 'pro_pass'.
  orgId: string;
  email: string;
  kind: 'member' | 'org_plan' | 'pro';
  memberName?: string;
  inviteCode?: string;
  amount?: number;
  createdAt: string;
}

export async function savePendingPayment(pending: PendingPayment): Promise<void> {
  try {
    await AsyncStorage.setItem(PENDING_PAYMENT_KEY, JSON.stringify(pending));
  } catch (err) {
    console.warn('Could not persist pending payment reference:', err);
  }
}

export async function getPendingPayment(): Promise<PendingPayment | null> {
  try {
    const raw = await AsyncStorage.getItem(PENDING_PAYMENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.reference || !parsed?.orgId) return null;
    return parsed as PendingPayment;
  } catch {
    return null;
  }
}

export async function clearPendingPayment(reference?: string): Promise<void> {
  try {
    if (reference) {
      const current = await getPendingPayment();
      if (current && current.reference !== reference) return;
    }
    await AsyncStorage.removeItem(PENDING_PAYMENT_KEY);
  } catch {}
}

// Invite expiry arrives on manager/invite DTOs as inviteExpiresAt; the
// shared Organization type does not declare it yet, so read it defensively.
export function inviteExpiresAtOf(org: Organization | null | undefined): string | null {
  const value = (org as any)?.inviteExpiresAt;
  return typeof value === 'string' && value ? value : null;
}

export function formatInviteExpiry(org: Organization | null | undefined): string | null {
  const raw = inviteExpiresAtOf(org);
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  const label = date.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  return date.getTime() <= Date.now()
    ? `Invite expired on ${label} — ask the organization for a new invite code.`
    : `Invite expires on ${label}.`;
}

// Cap for a base64 photo sent to the server (~300KB of image data).
const MAX_PHOTO_BASE64_CHARS = 400_000;

/**
 * A photo picked on this device is a file:// (or content://) URI that means
 * nothing to the server or the manager's device. Downscale it and send a
 * size-capped base64 data URI instead. If conversion is unavailable or the
 * result is still too large, send the original URI — present at least, so
 * the member's own pass can still show their photo.
 */
export async function preparePhotoForServer(
  photoUri?: string | null,
): Promise<string | null> {
  if (!photoUri) return null;
  if (!/^(file:|content:|ph:|assets-library:)/.test(photoUri)) return photoUri;
  try {
    const { manipulateAsync, SaveFormat } = await import('expo-image-manipulator');
    const result = await manipulateAsync(photoUri, [{ resize: { width: 512 } }], {
      compress: 0.6,
      format: SaveFormat.JPEG,
      base64: true,
    });
    if (result.base64 && result.base64.length <= MAX_PHOTO_BASE64_CHARS) {
      return `data:image/jpeg;base64,${result.base64}`;
    }
    console.warn('Member photo too large to send to server; sending local URI instead.');
  } catch (err) {
    console.warn('Could not convert member photo for server; sending local URI:', err);
  }
  return photoUri;
}

/**
 * Merge a server org DTO over the copy this device manages.
 * The server is the authority for tier/memberLimit (no local ratchet: a
 * downgrade or expiry on the server must show here), while manager-only
 * fields the public DTO omits (invite code, bank/payout details, manager
 * identity, locally stored PIN) are preserved from the local copy when
 * the server does not send them.
 */
export function mergeServerOrg(local: Organization | undefined, server: Organization): Organization {
  if (!local) return server;
  return {
    ...local,
    ...server,
    tier: server.tier ?? local.tier,
    memberLimit: server.memberLimit ?? local.memberLimit,
    inviteCode: server.inviteCode || local.inviteCode,
    inviteExpiresAt: inviteExpiresAtOf(server) ?? inviteExpiresAtOf(local),
    managerPin: local.managerPin || server.managerPin,
    managerEmail: server.managerEmail || local.managerEmail,
    managerName: server.managerName || local.managerName,
    payoutBankDetails: server.payoutBankDetails || local.payoutBankDetails,
    payoutHistory: server.payoutHistory || local.payoutHistory,
    coAdmins: server.coAdmins || local.coAdmins,
    verificationStatus: server.verificationStatus ?? local.verificationStatus,
    joinApprovalRequired: server.joinApprovalRequired ?? local.joinApprovalRequired,
  } as Organization;
}

function notAvailable(feature: string): Error {
  return new Error(
    `${feature} is not available yet. It needs a server update before it can be done safely, so nothing was changed.`,
  );
}

/** Consent + minor declaration captured on the join screen. */
export interface JoinConsent {
  consentAccepted: boolean;
  isMinor: boolean;
  guardianName?: string;
  guardianContact?: string;
  guardianConsent?: boolean;
}

/**
 * Join/payment outcome. When the org requires manager approval the
 * server creates a pending application and issues NO pass yet —
 * `pending: true` with `card: null`. Callers must not navigate to a
 * card or announce a pass in that case.
 */
export type JoinResult =
  | { pending: false; card: Card; member: OrgMember; organization: Organization }
  | { pending: true; card: null; member: OrgMember | null; organization: Organization; message?: string };

function assertJoinConsent(consent: JoinConsent | undefined): JoinConsent {
  if (!consent?.consentAccepted) {
    throw new Error(
      'Please read the privacy notice and tick the consent box before joining. No pass was issued and no charge was made.',
    );
  }
  if (consent.isMinor) {
    if (!consent.guardianName?.trim() || !consent.guardianContact?.trim()) {
      throw new Error(
        'For a member under 18, a parent/guardian name and contact are required. No pass was issued and no charge was made.',
      );
    }
    if (!consent.guardianConsent) {
      throw new Error(
        'A parent/guardian must consent for a member under 18 to join. No pass was issued and no charge was made.',
      );
    }
  }
  return {
    consentAccepted: true,
    isMinor: Boolean(consent.isMinor),
    guardianName: consent.isMinor ? consent.guardianName?.trim() : undefined,
    guardianContact: consent.isMinor ? consent.guardianContact?.trim() : undefined,
    guardianConsent: consent.isMinor ? true : undefined,
  };
}

function isPendingJoinResponse(json: any): boolean {
  return Boolean(
    json &&
      !json.issuedCard &&
      (json.pending === true ||
        json.status === 'pending' ||
        json.member?.status === 'pending' ||
        json.application?.status === 'pending'),
  );
}

interface OrgContextValue {
  managedOrgs: Organization[];
  isLoading: boolean;
  createOrg: (data: Partial<Organization>) => Promise<Organization>;
  getOrgDetails: (idOrInvite: string) => Promise<Organization | null>;
  joinOrg: (
    orgId: string,
    memberData: {
      memberName: string;
      memberEmail: string;
      inviteCode: string;
      customFieldsData: Record<string, string>;
      photoUri?: string | null;
    } & JoinConsent,
  ) => Promise<JoinResult>;
  /** Throws on server/network failure — never returns a stale cache as live. */
  getOrgMembers: (orgId: string) => Promise<OrgMember[]>;
  /**
   * Returns the members the SERVER created/kept (it dedupes). For a paid
   * org the caller must first confirm these are complimentary passes
   * (confirmComp) — the server rejects the import without it.
   */
  bulkAddOrgMembers: (
    orgId: string,
    newMembers: OrgMember[],
    options?: { confirmComp?: boolean },
  ) => Promise<OrgMember[]>;
  /** Rotate the invite code (manager auth). Old code/links stop working. */
  rotateInviteCode: (orgId: string) => Promise<Organization>;
  verifyMemberQR: (
    token: string,
    orgId?: string,
    options?: { staffCode?: string | null; offline?: boolean },
  ) => Promise<GateVerifyResult>;
  revokeMember: (orgId: string, memberId: string) => Promise<void>;
  /** Manager approves a pending join application; pass issues server-side. */
  approveMember: (orgId: string, memberId: string) => Promise<OrgMember | null>;
  /** Manager rejects a pending join application. */
  rejectMember: (orgId: string, memberId: string) => Promise<OrgMember | null>;
  /**
   * Create a gate staff/scanner code. The plaintext code is returned by
   * the server exactly once — show it once, never persist it here.
   */
  createStaffCode: (
    orgId: string,
    payload: { role: 'scanner'; label: string },
  ) => Promise<{ code: string; label?: string; role?: string }>;
  /** Ask nascard to verify this organization (manager auth). */
  requestOrgVerification: (orgId: string) => Promise<Organization | null>;
  /** Update org settings, e.g. the join-approval toggle (manager auth). */
  updateOrgSettings: (
    orgId: string,
    settings: { joinApprovalRequired: boolean },
  ) => Promise<Organization | null>;
  /** Staff code stored on this gate device for an org (or null). */
  getStaffCode: (orgId: string) => Promise<string | null>;
  saveStaffCode: (orgId: string, code: string) => Promise<void>;
  clearStaffCode: (orgId: string) => Promise<void>;
  /**
   * Download + cache the offline gate snapshot (manager auth and/or
   * staff code). Throws honestly when the server refuses — a stale
   * cache is never presented as a fresh download.
   */
  downloadGateSnapshot: (orgId: string, staffCode?: string | null) => Promise<GateSnapshot>;
  getCachedGateSnapshot: (orgId: string) => Promise<GateSnapshot | null>;
  bulkExpireOrgMembers: (orgId: string) => Promise<number>;
  bulkRevokeOrgMembers: (orgId: string) => Promise<number>;
  deleteOrg: (orgId: string) => Promise<void>;
  resetManagerPin: (orgId: string, newPin: string) => Promise<void>;
  refreshManagedOrgs: () => Promise<void>;
  initializePayment: (
    orgId: string,
    email: string,
    amount: number,
    memberName?: string,
    options?: {
      inviteCode: string;
      customFieldsData?: Record<string, string>;
      photoUri?: string | null;
    } & JoinConsent,
  ) => Promise<{ authorization_url: string; reference: string; access_code: string }>;
  verifyPaymentAndJoin: (
    orgId: string,
    reference: string,
    memberData: { memberName: string; memberEmail?: string; inviteCode?: string; customFieldsData: Record<string, string>; photoUri?: string | null },
  ) => Promise<JoinResult>;
  /**
   * Recover a pass for a member payment that was charged but never
   * verified on this device (app killed, WebView died). Asks the server
   * to re-check the reference and issue/return the pass. Throws with the
   * server's reason when the payment cannot be confirmed — the member
   * must not pay again without checking.
   */
  recoverPass: (
    orgId: string,
    reference: string,
    email: string,
  ) => Promise<JoinResult>;
  requestWithdrawal: (
    orgId: string,
    payload: { amount: number; bankCode?: string; bankName: string; accountNumber: string; accountName?: string; managerPin?: string },
  ) => Promise<Organization>;
  loadLocalManagedOrgs: () => Promise<void>;
}

const OrgContext = createContext<OrgContextValue>({} as OrgContextValue);

export function OrgProvider({ children }: { children: React.ReactNode }) {
  const [managedOrgs, setManagedOrgs] = useState<Organization[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const { addCard } = useCards();
  // Optional: OrgProvider may render outside AuthProvider in some trees, in
  // which case useAuth returns the empty default and there is no token.
  const auth = useAuth();
  const accessToken = auth?.accessToken ?? null;
  const authEmail = auth?.user?.email?.trim().toLowerCase() || null;

  // Manager authorization, staged dual-accept: send the Supabase session
  // token as Authorization: Bearer when signed in, ALONGSIDE the manager PIN
  // known on this device (set at creation). The server can accept either
  // during the transition, then drop the PIN once every manager is signed
  // in and PINs have been reset (old PINs were publicly readable).
  const managerHeaders = useCallback(
    (orgId: string, extraPin?: string): Record<string, string> => {
      const pin = extraPin || managedOrgs.find((o) => o.id === orgId)?.managerPin;
      return {
        ...(pin ? { 'x-manager-pin': pin } : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      };
    },
    [managedOrgs, accessToken],
  );

  const authHeaders = useCallback((): Record<string, string> => {
    return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
  }, [accessToken]);

  const loadLocalManagedOrgs = useCallback(async () => {
    try {
      // Migration: merge legacy '@cardo:' and unified '@nascard:' copies.
      // The unified copy wins field-by-field (the payment screen wrote paid
      // upgrades there). No tier ratchet: the server refresh below is the
      // authority for tier, including downgrades.
      const [rawNew, rawLegacy] = await Promise.all([
        AsyncStorage.getItem(MANAGED_ORGS_KEY),
        AsyncStorage.getItem(MANAGED_ORGS_KEY_LEGACY),
      ]);
      const parseList = (raw: string | null): Organization[] => {
        try {
          const parsed = raw ? JSON.parse(raw) : [];
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      };
      const byId = new Map<string, Organization>();
      for (const org of parseList(rawLegacy)) byId.set(org.id, org);
      for (const org of parseList(rawNew)) {
        const prev = byId.get(org.id);
        if (!prev) {
          byId.set(org.id, org);
        } else {
          byId.set(org.id, {
            ...prev,
            ...org,
            inviteCode: org.inviteCode || prev.inviteCode,
            payoutBankDetails: org.payoutBankDetails || prev.payoutBankDetails,
            managerPin: org.managerPin || prev.managerPin,
          });
        }
      }
      let localOrgs = Array.from(byId.values());

      // Signed in: GET /organizations returns ONLY the orgs owned by the
      // signed-in manager. Fetch them even when this device has no local
      // orgs (manager on a new phone) and adopt them as managed — the
      // server bound them to this account at creation. Local-only orgs
      // (legacy PIN-managed, not owned by this account) are kept as-is;
      // never adopt orgs the server did not return for this account.
      if (accessToken) {
        try {
          const res = await fetchWithTimeout(`${API_BASE_URL}/organizations`, {
            headers: { ...authHeaders() },
          });
          if (res.ok) {
            const json = await readJsonSafe(res);
            const serverOrgs: Organization[] = Array.isArray(json?.organizations)
              ? json.organizations
              : [];
            const localById = new Map(localOrgs.map((o) => [o.id, o]));
            const merged = serverOrgs.map((server) =>
              // Server tier wins outright (no ratchet); manager-only
              // fields the DTO omits (local PIN) are preserved.
              mergeServerOrg(localById.get(server.id), server),
            );
            const serverIds = new Set(serverOrgs.map((o) => o.id));
            localOrgs = [
              ...merged,
              ...localOrgs.filter((local) => !serverIds.has(local.id)),
            ];
          }
        } catch (err) {
          console.warn('Could not refresh managed orgs from server, using local cache:', err);
        }
      }

      setManagedOrgs(localOrgs);
      await AsyncStorage.setItem(MANAGED_ORGS_KEY, JSON.stringify(localOrgs));
      if (rawLegacy) await AsyncStorage.removeItem(MANAGED_ORGS_KEY_LEGACY);
    } catch (e) {
      console.warn('Failed to load managed orgs from storage', e);
    } finally {
      setIsLoading(false);
    }
  }, [authHeaders, accessToken]);

  useEffect(() => {
    loadLocalManagedOrgs();
  }, [loadLocalManagedOrgs]);

  const saveManagedOrgs = useCallback(async (orgs: Organization[]) => {
    setManagedOrgs(orgs);
    await AsyncStorage.setItem(MANAGED_ORGS_KEY, JSON.stringify(orgs));
    await AsyncStorage.removeItem(MANAGED_ORGS_KEY_LEGACY);
  }, []);

  const createOrg = useCallback(
    async (data: Partial<Organization>): Promise<Organization> => {
      // An org only exists once the server creates it. No offline/local
      // launch: a locally invented org has no real invite code, members
      // cannot join it, and announcing it as "live" is false.
      // Paid tiers are never granted at creation either — every org starts
      // on Starter and is upgraded only after a verified payment.
      // Creation requires a signed-in account whose email is the manager
      // email; surface that here instead of a bare server refusal.
      if (!accessToken) {
        throw new Error(
          'Sign in first: creating an organization requires a signed-in account, and the manager email must be the email you signed in with. Nothing was created.',
        );
      }
      const managerEmail = (data.managerEmail || '').trim().toLowerCase();
      if (!EMAIL_RE.test(managerEmail)) {
        throw new Error('Enter a valid manager email. Nothing was created.');
      }
      if (authEmail && authEmail !== managerEmail) {
        throw new Error(
          `You are signed in as ${authEmail}, so the manager email must be that address. Change the manager email or sign in with the manager account. Nothing was created.`,
        );
      }
      const payload = { ...data, managerEmail, tier: 'starter' as const, memberLimit: 25 };
      const res = await fetchWithTimeout(`${API_BASE_URL}/organizations`, {
        method: 'POST',
        // Bearer lets the server bind the org to the signed-in manager.
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe(res);
      if (!res.ok || !json?.organization) {
        throw new Error(
          json?.error ||
            'The organization could not be created on the server, so it was not launched. Please try again.',
        );
      }
      const created: Organization = {
        ...json.organization,
        // Keep the manager PIN chosen on this device for manager requests.
        managerPin: data.managerPin || json.organization.managerPin,
      };
      const updated = [...managedOrgs.filter((o) => o.id !== created.id), created];
      await saveManagedOrgs(updated);
      return created;
    },
    [managedOrgs, saveManagedOrgs, authHeaders, accessToken, authEmail],
  );

  const getOrgDetails = useCallback(
    async (idOrInvite: string): Promise<Organization | null> => {
      try {
        // Bearer: the manager/creator DTO carries the invite code; the
        // public DTO does not. Fetching BY invite code echoes it back so
        // the join screen can pass it to join/payment.
        const res = await fetchWithTimeout(
          `${API_BASE_URL}/organizations/${encodeURIComponent(idOrInvite)}`,
          { headers: { ...authHeaders() } },
        );
        if (res.ok) {
          const json = await readJsonSafe(res);
          if (json?.organization) {
            const local = managedOrgs.find((o) => o.id === json.organization.id);
            return mergeServerOrg(local, json.organization);
          }
        }
        if (res.status === 404) return null;
      } catch (err) {
        console.warn('Failed to fetch org details from server:', err);
      }
      // Offline fallback ONLY for an org this device already manages (so the
      // manager dashboard can open). Joining still requires the server.
      const local = managedOrgs.find(
        (o) =>
          o.id.toLowerCase() === idOrInvite.toLowerCase() ||
          o.inviteCode?.toLowerCase() === idOrInvite.toLowerCase(),
      );
      return local || null;
    },
    [managedOrgs, authHeaders],
  );

  const getLocalOrgMembers = useCallback(async (orgId: string): Promise<OrgMember[]> => {
    try {
      const raw = await AsyncStorage.getItem(`@nascard:org_members_${orgId}`);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }, []);

  const saveLocalOrgMembers = useCallback(async (orgId: string, members: OrgMember[]) => {
    try {
      await AsyncStorage.setItem(`@nascard:org_members_${orgId}`, JSON.stringify(members));
    } catch {}
  }, []);

  const bulkAddOrgMembers = useCallback(
    async (
      orgId: string,
      newMembers: OrgMember[],
      options?: { confirmComp?: boolean },
    ): Promise<OrgMember[]> => {
      // Server first: members only exist once the server accepts them.
      // Saving locally and syncing "in the background" announced passes
      // that no scanner could ever verify. The server dedupes and returns
      // the members it actually kept — only those are cached/shown, never
      // the client-invented rows (their ids/tokens do not exist server-side).
      // Never send a client-minted verificationToken.
      const payloadMembers = newMembers.map(({ verificationToken: _drop, ...m }) => m);
      const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/members/bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId) },
        body: JSON.stringify({
          members: payloadMembers,
          // Paid org: importing grants complimentary passes; the manager
          // confirmed that in the UI before this call.
          ...(options?.confirmComp ? { confirmComp: true, compConfirmed: true } : {}),
        }),
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(
          json?.error || 'The server did not accept the member import, so no passes were issued.',
        );
      }
      const serverMembers: OrgMember[] | null = Array.isArray(json?.members)
        ? json.members
        : Array.isArray(json?.importedMembers)
          ? json.importedMembers
          : Array.isArray(json?.createdMembers)
            ? json.createdMembers
            : null;
      if (!serverMembers) {
        throw new Error(
          'The server accepted the import but did not return the imported members, so this device cannot show them yet. Refresh the roster to see who was added — do not import again.',
        );
      }
      const existing = await getLocalOrgMembers(orgId);
      const byId = new Map(existing.map((m) => [m.id, m]));
      serverMembers.forEach((m) => byId.set(m.id, m));
      await saveLocalOrgMembers(orgId, Array.from(byId.values()));
      return serverMembers;
    },
    [getLocalOrgMembers, saveLocalOrgMembers, managerHeaders],
  );

  const rotateInviteCode = useCallback(
    async (orgId: string): Promise<Organization> => {
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/invite/rotate`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId) }, body: '{}' },
      );
      const json = await readJsonSafe(res);
      if (!res.ok || !json?.organization?.inviteCode) {
        throw new Error(
          json?.error ||
            'The invite code could not be rotated, so the current code is still the valid one. Please try again.',
        );
      }
      const local = managedOrgs.find((o) => o.id === orgId);
      const merged = mergeServerOrg(local, json.organization);
      await saveManagedOrgs(managedOrgs.map((o) => (o.id === orgId ? merged : o)));
      return merged;
    },
    [managedOrgs, managerHeaders, saveManagedOrgs],
  );

  const joinOrg = useCallback(
    async (
      orgId: string,
      memberData: {
        memberName: string;
        memberEmail: string;
        inviteCode: string;
        customFieldsData: Record<string, string>;
        photoUri?: string | null;
      } & JoinConsent,
    ): Promise<JoinResult> => {
      const consent = assertJoinConsent(memberData);
      // The server requires the invite code and a valid member email;
      // an org id alone is not enough to join.
      if (!memberData.inviteCode?.trim()) {
        throw new Error(
          'Enter the invite code from your organization to claim your pass. No pass was issued.',
        );
      }
      if (!EMAIL_RE.test((memberData.memberEmail || '').trim())) {
        throw new Error('Enter a valid email address to claim your pass. No pass was issued.');
      }
      // A pass is only issued by the server for a real organization.
      // Never mint a local "official" pass offline, for a demo org, or for
      // an org the server does not know — scanners cannot verify it.
      if (!orgId || orgId.startsWith('org_local_') || orgId.includes('demo')) {
        throw new Error(
          'This organization code is not a real nascard organization, so no pass was issued. Check the invite code from your organization.',
        );
      }
      const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...memberData,
          ...consent,
          memberEmail: memberData.memberEmail.trim().toLowerCase(),
          inviteCode: memberData.inviteCode.trim(),
          // Local file:// URIs are meaningless server-side; send a
          // size-capped data URI when conversion succeeds.
          photoUri: await preparePhotoForServer(memberData.photoUri),
        }),
      });
      const json = await readJsonSafe(res);
      // Approval-required org: the application is pending and NO pass
      // exists yet. Do not add anything to the wallet.
      if (res.ok && isPendingJoinResponse(json)) {
        return {
          pending: true,
          card: null,
          member: json.member ?? null,
          organization: json.organization,
          message:
            json.message ||
            'Your application was sent. The organization manager must approve it before your pass is issued.',
        };
      }
      if (!res.ok || !json?.issuedCard || !json?.member || !json?.organization) {
        throw new Error(
          json?.error ||
            'The server could not issue your pass, so nothing was added to your wallet. Please try again.',
        );
      }

      // May throw the free-plan card limit — that must surface, not be hidden.
      const addedCard = await addCard(json.issuedCard);

      const existingMembers = await getLocalOrgMembers(orgId);
      const updatedMembers = [
        ...existingMembers.filter((m) => m.id !== json.member.id),
        json.member,
      ];
      await saveLocalOrgMembers(orgId, updatedMembers);

      return { pending: false, card: addedCard, member: json.member, organization: json.organization };
    },
    [addCard, getLocalOrgMembers, saveLocalOrgMembers],
  );

  const getOrgMembers = useCallback(async (orgId: string): Promise<OrgMember[]> => {
    // Honest failure: a stale local cache must never be presented as the
    // live roster (revoked members would look active). Throw and let the
    // screen say the roster could not be loaded/refreshed.
    const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/members`, {
      headers: { ...managerHeaders(orgId) },
    });
    const json = await readJsonSafe(res);
    if (!res.ok || !Array.isArray(json?.members)) {
      throw new Error(
        json?.error ||
          'The member roster could not be loaded from the server, so it is not shown as up to date. Please try again.',
      );
    }
    const members: OrgMember[] = json.members;
    // Server list is the truth; replace the cache with it as-is.
    await saveLocalOrgMembers(orgId, members);
    return members;
  }, [saveLocalOrgMembers, managerHeaders]);

  const verifyMemberQR = useCallback(
    async (
      token: string,
      orgId?: string,
      options?: { staffCode?: string | null; offline?: boolean },
    ): Promise<GateVerifyResult> => {
      // Verification is per-organization with manager authorization or a
      // staff/scanner code — there is no global verify. Online, the
      // server decides. Offline, only a signed QR that verifies against
      // a fresh downloaded gate snapshot (active member, not revoked,
      // not expired) grants access; see lib/orgGate. Name/ID substrings
      // and unsigned payloads never grant access.
      if (!orgId) {
        return {
          valid: false,
          reason: 'ORG_REQUIRED',
          message:
            'Choose the organization first (open the scanner from that organization\'s dashboard, or enter the organization ID and staff code). Do not grant access.',
        };
      }
      if (options?.offline) {
        const snapshot = await getCachedGateSnapshot(orgId);
        return verifySignedQrOffline(token, snapshot, orgId);
      }
      const staffCode =
        options?.staffCode?.trim() || (await getStaffCode(orgId)) || undefined;
      try {
        const res = await fetchWithTimeout(
          `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/verify`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...managerHeaders(orgId),
              ...(staffCode ? { 'x-staff-code': staffCode } : {}),
            },
            body: JSON.stringify({ token }),
          },
        );
        const json = await readJsonSafe(res);
        if (res.ok && json && typeof json.valid === 'boolean') {
          return json;
        }
        // A server refusal (bad staff code, revoked, …) is authoritative:
        // never override it with the offline snapshot.
        return {
          valid: false,
          reason: 'SERVER_ERROR',
          message:
            json?.error ||
            'The server could not verify this pass. Do not grant access; please try again.',
        };
      } catch (err: any) {
        // Network failure only: fall back to the cached gate snapshot if
        // one was downloaded for this org. The helper denies anything it
        // cannot cryptographically verify or that is stale/revoked.
        const snapshot = await getCachedGateSnapshot(orgId);
        if (snapshot) {
          return verifySignedQrOffline(token, snapshot, orgId);
        }
        return {
          valid: false,
          reason: 'OFFLINE',
          message:
            'Cannot verify while offline and no gate snapshot is downloaded for this organization. Do not grant access until the server confirms this pass, or download a snapshot while online.',
        };
      }
    },
    [managerHeaders],
  );

  const revokeMember = useCallback(
    async (orgId: string, memberId: string) => {
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${orgId}/members/${memberId}`,
        { method: 'DELETE', headers: { ...managerHeaders(orgId) } },
      );
      if (!res.ok) {
        const json = await readJsonSafe(res);
        throw new Error(
          json?.error || 'The server did not revoke this member, so their pass is still active.',
        );
      }
      const local = await getLocalOrgMembers(orgId);
      const updated = local.map((m) =>
        m.id === memberId ? { ...m, status: 'revoked' as const } : m,
      );
      await saveLocalOrgMembers(orgId, updated);
    },
    [getLocalOrgMembers, saveLocalOrgMembers, managerHeaders],
  );

  // Manager decision on a pending join application. Local roster state
  // only changes after the server confirms — never optimistically.
  const decideMember = useCallback(
    async (orgId: string, memberId: string, decision: 'approve' | 'reject'): Promise<OrgMember | null> => {
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(memberId)}/${decision}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId) },
          body: '{}',
        },
      );
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(
          json?.error ||
            `The server did not ${decision} this member, so their application is unchanged. Please try again.`,
        );
      }
      const member: OrgMember | null = json?.member ?? null;
      const local = await getLocalOrgMembers(orgId);
      const nextStatus = decision === 'approve' ? ('active' as const) : ('rejected' as const);
      await saveLocalOrgMembers(
        orgId,
        local.map((m) =>
          m.id === memberId ? { ...m, ...(member ?? {}), status: member?.status ?? nextStatus } : m,
        ),
      );
      return member;
    },
    [getLocalOrgMembers, saveLocalOrgMembers, managerHeaders],
  );

  const approveMember = useCallback(
    (orgId: string, memberId: string) => decideMember(orgId, memberId, 'approve'),
    [decideMember],
  );
  const rejectMember = useCallback(
    (orgId: string, memberId: string) => decideMember(orgId, memberId, 'reject'),
    [decideMember],
  );

  const createStaffCode = useCallback(
    async (
      orgId: string,
      payload: { role: 'scanner'; label: string },
    ): Promise<{ code: string; label?: string; role?: string }> => {
      const label = payload.label.trim();
      if (!label) {
        throw new Error('Give the scanner code a label (e.g. "Front gate") so you can tell codes apart. No code was created.');
      }
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/staff`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId) },
          body: JSON.stringify({ role: payload.role, label }),
        },
      );
      const json = await readJsonSafe(res);
      const code =
        json?.code || json?.staffCode || json?.staff?.code || json?.staffMember?.code || null;
      if (!res.ok || !code) {
        throw new Error(
          json?.error ||
            'The server did not return a staff code, so no usable code was created. Please try again.',
        );
      }
      // Plaintext code exists only in this return value (shown once in
      // the UI); it is deliberately not persisted on the manager device.
      return { code: String(code), label: json?.label || label, role: json?.role || payload.role };
    },
    [managerHeaders],
  );

  const applyServerOrgUpdate = useCallback(
    async (orgId: string, serverOrg: Organization | null | undefined): Promise<Organization | null> => {
      if (!serverOrg) return null;
      const local = managedOrgs.find((o) => o.id === orgId);
      const merged = mergeServerOrg(local, { ...serverOrg, id: serverOrg.id || orgId });
      await saveManagedOrgs(
        local
          ? managedOrgs.map((o) => (o.id === orgId ? merged : o))
          : [...managedOrgs, merged],
      );
      return merged;
    },
    [managedOrgs, saveManagedOrgs],
  );

  const requestOrgVerification = useCallback(
    async (orgId: string): Promise<Organization | null> => {
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/verification/request`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId) },
          body: '{}',
        },
      );
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(
          json?.error ||
            'The verification request could not be sent, so this organization is still unverified. Please try again.',
        );
      }
      if (json?.organization) {
        return applyServerOrgUpdate(orgId, json.organization);
      }
      // Server accepted but returned no org DTO: record only what it
      // said (status), defaulting to 'pending' for an accepted request.
      const status = json?.verificationStatus || json?.status || 'pending';
      const local = managedOrgs.find((o) => o.id === orgId);
      if (!local) return null;
      return applyServerOrgUpdate(orgId, { ...local, verificationStatus: status });
    },
    [managerHeaders, managedOrgs, applyServerOrgUpdate],
  );

  const updateOrgSettings = useCallback(
    async (
      orgId: string,
      settings: { joinApprovalRequired: boolean },
    ): Promise<Organization | null> => {
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/settings`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId) },
          body: JSON.stringify(settings),
        },
      );
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(
          json?.error ||
            'The setting could not be saved on the server, so it is unchanged. Please try again.',
        );
      }
      if (json?.organization) {
        return applyServerOrgUpdate(orgId, json.organization);
      }
      const local = managedOrgs.find((o) => o.id === orgId);
      if (!local) return null;
      return applyServerOrgUpdate(orgId, {
        ...local,
        joinApprovalRequired:
          typeof json?.joinApprovalRequired === 'boolean'
            ? json.joinApprovalRequired
            : settings.joinApprovalRequired,
      });
    },
    [managerHeaders, managedOrgs, applyServerOrgUpdate],
  );

  const downloadGateSnapshot = useCallback(
    async (orgId: string, staffCode?: string | null): Promise<GateSnapshot> => {
      const code = staffCode?.trim() || (await getStaffCode(orgId)) || undefined;
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/gate-snapshot`,
        {
          headers: {
            ...managerHeaders(orgId),
            ...(code ? { 'x-staff-code': code } : {}),
          },
        },
      );
      const json = await readJsonSafe(res);
      const snapshot: GateSnapshot | null =
        json?.snapshot && Array.isArray(json.snapshot.members)
          ? json.snapshot
          : json && Array.isArray(json.members)
            ? json
            : null;
      if (!res.ok || !snapshot) {
        throw new Error(
          json?.error ||
            'The gate snapshot could not be downloaded, so offline verification still uses any older snapshot on this device. Check manager sign-in or the staff code and try again.',
        );
      }
      return cacheGateSnapshot(orgId, snapshot);
    },
    [managerHeaders],
  );

  // No server endpoints exist yet for bulk-expire, bulk-revoke, org
  // deletion, or manager-PIN reset. Doing them locally and announcing
  // success left every pass still valid at the gate, so refuse honestly
  // until the server implements them (with manager authorization).
  const bulkExpireOrgMembers = useCallback(async (_orgId: string): Promise<number> => {
    throw notAvailable('Bulk expiring member passes');
  }, []);

  const bulkRevokeOrgMembers = useCallback(async (_orgId: string): Promise<number> => {
    throw notAvailable('Bulk revoking member passes');
  }, []);

  const deleteOrg = useCallback(async (_orgId: string) => {
    throw notAvailable('Deleting an organization');
  }, []);

  // After a successful server-side PIN reset (email OTP flow in manage
  // screen), update the locally stored PIN so managerHeaders stop sending
  // the stale one. This does not reset anything on the server by itself.
  const resetManagerPin = useCallback(
    async (orgId: string, newPin: string) => {
      const updated = managedOrgs.map((o) =>
        o.id === orgId ? { ...o, managerPin: newPin } : o,
      );
      await saveManagedOrgs(updated);
    },
    [managedOrgs, saveManagedOrgs],
  );

  const refreshManagedOrgs = useCallback(async () => {
    await loadLocalManagedOrgs();
  }, [loadLocalManagedOrgs]);

  // ── Payment: Initialize Paystack transaction ──────────────────────────────
  const initializePayment = useCallback(async (
    orgId: string,
    email: string,
    amount: number,
    memberName?: string,
    options?: {
      inviteCode: string;
      customFieldsData?: Record<string, string>;
      photoUri?: string | null;
    } & JoinConsent,
  ) => {
    // Consent/minor declaration is captured before any charge, same as
    // free join — the server stores it with the (possibly pending)
    // application at initialize time.
    const consent = assertJoinConsent(options);
    // Member payment initialize requires the invite code and a valid
    // member email, same as join.
    if (!options?.inviteCode?.trim()) {
      throw new Error(
        'Enter the invite code from your organization before paying. No charge was made.',
      );
    }
    const memberEmail = (email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(memberEmail)) {
      throw new Error('Enter a valid email address before paying. No charge was made.');
    }
    const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/payment/initialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: memberEmail,
        memberEmail,
        amount,
        memberName: memberName || memberEmail,
        inviteCode: options.inviteCode.trim(),
        ...consent,
        customFieldsData: options.customFieldsData || {},
        // The paid-join photo bug: the photo must reach the server at
        // initialize time, because verify/recovery may happen on a
        // later launch when the local file is gone. Convert local
        // file:// URIs to a size-capped data URI where possible.
        photoUri: await preparePhotoForServer(options.photoUri),
        callbackUrl: 'nascard://payment/success',
      }),
    });
    const data = await readJsonSafe(res);
    const authorizationUrl = data?.authorization_url || data?.authorizationUrl;
    if (!res.ok || !authorizationUrl || !data?.reference) {
      throw new Error(
        data?.error ||
          'Payment could not be started, so no charge was made and no pass was issued. Please try again.',
      );
    }
    // Persist the reference BEFORE the Paystack checkout opens, so a
    // killed app / dead WebView can still recover the paid pass.
    await savePendingPayment({
      reference: data.reference,
      orgId,
      email: memberEmail,
      kind: 'member',
      memberName: memberName || memberEmail,
      inviteCode: options.inviteCode.trim(),
      amount,
      createdAt: new Date().toISOString(),
    });
    return {
      authorization_url: authorizationUrl,
      reference: data.reference,
      access_code: data.access_code || '',
    };
  }, []);

  // Shared by verify + recovery: turn a server-issued pass payload into a
  // wallet card. The server is the only issuer; nothing is minted locally.
  const adoptIssuedPass = useCallback(
    async (
      data: any,
      fallbackPhotoUri?: string | null,
    ): Promise<JoinResult> => {
      const cardPayload = data.issuedCard;
      const card: Card = {
        id: cardPayload.id,
        profileId: cardPayload.profileId || 'personal',
        cardType: cardPayload.cardType || 'membership',
        title: cardPayload.title,
        nameOnCard: cardPayload.nameOnCard,
        idNumber: cardPayload.idNumber,
        expiryDate: cardPayload.expiryDate,
        frontImageUri: cardPayload.frontImageUri || fallbackPhotoUri || null,
        backImageUri: null,
        barcodeFormat: 'qr',
        barcodeValue: cardPayload.barcodeValue,
        notes: cardPayload.notes,
        isPartnerIssued: true,
        orgId: cardPayload.orgId,
        orgName: cardPayload.orgName,
        primaryColor: cardPayload.primaryColor,
        secondaryColor: cardPayload.secondaryColor,
        accentColor: cardPayload.accentColor,
        logoUri: cardPayload.logoUri,
        customFields: cardPayload.customFields || {},
        verificationToken: cardPayload.verificationToken,
        memberId: cardPayload.memberId || data.member?.id,
        createdAt: cardPayload.createdAt,
        updatedAt: cardPayload.updatedAt,
      } as Card;

      await addCard(card);
      return { pending: false, card, member: data.member, organization: data.organization };
    },
    [addCard],
  );

  // ── Payment: Verify and issue card ────────────────────────────────────────
  const verifyPaymentAndJoin = useCallback(async (
    orgId: string,
    reference: string,
    memberData: {
      memberName: string;
      memberEmail?: string;
      inviteCode?: string;
      customFieldsData: Record<string, string>;
      photoUri?: string | null;
    },
  ): Promise<JoinResult> => {
    const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/payment/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reference,
        ...memberData,
        photoUri: await preparePhotoForServer(memberData.photoUri),
      }),
    });

    if (!res.ok) {
      let errMsg = 'Payment verification failed. Please try again or contact support.';
      try {
        const errData = await res.json();
        if (errData?.error) errMsg = errData.error;
      } catch {}
      throw new Error(`${errMsg} (Payment reference: ${reference} — keep it, do not pay again.)`);
    }

    const data = await readJsonSafe(res);
    // Paid but approval-required: payment is confirmed, the application
    // is pending, and no pass exists until a manager approves. Keep the
    // pending-payment reference so Recover My Pass can fetch the pass
    // after approval — and never tell the member to pay again.
    if (isPendingJoinResponse(data)) {
      return {
        pending: true,
        card: null,
        member: data.member ?? null,
        organization: data.organization,
        message:
          data.message ||
          'Your payment was received and your application is awaiting manager approval. Your pass will be issued once approved — do not pay again.',
      };
    }
    if (!data?.issuedCard || !data?.member || !data?.organization) {
      throw new Error(
        `Payment verification did not return a pass. If you were charged, use Recover My Pass or contact support with your payment reference ${reference} — do not pay again.`,
      );
    }
    const result = await adoptIssuedPass(data, memberData.photoUri);
    await clearPendingPayment(reference);
    return result;
  }, [adoptIssuedPass]);

  // ── Payment: Recover a paid pass ──────────────────────────────────────────
  const recoverPass = useCallback(
    async (
      orgId: string,
      reference: string,
      email: string,
    ): Promise<JoinResult> => {
      const cleanEmail = (email || '').trim().toLowerCase();
      if (!reference?.trim()) {
        throw new Error('Enter your payment reference to recover your pass.');
      }
      if (!EMAIL_RE.test(cleanEmail)) {
        throw new Error('Enter the email address you paid with to recover your pass.');
      }
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/organizations/${encodeURIComponent(orgId)}/recover-pass`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reference: reference.trim(), email: cleanEmail }),
        },
      );
      const data = await readJsonSafe(res);
      if (res.ok && isPendingJoinResponse(data)) {
        // Paid, awaiting manager approval: no pass yet, and the
        // reference stays saved for recovery after approval.
        return {
          pending: true,
          card: null,
          member: data.member ?? null,
          organization: data.organization,
          message:
            data.message ||
            'Your payment was received and your application is awaiting manager approval. Recover your pass here once approved — do not pay again.',
        };
      }
      if (!res.ok || !data?.issuedCard || !data?.member || !data?.organization) {
        throw new Error(
          data?.error ||
            `Your pass could not be recovered yet. If you completed payment, wait a minute and try again, or contact support with reference ${reference.trim()} — do not pay again.`,
        );
      }
      const result = await adoptIssuedPass(data, data.member?.photoUri || null);
      await clearPendingPayment(reference.trim());
      return result;
    },
    [adoptIssuedPass],
  );

  // ── Withdrawal Request ──────────────────────────────────────────────────
  const requestWithdrawal = useCallback(async (
    orgId: string,
    payload: { amount: number; bankCode?: string; bankName: string; accountNumber: string; accountName?: string; managerPin?: string },
  ): Promise<Organization> => {
    const pin = payload.managerPin || managedOrgs.find((o) => o.id === orgId)?.managerPin;
    if (!pin) {
      throw new Error('Enter your manager PIN to request a withdrawal.');
    }
    const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/withdraw`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId, pin) },
      body: JSON.stringify({ ...payload, managerPin: pin }),
    });
    const data = await readJsonSafe(res);
    if (!res.ok || !data?.organization) {
      throw new Error(
        data?.error || 'Withdrawal request failed. No money was moved; please try again.',
      );
    }
    await loadLocalManagedOrgs();
    return data.organization as Organization;
  }, [loadLocalManagedOrgs, managedOrgs, managerHeaders]);

  return (
    <OrgContext.Provider
      value={{
        managedOrgs,
        isLoading,
        createOrg,
        getOrgDetails,
        joinOrg,
        getOrgMembers,
        bulkAddOrgMembers,
        rotateInviteCode,
        verifyMemberQR,
        revokeMember,
        approveMember,
        rejectMember,
        createStaffCode,
        requestOrgVerification,
        updateOrgSettings,
        getStaffCode,
        saveStaffCode,
        clearStaffCode,
        downloadGateSnapshot,
        getCachedGateSnapshot,
        bulkExpireOrgMembers,
        bulkRevokeOrgMembers,
        deleteOrg,
        resetManagerPin,
        refreshManagedOrgs,
        initializePayment,
        verifyPaymentAndJoin,
        recoverPass,
        requestWithdrawal,
        loadLocalManagedOrgs,
      }}
    >
      {children}
    </OrgContext.Provider>
  );
}

export function useOrg() {
  return useContext(OrgContext);
}
