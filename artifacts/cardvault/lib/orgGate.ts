import AsyncStorage from '@react-native-async-storage/async-storage';
import CryptoJS from 'crypto-js';
import type { Organization, OrgMember } from '@/types/card';

/**
 * Offline gate verification against a downloaded snapshot.
 *
 * A snapshot is fetched (manager or staff-code authorized) from
 * GET /organizations/:id/gate-snapshot while online and cached on the
 * gate device. Offline, a member's signed QR token (nq1.…) is only
 * accepted when ALL of these hold:
 *   1. the token parses and its signature/credential actually verifies
 *      against key material in the snapshot (never on shape alone),
 *   2. the token has not expired (signed QRs live ~60 seconds),
 *   3. the snapshot itself is still fresh (not past its expiry),
 *   4. the member is in the snapshot for THIS organization, status is
 *      'active', not revoked, and the pass has not expired.
 * Anything else denies access. In particular, if the snapshot carries
 * no verifiable key material for the token, the result is a denial
 * (OFFLINE_SIGNATURE_UNVERIFIABLE), never a guess.
 *
 * Supported credential forms (whichever the server provides):
 *   - HMAC-SHA256 signature: token `nq1.<base64url(payload)>.<base64url(sig)>`
 *     where sig = HMAC-SHA256(key, "nq1.<payload>") or HMAC-SHA256(key,
 *     "<payload>"), and the snapshot carries the gate key as
 *     gateSecret / hmacKey / verificationSecret / signingKey.
 *   - Member token hash: payload carries token/verificationToken and the
 *     snapshot member carries tokenHash/qrTokenHash = SHA-256 hex of it.
 */

export interface GateSnapshotMember {
  id: string;
  memberId?: string;
  orgId?: string;
  memberName?: string;
  name?: string;
  status?: string;
  revokedAt?: string | null;
  expiresAt?: string | null;
  photoUri?: string | null;
  photoUrl?: string | null;
  customFieldsData?: Record<string, string>;
  customFields?: Record<string, string>;
  tokenHash?: string;
  qrTokenHash?: string;
  [key: string]: unknown;
}

export interface GateSnapshot {
  orgId?: string;
  organization?: Organization | { id: string; name?: string };
  members: GateSnapshotMember[];
  generatedAt?: string;
  downloadedAt?: string;
  expiresAt?: string | null;
  // Gate key material for HMAC verification, if the server issues it to
  // authorized gate devices. Rotatable server-side; treat as a secret.
  gateSecret?: string;
  hmacKey?: string;
  verificationSecret?: string;
  signingKey?: string;
  [key: string]: unknown;
}

export interface GateVerifyResult {
  valid: boolean;
  reason?: string;
  message?: string;
  member?: OrgMember;
  organization?: Organization;
  verifiedAt?: string;
  offline?: boolean;
}

const STAFF_CODE_KEY_PREFIX = '@nascard:staff_code_';
const GATE_SNAPSHOT_KEY_PREFIX = '@nascard:gate_snapshot_';
// Signed QRs expire in ~60s; allow a little gate-device clock skew, no more.
const CLOCK_SKEW_MS = 15_000;
// A snapshot with no server expiry is only trusted for a day offline.
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export async function saveStaffCode(orgId: string, code: string): Promise<void> {
  const trimmed = code.trim();
  if (!trimmed) {
    await AsyncStorage.removeItem(`${STAFF_CODE_KEY_PREFIX}${orgId}`);
    return;
  }
  await AsyncStorage.setItem(`${STAFF_CODE_KEY_PREFIX}${orgId}`, trimmed);
}

export async function getStaffCode(orgId: string): Promise<string | null> {
  try {
    const value = await AsyncStorage.getItem(`${STAFF_CODE_KEY_PREFIX}${orgId}`);
    return value?.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

export async function clearStaffCode(orgId: string): Promise<void> {
  await AsyncStorage.removeItem(`${STAFF_CODE_KEY_PREFIX}${orgId}`);
}

export async function cacheGateSnapshot(orgId: string, snapshot: GateSnapshot): Promise<GateSnapshot> {
  const stamped: GateSnapshot = {
    ...snapshot,
    orgId: snapshot.orgId || snapshot.organization?.id || orgId,
    downloadedAt: new Date().toISOString(),
  };
  await AsyncStorage.setItem(`${GATE_SNAPSHOT_KEY_PREFIX}${orgId}`, JSON.stringify(stamped));
  return stamped;
}

export async function getCachedGateSnapshot(orgId: string): Promise<GateSnapshot | null> {
  try {
    const raw = await AsyncStorage.getItem(`${GATE_SNAPSHOT_KEY_PREFIX}${orgId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.members)) return null;
    return parsed as GateSnapshot;
  } catch {
    return null;
  }
}

// ── Pure helpers (no storage, no network) ───────────────────────────────────

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function base64UrlToBytes(input: string): number[] | null {
  const clean = input.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!clean || /[^A-Za-z0-9+/]/.test(clean)) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    const value = B64_ALPHABET.indexOf(ch);
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

function bytesToUtf8(bytes: number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i]!;
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
    } else if (b >= 0xc2 && b <= 0xdf && i + 1 < bytes.length) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1]! & 0x3f));
      i += 2;
    } else if (b >= 0xe0 && b <= 0xef && i + 2 < bytes.length) {
      out += String.fromCharCode(
        ((b & 0x0f) << 12) | ((bytes[i + 1]! & 0x3f) << 6) | (bytes[i + 2]! & 0x3f),
      );
      i += 3;
    } else if (b >= 0xf0 && b <= 0xf4 && i + 3 < bytes.length) {
      const cp =
        ((b & 0x07) << 18) |
        ((bytes[i + 1]! & 0x3f) << 12) |
        ((bytes[i + 2]! & 0x3f) << 6) |
        (bytes[i + 3]! & 0x3f);
      const adjusted = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adjusted >> 10), 0xdc00 + (adjusted & 0x3ff));
      i += 4;
    } else {
      return '';
    }
  }
  return out;
}

function bytesToHex(bytes: number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface ParsedSignedQr {
  payloadSegment: string;
  signatureSegment: string | null;
  payload: Record<string, unknown>;
}

export function parseSignedQrToken(token: string): ParsedSignedQr | null {
  const trimmed = (token || '').trim();
  if (!trimmed.startsWith('nq1.')) return null;
  const parts = trimmed.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  const payloadBytes = base64UrlToBytes(parts[1]);
  if (!payloadBytes) return null;
  try {
    const payload = JSON.parse(bytesToUtf8(payloadBytes));
    if (!payload || typeof payload !== 'object') return null;
    return {
      payloadSegment: parts[1],
      signatureSegment: parts.length >= 3 && parts[2] ? parts[2] : null,
      payload,
    };
  } catch {
    return null;
  }
}

function deny(reason: string, message: string): GateVerifyResult {
  return { valid: false, reason, message, offline: true, verifiedAt: new Date().toISOString() };
}

/**
 * Verify a signed QR token against a cached gate snapshot. Pure: pass
 * `now` in tests. Never grants access on unverifiable input.
 */
export function verifySignedQrOffline(
  token: string,
  snapshot: GateSnapshot | null | undefined,
  orgId: string,
  now: number = Date.now(),
): GateVerifyResult {
  if (!snapshot || !Array.isArray(snapshot.members)) {
    return deny(
      'OFFLINE_NO_SNAPSHOT',
      'No offline gate snapshot is downloaded for this organization. Do not grant access — connect and download the snapshot, or verify online.',
    );
  }
  const snapshotOrgId = snapshot.orgId || snapshot.organization?.id;
  if (snapshotOrgId && snapshotOrgId !== orgId) {
    return deny('OFFLINE_WRONG_ORG', 'The downloaded snapshot is for a different organization. Do not grant access.');
  }
  const snapshotExpiry = snapshot.expiresAt ? Date.parse(snapshot.expiresAt) : NaN;
  if (Number.isFinite(snapshotExpiry) && snapshotExpiry <= now) {
    return deny(
      'OFFLINE_SNAPSHOT_EXPIRED',
      'The offline gate snapshot has expired, so it may no longer reflect revoked members. Do not grant access — reconnect and download a fresh snapshot.',
    );
  }
  const snapshotStamp = Date.parse(snapshot.generatedAt || snapshot.downloadedAt || '');
  if (Number.isFinite(snapshotStamp) && now - snapshotStamp > SNAPSHOT_MAX_AGE_MS) {
    return deny(
      'OFFLINE_SNAPSHOT_STALE',
      'The offline gate snapshot is more than a day old, so it may no longer reflect revoked members. Do not grant access — reconnect and download a fresh snapshot.',
    );
  }

  const parsed = parseSignedQrToken(token);
  if (!parsed) {
    return deny(
      'STATIC_QR_REVOKED',
      'That is not a current signed QR code. Member codes and old static tokens are not accepted. Do not grant access.',
    );
  }
  const payload = parsed.payload;
  const payloadOrgId = (payload.orgId || payload.organizationId || payload.oid) as string | undefined;
  if (payloadOrgId && payloadOrgId !== orgId) {
    return deny('WRONG_ORGANIZATION', 'This pass belongs to a different organization. Do not grant access.');
  }
  const expRaw = payload.exp ?? payload.expiresAt;
  const expMs =
    typeof expRaw === 'number' ? (expRaw < 1e12 ? expRaw * 1000 : expRaw) : Date.parse(String(expRaw ?? ''));
  if (!Number.isFinite(expMs)) {
    return deny('OFFLINE_TOKEN_NO_EXPIRY', 'This signed QR code has no readable expiry, so it cannot be trusted offline. Do not grant access.');
  }
  if (expMs + CLOCK_SKEW_MS <= now) {
    return deny('TOKEN_EXPIRED', 'This QR code has expired. Ask the member to reopen their pass for a fresh code. Do not grant access.');
  }

  const memberId = String(payload.memberId || payload.mid || payload.sub || payload.id || '');
  if (!memberId) {
    return deny('OFFLINE_TOKEN_NO_MEMBER', 'This signed QR code does not identify a member. Do not grant access.');
  }
  const member = snapshot.members.find(
    (m) => m.id === memberId || m.memberId === memberId,
  );
  if (!member) {
    return deny('MEMBER_NOT_IN_SNAPSHOT', 'This member is not in the downloaded gate snapshot for this organization. Do not grant access.');
  }
  if (member.orgId && member.orgId !== orgId) {
    return deny('WRONG_ORGANIZATION', 'This pass belongs to a different organization. Do not grant access.');
  }

  // Credential check — shape alone never grants access.
  const gateKey =
    snapshot.gateSecret || snapshot.hmacKey || snapshot.verificationSecret || snapshot.signingKey;
  const memberTokenHash = (member.tokenHash || member.qrTokenHash || '').toLowerCase();
  const payloadToken =
    typeof payload.token === 'string'
      ? payload.token
      : typeof payload.verificationToken === 'string'
        ? payload.verificationToken
        : null;
  let credentialVerified = false;
  if (gateKey && parsed.signatureSegment) {
    const sigBytes = base64UrlToBytes(parsed.signatureSegment);
    if (sigBytes) {
      const sigHex = bytesToHex(sigBytes);
      for (const signingInput of [`nq1.${parsed.payloadSegment}`, parsed.payloadSegment]) {
        const expectedHex = CryptoJS.HmacSHA256(signingInput, gateKey).toString(CryptoJS.enc.Hex);
        if (constantTimeEqual(expectedHex.toLowerCase(), sigHex.toLowerCase())) {
          credentialVerified = true;
          break;
        }
      }
    }
  }
  if (!credentialVerified && memberTokenHash && payloadToken) {
    const actualHash = CryptoJS.SHA256(payloadToken).toString(CryptoJS.enc.Hex).toLowerCase();
    credentialVerified = constantTimeEqual(actualHash, memberTokenHash);
  }
  if (!credentialVerified) {
    return deny(
      gateKey || memberTokenHash ? 'OFFLINE_SIGNATURE_INVALID' : 'OFFLINE_SIGNATURE_UNVERIFIABLE',
      gateKey || memberTokenHash
        ? 'This QR code signature does not verify against the gate snapshot. Do not grant access.'
        : 'The downloaded snapshot has no key material to verify QR signatures offline, so this pass cannot be confirmed without a connection. Do not grant access.',
    );
  }

  const status = String(member.status || '').toLowerCase();
  if (status === 'revoked' || member.revokedAt) {
    return deny('MEMBER_REVOKED', 'This member pass has been revoked. Do not grant access.');
  }
  if (status !== 'active') {
    return deny(
      status === 'pending' ? 'MEMBER_PENDING' : 'MEMBER_NOT_ACTIVE',
      status === 'pending'
        ? 'This membership is still awaiting manager approval, so no pass has been issued. Do not grant access.'
        : 'This membership is not active. Do not grant access.',
    );
  }
  const memberExpiry = member.expiresAt ? Date.parse(member.expiresAt) : NaN;
  if (Number.isFinite(memberExpiry) && memberExpiry <= now) {
    return deny('PASS_EXPIRED', 'This member pass has expired. Do not grant access.');
  }

  return {
    valid: true,
    reason: 'OFFLINE_VERIFIED',
    message: 'Verified offline against the downloaded gate snapshot. Check the photo and name against the person in front of you.',
    member: {
      id: member.id,
      orgId,
      memberName: member.memberName || member.name || 'Member',
      customFieldsData: member.customFieldsData || member.customFields || {},
      photoUri: member.photoUri || member.photoUrl || null,
      status: 'active',
      joinedAt: typeof member.joinedAt === 'string' ? member.joinedAt : '',
      expiresAt: member.expiresAt || undefined,
    },
    organization: snapshot.organization as Organization | undefined,
    verifiedAt: new Date(now).toISOString(),
    offline: true,
  };
}
