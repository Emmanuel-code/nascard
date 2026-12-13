import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { supabase, isSupabaseConfigured } from "../lib/supabase";

const router: IRouter = Router();

const DB_PING_TIMEOUT_MS = 3_000;

/**
 * Health check that actually pings the database. The old static
 * `{ status: "ok" }` masked a dead/unconfigured DB. Returns 503 with
 * status "degraded" when Supabase is unconfigured or unreachable, so
 * uptime checks and Render health probes see the truth.
 * No connection details, table contents, or error internals are exposed.
 */
router.get("/healthz", async (_req, res) => {
  if (!isSupabaseConfigured || !supabase) {
    const data = HealthCheckResponse.parse({ status: "degraded" });
    res.status(503).json({ ...data, db: "not_configured" });
    return;
  }

  try {
    const ping = supabase.from("organizations").select("id").limit(1);
    const timeout = new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error("db ping timeout")), DB_PING_TIMEOUT_MS);
    });
    const { error } = await Promise.race([ping, timeout]);
    if (error) throw error;

    const data = HealthCheckResponse.parse({ status: "ok" });
    res.json({ ...data, db: "up" });
  } catch {
    const data = HealthCheckResponse.parse({ status: "degraded" });
    res.status(503).json({ ...data, db: "down" });
  }
});

router.get("/", (_req, res) => {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>nascard Pass &amp; Wallet API</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: #080C16; color: #FFFFFF; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; }
    .card { background: #131A2A; border: 1px solid #232E45; border-radius: 24px; padding: 36px; max-width: 480px; width: 100%; text-align: center; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
    .badge { display: inline-flex; align-items: center; gap: 6px; background: #10B98122; color: #10B981; border: 1px solid #10B98144; padding: 6px 14px; border-radius: 20px; font-size: 11px; font-weight: 700; letter-spacing: 1px; margin-bottom: 20px; }
    .dot { width: 8px; height: 8px; background: #10B981; border-radius: 50%; display: inline-block; }
    h1 { font-size: 28px; font-weight: 700; margin-bottom: 12px; }
    p { color: #94A3B8; font-size: 14px; line-height: 1.6; margin-bottom: 28px; }
    .btn { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; background: #3B82F6; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 15px; padding: 16px; border-radius: 14px; margin-bottom: 12px; }
    .footer { margin-top: 20px; font-size: 12px; color: #64748B; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge"><span class="dot"></span> SERVER ONLINE</div>
    <h1>nascard Cloud API</h1>
    <p>Backend API for the nascard digital card wallet, organization passes, and Paystack payments in Ghana (GHS).</p>
    <a href="https://play.google.com/store/apps/details?id=com.nascard.app" class="btn">Download nascard App</a>
    <div class="footer">&copy; 2026 Septnova. All rights reserved.</div>
  </div>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html");
  res.send(html);
});

export default router;
