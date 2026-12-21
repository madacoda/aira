export const SITE_NAME = "AIRA";
export const SITE_TITLE = "AIRA: Food Receipt Ledger";
export const SITE_DESCRIPTION =
  "Scan IDR and USD food receipts, check line items and totals, track what you spend, and search past orders in English or Indonesian.";

export const SITE_THEME_COLOR_LIGHT = "#F8F7F5";
export const SITE_THEME_COLOR_DARK = "#080A0C";
export const SITE_BRAND_COLOR = "#00624F";

export function getSiteUrl(env: Record<string, string | undefined> = process.env): URL {
  const port = env.APP_PORT?.trim() || "3000";
  const fallback = `http://127.0.0.1:${port}`;
  const raw = env.NEXT_PUBLIC_SITE_URL?.trim() || env.SITE_URL?.trim() || fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed;
    }
    return new URL(fallback);
  } catch {
    return new URL(fallback);
  }
}
