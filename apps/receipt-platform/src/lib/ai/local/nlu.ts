// ponytail: Deterministic NLU covers bounded Tier 1-2 intents and system clarifiers (no LLM cost/latency).
// Upgrade path for open-ended Tier 3-4 free-form phrasing: set CHAT_PROVIDER=ollama in chat-service.ts over the same buildReceiptTools.
import { isNonFoodItemName } from "../../cv/food-evidence";
import { KNOWN_INDONESIAN_MERCHANTS, matchKnownIndonesianMerchant } from "../../cv/id-receipt-bank";
import type { ReceiptPlatform } from "../../ports";
import type { ChatIntent, ComparePair, ExplainTopic, TurnAnalysis } from "./types";

export const UUID_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

const PLATFORM_PATTERNS: ReadonlyArray<{ platform: ReceiptPlatform; re: RegExp }> = [
  { platform: "grabfood", re: /\bgrab\s*food\b|\bgrab\b/i },
  { platform: "gofood", re: /\bgo\s*food\b/i },
  { platform: "shopeefood", re: /\bshopee\s*food\b/i },
  { platform: "ubereats", re: /\buber\s*eats\b/i },
  { platform: "doordash", re: /\bdoor\s*dash\b/i },
  { platform: "merchant_app", re: /\b(?:merchant\s*app|brand\s*app|aplikasi\s*toko|aplikasi\s*merchant)\b/i },
  { platform: "ewallet", re: /\b(?:e-?wallet|qris|gopay|shopeepay|ovo|dana)\b/i },
  { platform: "email_pdf", re: /\b(?:email|pdf)\b/i },
  { platform: "pos_thermal", re: /\b(?:pos|thermal|in-?store|struk\s*fisik|kertas)\b/i },
];

const UNSUPPORTED_CURRENCY_CODES_RE =
  /\b(?:EUR|EURO|MYR|RINGGIT|SGD|GBP|POUND|JPY|YEN|KRW|CNY|RMB|AUD|CAD|CHF|THB|VND|PHP|INR|RM)\b/i;

const MONTH_NAME_RE_PART =
  "(?:jan(?:uary|uari)?|feb(?:ruary|ruari)?|mar(?:ch|et)?|apr(?:il)?|may|mei|jun(?:e|i)?|jul(?:y|i)?|aug(?:ust)?|agustus|agu|agt|sep(?:t|tember)?|oct(?:ober)?|oktober|okt|nov(?:ember)?|dec(?:ember)?|desember|des)";

// `re` maps a generic word in the question to a query; `items` (when set) is what that word may match in item names.
// Specific names like "cheeseburger" are not in `re`, so asking for one never counts a Whopper.
const FOOD_SYNONYM_MAP: ReadonlyArray<{ re: RegExp; query: string; items?: RegExp }> = [
  { re: /\b(?:kopi|coffee|latte|cappuccino|americano|espresso)\b/i, query: "coffee" },
  { re: /\b(?:burgers?|hamburgers?)\b/i, query: "burger", items: /\b(?:burgers?|hamburgers?|cheeseburgers?|whopper|big\s*mac)\b/i },
  { re: /\b(?:bebek|duck)\b/i, query: "bebek" },
  { re: /\b(?:ayam|chicken)\b/i, query: "ayam" },
  { re: /\b(?:kentang|fries|french\s*fries)\b/i, query: "fries" },
  { re: /\b(?:teh|tea)\b/i, query: "tea" },
  { re: /\b(?:ramen|mie|noodles?|bakmi)\b/i, query: "ramen" },
  { re: /\b(?:nasi|rice|rendang)\b/i, query: "nasi" },
  { re: /\b(?:pizza)\b/i, query: "pizza" },
  { re: /\b(?:bakso|soto|sate)\b/i, query: "$&" },
];

// One explicit calendar date. Slash dates are day/month (Indonesian order); 1/2, 1/4 and 3/4 stay food fractions.
const DATE_TOKEN = `(?:\\d{4}-\\d{2}-\\d{2}|(?!(?:1/2|1/4|3/4)(?![\\d/]))\\d{1,2}/\\d{1,2}(?:/\\d{4})?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_NAME_RE_PART}(?:\\s+\\d{4})?|${MONTH_NAME_RE_PART}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)`;
const DATE_RANGE_RE = new RegExp(
  `\\b(?:from|dari|between|antara)\\s+(${DATE_TOKEN})\\s+(?:to|until|through|and|dan|sampai(?:\\s+dengan)?|hingga|s\\.?d\\.?)\\s+(${DATE_TOKEN})\\b`,
  "i",
);
const DATE_TOKEN_RE = new RegExp(`\\b${DATE_TOKEN}\\b`, "i");
const MONTH_ONLY_RE = new RegExp(`\\b(?:bulan\\s+)?(${MONTH_NAME_RE_PART}(?:\\s+20\\d{2})?)\\b`, "i");
const RELATIVE_DATE_PATTERNS: readonly RegExp[] = [
  /\b(?:last|past)\s+\d{1,3}\s+(?:days?|weeks?|months?)\b/i,
  /\b\d{1,3}\s+(?:hari|minggu|pekan|bulan)\s+(?:terakhir|belakangan)\b/i,
  /\b\d{1,3}\s+(?:days?\s+ago|hari\s+(?:yang\s+)?lalu)\b/i,
  /\b(?:day\s+before\s+yesterday|kemarin\s+lusa)\b/i,
  /\b(?:day\s+after\s+tomorrow|lusa)\b/i,
  /\b(?:sepanjang\s+waktu|selama\s+ini|all\s+time|overall|semua\s+waktu|ever)\b/i,
  /\b(?:minggu\s+depan|pekan\s+depan|next\s+week|bulan\s+depan|next\s+month|tomorrow|besok|esok)\b/i,
  /\b(?:this\s+week|minggu\s+ini|pekan\s+ini|last\s+week|minggu\s+lalu|pekan\s+lalu|seminggu\s+terakhir)\b/i,
  /\b(?:this\s+month|bulan\s+ini|last\s+month|bulan\s+lalu|sebulan\s+terakhir)\b/i,
  /\b(?:this\s+year|tahun\s+ini|last\s+year|tahun\s+lalu)\b/i,
  /\b(?:yesterday|kemarin|kmrn|semalam|today|hari\s+ini)\b/i,
];

const WEEKDAY_DATE_RE =
  /\b(?:last\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\bhari\s+(?:senin|selasa|rabu|kamis|jum['’]?at|sabtu|minggu)(?:\s+(?:lalu|kemarin|kemaren))?\b|\b(?:senin|selasa|rabu|kamis|jum['’]?at|sabtu)(?:\s+(?:lalu|kemarin|kemaren))?\b/i;
const YEAR_RE = /\b(?:in|tahun|year|during|for|selama|pada|sepanjang)\s+(20\d{2})\b(?!\s*(?:k|rb|ribu|jt|juta|[.,]?\d))/i;

interface DateMatch {
  expr: string;
  start: number;
  end: number;
}

function matchDate(text: string): DateMatch | null {
  const hit = (m: RegExpExecArray, expr: string): DateMatch => ({ expr, start: m.index, end: m.index + m[0].length });

  const range = DATE_RANGE_RE.exec(text);
  if (range) return hit(range, `${range[1]!.trim()} to ${range[2]!.trim()}`);

  const twoDays = /\b(?:yesterday\s+and\s+today|(?:kemarin|kmrn)\s+(?:dan|sama)\s+hari\s+ini)\b/i.exec(text);
  if (twoDays) return hit(twoDays, "yesterday to today");

  const since = /\b(?:since|sejak)\s+/i.exec(text);
  if (since) {
    const offset = since.index + since[0].length;
    const from = matchDate(text.slice(offset));
    if (from) return { expr: `${from.expr} to today`, start: since.index, end: offset + from.end };
  }

  const weekday = WEEKDAY_DATE_RE.exec(text);
  if (weekday) return hit(weekday, weekday[0].toLowerCase());

  for (const re of RELATIVE_DATE_PATTERNS) {
    const m = re.exec(text);
    if (m) return hit(m, /^ever$/i.test(m[0]) ? "all time" : m[0].toLowerCase());
  }

  const day = DATE_TOKEN_RE.exec(text);
  if (day) return hit(day, day[0].replace(/\s+of\s+/i, " "));

  const year = YEAR_RE.exec(text);
  if (year) return hit(year, year[1]!);

  const month = MONTH_ONLY_RE.exec(text);
  if (month) {
    const tok = month[1]!.trim();
    if (tok.toLowerCase() === "may" && !/\b(?:in|during|for|of|bulan)\s+may\b/i.test(text)) return null;
    return hit(month, tok);
  }
  return null;
}

export function extractDateExpression(text: string): string | null {
  return matchDate(text)?.expr ?? null;
}

const UNREADABLE_PERIOD_RE = new RegExp(
  `\\b(?:weekends?|akhir\\s+pekan|\\d{1,3}\\s+(?:weeks?|months?|years?)\\s+ago|\\d{1,3}\\s+(?:minggu|pekan|bulan|tahun)\\s+(?:yang\\s+)?lalu|(?:last|past)\\s+(?:\\d{1,3}\\s+years?|(?:few|couple(?:\\s+of)?)\\s+(?:days|weeks|months|years))|\\d{1,3}\\s+tahun\\s+terakhir|(?:before|after|sebelum|sesudah|setelah)\\s+${DATE_TOKEN})\\b`,
  "i",
);
/** True when the question names a period we cannot resolve. Answering with a default period would be silently wrong. */
export function hasUnreadablePeriod(text: string): boolean {
  return UNREADABLE_PERIOD_RE.test(text);
}

export function extractPlatforms(text: string): ReceiptPlatform[] {
  const hits: ReceiptPlatform[] = [];
  for (const p of PLATFORM_PATTERNS) {
    if (p.re.test(text) && !hits.includes(p.platform)) {
      hits.push(p.platform);
    }
  }
  return hits;
}

export function extractCurrency(text: string): { supported: string | null; unsupported: string | null } {
  const unsup = UNSUPPORTED_CURRENCY_CODES_RE.exec(text);
  if (unsup) {
    const tok = unsup[0].toUpperCase();
    const mapped =
      tok === "EURO" ? "EUR" : tok === "RINGGIT" || tok === "RM" ? "MYR" : tok === "POUND" ? "GBP" : tok === "YEN" ? "JPY" : tok;
    return { supported: null, unsupported: mapped };
  }
  const idr = /\b(?:IDR|rupiah|rp)\b/i.test(text);
  const usd = /\b(?:USD|dollars?|dolar)\b|\$/i.test(text);
  if (idr && usd) return { supported: null, unsupported: null };
  if (idr) return { supported: "IDR", unsupported: null };
  if (usd) return { supported: "USD", unsupported: null };
  return { supported: null, unsupported: null };
}

export function extractMerchant(text: string): string | null {
  const direct = matchKnownIndonesianMerchant(text, false);
  if (direct) return direct;

  for (const m of KNOWN_INDONESIAN_MERCHANTS) {
    for (const alias of m.aliases) {
      if (alias.length >= 4 && new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) {
        return m.canonical;
      }
    }
  }

  const prep = /\b(?:at|di)\s+([A-Z][A-Za-z0-9'’&-]+(?:\s+[A-Z][A-Za-z0-9'’&-]+){0,3})/.exec(text);
  if (prep?.[1]) {
    const candidate = prep[1].trim();
    if (
      !/^(?:Jakarta|Bandung|Surabaya|Bali|GrabFood|GoFood|ShopeeFood|Uber|DoorDash|GoPay|ShopeePay|IDR|USD|Juni|June|Oktober|October|Desember|December|Bulan|Minggu|Tahun|Hari)$/i.test(
        candidate,
      ) &&
      !extractPlatforms(candidate).length
    ) {
      return candidate;
    }
  }
  return null;
}

function stripDateClause(text: string): string {
  const date = matchDate(text);
  if (!date) return text;
  const before = text
    .slice(0, date.start)
    .replace(/(?:\b(?:from|within|in|over|during|for|on|since|at|the|di|dari|dalam|selama|pada|sejak|tanggal|tgl|untuk)\s+)+$/i, "");
  return `${before} ${text.slice(date.end)}`
    .replace(/\s+/g, " ")
    .replace(/\s+(?=[?.!,])/g, "")
    .trim();
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Removes merchant names so "Fore Coffee" or "Bebek Surga" never become a dish query. */
function stripMerchantMentions(text: string): string {
  let out = text;
  for (const m of KNOWN_INDONESIAN_MERCHANTS) {
    if (m.regex) out = out.replace(new RegExp(m.regex.source, "gi"), " ");
  }
  const prep = extractMerchant(out);
  if (prep) out = out.replace(new RegExp(escapeRe(prep), "gi"), " ");
  return out.replace(/\s+/g, " ").trim();
}

const GENERIC_FOOD_PATTERNS: readonly RegExp[] = [
  /(?:did\s+i\s+(?:ever\s+|last\s+)?(?:buy|eat|order)|where\s+i\s+(?:bought|ate|ordered)|last\s+time\s+i\s+(?:bought|ate|ordered)|spen[dt]\s+(?:anything\s+|something\s+|money\s+|much\s+)?on|pa(?:y|id)\s+for|find|search(?:\s+for)?)\s+(?:a\s+|an\s+|some\s+|any\s+|the\s+)?([a-z][a-z\s-]{1,28}?)(?:\s+(?:from|in|over|during|at|on|di)\b|\s*[?.!]*$)/i,
  /\bhow\s+(?:much|many)\s+(?!(?:did|do|does|was|were|is|are|have|has|times|money|receipts?|orders?|meals?)\b)([a-z][a-z\s-]{1,28}?)\s+(?:did|have)\s+i\s+(?:buy|bought|eat|eaten|order|ordered|drink|get|have)\b/i,
  /\b(?:beli|makan|minum|jajan|pesan)\s+([a-z][a-z\s-]{1,28}?)\s+di\s*mana\b/i,
  /(?:dimana|di\s+mana|kapan\s+terakhir(?:\s+kali)?|pernah|cari|(?:habis\s+berapa|berapa\s+habis|pengeluaran)\s+(?:buat|untuk))\s+(?:aku\s+|saya\s+|gw\s+|gue\s+|gua\s+)?(?:beli|makan|minum|jajan)?\s*([a-z][a-z\s-]{1,28}?)(?:\s+(?:nggak|gak|ga|ya|dong|di|dari|dalam|selama|bulan|minggu|hari|kemarin|tahun)\b|\s*[?.!]*$)/i,
  /^(?:kalau|kalo|what\s+about|how\s+about)\s+(?:a\s+|an\s+)?([a-z][a-z\s-]{1,25}?)[?!.]*$/i,
];

const NOT_A_DISH_RE =
  /^(?:food|makan|makanan|minum|minuman|it|that|this|(?:my\s+|any\s+|all\s+)?(?:receipt|receipts|struk|orders?|transaksi)|last|this|next|month|week|year|yesterday|today|kemarin|bulan|minggu|tahun|hari|terakhir|kali|tadi|siang|malam|pagi|sore|most|(?:last\s+)?night|apa|kopi|burger|go\s*food|grab\s*food|shopee\s*food|total|totalnya|berapa|dimasukin|dimasukkan|beli|makan|minum|jajan|pesan|order|buy|eat|aku|saya|dolar|dollars?|usd|rupiah|idr|rp)$/i;

function genericFoodCapture(text: string): string | null {
  const cleaned = stripDateClause(text).trim();
  for (const re of GENERIC_FOOD_PATTERNS) {
    const raw = re
      .exec(cleaned)?.[1]
      ?.replace(/(?:\s+\b(?:from|in|over|during|for|on|at|the|di|dari|dalam|selama|pada|berapa|sih|dong|ya|nih|aja|saja|deh|totalnya|semua|this|last|ever)\b)+\s*$/i, "")
      .trim();
    if (raw && !NOT_A_DISH_RE.test(raw)) return raw.toLowerCase();
  }
  return null;
}

export function extractFoodQuery(text: string): string | null {
  const stripped = stripMerchantMentions(text);
  const generic = genericFoodCapture(stripped);
  // A specific multi-word dish ("nasi goreng", "bubble tea") stays as-is; collapsing it to "nasi"/"tea" causes false matches.
  if (generic && /\s/.test(generic) && !/\b(?:and|dan|or|atau|&)\b/.test(generic)) return generic;

  const lower = stripped.toLowerCase();
  for (const syn of FOOD_SYNONYM_MAP) {
    const m = syn.re.exec(lower);
    if (m) return syn.query === "$&" ? m[0].toLowerCase() : syn.query;
  }
  return generic;
}

const EXTRA_TOKEN_GROUPS: readonly RegExp[] = [
  /\b(?:iced|ice|es)\b/i,
  /\b(?:bubble|boba)\b/i,
  /\b(?:milk|susu)\b/i,
  /\b(?:fried|goreng)\b/i,
  /\b(?:grilled|bakar)\b/i,
  /\b(?:cheese|cheesy|keju)\b/i,
  /\b(?:sweet|manis)\b/i,
  /\b(?:spicy|pedas)\b/i,
];
const QUERY_STOPWORDS_RE = /^(?:a|an|the|some|any|of|with|pakai|yang|and|dan|&)$/i;

/**
 * Splits search hits into exact matches and near matches. Multi-word queries need every word in the item
 * (directly or through an EN/ID synonym), so "nasi goreng" never counts "Nasi Rendang" as a purchase.
 */
export function partitionFoodMatches<T extends { raw_name: string; canonical_name?: string; merchant_name: string }>(
  matches: readonly T[],
  query: string,
  merchant: string | null,
): { exact: T[]; near: T[] } {
  const byMerchant = merchant
    ? matches.filter((m) => m.merchant_name.toLowerCase().includes(merchant.toLowerCase()))
    : [...matches];
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t && !QUERY_STOPWORDS_RE.test(t));
  const groups = [...FOOD_SYNONYM_MAP.map((s) => ({ re: s.re, items: s.items ?? s.re })), ...EXTRA_TOKEN_GROUPS.map((re) => ({ re, items: re }))];
  // One generic word ("burger", "kopi") trusts the semantic search; one specific word ("cheeseburger", "sushi") must appear in the item.
  if (tokens.length === 0 || (tokens.length === 1 && groups.some((g) => g.re.test(tokens[0]!)))) {
    return { exact: byMerchant, near: [] };
  }

  const exact: T[] = [];
  const near: T[] = [];
  for (const m of byMerchant) {
    const itemText = `${m.raw_name} ${m.canonical_name ?? ""}`;
    const ok = tokens.every((t) => {
      const group = groups.find((g) => g.re.test(t));
      return group ? group.items.test(itemText) : new RegExp(`\\b${escapeRe(t)}`, "i").test(itemText);
    });
    (ok ? exact : near).push(m);
  }
  return { exact, near };
}

export type MoneyCategory = "beverage" | "dessert" | "snack";

export function extractCategory(text: string): MoneyCategory | null {
  if (/\b(?:drinks?|beverages?|minuman)\b/i.test(text)) return "beverage";
  if (/\b(?:desserts?|pencuci\s+mulut|makanan\s+penutup)\b/i.test(text)) return "dessert";
  if (/\b(?:snacks?|camilan|cemilan)\b/i.test(text)) return "snack";
  return null;
}

export function extractMealPeriod(text: string): string | null {
  if (/\b(?:breakfast|sarapan)\b/i.test(text)) return "breakfast";
  if (/\b(?:lunch|makan\s+siang)\b/i.test(text)) return "lunch";
  if (/\b(?:dinner|makan\s+malam)\b/i.test(text)) return "dinner";
  if (/\b(?:late[\s-]night|tengah\s+malam|larut\s+malam)\b/i.test(text)) return "late_night";
  return null;
}

export const asksCount = (text: string): boolean =>
  /\b(?:how\s+many\s+times|how\s+often|berapa\s+kali|seberapa\s+sering|how\s+many\s+(?:visits|orders|receipts))\b/i.test(text);

export const asksAverage = (text: string): boolean =>
  /\b(?:average|avg|rata-?rata|rata2|per\s+(?:meal|order|receipt|transaksi|struk)|sekali\s+(?:makan|pesan|order))\b/i.test(text);

export interface AmountFilter {
  op: "gte" | "lte";
  amount: number;
  currency: "IDR" | "USD";
}

const AMOUNT_RE =
  /(?:^|\s)(over|above|more\s+than|greater\s+than|at\s+least|under|below|less\s+than|at\s+most|di\s*atas|lebih\s+dari|minimal|di\s*bawah|kurang\s+dari|maksimal|>=?|<=?)\s*(rp\.?\s*|idr\s*|\$\s*|usd\s*)?(\d+(?:[.,]\d+)*)\s*(k|rb|ribu|jt|juta)?\b/i;

/** "receipts over 100k", "struk di atas 50 ribu", "orders under $20". Needs a receipt noun so "did I spend more than 500k" stays a total. */
export function extractAmountFilter(text: string): AmountFilter | null {
  if (!/\b(?:receipts?|struk|nota|bon|orders?|pesanan|transaksi|meals?|purchases?|bills?)\b/i.test(text)) return null;
  const m = AMOUNT_RE.exec(text);
  if (!m) return null;
  const rawNum = m[3]!;
  let n = /^\d{1,3}(?:[.,]\d{3})+$/.test(rawNum) ? Number(rawNum.replace(/[.,]/g, "")) : Number(rawNum.replace(",", "."));
  const unit = m[4]?.toLowerCase();
  if (unit === "k" || unit === "rb" || unit === "ribu") n *= 1000;
  if (unit === "jt" || unit === "juta") n *= 1_000_000;
  if (!Number.isFinite(n) || n <= 0) return null;
  const cur = m[2]?.trim().toLowerCase() ?? "";
  // shortcut: a bare number under 1000 with no currency is read as USD; revisit if real users mean IDR
  const currency = cur.startsWith("$") || cur === "usd" ? "USD" : cur || unit || n >= 1000 ? "IDR" : "USD";
  const op = /^(?:under|below|less|at\s+most|di\s*bawah|kurang|maksimal|<)/i.test(m[1]!) ? "lte" : "gte";
  return { op, amount: n, currency };
}

const COMPARE_CUE_RE =
  /\b(?:vs\.?|versus|compare|bandingkan|bandingin|than|dibanding(?:kan|in)?|ketimbang|daripada|more\s+on|cheaper|pricier|more\s+expensive|lebih\s+(?:banyak|boros|mahal|murah|hemat)|mana\s+(?:yang\s+)?lebih)(?=\s|$|[?.!,])/i;
const COMPARE_SPLIT_RE = /\s+(?:vs\.?|versus|or|atau|than|dibanding(?:kan|in)?|ketimbang|daripada|and|dan|sama)\s+/i;
const NOT_A_NAME_RE =
  /^(?:I|Is|Do|Does|Did|Am|Are|What|Which|Who|How|Compare|Bandingkan|Bandingin|Mana|Apakah|Lebih|Kalau|Kalo|Spending|Total|Pengeluaran|Aku|Saya|Kamu|My)$/;

function capitalizedRuns(side: string): string[] {
  const runs = side.match(/[A-Z][A-Za-z0-9'’&.-]*(?:\s+[A-Z][A-Za-z0-9'’&.-]*)*/g) ?? [];
  return runs
    .map((r) => r.split(/\s+/).filter((w) => !NOT_A_NAME_RE.test(w)).join(" "))
    .filter((r) => r.length >= 3 && !extractPlatforms(r).length);
}

function sideMerchant(side: string, pick: "first" | "last"): string | null {
  const known = matchKnownIndonesianMerchant(side, false);
  if (known) return known;
  const runs = capitalizedRuns(side);
  return (pick === "first" ? runs[0] : runs[runs.length - 1]) ?? null;
}

function sideFood(side: string, pick: "first" | "last"): string | null {
  const lower = side.toLowerCase();
  const hits: Array<{ at: number; query: string }> = [];
  for (const syn of FOOD_SYNONYM_MAP) {
    const m = new RegExp(syn.re.source, "gi").exec(lower);
    if (m) hits.push({ at: m.index, query: syn.query === "$&" ? m[0] : syn.query });
  }
  hits.sort((a, b) => a.at - b.at);
  const hit = pick === "first" ? hits[0] : hits[hits.length - 1];
  if (hit) return hit.query;
  const bare =
    pick === "first"
      ? /^([a-z][a-z\s]{1,20}?)[?.!]*$/i.exec(side.trim())
      : /(?:on|for|buat|untuk|beli|makan)\s+([a-z][a-z\s]{1,20})$/i.exec(side.trim());
  const cand = bare?.[1]?.trim().toLowerCase();
  return cand && !NOT_A_DISH_RE.test(cand) ? cand : null;
}

/** Two things to compare: periods ("this month vs last month"), merchants, or dishes. Platforms have their own intent. */
export function extractComparePair(text: string): ComparePair | null {
  if (!COMPARE_CUE_RE.test(text)) return null;
  const split = COMPARE_SPLIT_RE.exec(text);
  if (!split) return null;
  const left = text.slice(0, split.index);
  const right = text.slice(split.index + split[0].length);

  const dl = extractDateExpression(left);
  const dr = extractDateExpression(right);
  if (dl && dr && dl !== dr) return { kind: "period", a: dl, b: dr };

  const ml = sideMerchant(left, "last");
  const mr = sideMerchant(right, "first");
  if (ml && mr && ml !== mr) return { kind: "merchant", a: ml, b: mr };

  const fl = sideFood(left, "last");
  const fr = sideFood(right, "first");
  if (fl && fr && fl !== fr) return { kind: "food", a: fl, b: fr };
  return null;
}

export function classifyExplainTopic(text: string): ExplainTopic | null {
  const lower = text.toLowerCase();

  // "kenapa struk bengkel nggak dihitung / ditolak?": the food gate, not the review queue.
  if (
    /\b(?:kenapa|knp|kok|mengapa|why)\b/i.test(lower) &&
    (/\b(?:ditolak|tertolak|rejected|bukan\s+makanan|not\s+food|non-?food)\b/i.test(lower) || isNonFoodItemName(lower))
  ) {
    return "food_gate";
  }

  if (
    /\b(?:(?:kenapa|knp|kok|mengapa|why)\b.*\b(?:belum\s+masuk\s+hitungan|belum\s+dihitung|tidak\s+dihitung|nggak\s+dihitung|gak\s+dihitung|belum\s+dicek|belum\s+diverifikasi|menunggu\s+(?:dicek|review)|not\s+counted|aren['’]?t\s+counted|aren['’]?t\s+included|excluded|pending\s+review|unverified)|apa\s+(?:maksudnya\s+)?belum\s+masuk\s+hitungan|what\s+does\s+pending\s+review\s+mean)\b/i.test(
      lower,
    )
  ) {
    return "pending_exclusion";
  }
  if (
    /\b(?:(?:gimana|bagaimana|cara|how\s+(?:do\s+i|to))\b.*\b(?:verifikasi|verify|approve|konfirmasi|cek\s+struk|masuk\s+hitungan|masukin\s+ke\s+hitungan))\b/i.test(
      lower,
    )
  ) {
    return "how_to_verify";
  }
  if (
    /\b(?:(?:kenapa|knp|kok|mengapa|why)\b.*\b(?:jam(?:nya)?|waktu(?:nya)?|time)\b.*\b(?:belum\s+tertulis|tidak\s+tertulis|tidak\s+tercatat|kosong|gak\s+ada|nggak\s+ada|ga\s+ada|hilang|missing|not\s+listed|not\s+recorded))\b/i.test(
      lower,
    )
  ) {
    return "missing_time";
  }
  if (
    /\b(?:(?:kenapa|knp|kok|mengapa|why)\b.*\b(?:merchant|toko|nama\s+toko)\b.*\b(?:belum\s+diisi|kosong|gak\s+ada|nggak\s+ada|missing|blank|empty))\b/i.test(
      lower,
    )
  ) {
    return "missing_merchant";
  }
  if (
    /\b(?:(?:kenapa|knp|kok|mengapa|why)\b.*\b(?:total|grand\s+total)\b.*\b(?:beda|berbeda|tidak\s+sama|differ(?:ent)?|higher|lower|more|less)\b.*\bsubtotal|\bsubtotal\b.*\b(?:beda|differ(?:ent)?)\b.*\btotal)\b/i.test(
      lower,
    )
  ) {
    return "total_vs_subtotal";
  }
  if (
    /\b(?:(?:kenapa|knp|kok|mengapa|why)\b.*\b(?:idr|usd|mata\s+uang|currenc(?:y|ies))\b.*\b(?:dipisah|terpisah|cuma|hanya|separate|only|not\s+combined|tidak\s+digabung))\b/i.test(
      lower,
    )
  ) {
    return "currency_policy";
  }
  if (
    /\b(?:convert|conversion|konversi|kurs|exchange\s+rate|combined?|combining|gabung(?:in|kan)?|digabung(?:in|kan)?|jumlahin|totalin)\b/i.test(lower) &&
    /\b(?:idr|usd|rupiah|dollars?|dolar|currenc(?:y|ies)|mata\s+uang)\b/i.test(lower)
  ) {
    return "currency_policy";
  }
  if (/\b(?:kamu\s+bisa\s+(?:hitung|bantu)\s+apa|bisa\s+tanya\s+apa\s+aja|what\s+(?:else\s+)?can\s+(?:you\s+do|i\s+ask))\b/i.test(lower)) {
    return "capabilities";
  }
  return null;
}

const INCLUDE_UNVERIFIED_TOTAL_RE =
  /\b(?:kalau|kalo|jika|if|what\s+if)\b.*\b(?:belum\s+dicek|belum\s+diverifikasi|menunggu\s+dicek|unverified|pending|semua\s+struk)\b.*\b(?:dimasukin|dimasukkan|dihitung|ikut|included?|counted|ditambah|total|berapa)|\b(?:include|including|with)\s+(?:unverified|pending(?:\s+review)?)\b/i;

export function classifyIntent(text: string): ChatIntent | null {
  const lower = text.toLowerCase();

  if (UUID_RE.test(text)) return "detail";
  if (classifyExplainTopic(text)) return "explain_system";
  if (INCLUDE_UNVERIFIED_TOTAL_RE.test(lower)) return "include_unverified_total";

  if (/\b(?:need\s+review|needs\s+review|pending\s+review|unverified|belum\s+diverifikasi|menunggu\s+review|perlu\s+diperiksa|perlu\s+dicek|belum\s+dicek|belum\s+verified)\b/i.test(lower)) {
    return "pending";
  }

  const platforms = extractPlatforms(text);
  if (platforms.length >= 2 && /\b(?:compare|versus|vs\.?|bandingkan|bandingin|beda|lebih\s+banyak|mana\s+lebih)\b/i.test(lower)) {
    return "compare_platforms";
  }

  if (extractComparePair(text)) return "compare";

  if (
    /\b(?:(?:which|what)\s+day\b.*\b(?:most|highest|biggest)|hari\s+(?:apa|mana)\b.*\b(?:paling|terbanyak|terboros)|tanggal\s+berapa\b.*\bpaling|(?:biggest|highest|most\s+expensive)\s+(?:spending\s+)?day|hari\s+(?:paling\s+boros|terboros))\b/i.test(lower)
  ) {
    return "top_day";
  }

  if (extractAmountFilter(text)) return "amount_filter";

  if (/\b(?:most\s+expensive|highest|biggest|priciest|paling\s+mahal|termahal|terbesar|tertinggi)\b/i.test(lower)) {
    return "extremes_max";
  }
  if (/\b(?:cheapest|lowest|smallest|paling\s+murah|termurah|terkecil|terendah)\b/i.test(lower)) {
    return "extremes_min";
  }

  const dateExpr = extractDateExpression(text);
  const food = extractFoodQuery(text);
  if (
    !dateExpr &&
    !food &&
    /\b(?:(?:makan|minum|jajan|beli(?:\s+makan(?:an)?)?)\s+apa(?:\s+aja)?\s+terakhir(?:\s+kali)?|terakhir(?:\s+kali)?\s+(?:gw|gue|gua|aku|saya)?\s*(?:makan|minum|jajan|beli(?:\s+makan(?:an)?)?|order|pesan)|(?:makan|makanan|jajan)\s+terakhir|kapan\s+terakhir(?:\s+kali)?\s+(?:gw|gue|gua|aku|saya)?\s*(?:makan|minum|jajan|beli\s+makan(?:an)?)|what\s+did\s+i\s+(?:eat|buy|order|have)\s+last|what\s+did\s+i\s+last\s+(?:eat|buy|order)|what\s+was\s+(?:my\s+|the\s+)?last\s+(?:meal|thing\s+i\s+ate|food\s+i\s+(?:ate|bought|ordered))|(?:my\s+)?(?:last|latest|most\s+recent)\s+meal|when\s+was\s+the\s+last\s+time\s+i\s+(?:ate|bought\s+food|ordered\s+food))\b/i.test(
      lower,
    )
  ) {
    return "latest_meal";
  }
  if (/\b(?:latest\s+(?:receipt|order|meal)|most\s+recent\s+(?:receipt|order)|last\s+receipt|struk\s+terakhir|transaksi\s+terakhir|pesanan\s+terakhir|orderan\s+terakhir|struk\s+terbaru)\b/i.test(lower)) {
    return "latest";
  }
  if (/\b(?:delivery\s+fees?|service\s+fees?|fees?\s+and\s+tax|how\s+much.*\b(?:fees?|tax(?:es)?)\b|ongkir|ongkos\s+kirim|biaya\s+(?:layanan|pengiriman|antar)|pajak)\b/i.test(lower)) {
    return "fees";
  }
  if (/\b(?:discounts?|saved?|savings?|promo|voucher|diskon|hemat)\b/i.test(lower)) {
    return "discounts";
  }
  if (/\b(?:by\s+category|categories|kategori|jenis\s+makanan)\b/i.test(lower)) {
    return "insights_category";
  }
  if (
    !/\b(?:kapan|when|jam|waktu|toko|merchant|restoran|tempat|di\s*mana|where)\b/i.test(lower) &&
    /\b(?:paling\s+sering\s+(?:gw|gue|gua|aku|saya)?\s*(?:makan|minum|beli|pesan|order|jajan)\s+apa|(?:makanan|minuman|menu|hidangan)\s+(?:apa\s+)?(?:yang\s+)?paling\s+sering|(?:apa\s+)?(?:makanan|minuman|menu)\s+favorit|sering\s+(?:makan|minum|beli|jajan)\s+apa|what\s+(?:food|dish(?:es)?|meal(?:s)?|drink(?:s)?|item(?:s)?|menu)\s+do\s+i\s+(?:eat|buy|order|drink|have)\s+(?:the\s+)?most|what\s+do\s+i\s+(?:eat|buy|order|drink)\s+(?:the\s+)?most|most\s+(?:frequent(?:ly)?|common(?:ly)?|often)\s+(?:eaten|ordered|bought)|most\s+ordered|top\s+(?:dishes|foods|items|meals|drinks)|favorite\s+(?:food|dish|meal|drink|menu))\b/i.test(
      lower,
    )
  ) {
    return "insights_top_dishes";
  }
  if (
    /\b(?:meal\s+(?:period|time)|when\s+do\s+i\s+(?:usually\s+)?eat|paling\s+sering\s+makan\s+(?:kapan|jam\s+berapa)|kapan\s+(?:aku|gw|gue|gua|saya)?\s*paling\s+sering\s+makan|jam\s+makan|waktu\s+makan)\b/i.test(
      lower,
    )
  ) {
    return "insights_meal";
  }
  if (/\b(?:anomal(?:y|ies)|unusual|spike|tidak\s+wajar|janggal|aneh|melonjak|boros)\b/i.test(lower)) {
    return "insights_anomaly";
  }
  if (
    /\b(?:insights?|top\s+merchants?|most\s+visited|summary|breakdown|ringkasan|toko\s+favorit|paling\s+sering\s+beli|where\s+(?:did|does|do)\s+(?:all\s+)?my\s+money\s+go|where(?:\s+is|['’]s)\s+(?:all\s+)?my\s+money\s+going|paling\s+sering\s+(?:makan|beli|jajan|pesan|order)\s+di\s*mana|(?:where|which\s+(?:place|restaurant|merchant))\s+do\s+i\s+(?:eat|order|go)\s+(?:the\s+)?most|favorite\s+(?:restaurant|place|merchant)|tempat\s+makan\s+favorit|what\s+am\s+i\s+spending\s+(?:the\s+)?most\s+on|(?:uang|duit)(?:ku|nya)?(?:\s+makan(?:ku)?)?(?:\s+(?:aku|gw|gue|saya))?\s+(?:habis|lari|pergi|kepake|kepakai)\s+(?:ke\s*mana|buat\s+apa)|habis\s+buat\s+apa\s+aja|boros\s+di\s+mana)\b/i.test(
      lower,
    )
  ) {
    return "insights_general";
  }
  if (/\b(?:last\s+time\s+i\s+bought|when\s+was\s+the\s+last\s+time|kapan\s+terakhir(?:\s+kali)?)\b/i.test(lower)) {
    return "last_bought";
  }
  if (food && /\bwhen\s+did\s+i\s+last\s+(?:buy|eat|order)\b/i.test(lower)) {
    return "last_bought";
  }
  if (/\b(?:did\s+i\s+ever\s+buy|have\s+i\s+(?:ever\s+)?bought|pernah\s+(?:beli|makan|minum|jajan))\b/i.test(lower)) {
    return "ever_bought";
  }

  const isExpense =
    /\b(?:total|totalnya|expenses?|spent|spend|spending|cost|how\s+much|pa(?:y|id)\s+for|berapa|habis(?:\s+berapa)?|pengeluaran|biaya|kali\s+beli|visits?|how\s+many\s+(?:times|visits|orders?|receipts?|meals?)|how\s+often|seberapa\s+sering|average|avg|rata-?rata|rata2)\b/i.test(
      lower,
    );
  const merchant = extractMerchant(text);

  if (isExpense) {
    if (extractCategory(text) && (!food || extractCategory(food))) return "insights_category";
    if (extractMealPeriod(text)) return "insights_meal";
    if (food && !merchant && platforms.length === 0 && !/\b(?:all|food|makan|makanan|everything|semua)\b/i.test(food)) {
      return "dish_spend";
    }
    return "expenses";
  }

  if (
    /\b(?:what\s+food\s+did\s+i\s+buy|what\s+did\s+i\s+(?:eat|buy|order)|show\s+(?:me\s+)?(?:the\s+|my\s+)?receipts?|list\s+(?:my\s+)?receipts?|tampilkan\s+(?:semua\s+)?struk|daftar\s+struk|beli\s+makanan\s+apa|makan\s+apa(?:\s+aja)?|beli\s+apa(?:\s+aja)?|jajan\s+apa)\b/i.test(
      lower,
    )
  ) {
    return "purchases";
  }

  if (food || /\b(?:where\s+did\s+i\s+buy|find|search|dimana|di\s+mana|cari)\b/i.test(lower)) {
    return "search";
  }

  if (merchant || platforms.length > 0) {
    return "purchases";
  }

  return null;
}

export function analyzeTurn(question: string): TurnAnalysis {
  const curr = extractCurrency(question);
  const dateExpr = extractDateExpression(question);
  const explainTopic = classifyExplainTopic(question);

  return {
    intent: classifyIntent(question),
    explainTopic,
    dateExpr,
    merchant: extractMerchant(question),
    platforms: extractPlatforms(question),
    foodQuery: extractFoodQuery(question),
    currency: curr.supported,
    unsupportedCurrency: curr.unsupported,
    compare: extractComparePair(question),
  };
}
