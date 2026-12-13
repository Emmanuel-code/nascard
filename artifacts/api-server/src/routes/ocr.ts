import { Router, type IRouter } from "express";
import { requireApiKey, createRateLimiter } from "../middlewares/auth";

const router: IRouter = Router();

/**
 * Server OCR proxy.
 *
 * Containment notes:
 * - Fail-closed API key (requireApiKey): the installed app does not call
 *   this endpoint (it uses on-device ML Kit / its own key), so requiring
 *   API_SECRET_KEY does not brick it. Without the env var this route 503s.
 * - Tight per-IP rate limit on top, because a key shipped in any client
 *   is extractable and this endpoint burns paid AI quota.
 * - Provider keys go in headers, never in URLs (URLs end up in logs).
 * - Input is validated (base64 shape/size, mime allowlist, card-type
 *   allowlist so it cannot be used for prompt injection) and every
 *   upstream call has a timeout.
 */

// ~2.25 MB decoded image ceiling (base64 inflates by ~4/3).
const MAX_BASE64_CHARS = 3_000_000;
const UPSTREAM_TIMEOUT_MS = 15_000;
const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_CARD_TYPES = new Set([
  "id",
  "national_id",
  "student",
  "gym",
  "membership",
  "health_insurance",
  "loyalty",
  "bank",
  "other",
]);

const ocrRateLimit = createRateLimiter({
  windowMs: 60_000,
  max: 10,
  message: "Too many OCR requests. Please wait a minute and try again.",
});

function capField(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

router.post("/ocr/scan-card", ocrRateLimit, requireApiKey, async (req, res) => {
  const body = (req.body ?? {}) as {
    imageBase64?: unknown;
    cardType?: unknown;
    mimeType?: unknown;
  };

  if (typeof body.imageBase64 !== "string" || !body.imageBase64) {
    res.status(400).json({ success: false, error: "imageBase64 is required" });
    return;
  }

  // Accept a bare base64 string or a data: URI, then validate strictly.
  const imageBase64 = body.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
  if (
    imageBase64.length > MAX_BASE64_CHARS ||
    imageBase64.length < 100 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(imageBase64.replace(/\s/g, ""))
  ) {
    res.status(400).json({
      success: false,
      error: "imageBase64 must be a valid base64 image no larger than about 2 MB.",
    });
    return;
  }
  const cleanBase64 = imageBase64.replace(/\s/g, "");

  const mimeType =
    typeof body.mimeType === "string" && ALLOWED_MIME_TYPES.has(body.mimeType)
      ? body.mimeType
      : "image/jpeg";

  const cardType =
    typeof body.cardType === "string" && ALLOWED_CARD_TYPES.has(body.cardType)
      ? body.cardType
      : null;
  const typeHint = cardType
    ? `The card is a ${cardType.replace(/_/g, " ")} card.`
    : "The card is a personal document/ID/membership card.";

  const promptText = `You are an AI card OCR assistant. ${typeHint}

Extract the following fields from this card image and return ONLY a JSON object with these exact keys:
- "title": the card's name/title (e.g. "Ghana National ID", "Student Pass", "Gym Membership Card", "Health Insurance Pass")
- "nameOnCard": the full name printed on the card (or empty string if not visible)
- "idNumber": the primary ID/card/membership number (or empty string if not visible)
- "expiryDate": expiry date in YYYY-MM-DD format (or empty string if not found)

Return ONLY the JSON object, no explanation, no markdown fences.`;

  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();

  const respondWith = (parsed: Record<string, unknown>): void => {
    res.json({
      success: true,
      title: capField(parsed["title"], 120) || "Personal Card",
      nameOnCard: capField(parsed["nameOnCard"], 120),
      idNumber: capField(parsed["idNumber"], 80),
      expiryDate: capField(parsed["expiryDate"], 20),
    });
  };

  // 1. Gemini Vision. Key in the x-goog-api-key header, never the URL.
  if (geminiKey && !geminiKey.includes("REPLACE_WITH")) {
    const modelsToTry = ["gemini-2.0-flash", "gemini-1.5-flash"];
    for (const model of modelsToTry) {
      try {
        const geminiRes = await fetchWithTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": geminiKey,
            },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: promptText },
                    { inline_data: { mime_type: mimeType, data: cleanBase64 } },
                  ],
                },
              ],
            }),
          },
        );

        if (geminiRes.ok) {
          const data: any = await geminiRes.json();
          const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
          const cleanJson = String(rawText).replace(/```json/g, "").replace(/```/g, "").trim();
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(cleanJson) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
          respondWith(parsed);
          return;
        }
        // Do not log upstream bodies (may echo request data); status only.
        console.warn(`[OCR] Gemini model ${model} returned HTTP ${geminiRes.status}`);
      } catch {
        console.warn(`[OCR] Gemini model ${model} request failed or timed out`);
      }
    }
  }

  // 2. OpenAI Vision fallback.
  if (openaiKey && !openaiKey.includes("REPLACE_WITH")) {
    try {
      const openAiRes = await fetchWithTimeout("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: promptText },
                {
                  type: "image_url",
                  image_url: { url: `data:${mimeType};base64,${cleanBase64}` },
                },
              ],
            },
          ],
          response_format: { type: "json_object" },
          max_tokens: 300,
        }),
      });

      if (openAiRes.ok) {
        const data: any = await openAiRes.json();
        const rawContent = data.choices?.[0]?.message?.content || "{}";
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(String(rawContent)) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        respondWith(parsed);
        return;
      }
      console.warn(`[OCR] OpenAI returned HTTP ${openAiRes.status}`);
    } catch {
      console.warn("[OCR] OpenAI request failed or timed out");
    }
  }

  // 3. Fail honestly when OCR engines are unconfigured or unavailable.
  res.status(503).json({
    success: false,
    error: "AI Vision OCR is not configured or unavailable. Please enter details manually.",
    title: "",
    nameOnCard: "",
    idNumber: "",
    expiryDate: "",
  });
});

export default router;
