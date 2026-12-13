import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import dotenv from "dotenv";

dotenv.config();

const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
const supabaseKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

function isValidHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * True only when both env vars are present and the URL is a real https URL.
 * Callers must fail closed (503) when this is false instead of crashing on
 * createClient("", "") or silently serving fake success.
 *
 * NOTE: the service-role key bypasses Row Level Security. It must only ever
 * live in server env vars (Render), never in the mobile app or the repo.
 * Every route using this client is therefore responsible for its own
 * authorization checks (manager PIN, payment binding, DTO stripping).
 */
export const isSupabaseConfigured: boolean =
  isValidHttpsUrl(supabaseUrl) && supabaseKey.length > 0;

if (!isSupabaseConfigured) {
  // Never log the values themselves.
  console.warn(
    "[SUPABASE NOT CONFIGURED] SUPABASE_URL (https) and SUPABASE_SERVICE_ROLE_KEY must be set; DB-backed routes will return 503.",
  );
}

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    })
  : null;
