import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";
import { supabase } from "../lib/supabase";

/**
 * Security middleware for the nascard API.
 *
 * Design constraints (2026-12-13 audit containment):
 * - Fail closed. There is NO hardcoded fallback secret (the old one was in a
 *   public repo and must be treated as compromised / rotated everywhere).
 * - Do NOT brick the installed app: public read / join / checkout routes do
 *   not use requireApiKey. Only server-to-server style routes (OCR) do, and
 *   the installed app does not call the server OCR endpoint.
 * - Manager routes require the org's manager PIN in the `x-manager-pin`
 *   header, verified server-side against the stored PIN. The PIN is
 *   REQUIRED, never optional. This is a containment measure, not real
 *   account auth: PINs are short, existing PINs were exposed by the old
 *   public org dump, and a proper Supabase-JWT + ownership model with a
 *   forced PIN reset (email OTP) is still required.
 */

// ─── Constant-time comparison ────────────────────────────────────────────────

/** Constant-time string compare that does not leak length via early exit. */
export function constantTimeEqual(a: string, b: string): boolean {
  const aHash = crypto.createHash("sha256").update(a, "utf8").digest();
  const bHash = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(aHash, bHash);
}

// ─── API key (fail closed) ───────────────────────────────────────────────────

/**
 * Requires `x-api-key` (or `Authorization: Bearer <key>`) to exactly match
 * API_SECRET_KEY. If the env var is not configured the route is disabled
 * (503) rather than open. A key embedded in a mobile app is not a real
 * secret, so rate limiting must still be applied on top of this.
 */
export function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  const configuredSecret = (process.env.API_SECRET_KEY || "").trim();
  if (!configuredSecret) {
    res.status(503).json({
      error: "This endpoint is disabled: server API key is not configured.",
      code: "API_KEY_NOT_CONFIGURED",
    });
    return;
  }

  const headerKey = req.headers["x-api-key"];
  const authHeader = req.headers["authorization"];
  const presented =
    typeof headerKey === "string" && headerKey
      ? headerKey
      : typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : "";

  if (!presented || !constantTimeEqual(presented, configuredSecret)) {
    res.status(401).json({ error: "Unauthorized: invalid API key." });
    return;
  }

  next();
}

// ─── Dangerous-route kill switch ─────────────────────────────────────────────

/**
 * Withdraw / bulk import / revoke / upgrade / vault are disabled unless
 * ENABLE_DANGEROUS_ROUTES is exactly "true". Default (unset or anything
 * else) is OFF. Even when enabled, those routes still require a manager
 * PIN and full input validation; the flag is a kill switch, not auth.
 */
export function dangerousRoutesEnabled(): boolean {
  return process.env.ENABLE_DANGEROUS_ROUTES === "true";
}

export function requireDangerousRoutesEnabled(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!dangerousRoutesEnabled()) {
    res.status(503).json({
      error:
        "This feature is temporarily disabled for security maintenance. No changes were made.",
      code: "ROUTE_DISABLED",
    });
    return;
  }
  next();
}

// ─── Manager PIN hashing / verification ──────────────────────────────────────

const WEAK_PINS = new Set([
  "1234",
  "123456",
  "0000",
  "000000",
  "1111",
  "111111",
  "2222",
  "3333",
  "4444",
  "5555",
  "6666",
  "7777",
  "8888",
  "9999",
  "4321",
  "1212",
]);

export function isWeakPin(pin: string): boolean {
  return WEAK_PINS.has(pin) || /^(\d)\1+$/.test(pin);
}

/**
 * Hash a manager PIN for storage: pbkdf2$<iterations>$<saltHex>$<hashHex>
 * with a per-PIN random salt. (argon2/bcrypt would be preferable; pbkdf2 is
 * in Node stdlib so no new dependency is needed for containment.)
 */
export function hashManagerPin(pin: string): string {
  const iterations = 120_000;
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(pin, salt, iterations, 32, "sha256");
  return `pbkdf2$${iterations}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function legacyStaticSaltHash(pin: string): string {
  // Old (unused-in-practice) scheme from the previous code, kept only so a
  // stored hash in that format can still be verified during migration.
  return crypto
    .pbkdf2Sync(pin, "nascard-org-mgr-v1", 10_000, 32, "sha256")
    .toString("hex");
}

/**
 * Verify a presented PIN against the stored value, which may be:
 * - new format:  pbkdf2$iterations$saltHex$hashHex
 * - legacy hash: 64-char hex from the old static-salt scheme
 * - legacy plaintext (existing rows; must be migrated/rotated — the old
 *   public endpoint exposed these values)
 * All comparisons are constant-time.
 */
export function verifyManagerPinAgainstStored(
  presentedPin: string,
  stored: string | null | undefined,
): boolean {
  if (!presentedPin || !stored) return false;

  if (stored.startsWith("pbkdf2$")) {
    const parts = stored.split("$");
    if (parts.length !== 4) return false;
    const iterations = Number(parts[1]);
    const saltHex = parts[2] ?? "";
    const expectedHex = parts[3] ?? "";
    if (!Number.isInteger(iterations) || iterations < 1_000 || iterations > 2_000_000) {
      return false;
    }
    if (!/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
    const actual = crypto
      .pbkdf2Sync(presentedPin, Buffer.from(saltHex, "hex"), iterations, 32, "sha256")
      .toString("hex");
    return constantTimeEqual(actual, expectedHex.toLowerCase());
  }

  if (/^[0-9a-f]{64}$/i.test(stored)) {
    return constantTimeEqual(legacyStaticSaltHash(presentedPin), stored.toLowerCase());
  }

  // Legacy plaintext row.
  return constantTimeEqual(presentedPin, stored);
}

/**
 * Express middleware for manager routes on /organizations/:id/...
 * - Loads the org row, stores it on res.locals.organizationRow so the
 *   handler does not need to fetch it again.
 * - Requires the `x-manager-pin` header. Missing header => 401, always.
 * - Rejects weak/default PINs (e.g. the old default "1234", which was
 *   publicly exposed) even if they match the stored value. Managers on a
 *   default PIN are locked out of manager routes until a PIN-reset flow
 *   (email OTP) ships — that is intentional containment, and the installed
 *   app already falls back to its local roster cache on a non-200 here.
 */
export async function requireManagerPin(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!supabase) {
      res.status(503).json({ error: "Database is not configured on the server." });
      return;
    }

    const orgId = String(req.params["id"] || "");
    if (!orgId) {
      res.status(400).json({ error: "Organization ID is required." });
      return;
    }

    const presented = req.headers["x-manager-pin"];
    if (typeof presented !== "string" || !presented.trim()) {
      res.status(401).json({
        error: "Manager PIN required. Send it in the x-manager-pin header.",
        code: "MANAGER_PIN_REQUIRED",
      });
      return;
    }
    const pin = presented.trim();

    const { data: orgRow, error } = await supabase
      .from("organizations")
      .select("*")
      .eq("id", orgId)
      .maybeSingle();
    if (error) {
      res.status(500).json({ error: "Failed to load organization." });
      return;
    }
    if (!orgRow) {
      res.status(404).json({ error: "Organization not found." });
      return;
    }

    if (isWeakPin(pin) || !verifyManagerPinAgainstStored(pin, orgRow.manager_pin)) {
      res.status(403).json({
        error:
          "Invalid manager PIN. If this organization still uses a default PIN, it must be reset before manager access is restored.",
        code: "MANAGER_PIN_INVALID",
      });
      return;
    }

    res.locals["organizationRow"] = orgRow;
    next();
  } catch {
    res.status(500).json({ error: "Manager authorization check failed." });
  }
}

// ─── Simple in-memory rate limiting ──────────────────────────────────────────

interface RateBucket {
  count: number;
  resetAt: number;
}

/**
 * Fixed-window, per-IP rate limiter. In-memory only: it resets on restart
 * and is per-instance, which is acceptable containment for a single Render
 * instance but is not a substitute for edge/WAF limiting. Ghana mobile
 * traffic often sits behind carrier NAT, so limits are deliberately
 * generous except on PIN / payment / token-guessing surfaces.
 */
export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  message?: string;
}) {
  const buckets = new Map<string, RateBucket>();
  let lastPrune = Date.now();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();

    if (now - lastPrune > options.windowMs) {
      lastPrune = now;
      for (const [key, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(key);
      }
    }

    const key = `${req.ip || req.socket.remoteAddress || "unknown"}:${req.baseUrl}${req.path}`;
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    bucket.count += 1;
    if (bucket.count > options.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({
        error: options.message || "Too many requests. Please wait and try again.",
        code: "RATE_LIMITED",
      });
      return;
    }

    next();
  };
}
