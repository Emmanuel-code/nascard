import express, { type Express, type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { createRateLimiter } from "./middlewares/auth";

const app: Express = express();

app.disable("x-powered-by");
// Render sits behind one proxy hop; needed for per-IP rate limiting to see
// the real client IP instead of the proxy's.
app.set("trust proxy", 1);

// ─── Security headers ────────────────────────────────────────────────────────
// No helmet dependency in this package, so set the headers directly.
// CSP: pages served here use inline <style> only; no inline scripts remain.
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          // Path only: query strings can carry emails/tokens.
          url: (req.url?.split("?")[0] ?? "").replace(/\/(share-links|join)\/[^/]+/g, "/$1/[redacted]"),
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

// ─── CORS ────────────────────────────────────────────────────────────────────
// Explicit allowlist from CORS_ALLOWED_ORIGINS (comma-separated). The old
// config reflected ANY origin with credentials:true. Native mobile requests
// send no Origin header and are unaffected by CORS; they are allowed.
// Browser origins not on the list simply get no CORS headers (the request
// still runs server-side, but browsers will block reading the response).
// credentials is false: this API authenticates with headers, not cookies.
const defaultAllowedOrigins = [
  "https://nascard.site",
  "https://www.nascard.site",
  "https://nascard-api.vercel.app",
];
const envAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const devAllowedOrigins =
  process.env.NODE_ENV === "production"
    ? []
    : ["http://localhost:3000", "http://localhost:8080", "http://localhost:8081"];
const allowedOrigins = new Set([
  ...defaultAllowedOrigins,
  ...envAllowedOrigins,
  ...devAllowedOrigins,
]);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      return callback(null, allowedOrigins.has(origin));
    },
    credentials: false,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Manager-Pin", "X-Api-Key", "X-Invite-Code", "Idempotency-Key"],
  }),
);

// Global rate limit (generous: carrier NAT shares IPs). Sensitive routes
// add their own stricter limiters.
app.use(
  createRateLimiter({
    windowMs: 15 * 60_000,
    max: 600,
    message: "Too many requests. Please wait and try again.",
  }),
);

// Capture the raw JSON body: the Paystack webhook HMAC must be computed
// over the exact bytes Paystack sent, not a re-serialized object.
app.use(
  express.json({
    limit: "5mb",
    verify: (req, _res, buf) => {
      (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  }),
);
app.use(express.urlencoded({ extended: true, limit: "100kb" }));

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Root landing page for web browsers. Claims kept to what is true today:
// no OCR speed claims, no "bank-grade"/AES-256 vault claims, and the
// operator is "Septnova" (not a registered "Septnova Ltd").
app.get("/", (_req, res) => {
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

// Web invite landing page. The invite code is user input reflected into
// HTML and hrefs, so it is escaped/encoded (the old version was a
// reflected-XSS hole on the API domain).
app.get("/join/:id", (req, res) => {
  const query = String(req.params["id"] || "").slice(0, 128);
  const safeQueryHtml = escapeHtml(query);
  const safeQueryUrl = encodeURIComponent(query);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Join Digital Pass on nascard</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: #080C16; color: #FFFFFF; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; }
    .card { background: #131A2A; border: 1px solid #232E45; border-radius: 24px; padding: 32px; max-width: 440px; width: 100%; text-align: center; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
    .badge { display: inline-block; background: #3B82F622; color: #3B82F6; border: 1px solid #3B82F644; padding: 6px 14px; border-radius: 20px; font-size: 11px; font-weight: 700; letter-spacing: 1px; margin-bottom: 16px; }
    h1 { font-size: 24px; font-weight: 700; margin-bottom: 12px; }
    p { color: #94A3B8; font-size: 14px; line-height: 1.5; margin-bottom: 24px; }
    .code-box { background: #080C16; border: 1px dashed #3B82F6; padding: 14px; border-radius: 12px; font-size: 18px; font-weight: 700; color: #3B82F6; margin-bottom: 24px; letter-spacing: 2px; word-break: break-all; }
    .btn { display: flex; align-items: center; justify-content: center; gap: 10px; width: 100%; background: #3B82F6; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 16px; padding: 16px; border-radius: 14px; margin-bottom: 12px; }
    .btn-sec { background: #1E293B; color: #FFFFFF; border: 1px solid #334155; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">OFFICIAL PASS</div>
    <h1>Claim your Digital Pass</h1>
    <p>You have been invited to claim your official digital membership ID pass inside your nascard Wallet.</p>
    <div class="code-box">Invite Code: ${safeQueryHtml}</div>
    <a href="nascard://org/join/${safeQueryUrl}" class="btn">Open in nascard App</a>
    <a href="https://play.google.com/store/apps/details?id=com.nascard.app" class="btn btn-sec">Download on Google Play Store</a>
  </div>
</body>
</html>`;
  res.setHeader("Content-Type", "text/html");
  res.send(html);
});

// Paystack readiness: log configured/not-configured only. Never log any
// part of the secret key (the old code logged key prefix/suffix hints).
if ((process.env["PAYSTACK_SECRET_KEY"] || "").trim()) {
  logger.info("[PAYSTACK] Secret key is configured.");
} else {
  logger.warn(
    "[PAYSTACK] PAYSTACK_SECRET_KEY is not set. Paystack endpoints will return 503 until configured.",
  );
}

app.use("/api", router);

// ─── Legal pages ─────────────────────────────────────────────────────────────
// Copy corrected to match reality: cards are stored on-device, cloud vault
// backup is currently disabled, the operator is Septnova (unregistered),
// and Pro pricing matches the server catalog (GH₵19/month, GH₵228/year).
const LEGAL_CSS = `
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0D1117; color: #E6EDF3; max-width: 720px; margin: 0 auto; padding: 40px 20px; line-height: 1.7; }
  h1 { color: #58A6FF; font-size: 1.8rem; margin-bottom: 6px; }
  h2 { color: #79C0FF; font-size: 1.1rem; margin-top: 32px; }
  p, li { color: #C9D1D9; }
  .badge { display: inline-block; background: #1F6FEB22; color: #58A6FF; border: 1px solid #58A6FF44; padding: 3px 12px; border-radius: 20px; font-size: 12px; margin-bottom: 16px; }
  footer { margin-top: 48px; color: #6E7681; font-size: 12px; }
`;

app.get("/privacy-policy", (_req, res) => {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>Privacy Policy — nascard</title>
  <style>${LEGAL_CSS}</style>
</head>
<body>
  <div class="badge">nascard · Septnova</div>
  <h1>Privacy Policy</h1>
  <p>Last updated: ${new Date().toLocaleDateString("en-GB", { year: "numeric", month: "long", day: "numeric" })}</p>

  <h2>1. Data Storage</h2>
  <p>Your personal card photos, ID numbers, and profile details are stored <strong>locally on your device</strong>. Organization pass details (such as your name, email, and the fields an organization asks for when you join) are stored on our server so the organization can verify your pass. Cloud vault backup is currently disabled; we will update this policy before re-enabling it.</p>

  <h2>2. Camera &amp; Photo Access</h2>
  <p>Camera permissions are used for capturing card photos and scanning barcodes/QR codes in the app. If you use AI card scanning, the card image is sent to our AI processing provider to extract the text on the card.</p>

  <h2>3. Location Access</h2>
  <p>Optional location access is used only to suggest relevant cards near your current location. Location data is not stored on our servers.</p>

  <h2>4. Zero Data Selling</h2>
  <p>Septnova never sells, leases, or shares your personal card data with any third party for marketing, advertising, or any other commercial purpose.</p>

  <h2>5. Payment Data</h2>
  <p>All payment processing is handled by <strong>Paystack</strong>. nascard does not store or transmit payment card numbers or bank credentials.</p>

  <h2>6. Contact</h2>
  <p>Questions? Email us at <a href="mailto:septnova.contact@gmail.com" style="color:#58A6FF">septnova.contact@gmail.com</a></p>

  <footer>&copy; ${new Date().getFullYear()} Septnova. All rights reserved.</footer>
</body>
</html>`;
  res.setHeader("Content-Type", "text/html");
  res.send(html);
});

app.get("/terms-of-service", (_req, res) => {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>Terms of Service — nascard</title>
  <style>${LEGAL_CSS}</style>
</head>
<body>
  <div class="badge">nascard · Septnova</div>
  <h1>Terms of Service</h1>
  <p>Last updated: ${new Date().toLocaleDateString("en-GB", { year: "numeric", month: "long", day: "numeric" })}</p>

  <h2>1. Acceptable Use</h2>
  <p>You agree to upload only legitimate document photos that belong to you or your organization. Uploading counterfeit, fraudulent, or stolen documents is strictly prohibited and may be reported to relevant authorities.</p>

  <h2>2. Organization Passes</h2>
  <p>Digital passes issued by organizations (gyms, schools, clubs) can be verified with the QR code on the pass. Passes may be revoked or expire, and verification will reflect that status.</p>

  <h2>3. Pro Membership &amp; Payments</h2>
  <p>Pro membership is a one-time Paystack payment of GH&#8373;19 for 30 days, or GH&#8373;228 for 365 days, from activation. Pro does <strong>not</strong> auto-renew and no further charge is made when it expires; you may buy again if you wish. There is nothing to cancel.</p>

  <h2>4. Organization Dues &amp; Platform Fee</h2>
  <p>Organizations may set member dues (free, or at least GH&#8373;5). When a member pays dues through nascard, a 3% platform fee is deducted from the amount credited to the organization; payment-provider fees may also apply. The member pays the dues amount shown before checkout. Organization dues collection is in pilot testing and is not yet open to the public.</p>

  <h2>5. Refunds</h2>
  <p>If a payment was taken in error, duplicated, or the paid membership/pass was not activated, contact us within 14 days at septnova.contact@gmail.com with the payment reference and we will refund to the original payment method where the payment provider allows. Refunding a Pro payment ends Pro access; refunding dues may end the related pass. Dues for a membership period already used are refunded only where the organization agrees or the payment was taken in error.</p>

  <h2>6. Intellectual Property</h2>
  <p>The nascard app, its branding, and underlying technology are owned by Septnova. You are granted a limited, non-transferable licence to use the app on your devices.</p>

  <h2>7. Disclaimer of Warranties</h2>
  <p>nascard is provided "as is" without warranties of any kind. Septnova shall not be liable for data loss resulting from device failure or user error. Keep your own backup of important documents.</p>

  <h2>8. Contact</h2>
  <p>Questions? Email <a href="mailto:septnova.contact@gmail.com" style="color:#58A6FF">septnova.contact@gmail.com</a></p>

  <footer>&copy; ${new Date().getFullYear()} Septnova. All rights reserved.</footer>
</body>
</html>`;
  res.setHeader("Content-Type", "text/html");
  res.send(html);
});

// ─── 404 + error handler ─────────────────────────────────────────────────────
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found." });
});

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status?: unknown }).status)
      : 500;
  const safeStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;

  // Log method/path/status only — never bodies, headers, or secrets.
  logger.error(
    { method: req.method, path: req.path, status: safeStatus },
    "Unhandled request error",
  );

  if (res.headersSent) return;
  res.status(safeStatus).json({
    error:
      safeStatus === 413
        ? "Request body too large."
        : safeStatus === 400
          ? "Invalid request body."
          : "Internal server error.",
  });
});

export default app;
