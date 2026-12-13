import { Router, type Request, type Response } from "express";

const router = Router();

/**
 * Whop payment rail is DISABLED (503).
 *
 * Why: it was built for Replit (REPLIT_DOMAINS redirect URLs) and is broken
 * on Render, it sold the same Pro subscription at a second price ($4.99 vs
 * the Paystack GH₵ catalog), and checkout-success granted Pro via a plain
 * `?pro=1` redirect with no payment verification. Hardcoded Whop
 * company/plan/product IDs have been removed.
 *
 * Pro is sold through the Paystack catalog in routes/organizations.ts.
 * Re-enabling Whop requires a deliberate decision, server-side membership
 * verification bound to the buyer, and one price table across rails.
 */
function whopDisabled(_req: Request, res: Response): void {
  res.status(503).json({
    error: "Whop checkout is disabled. Please use the in-app Paystack checkout.",
    code: "WHOP_DISABLED",
    hasPro: false,
  });
}

router.post("/whop/checkout", whopDisabled);
router.get("/whop/checkout-success", whopDisabled);
router.get("/whop/check-access", whopDisabled);
router.get("/whop/plan", whopDisabled);

export default router;
