// Client for server-issued, expiring, revocable share links.
//
// This replaces the old permanent unsigned share payload: the server mints
// an opaque token, stores the payload with an expiry, and hands the creator
// a one-time revokeSecret. Anyone holding the token can read the payload
// until it expires or is revoked, so share links are still bearer links —
// they are just short-lived and killable now.
//
// Server contract:
//   POST /share-links            { payload, expiresInHours? }  (JWT required)
//                                -> { token, expiresAt, revokeSecret }
// The payload is sender-supplied and UNVERIFIED — the server stores it
// as-is, so recipients must not treat shared details as confirmed.
//   GET  /share-links/:token     -> { payload, expiresAt }
//   POST /share-links/:token/revoke { revokeSecret } -> { revoked: true }
// The revoke route shape is the client's assumption; if the server lane
// implements a different verb/path, change it here only.

// Same API base source as contexts/OrgContext.tsx: EXPO_PUBLIC_DOMAIN may
// override for local development; production default is the Render API, and
// the path always ends in /api. Keep these two derivations in sync.
const RAW_API_BASE = (process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com').replace(
  /\/+$/,
  '',
);
export const API_BASE_URL = RAW_API_BASE.endsWith('/api') ? RAW_API_BASE : `${RAW_API_BASE}/api`;

// The API host cold-starts (~50s). Give requests room, then fail honestly.
const REQUEST_TIMEOUT_MS = 60000;

export interface CreatedShareLink {
  token: string;
  expiresAt: string;
  revokeSecret: string;
}

export interface FetchedShareLink<TPayload = unknown> {
  payload: TPayload;
  expiresAt?: string;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(
        'The nascard server took too long to respond (it can take up to a minute to wake up). Please try again.',
      );
    }
    throw new Error('Could not reach the nascard server. Check your connection and try again.');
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

function authHeaders(accessToken?: string | null): Record<string, string> {
  return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
}

/**
 * Create an expiring share link for an arbitrary JSON payload (e.g. a card
 * being shared). Store the returned revokeSecret on this device only — it
 * is the only way to kill the link early, and it must never be shared.
 */
export async function createShareLink(
  payload: unknown,
  expiresInHours?: number,
  accessToken?: string | null,
): Promise<CreatedShareLink> {
  if (payload === undefined || payload === null) {
    throw new Error('There is nothing to share, so no share link was created.');
  }
  if (!accessToken) {
    throw new Error(
      'Sign in first: creating a share link requires a signed-in account, so nothing was shared.',
    );
  }
  if (
    expiresInHours !== undefined &&
    (!Number.isFinite(expiresInHours) || expiresInHours <= 0)
  ) {
    throw new Error('Choose an expiry of at least 1 hour for the share link.');
  }
  const res = await fetchWithTimeout(`${API_BASE_URL}/share-links`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(accessToken) },
    body: JSON.stringify({
      payload,
      ...(expiresInHours !== undefined ? { expiresInHours } : {}),
    }),
  });
  const json = await readJsonSafe(res);
  if (!res.ok || !json?.token || !json?.expiresAt || !json?.revokeSecret) {
    throw new Error(
      json?.error ||
        'The share link could not be created, so nothing was shared. Please try again.',
    );
  }
  return { token: json.token, expiresAt: json.expiresAt, revokeSecret: json.revokeSecret };
}

/** Fetch the payload behind a share token. Throws if expired/revoked/unknown. */
export async function getShareLink<TPayload = unknown>(
  token: string,
): Promise<FetchedShareLink<TPayload>> {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/share-links/${encodeURIComponent(token)}`,
  );
  const json = await readJsonSafe(res);
  if (res.status === 404) {
    throw new Error('This share link does not exist or has been revoked.');
  }
  if (res.status === 410) {
    throw new Error('This share link has expired. Ask the sender for a new one.');
  }
  if (!res.ok || json?.payload === undefined) {
    throw new Error(
      json?.error || 'This share link could not be opened. Please try again.',
    );
  }
  return { payload: json.payload as TPayload, expiresAt: json.expiresAt };
}

/** Alias used by the share screen. */
export const fetchShareLink = getShareLink;

/** Revoke a share link early using the revokeSecret from creation. */
export async function revokeShareLink(
  token: string,
  revokeSecret: string,
  accessToken?: string | null,
): Promise<void> {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/share-links/${encodeURIComponent(token)}/revoke`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(accessToken) },
      body: JSON.stringify({ revokeSecret }),
    },
  );
  if (!res.ok) {
    const json = await readJsonSafe(res);
    throw new Error(
      json?.error ||
        'The share link could not be revoked, so it may still work until it expires. Please try again.',
    );
  }
}
