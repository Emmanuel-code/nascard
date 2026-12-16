import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useAuth } from './AuthContext';

/**
 * PRICE TABLE (single source of truth for client copy — keep app, site and
 * deck in sync; the server must charge from its own catalog, never trust the
 * client-sent amount):
 *   Pro monthly: GH₵19/month
 *   Pro annual:  GH₵228/year (GH₵19/month billed yearly — no discount claim)
 */
export const PRO_PRICE_MONTHLY_GHS = 19;
export const PRO_PRICE_ANNUAL_GHS = 228;

const PRO_KEY = '@nascard:pro_status';
const PRO_CHECKED_AT_KEY = '@nascard:pro_checked_at';
const PRO_EXPIRES_AT_KEY = '@nascard:pro_expires_at';
const PRO_EMAIL_KEY = '@nascard:pro_email';
const PRO_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
// If the server confirms Pro but returns no expiry, do not grant it forever:
// trust it only until the next daily re-check. The server should always
// return subscription.expires_at.
const PRO_NO_EXPIRY_GRACE_MS = PRO_CHECK_TTL_MS;

const API_BASE = process.env.EXPO_PUBLIC_DOMAIN || 'https://nascard-api.onrender.com';

interface ProContextValue {
  isPro: boolean;
  isLoading: boolean;
  /** Server-reported expiry (epoch ms), or null when not Pro / unknown. */
  proExpiresAt: number | null;
  /** Email the active Pro subscription was verified for, if any. */
  proEmail: string | null;
  /**
   * Activates Pro ONLY after the server confirms payment/subscription.
   * A WebView URL, receipt screen or DOM "Successful" text is never enough:
   * this re-verifies with the server and refuses to activate on failure.
   * Returns whether Pro is now active.
   */
  setProActive: (email?: string, reference?: string) => Promise<boolean>;
  /**
   * Re-validates Pro against the server. Requires the email used at
   * purchase (falls back to the email stored when Pro was verified).
   */
  checkProStatus: (email?: string, reference?: string) => Promise<boolean>;
  clearPro: () => Promise<void>;
}

const ProContext = createContext<ProContextValue>({} as ProContextValue);

function parseExpiryMs(data: any): number | null {
  const raw =
    data?.subscription?.expires_at ??
    data?.subscription?.expiresAt ??
    data?.expires_at ??
    data?.expiresAt ??
    null;
  if (raw == null) return null;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

export function ProProvider({ children }: { children: React.ReactNode }) {
  // Pro check/restore requires a signed-in JWT whose email matches the
  // purchase email. ProProvider sits inside AuthProvider (app/_layout).
  const accessToken = useAuth()?.accessToken ?? null;
  const [isPro, setIsPro] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [proExpiresAt, setProExpiresAt] = useState<number | null>(null);
  const [proEmail, setProEmail] = useState<string | null>(null);
  const checkInFlight = useRef<Promise<boolean> | null>(null);

  const clearPro = useCallback(async () => {
    await AsyncStorage.multiRemove([PRO_KEY, PRO_CHECKED_AT_KEY, PRO_EXPIRES_AT_KEY, PRO_EMAIL_KEY]);
    setIsPro(false);
    setProExpiresAt(null);
    setProEmail(null);
  }, []);

  const persistVerifiedPro = useCallback(async (email: string, expiresAtMs: number) => {
    await AsyncStorage.multiSet([
      [PRO_KEY, 'true'],
      [PRO_CHECKED_AT_KEY, String(Date.now())],
      [PRO_EXPIRES_AT_KEY, String(expiresAtMs)],
      [PRO_EMAIL_KEY, email],
    ]);
    setProExpiresAt(expiresAtMs);
    setProEmail(email);
    setIsPro(true);
  }, []);

  /**
   * Server-side verification. Pro is granted only when the server responds
   * ok with valid === true AND the reported expiry is in the future.
   * An explicit server "not valid" (including 402) clears local Pro.
   * Network errors preserve an unexpired cached status, but never extend
   * it past its stored expiry.
   */
  const checkProStatus = useCallback(
    async (email?: string, reference?: string): Promise<boolean> => {
      if (checkInFlight.current) return checkInFlight.current;

      const run = (async (): Promise<boolean> => {
        const storedEmail = await AsyncStorage.getItem(PRO_EMAIL_KEY);
        const verifyEmail = (email ?? storedEmail ?? '').trim().toLowerCase();
        if (!verifyEmail) {
          // No identity to verify against: an identity-less cached flag
          // (e.g. from the old DOM-success fallback) is not trusted.
          await clearPro();
          return false;
        }

        try {
          const res = await fetch(`${API_BASE}/api/paystack/verify-subscription`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
            },
            body: JSON.stringify({ email: verifyEmail, reference }),
          });
          const text = await res.text();
          let data: any = null;
          try { data = JSON.parse(text); } catch {}

          if (res.ok && data?.valid === true) {
            const expiresAtMs = parseExpiryMs(data) ?? Date.now() + PRO_NO_EXPIRY_GRACE_MS;
            if (expiresAtMs <= Date.now()) {
              await clearPro();
              return false;
            }
            await persistVerifiedPro(verifyEmail, expiresAtMs);
            return true;
          }

          if (data && data.valid === false) {
            // Server explicitly says no active subscription for this email.
            await clearPro();
            return false;
          }
          // Non-JSON / unexpected response: fall through to cached check.
        } catch (err) {
          console.warn('[ProContext] Pro check network error (keeping unexpired cache only):', err);
        }

        const [cached, cachedExpiry] = await Promise.all([
          AsyncStorage.getItem(PRO_KEY),
          AsyncStorage.getItem(PRO_EXPIRES_AT_KEY),
        ]);
        const expiryMs = cachedExpiry ? Number(cachedExpiry) : NaN;
        if (
          cached === 'true' &&
          storedEmail === verifyEmail &&
          Number.isFinite(expiryMs) &&
          expiryMs > Date.now()
        ) {
          setProExpiresAt(expiryMs);
          setProEmail(verifyEmail);
          setIsPro(true);
          return true;
        }
        await clearPro();
        return false;
      })();

      checkInFlight.current = run;
      try {
        return await run;
      } finally {
        checkInFlight.current = null;
      }
    },
    [clearPro, persistVerifiedPro, accessToken],
  );

  // Load cached Pro on mount, enforcing the stored expiry.
  useEffect(() => {
    const loadCachedStatus = async () => {
      try {
        const [status, checkedAt, expiresAt, email] = await Promise.all([
          AsyncStorage.getItem(PRO_KEY),
          AsyncStorage.getItem(PRO_CHECKED_AT_KEY),
          AsyncStorage.getItem(PRO_EXPIRES_AT_KEY),
          AsyncStorage.getItem(PRO_EMAIL_KEY),
        ]);

        const expiryMs = expiresAt ? Number(expiresAt) : NaN;
        const hasUnexpiredCache =
          status === 'true' && !!email && Number.isFinite(expiryMs) && expiryMs > Date.now();

        if (hasUnexpiredCache) {
          setIsPro(true);
          setProExpiresAt(expiryMs);
          setProEmail(email);
          const checkedAtMs = checkedAt ? Number(checkedAt) : 0;
          if (Date.now() - checkedAtMs > PRO_CHECK_TTL_MS) {
            checkProStatus(email ?? undefined).catch(() => {});
          }
        } else if (status === 'true') {
          // Expired, or a legacy identity-less/expiry-less flag: re-verify
          // with the stored purchase email if we have one, else drop it.
          // (Users who really paid can restore with their purchase email.)
          if (email) {
            await checkProStatus(email).catch(() => {});
          } else {
            await clearPro();
          }
        }
      } catch (e) {
        console.error('[ProContext] Failed to load cached pro status:', e);
      } finally {
        setIsLoading(false);
      }
    };

    loadCachedStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Enforce expiry even if the app stays open past it.
  useEffect(() => {
    if (!isPro || !proExpiresAt) return;
    const msLeft = proExpiresAt - Date.now();
    if (msLeft <= 0) {
      clearPro().catch(() => {});
      return;
    }
    const timer = setTimeout(() => clearPro().catch(() => {}), msLeft);
    return () => clearTimeout(timer);
  }, [isPro, proExpiresAt, clearPro]);

  /**
   * Called after checkout. Deliberately does NOT trust the caller: it asks
   * the server to verify this email/reference and only activates on success.
   * Callers in the payment WebView must pass the Paystack reference.
   */
  const setProActive = useCallback(
    async (email?: string, reference?: string): Promise<boolean> => {
      return checkProStatus(email, reference);
    },
    [checkProStatus],
  );

  return (
    <ProContext.Provider
      value={{ isPro, isLoading, proExpiresAt, proEmail, checkProStatus, setProActive, clearPro }}
    >
      {children}
    </ProContext.Provider>
  );
}

export function usePro() {
  return useContext(ProContext);
}
