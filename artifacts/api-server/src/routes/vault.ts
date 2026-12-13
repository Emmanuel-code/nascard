import { Router, type Request, type Response } from "express";

const router = Router();

/**
 * Cloud vault sync/restore is DISABLED (503) until it can be done safely.
 *
 * Why: the previous implementation stored vault snapshots in an in-memory
 * Map keyed by email, with unauthenticated restore-by-email and
 * overwrite-by-email sync. Anyone who knew an email could download or
 * destroy that person's vault, and every server restart wiped all backups.
 *
 * Re-enabling requires, at minimum:
 * - real user authentication (e.g. Supabase JWT) bound to the vault owner,
 * - persistent storage (database/object storage, not process memory),
 * - client-side encryption with a user-held password/key (never the email),
 * - restore that proves ownership before returning any vault data.
 *
 * ENABLE_DANGEROUS_ROUTES does NOT re-enable these endpoints: there is no
 * safe mode for the old design. The honest 503 lets the app show a real
 * error instead of a fake "synced" success.
 */
function vaultDisabled(_req: Request, res: Response): void {
  res.status(503).json({
    success: false,
    found: false,
    error:
      "Cloud vault backup is temporarily disabled for security maintenance. Your cards remain on your device; no backup was uploaded or restored.",
    code: "VAULT_DISABLED",
  });
}

router.post("/vault/sync", vaultDisabled);
router.get("/vault/restore", vaultDisabled);

export default router;
