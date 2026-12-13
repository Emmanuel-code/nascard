import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Card, CustomFieldSchema, Organization, OrgMember } from '@/types/card';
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

const TIER_RANK: Record<string, number> = { starter: 0, pro: 1, enterprise: 2 };

function notAvailable(feature: string): Error {
  return new Error(
    `${feature} is not available yet. It needs a server update before it can be done safely, so nothing was changed.`,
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
      memberEmail?: string;
      customFieldsData: Record<string, string>;
      photoUri?: string | null;
    },
  ) => Promise<{ card: Card; member: OrgMember; organization: Organization }>;
  getOrgMembers: (orgId: string) => Promise<OrgMember[]>;
  bulkAddOrgMembers: (orgId: string, newMembers: OrgMember[]) => Promise<void>;
  verifyMemberQR: (
    token: string,
    orgId?: string,
  ) => Promise<{
    valid: boolean;
    reason?: string;
    message?: string;
    member?: OrgMember;
    organization?: Organization;
    verifiedAt?: string;
  }>;
  revokeMember: (orgId: string, memberId: string) => Promise<void>;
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
  ) => Promise<{ authorization_url: string; reference: string; access_code: string }>;
  verifyPaymentAndJoin: (
    orgId: string,
    reference: string,
    memberData: { memberName: string; memberEmail?: string; customFieldsData: Record<string, string>; photoUri?: string | null },
  ) => Promise<{ card: Card; member: OrgMember; organization: Organization }>;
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
  const accessToken = useAuth()?.accessToken ?? null;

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
      // upgrades there), except tier/memberLimit keep the higher value so a
      // paid upgrade can never be downgraded by a stale copy.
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
          const keepTier =
            (TIER_RANK[prev.tier || 'starter'] ?? 0) > (TIER_RANK[org.tier || 'starter'] ?? 0)
              ? prev.tier
              : org.tier;
          byId.set(org.id, {
            ...prev,
            ...org,
            tier: keepTier,
            memberLimit: Math.max(prev.memberLimit || 0, org.memberLimit || 0) || org.memberLimit,
            managerPin: org.managerPin || prev.managerPin,
          });
        }
      }
      let localOrgs = Array.from(byId.values());

      // Refresh ONLY orgs this device manages from the server. Never adopt
      // every server org as "managed" (that handed every user every org).
      if (localOrgs.length > 0) {
        try {
          const res = await fetchWithTimeout(`${API_BASE_URL}/organizations`, {
            headers: { ...authHeaders() },
          });
          if (res.ok) {
            const json = await readJsonSafe(res);
            const serverOrgs: Organization[] = json?.organizations || [];
            const serverById = new Map(serverOrgs.map((o) => [o.id, o]));
            localOrgs = localOrgs.map((local) => {
              const server = serverById.get(local.id);
              if (!server) return local;
              const keepTier =
                (TIER_RANK[local.tier || 'starter'] ?? 0) > (TIER_RANK[server.tier || 'starter'] ?? 0)
                  ? local.tier
                  : server.tier;
              return {
                ...local,
                ...server,
                tier: keepTier,
                memberLimit:
                  Math.max(local.memberLimit || 0, server.memberLimit || 0) || server.memberLimit,
                // Server DTOs must not carry the PIN; keep the local copy.
                managerPin: local.managerPin || server.managerPin,
              };
            });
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
  }, [authHeaders]);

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
      const payload = { ...data, tier: 'starter' as const, memberLimit: 25 };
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
    [managedOrgs, saveManagedOrgs, authHeaders],
  );

  const getOrgDetails = useCallback(
    async (idOrInvite: string): Promise<Organization | null> => {
      try {
        const res = await fetchWithTimeout(
          `${API_BASE_URL}/organizations/${encodeURIComponent(idOrInvite)}`,
        );
        if (res.ok) {
          const json = await readJsonSafe(res);
          if (json?.organization) {
            const local = managedOrgs.find((o) => o.id === json.organization.id);
            return {
              ...json.organization,
              managerPin: local?.managerPin || json.organization.managerPin,
            };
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
    [managedOrgs],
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
    async (orgId: string, newMembers: OrgMember[]) => {
      // Server first: members only exist once the server accepts them.
      // Saving locally and syncing "in the background" announced passes
      // that no scanner could ever verify.
      const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/members/bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...managerHeaders(orgId) },
        body: JSON.stringify({ members: newMembers }),
      });
      if (!res.ok) {
        const json = await readJsonSafe(res);
        throw new Error(
          json?.error || 'The server did not accept the member import, so no passes were issued.',
        );
      }

      const existing = await getLocalOrgMembers(orgId);
      const existingMap = new Map(existing.map((m) => [m.id, m]));
      newMembers.forEach((m) => existingMap.set(m.id, m));
      await saveLocalOrgMembers(orgId, Array.from(existingMap.values()));
    },
    [getLocalOrgMembers, saveLocalOrgMembers, managerHeaders],
  );

  const joinOrg = useCallback(
    async (
      orgId: string,
      memberData: {
        memberName: string;
        memberEmail?: string;
        customFieldsData: Record<string, string>;
        photoUri?: string | null;
      },
    ) => {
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
        body: JSON.stringify(memberData),
      });
      const json = await readJsonSafe(res);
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

      return { card: addedCard, member: json.member, organization: json.organization };
    },
    [addCard, getLocalOrgMembers, saveLocalOrgMembers],
  );

  const getOrgMembers = useCallback(async (orgId: string): Promise<OrgMember[]> => {
    let members: OrgMember[] = [];
    try {
      const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/members`, {
        headers: { ...managerHeaders(orgId) },
      });
      if (res.ok) {
        const json = await res.json();
        members = json.members || [];
      }
    } catch (err) {
      console.warn('Failed to fetch org members from server, loading local cache:', err);
    }

    // Merge with locally stored members
    const local = await getLocalOrgMembers(orgId);
    if (local.length > 0) {
      const map = new Map(local.map((m) => [m.id, m]));
      members.forEach((m) => map.set(m.id, m));
      members = Array.from(map.values());
    }

    // Cache updated list
    await saveLocalOrgMembers(orgId, members);
    return members;
  }, [getLocalOrgMembers, saveLocalOrgMembers, managerHeaders]);

  const verifyMemberQR = useCallback(
    async (token: string, orgId?: string) => {
      // Verification is decided by the server only. The old offline
      // fallbacks accepted name/ID substrings, unsigned JSON payloads and
      // (in dev) almost any string — a forged QR must never grant access.
      try {
        const targetUrl = orgId
          ? `${API_BASE_URL}/organizations/${orgId}/verify`
          : `${API_BASE_URL}/organizations/global/verify`;
        const res = await fetchWithTimeout(targetUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(orgId ? managerHeaders(orgId) : {}) },
          body: JSON.stringify({ token }),
        });
        const json = await readJsonSafe(res);
        if (res.ok && json && typeof json.valid === 'boolean') {
          return json;
        }
        return {
          valid: false,
          reason: 'SERVER_ERROR',
          message:
            json?.error ||
            'The server could not verify this pass. Do not grant access; please try again.',
        };
      } catch (err: any) {
        return {
          valid: false,
          reason: 'OFFLINE',
          message:
            err?.message ||
            'Cannot verify while offline. Do not grant access until the server confirms this pass.',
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
  ) => {
    const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/payment/initialize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        amount,
        memberName: memberName || email,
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
    return {
      authorization_url: authorizationUrl,
      reference: data.reference,
      access_code: data.access_code || '',
    };
  }, []);

  // ── Payment: Verify and issue card ────────────────────────────────────────
  const verifyPaymentAndJoin = useCallback(async (
    orgId: string,
    reference: string,
    memberData: {
      memberName: string;
      memberEmail?: string;
      customFieldsData: Record<string, string>;
      photoUri?: string | null;
    },
  ): Promise<{ card: Card; member: OrgMember; organization: Organization }> => {
    const res = await fetchWithTimeout(`${API_BASE_URL}/organizations/${orgId}/payment/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference, ...memberData }),
    });

    if (!res.ok) {
      let errMsg = 'Payment verification failed. Please try again or contact support.';
      try {
        const errData = await res.json();
        if (errData?.error) errMsg = errData.error;
      } catch {}
      throw new Error(errMsg);
    }

    const data = await readJsonSafe(res);
    if (!data?.issuedCard || !data?.member || !data?.organization) {
      throw new Error(
        'Payment verification did not return a pass. If you were charged, contact support with your payment reference — do not pay again.',
      );
    }
    const cardPayload = data.issuedCard;
    const card: Card = {
      id: cardPayload.id,
      profileId: cardPayload.profileId || 'personal',
      cardType: cardPayload.cardType || 'membership',
      title: cardPayload.title,
      nameOnCard: cardPayload.nameOnCard,
      idNumber: cardPayload.idNumber,
      expiryDate: cardPayload.expiryDate,
      frontImageUri: cardPayload.frontImageUri || memberData.photoUri || null,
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
    return { card, member: data.member, organization: data.organization };
  }, [addCard]);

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
        verifyMemberQR,
        revokeMember,
        bulkExpireOrgMembers,
        bulkRevokeOrgMembers,
        deleteOrg,
        resetManagerPin,
        refreshManagedOrgs,
        initializePayment,
        verifyPaymentAndJoin,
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
